import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { buildCompactRunDiagnostics, buildSeatModelSummary } from './engine/runDiagnostics.ts';
import { RunSeatCallTracker } from './engine/seatCallTracker.ts';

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

    it('writes complete timeout diagnosis fields and a per-run timeout summary line', async () => {
        const model = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
        let callCount = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call(opts: any) {
                callCount += 1;
                if (callCount === 1) {
                    await new Promise((resolve) => setTimeout(resolve, 15));
                    opts.onTokenUsage?.({ promptTokens: 20, completionTokens: 10, totalTokens: 30 });
                    return jsonOk();
                }
                opts.onTokenUsage?.({ promptTokens: 12, completionTokens: 0, totalTokens: 12 });
                await new Promise((resolve) => setTimeout(resolve, 5));
                throw Object.assign(new Error('NVIDIA timed out after 150000ms [TIMEOUT]'), {
                    status: 504,
                    responseBody: '{"error":"upstream timeout detail"}',
                });
            },
        } as any);

        const tracker = new RunSeatCallTracker();
        const firstContext = new SwarmContext();
        const firstAgent = new Agent('Risk Critic', model, 'nvidia', 'nvidia-test', undefined, [], lbStub, 'critic');
        firstAgent.preserveFallbackOrder = true;
        await firstAgent.run('Audit game 1', firstContext, {
            responseMimeType: 'application/json',
            bypassCache: true,
            noRetry: true,
            seatCallTracker: tracker,
            attemptGameId: 'game-1',
        });

        const otherCallTicket = tracker.beginSeatCall({ seat: 'a1', provider: 'gemini', model: 'gemini-3.5-flash-lite' });
        const secondContext = new SwarmContext();
        const secondAgent = new Agent('Risk Critic', model, 'nvidia', 'nvidia-test', undefined, [], lbStub, 'critic');
        secondAgent.preserveFallbackOrder = true;
        await expect(secondAgent.run('Audit game 2', secondContext, {
            responseMimeType: 'application/json',
            bypassCache: true,
            noRetry: true,
            seatCallTracker: tracker,
            attemptGameId: 'game-2',
        })).rejects.toThrow(/timed out|timeout/i);
        tracker.endSeatCall(otherCallTicket);

        const attempts = secondContext.events.filter((e) => e.action === 'Seat Attempt');
        expect(attempts).toHaveLength(1);
        expect(attempts[0]?.output).toMatchObject({
            provider: 'nvidia',
            model,
            outcome: 'error',
            errorType: 'timeout',
            httpStatus: 504,
            errorMessage: expect.stringContaining('timed out'),
            errorBody: expect.stringContaining('upstream timeout detail'),
            promptTokens: 12,
            completionTokens: 0,
            totalTokens: 12,
            earlierProviderOrModelAnswered: true,
            earlierProviderOrModelAnswer: {
                provider: 'nvidia',
                model,
                gameId: 'game-1',
                elapsedMs: expect.any(Number),
            },
            inFlightSeatCalls: 2,
        });
        expect(attempts[0]?.output?.elapsedMs).toBeGreaterThanOrEqual(5);
        expect(attempts[0]?.output?.earlierProviderOrModelAnswer?.elapsedMs).toBeGreaterThanOrEqual(10);

        const diagnostics = buildCompactRunDiagnostics({ events: secondContext.events, totalMs: 50 });
        expect(diagnostics.seatAttempts).toHaveLength(1);
        expect(diagnostics.seatAttempts[0]).toMatchObject({
            provider: 'nvidia',
            model,
            outcome: 'error',
            errorType: 'timeout',
            httpStatus: 504,
            errorMessage: expect.stringContaining('timed out'),
            errorBody: expect.stringContaining('upstream timeout detail'),
            promptTokens: 12,
            completionTokens: 0,
            totalTokens: 12,
            earlierProviderOrModelAnswered: true,
            earlierProviderOrModelAnswer: {
                provider: 'nvidia',
                model,
                gameId: 'game-1',
                elapsedMs: expect.any(Number),
            },
            inFlightSeatCalls: 2,
        });
        expect(diagnostics.timeoutSummary).toContain('nvidia');
        expect(diagnostics.timeoutSummary).toContain('nemotron-3.5-super-vl-120b-a12b');
        expect(diagnostics.timeoutSummary).toContain('waitedMs=');
        expect(diagnostics.timeoutSummary).toContain('timeouts=1');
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
