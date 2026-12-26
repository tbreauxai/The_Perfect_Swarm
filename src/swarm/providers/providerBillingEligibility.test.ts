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
import {
    preflightProviderBillingEligibility,
    startProviderBillingPreflightEligibility,
    waitForProviderBillingPreflightEligibility,
} from './billingEligibility.ts';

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
            // The seat call finishes without advancing timers: it does not wait on the probe.
            const result: any = await agent.run('Synthesize picks', context, {
                responseMimeType: 'application/json',
                bypassCache: true,
            });

            expect(result.summary).toBe('Timed-out preflight did not block the run.');
            expect(preflightCalls).toBe(1);
            expect(seatCalls).toBe(1);

            await vi.advanceTimersByTimeAsync(6500);
            const probe = await waitForProviderBillingPreflightEligibility(context, 'nvidia');
            expect(probe?.decision).toBe('preflight_unavailable');
            expect(probe?.unavailable).toBe(true);
            expect(globalProviderLimiter.getSkipReason('nvidia')).toBeNull();
            expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('pending');
            const preflightEvent = context.events.find((e: any) => e.action === 'Provider Billing Preflight');
            expect(preflightEvent?.output).toMatchObject({
                provider: 'nvidia',
                decision: 'preflight_pending',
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

    it('a provider returning 402/code 2314 on preflight is blocked for the rest of the run', async () => {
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
        // The probe call is first; the seat call may proceed concurrently (non-blocking)
        // and hits the 402 error path, or is skipped if the probe settled first.
        expect(cohereBodies.length).toBeGreaterThanOrEqual(1);
        expect(cohereBodies.length).toBeLessThanOrEqual(2);
        expect(cohereBodies[0].messages).toEqual([
            { role: 'user', content: 'Reply with the single word ok.' },
        ]);

        const probe = await waitForProviderBillingPreflightEligibility(context, 'cohere');
        expect(probe?.decision).toBe('billing_failure');
        expect(probe?.billingFailure).toBe(true);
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
        expect(fetchSpy).toHaveBeenCalledTimes(cohereBodies.length + groqBodies.length);

        const diag = buildCompactRunDiagnostics({ events: context.events, totalMs: 50 });
        const billingSkip = diag.failovers.find((f) => f.reason === BILLING_FAILURE_REASON);
        expect(billingSkip).toBeDefined();
        expect(billingSkip?.from.startsWith('cohere/')).toBe(true);
        expect(billingSkip?.durationMs).toBe(0);
    });

    it('a seat does not wait on a slow or hung probe and proceeds with its real call', async () => {
        const probeControl: { resolve?: (result: { ok: boolean; status: number }) => void } = {};
        let preflightCalls = 0;
        let seatCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            preflightBilling() {
                preflightCalls += 1;
                return new Promise((resolve) => {
                    probeControl.resolve = resolve;
                });
            },
            async call() {
                seatCalls += 1;
                return JSON.stringify({
                    insights: ['Seat ran without waiting.'],
                    anomalies: [],
                    summary: 'Seat ran without waiting on the probe.',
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
        let timerId: any;
        const result: any = await Promise.race([
            agent.run('Synthesize picks', context, { responseMimeType: 'application/json', bypassCache: true }),
            new Promise((_, reject) => {
                timerId = setTimeout(() => reject(new Error('seat waited on probe')), 1000);
            }),
        ]);
        clearTimeout(timerId);

        expect(result.summary).toBe('Seat ran without waiting on the probe.');
        expect(seatCalls).toBe(1);
        expect(preflightCalls).toBe(1);
        expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('pending');

        probeControl.resolve?.({ ok: true, status: 200 });
        const probe = await waitForProviderBillingPreflightEligibility(context, 'nvidia');
        expect(probe?.decision).toBe('eligible');
        expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('eligible');
    });

    it('a 402 probe blocks the provider for the rest of the run', async () => {
        let preflightCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() {
                preflightCalls += 1;
                return {
                    ok: false,
                    status: 402,
                    message: BILLING_2314_BODY,
                };
            },
            async call() {
                return '{}';
            },
        });
        const context = new SwarmContext();
        const input = {
            provider: 'nvidia',
            model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
            apiKey: 'nvidia-key',
            runScope: context,
        };
        const first = startProviderBillingPreflightEligibility(input);
        expect(first.ok).toBe(true);
        expect(first.decision).toBe('preflight_pending');

        const settled = await waitForProviderBillingPreflightEligibility(context, 'nvidia');
        expect(settled?.decision).toBe('billing_failure');
        expect(settled?.billingFailure).toBe(true);
        expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('ineligible');

        const second = startProviderBillingPreflightEligibility(input);
        expect(second.ok).toBe(false);
        expect(second.billingFailure).toBe(true);
        expect(second.decision).toBe('billing_failure');
        expect(preflightCalls).toBe(1);
    });

    it('a timed-out probe lets the call proceed and never blocks', async () => {
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() {
                return await new Promise(() => {});
            },
            async call() {
                return '{}';
            },
        });
        const context = new SwarmContext();
        const pending = startProviderBillingPreflightEligibility({
            provider: 'nvidia',
            model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
            apiKey: 'nvidia-key',
            runScope: context,
            timeoutMs: 10,
        });
        expect(pending.ok).toBe(true);
        expect(pending.decision).toBe('preflight_pending');

        const settled = await waitForProviderBillingPreflightEligibility(context, 'nvidia');
        expect(settled?.decision).toBe('preflight_unavailable');
        expect(settled?.unavailable).toBe(true);
        expect(globalProviderLimiter.getSkipReason('nvidia')).toBeNull();
        expect(globalProviderLimiter.getBillingEligibility('nvidia')).toBe('pending');
    });

    it('background probe runs at most once per provider per run', async () => {
        const probeControl: { release?: () => void } = {};
        let preflightCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            preflightBilling() {
                preflightCalls += 1;
                return new Promise((resolve) => {
                    probeControl.release = () => resolve({ ok: true, status: 200 });
                });
            },
            async call() {
                return '{}';
            },
        });
        const context = new SwarmContext();
        const input = {
            provider: 'nvidia',
            model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
            apiKey: 'nvidia-key',
            runScope: context,
        };
        expect(startProviderBillingPreflightEligibility(input).decision).toBe('preflight_pending');
        expect(startProviderBillingPreflightEligibility(input).decision).toBe('preflight_pending');
        expect(startProviderBillingPreflightEligibility(input).decision).toBe('preflight_pending');
        expect(preflightCalls).toBe(1);

        probeControl.release?.();
        await waitForProviderBillingPreflightEligibility(context, 'nvidia');
        expect(preflightCalls).toBe(1);

        const cached = startProviderBillingPreflightEligibility(input);
        expect(cached.decision).toBe('eligible');
        expect(cached.cached).toBe(true);
        expect(preflightCalls).toBe(1);
    });

    it('cached preflight_unavailable for Gemini skips Gemini and goes straight to the fallback', async () => {
        let geminiPreflights = 0;
        let geminiCalls = 0;
        let nvidiaCalls = 0;
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() {
                geminiPreflights += 1;
                return { ok: false, status: 400, message: 'Gemini API Error (400): preflight unavailable' };
            },
            async call() {
                geminiCalls += 1;
                return JSON.stringify({ insights: ['Gemini should not run'], anomalies: [], summary: 'Gemini served.', picks: [] });
            },
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            },
        });

        const context = new SwarmContext();
        (context as any).id = 'wf-gemini-preflight-skip';
        const probe = await preflightProviderBillingEligibility({
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            apiKey: 'gemini-key',
            runScope: context,
        });
        expect(probe.decision).toBe('preflight_unavailable');

        const warningLines: string[] = [];
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...args: any[]) => {
            warningLines.push(args.map(String).join(' '));
        });
        const agent = new Agent(
            'Quant Proposer',
            'gemini-3.8-flash',
            'gemini',
            'gemini-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }],
        );
        agent.id = 'a1';
        const result: any = await agent.run('Propose picks', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        expect(result.summary).toBe('NVIDIA fallback served.');
        expect(geminiCalls).toBe(0);
        expect(nvidiaCalls).toBe(1);
        expect(geminiPreflights).toBe(1);
        expect(globalProviderLimiter.getSkipReason('gemini')).toContain('preflight_unavailable');
        const skipLine = warningLines.find((line) => line.includes('runId=wf-gemini-preflight-skip'));
        expect(skipLine).toContain('Skipped gemini');
        expect(skipLine).toContain('preflight_unavailable');
        warnSpy.mockRestore();
    });

    it('parks Gemini for the rest of the run on 429 and continues on NVIDIA fallback', async () => {
        let geminiCalls = 0;
        let nvidiaCalls = 0;
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() {
                return { ok: true, status: 200 };
            },
            async call() {
                geminiCalls += 1;
                const err: any = new Error('[RATE_LIMIT_429] Gemini quota/rate limit exceeded: RESOURCE_EXHAUSTED: quota exceeded');
                err.status = 429;
                err.retryAfterMs = 1000;
                throw err;
            },
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            },
        });

        const context = new SwarmContext();
        const agent = new Agent(
            'Quant Proposer',
            'gemini-3.8-flash',
            'gemini',
            'gemini-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }],
        );
        agent.id = 'a1';
        const result: any = await agent.run('Propose picks', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        expect(result.summary).toBe('NVIDIA fallback served.');
        expect(geminiCalls).toBe(1);
        expect(nvidiaCalls).toBe(1);
        expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.8-flash')).toContain('rate_limited');
        expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.5-flash-lite')).toContain('rate_limited');

        const secondAgent = new Agent(
            'Market Proposer',
            'gemini-3.8-flash',
            'gemini',
            'gemini-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }],
        );
        secondAgent.id = 'a2';
        const second: any = await secondAgent.run('Propose picks again', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        expect(second.summary).toBe('NVIDIA fallback served.');
        expect(geminiCalls).toBe(1);
        expect(nvidiaCalls).toBe(2);
    });

    it('logs a Cloudflare preflight_unavailable as non-blocking without parking Cloudflare', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async preflightBilling() {
                return { ok: false, status: 503, message: 'Cloudflare upstream unavailable' };
            },
            async call() {
                return '{}';
            },
        });
        const context = new SwarmContext();
        const result = await preflightProviderBillingEligibility({
            provider: 'cloudflare',
            model: '@cf/openai/gpt-oss-120b',
            apiKey: 'cf-key',
            runScope: context,
        });
        expect(result.decision).toBe('preflight_unavailable');
        expect(result.ok).toBe(true);
        expect(globalProviderLimiter.getSkipReason('cloudflare')).toBeNull();
        const line = infoSpy.mock.calls
            .map((args) => args.join(' '))
            .find((entry) => entry.includes('provider=cloudflare'));
        expect(line).toContain('decision=preflight_unavailable');
        expect(line).toContain('blocking=false');
        infoSpy.mockRestore();
    });

    it('parks Gemini on a stalled preflight and aborts the in-flight seat into the fallback immediately', async () => {
        let geminiCalls = 0;
        let geminiAborted = false;
        let nvidiaCalls = 0;
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() {
                await new Promise((resolve) => setTimeout(resolve, 20));
                return { ok: false, status: 400, message: 'Gemini billing preflight returned HTTP 400' };
            },
            async call(opts: any) {
                geminiCalls += 1;
                return await new Promise((_, reject) => {
                    const abort = () => {
                        geminiAborted = true;
                        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                    };
                    if (opts.signal?.aborted) abort();
                    else opts.signal?.addEventListener('abort', abort, { once: true });
                });
            },
        });
        ProviderRegistry.register({
            providerName: 'nvidia',
            async preflightBilling() {
                return { ok: true, status: 200 };
            },
            async call() {
                nvidiaCalls += 1;
                return JSON.stringify({ insights: ['Recovered on NVIDIA'], anomalies: [], summary: 'NVIDIA fallback served.', picks: [] });
            },
        });

        const context = new SwarmContext();
        (context as any).id = 'wf-gemini-preflight-abort';
        const agent = new Agent(
            'Quant Proposer',
            'gemini-3.8-flash',
            'gemini',
            'gemini-key',
            undefined,
            [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvidia-key' }],
        );
        agent.id = 'a1';
        const startedAt = Date.now();
        const result: any = await agent.run('Propose picks', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
            timeoutMs: 120_000,
        });
        const elapsedMs = Date.now() - startedAt;

        expect(result.summary).toBe('NVIDIA fallback served.');
        expect(elapsedMs).toBeLessThan(1_000);
        expect(geminiCalls).toBe(1);
        expect(geminiAborted).toBe(true);
        expect(nvidiaCalls).toBe(1);
        expect(globalProviderLimiter.getSkipReason('gemini')).toContain('preflight_unavailable');
        const preflightLine = infoSpy.mock.calls
            .map((args) => args.join(' '))
            .find((line) => line.includes('provider=gemini') && line.includes('decision=preflight_unavailable'));
        expect(preflightLine).toBeDefined();
        expect(preflightLine).toContain('blocking=true');
        infoSpy.mockRestore();
        warnSpy.mockRestore();
    });

    it('parks Gemini on a 429 preflight quota response and logs blocking=true', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        ProviderRegistry.register({
            providerName: 'gemini',
            async preflightBilling() {
                const err: any = new Error('[RATE_LIMIT_429] Gemini quota/rate limit exceeded: RESOURCE_EXHAUSTED: quota exceeded');
                err.status = 429;
                throw err;
            },
            async call() {
                return '{}';
            },
        });
        const scope = {};
        const gate = await preflightProviderBillingEligibility({
            provider: 'gemini',
            model: 'gemini-3.8-flash',
            apiKey: 'gemini-key',
            runScope: scope,
        });
        expect(gate.decision).toBe('preflight_unavailable');
        expect(gate.blocking).toBe(true);
        expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.8-flash')).toContain('rate_limited');
        const line = infoSpy.mock.calls
            .map((args) => args.join(' '))
            .find((entry) => entry.includes('provider=gemini'));
        expect(line).toContain('decision=preflight_unavailable');
        expect(line).toContain('blocking=true');
        infoSpy.mockRestore();
    });
});
