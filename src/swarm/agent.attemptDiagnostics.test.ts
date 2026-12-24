import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { buildCompactRunDiagnostics, buildSeatModelSummary } from './engine/runDiagnostics.ts';

const lbStub: any = {
    calculateScore: () => 0,
    executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = () =>
    JSON.stringify({ pass: true, criticApproved: true, verdict: 'approve', summary: 'ok' });

describe('seat attempt diagnostics', () => {
    beforeEach(() => {
        ProviderRegistry.register(new NvidiaAdapter());
        ProviderRegistry.register(new GeminiAdapter());
        ProviderRegistry.register(new GroqAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
    });

    afterEach(() => {
        ProviderRegistry.register(new NvidiaAdapter());
        ProviderRegistry.register(new GeminiAdapter());
        ProviderRegistry.register(new GroqAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
    });

    it('logs each attempt with provider, model, elapsed ms, error type and provider token counts', async () => {
        ProviderRegistry.register({
            providerName: 'groq',
            async call() {
                throw Object.assign(new Error('Groq request timed out [TIMEOUT]'), { status: 408 });
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call(opts: any) {
                opts.onTokenUsage?.({ promptTokens: 80, completionTokens: 20, totalTokens: 100 });
                return jsonOk();
            },
        } as any);

        const context = new SwarmContext();
        const agent = new Agent(
            'Risk Critic',
            'openai/gpt-oss-120b',
            'groq',
            'groq-test',
            undefined,
            [{ provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' }],
            lbStub,
            'critic'
        );
        agent.preserveFallbackOrder = true;
        const result: any = await agent.run('Audit this slate', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        expect(result.criticApproved).toBe(true);
        const attempts = context.events.filter((e) => e.action === 'Seat Attempt');
        expect(attempts).toHaveLength(2);
        expect(attempts[0]?.output).toMatchObject({
            provider: 'groq',
            model: 'openai/gpt-oss-120b',
            outcome: 'error',
            errorType: 'timeout',
            failover: false,
        });
        expect(attempts[0]?.output?.elapsedMs).toBeGreaterThanOrEqual(0);
        expect(attempts[1]?.output).toMatchObject({
            provider: 'cloudflare',
            model: 'cf-model',
            outcome: 'success',
            failover: true,
            promptTokens: 80,
            completionTokens: 20,
            totalTokens: 100,
        });

        const diagnostics = buildCompactRunDiagnostics({ events: context.events, totalMs: 25 });
        expect(diagnostics.seatAttempts).toHaveLength(2);
        expect(diagnostics.seatAttempts[0]).toMatchObject({
            seat: 'critic',
            provider: 'groq',
            model: 'openai/gpt-oss-120b',
            outcome: 'error',
            errorType: 'timeout',
            failover: false,
        });
        expect(diagnostics.seatAttempts[1]).toMatchObject({
            seat: 'critic',
            provider: 'cloudflare',
            model: 'cf-model',
            outcome: 'success',
            failover: true,
            promptTokens: 80,
            completionTokens: 20,
            totalTokens: 100,
        });
        expect(diagnostics.fallbackSummary.critic).toMatchObject({
            attempts: 2,
            failovers: 1,
            reasons: { timeout: 1 },
        });
        const summary = buildSeatModelSummary(diagnostics);
        expect(summary.fallback_summary.critic).toMatchObject({
            attempts: 2,
            failovers: 1,
            reasons: { timeout: 1 },
        });
    });

    it('classifies empty completion and 429 attempts, and counts fallbacks per run', async () => {
        ProviderRegistry.register({
            providerName: 'groq',
            async call() {
                throw new Error('[EMPTY_COMPLETION] groq/model returned blank output');
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call() {
                throw Object.assign(new Error('[RATE_LIMIT_429] Cloudflare rate limit'), { status: 429 });
            },
        } as any);
        ProviderRegistry.register({
            providerName: 'gemini',
            async call() {
                return jsonOk();
            },
        } as any);

        const context = new SwarmContext();
        const agent = new Agent(
            'Risk Critic',
            'openai/gpt-oss-120b',
            'groq',
            'groq-test',
            undefined,
            [
                { provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' },
                { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'gem-test' },
            ],
            lbStub,
            'critic'
        );
        agent.preserveFallbackOrder = true;
        await agent.run('Audit this slate', context, {
            responseMimeType: 'application/json',
            bypassCache: true,
        });

        const attempts = context.events.filter((e) => e.action === 'Seat Attempt');
        expect(attempts.map((e) => e.output?.errorType)).toEqual(['empty_completion', '429', undefined]);
        expect(attempts.map((e) => e.output?.failover)).toEqual([false, true, true]);
        expect(attempts.map((e) => e.output?.outcome)).toEqual(['error', 'error', 'success']);

        const diagnostics = buildCompactRunDiagnostics({ events: context.events, totalMs: 30 });
        expect(diagnostics.fallbackSummary.critic).toMatchObject({
            attempts: 3,
            failovers: 2,
        });
        expect(diagnostics.fallbackSummary.critic?.reasons).toMatchObject({
            empty_completion: 1,
            '429': 1,
        });
    });
});
