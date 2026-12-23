import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { buildCompactRunDiagnostics } from '../engine/runDiagnostics.ts';
import { ProviderRegistry } from './registry.ts';
import { CohereAdapter } from './cohere.ts';
import { GroqAdapter } from './groq.ts';
import { GeminiAdapter } from './gemini.ts';
import { NvidiaAdapter } from './nvidia.ts';
import { CloudflareAdapter } from './cloudflare.ts';
import { OpenRouterAdapter } from './openrouter.ts';
import {
    BILLING_FAILURE_REASON,
    LimiterSkipError,
    ProviderLimiter,
    classifyAuthOrBillingFailure,
    globalProviderLimiter,
    isBillingOrAuthError,
} from './limiter.ts';
import { preflightProviderBillingEligibility } from './billingEligibility.ts';

const BILLING_2314_BODY = JSON.stringify({
    object: 'error',
    message: 'You need a subscription to access this API.',
    type: 'billing_no_api_budget_configured',
    param: null,
    code: '2314',
    raw_status_code: 402,
});

function completion(text: string): Response {
    return new Response(JSON.stringify({
        choices: [{ message: { content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('provider billing-eligibility guard', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        vi.restoreAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        globalProviderLimiter.reset();
        ProviderRegistry.register(new GeminiAdapter());
        ProviderRegistry.register(new GroqAdapter());
        ProviderRegistry.register(new OpenRouterAdapter());
        ProviderRegistry.register(new CohereAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
        ProviderRegistry.register(new NvidiaAdapter());
    });

    it('classifies HTTP 402 and billing code 2314 as provider billing_failure', () => {
        const from402 = isBillingOrAuthError(`Cohere API Error (402): ${BILLING_2314_BODY}`);
        expect(from402).toMatchObject({ match: true, status: 402, scope: 'provider' });
        expect(classifyAuthOrBillingFailure(from402.reason)).toBe(BILLING_FAILURE_REASON);

        const codeOnly = isBillingOrAuthError(
            'Provider API Error: {"code":"2314","type":"billing_no_api_budget_configured","message":"You need a subscription to access this API."}',
        );
        expect(codeOnly).toMatchObject({ match: true, status: 402, scope: 'provider' });
        expect(classifyAuthOrBillingFailure(
            '{"code":"2314","type":"billing_no_api_budget_configured"}',
        )).toBe(BILLING_FAILURE_REASON);
    });

    it('records billing code 2314 as run-scoped billing_failure with zero retries', async () => {
        const limiter = new ProviderLimiter();
        let calls = 0;
        await expect(
            limiter.run(
                { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b', estTokens: 10 },
                async () => {
                    calls += 1;
                    throw new Error(`NVIDIA API Error: ${BILLING_2314_BODY}`);
                },
            ),
        ).rejects.toThrow(/2314|subscription/i);

        expect(calls).toBe(1);
        expect(limiter.getSkipReason('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b')).toContain(BILLING_FAILURE_REASON);
        expect(limiter.getBillingEligibility('nvidia')).toBe('ineligible');
        expect(limiter.isAvailable('nvidia', 'any-other-model')).toBe(false);

        await expect(
            limiter.run(
                { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b', estTokens: 10 },
                async () => {
                    calls += 1;
                    return 'never';
                },
            ),
        ).rejects.toBeInstanceOf(LimiterSkipError);
        expect(calls).toBe(1);
    });

    it('a preflight timeout is preflight_unavailable and does not block the run', async () => {
        vi.useFakeTimers();
        try {
            let preflightCalls = 0;
            let seatCalls = 0;
            ProviderRegistry.register({
                providerName: 'nvidia',
                async preflightBilling() {
                    preflightCalls += 1;
                    return await new Promise(() => {});
                },
                async call() {
                    seatCalls += 1;
                    return JSON.stringify({
                        insights: ['Timed-out preflight did not block the seat.'],
                        anomalies: [],
                        summary: 'Timed-out preflight did not block the run.',
                        picks: [],
                    });
                },
            });
            const context = new SwarmContext();
            const agent = new Agent(
                'Manager Node',
                'nvidia/nemotron-3.5-lightning-30b-a3b',
                'nvidia',
                'nvidia-key',
            );
            agent.id = 'manager';
            const runPromise = agent.run('Synthesize picks', context, {
                responseMimeType: 'application/json',
                bypassCache: true,
            });
            await vi.advanceTimersByTimeAsync(6500);
            const result: any = await runPromise;

            expect(result.summary).toBe('Timed-out preflight did not block the run.');
            expect(preflightCalls).toBe(1);
            expect(seatCalls).toBe(1);
            expect(globalProviderLimiter.getSkipReason('nvidia')).toBeNull();
            const preflightEvent = context.events.find((e: any) => e.action === 'Provider Billing Preflight');
            expect(preflightEvent?.output).toMatchObject({
                provider: 'nvidia',
                decision: 'preflight_unavailable',
            });
        } finally {
            vi.useRealTimers();
        }
    });

    it('a 5xx or 429 preflight is preflight_unavailable and never marks billing_failure', async () => {
        for (const status of [429, 503]) {
            globalProviderLimiter.reset();
            ProviderRegistry.register({
                providerName: 'nvidia',
                async preflightBilling() {
                    const err: any = new Error(`NVIDIA API Error (${status}): temporary failure`);
                    err.status = status;
                    throw err;
                },
                async call() {
                    return '{}';
                },
            });
            const scope = {};
            const gate = await preflightProviderBillingEligibility({
                provider: 'nvidia',
                model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
                apiKey: 'nvidia-key',
                runScope: scope,
            });
            expect(gate.ok).toBe(true);
            expect(gate.billingFailure).toBe(false);
            expect(gate.unavailable).toBe(true);
            expect(gate.decision).toBe('preflight_unavailable');
            expect(gate.status).toBe(status);
            expect(globalProviderLimiter.getSkipReason('nvidia')).toBeNull();
            expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('pending');
        }
    });

    it('a provider outside the seat chain is never preflighted and does not affect other seats', async () => {
        let nvidiaFetches = 0;
        let groqFetches = 0;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
            const url = String(input);
            const body = JSON.parse(String(init?.body || '{}'));
            if (url.includes('integrate.api.nvidia.com')) {
                nvidiaFetches += 1;
                return new Response(BILLING_2314_BODY, {
                    status: 402,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (url.includes('groq.com')) {
                groqFetches += 1;
                const isPreflight = body.messages?.[0]?.content === 'Reply with the single word ok.';
                const content = isPreflight
                    ? 'ok'
                    : JSON.stringify({ insights: ['ok'], anomalies: [], summary: 'Groq seat done.', picks: [] });
                return completion(content);
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const context = new SwarmContext();
        const a1 = new Agent(
            'Quant Proposer',
            'openai/gpt-oss-120b',
            'groq',
            'groq-test-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-test-key' }],
        );
        a1.id = 'a1';
        const critic = new Agent(
            'Risk Critic',
            'openai/gpt-oss-120b',
            'groq',
            'groq-test-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-test-key' }],
        );
        critic.id = 'critic';

        const first: any = await a1.run('Seat 1 prompt', context, { responseMimeType: 'application/json', bypassCache: true });
        const second: any = await critic.run('Seat 2 prompt', context, { responseMimeType: 'application/json', bypassCache: true });

        expect(first.summary).toBe('Groq seat done.');
        expect(second.summary).toBe('Groq seat done.');
        expect(nvidiaFetches).toBe(0);
        // Groq preflight once for the run, plus one real call per seat.
        expect(groqFetches).toBe(3);
    });

    it('preflight runs once per provider per run across seats', async () => {
        let preflightCount = 0;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
            const url = String(input);
            const body = JSON.parse(String(init?.body || '{}'));
            if (!url.includes('groq.com')) throw new Error(`Unexpected fetch URL: ${url}`);
            const isPreflight = body.messages?.[0]?.content === 'Reply with the single word ok.';
            if (isPreflight) preflightCount += 1;
            const content = isPreflight
                ? 'ok'
                : JSON.stringify({ insights: ['ok'], anomalies: [], summary: 'Seat done.', picks: [] });
            return completion(content);
        });

        const context = new SwarmContext();
        for (const id of ['a1', 'a2', 'critic']) {
            const seat = new Agent('Seat', 'openai/gpt-oss-120b', 'groq', 'groq-test-key');
            seat.id = id;
            await seat.run(`Prompt ${id}`, context, { responseMimeType: 'application/json', bypassCache: true });
        }
        expect(preflightCount).toBe(1);
    });

    it('a provider returning 402/code 2314 on preflight never reaches a seat and is blocked for the run', async () => {
        let cohereBodies: any[] = [];
        let groqBodies: any[] = [];
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
            const url = String(input);
            const body = JSON.parse(String(init?.body || '{}'));
            if (url.includes('api.cohere.ai') || url.includes('api.cohere.com')) {
                cohereBodies.push(body);
                return new Response(BILLING_2314_BODY, {
                    status: 402,
                    headers: { 'content-type': 'application/json' },
                });
            }
            if (url.includes('groq.com')) {
                groqBodies.push(body);
                return completion(JSON.stringify({
                    insights: ['Recovered on Groq'],
                    anomalies: [],
                    summary: 'Backup succeeded cleanly.',
                    picks: [],
                }));
            }
            throw new Error(`Unexpected fetch URL: ${url}`);
        });

        const context = new SwarmContext();
        const coherePrimary = new Agent(
            'Manager Node',
            'command-a-03-2025',
            'cohere',
            'cohere-test-key',
            undefined,
            [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-test-key' }],
        );
        coherePrimary.id = 'manager';

        const result: any = await coherePrimary.run('Synthesize picks', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        expect(result.summary).toBe('Backup succeeded cleanly.');
        // Cohere only received the tiny preflight call, never the seat prompt.
        expect(cohereBodies).toHaveLength(1);
        expect(cohereBodies[0].messages).toEqual([
            { role: 'user', content: 'Reply with the single word ok.' },
        ]);
        expect(JSON.stringify(cohereBodies)).not.toContain('Synthesize picks');
        // Groq received its preflight plus the real seat call.
        expect(groqBodies.length).toBe(2);
        expect(groqBodies[0].messages[0].content).toBe('Reply with the single word ok.');
        expect(groqBodies[1].messages[0].content).toBe('Synthesize picks');

        expect(globalProviderLimiter.getSkipReason('cohere', 'command-a-03-2025')).toContain(BILLING_FAILURE_REASON);
        expect(globalProviderLimiter.getBillingEligibility('cohere')).toBe('ineligible');
        expect(globalProviderLimiter.isAvailable('cohere', 'command-other-model')).toBe(false);

        // Second seat in the same run must skip Cohere with zero additional Cohere calls.
        const cohereCallsBefore = cohereBodies.length;
        const groqCallsBefore = groqBodies.length;
        const secondSeat = new Agent(
            'Verification Critic',
            'command-a-03-2025',
            'cohere',
            'cohere-test-key',
            undefined,
            [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-test-key' }],
        );
        secondSeat.id = 'verifier';
        await secondSeat.run('Verify output', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });
        expect(cohereBodies).toHaveLength(cohereCallsBefore);
        // Groq eligibility was cached from the first preflight; only the seat call is new.
        expect(groqBodies.length).toBe(groqCallsBefore + 1);
        expect(fetchSpy).toHaveBeenCalledTimes(4);

        const diag = buildCompactRunDiagnostics({ events: context.events, totalMs: 50 });
        const billingSkip = diag.failovers.find((f) => f.reason === BILLING_FAILURE_REASON);
        expect(billingSkip).toBeDefined();
        expect(billingSkip?.from.startsWith('cohere/')).toBe(true);
        expect(billingSkip?.durationMs).toBe(0);
    });
});
