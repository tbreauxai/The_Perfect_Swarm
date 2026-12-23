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
