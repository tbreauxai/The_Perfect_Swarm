import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

    it('logs elapsed ms, error type, completion tokens, and reasoning tokens on a seat attempt', async () => {
        const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            ProviderRegistry.register({
                providerName: 'nvidia',
                async call(opts: any) {
                    opts.onTokenUsage?.({ promptTokens: 100, completionTokens: 1500, reasoningTokens: 1200, totalTokens: 1600 });
                    return jsonOk();
                },
            } as any);
            const context = new SwarmContext();
            const agent = new Agent('Market Proposer', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia', 'nvidia-test', undefined, [], lbStub, 'a2');
            agent.preserveFallbackOrder = true;
            await agent.run('Propose market picks', context, { responseMimeType: 'application/json', bypassCache: true, noRetry: true });
            const attempts = context.events.filter((e) => e.action === 'Seat Attempt');
            expect(attempts[0]?.output).toMatchObject({
                outcome: 'success',
                elapsedMs: expect.any(Number),
                completionTokens: 1500,
                reasoningTokens: 1200,
            });
            const line = infoSpy.mock.calls.map((call) => call.join(' ')).find((text) => text.includes('Attempt 1/1 served'));
            expect(line).toBeDefined();
            expect(line).toContain('elapsedMs=');
            expect(line).toContain('errorType=none');
            expect(line).toContain('completionTokens=1500');
            expect(line).toContain('reasoningTokens=1200');
        } finally {
            infoSpy.mockRestore();
            warnSpy.mockRestore();
        }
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

    it('records adapter-internal timeout diagnostics when a hanging fetch is retried and succeeds', async () => {
        const model = 'nvidia/llama-3.3-nemotron-super-49b-v1.5';
        const tracker = new RunSeatCallTracker();
        const longAnswer = JSON.stringify({
            pass: true,
            criticApproved: true,
            verdict: 'approve',
            summary: 'x'.repeat(400)
        });
        let game2Fetches = 0;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(((_url: any, init?: any) => {
            const bodyText = typeof init?.body === 'string' ? init.body : '';
            const isGame2 = bodyText.includes('Audit game 2');
            if (isGame2) game2Fetches += 1;
            if (isGame2 && game2Fetches === 1) {
                return new Promise((_resolve, reject) => {
                    const signal: AbortSignal | undefined = init?.signal;
                    const fail = () => {
                        const err: any = new Error('The operation was aborted due to timeout');
                        err.name = 'TimeoutError';
                        reject(err);
                    };
                    if (signal?.aborted) {
                        fail();
                        return;
                    }
                    signal?.addEventListener('abort', fail, { once: true });
                });
            }
            return Promise.resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                    choices: [{ message: { content: bodyText.includes('Audit game 1') ? longAnswer : jsonOk() } }],
                    usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 }
                })
            } as any);
        }) as any);

        try {
            const firstContext = new SwarmContext();
            const firstAgent = new Agent('Risk Critic', model, 'nvidia', 'nvidia-test', undefined, [], lbStub, 'critic');
            firstAgent.preserveFallbackOrder = true;
            await firstAgent.run('Audit game 1', firstContext, {
                responseMimeType: 'application/json',
                bypassCache: true,
                noRetry: true,
                seatCallTracker: tracker,
                attemptGameId: 'game-1'
            });

            const otherCallTicket = tracker.beginSeatCall({ seat: 'a1', provider: 'gemini', model: 'gemini-3.5-flash-lite' });
            const secondContext = new SwarmContext();
            const secondAgent = new Agent('Risk Critic', model, 'nvidia', 'nvidia-test', undefined, [], lbStub, 'critic');
            secondAgent.preserveFallbackOrder = true;
            const result: any = await secondAgent.run('Audit game 2', secondContext, {
                responseMimeType: 'application/json',
                bypassCache: true,
                timeoutMs: 25,
                seatCallTracker: tracker,
                attemptGameId: 'game-2'
            });
            tracker.endSeatCall(otherCallTicket);

            expect(result.criticApproved).toBe(true);
            expect(game2Fetches).toBe(2);

            const attempts = secondContext.events.filter((e) => e.action === 'Seat Attempt');
            expect(attempts).toHaveLength(2);
            const timeoutEvent = attempts.find((e) => e.output?.outcome === 'error');
            expect(timeoutEvent?.output).toMatchObject({
                provider: 'nvidia',
                model,
                attempt: 1,
                outcome: 'error',
                errorType: 'timeout',
                failover: false,
                httpStatus: null,
                errorMessage: expect.stringContaining('aborted'),
                earlierProviderOrModelAnswered: true,
                earlierProviderOrModelAnswer: {
                    provider: 'nvidia',
                    model,
                    gameId: 'game-1',
                    elapsedMs: expect.any(Number)
                },
                inFlightSeatCalls: 2,
                inFlightProviderCalls: 1
            });
            expect(timeoutEvent?.output?.elapsedMs).toBeGreaterThanOrEqual(15);
            expect(timeoutEvent?.output?.promptChars).toBe('Audit game 2'.length);
            expect(timeoutEvent?.output?.estimatedPromptTokens).toBe(Math.ceil('Audit game 2'.length / 4));
            expect(timeoutEvent?.output?.earlierProviderOrModelAnswer?.answerSnippet).toContain('pass');
            expect(timeoutEvent?.output?.earlierProviderOrModelAnswer?.answerSnippet?.length).toBeLessThanOrEqual(160);
            expect(timeoutEvent?.output?.earlierProviderOrModelAnswer?.answerSnippet?.endsWith('...')).toBe(true);
            expect(attempts.some((e) => e.output?.outcome === 'success')).toBe(true);

            const diagnostics = buildCompactRunDiagnostics({ events: secondContext.events, totalMs: 50 });
            expect(diagnostics.seatAttempts).toHaveLength(2);
            expect(diagnostics.seatAttempts[0]).toMatchObject({
                provider: 'nvidia',
                model,
                outcome: 'error',
                errorType: 'timeout',
                httpStatus: null,
                promptChars: 'Audit game 2'.length,
                estimatedPromptTokens: Math.ceil('Audit game 2'.length / 4),
                inFlightSeatCalls: 2,
                inFlightProviderCalls: 1,
                earlierProviderOrModelAnswer: {
                    provider: 'nvidia',
                    model,
                    gameId: 'game-1',
                    answerSnippet: expect.stringContaining('pass')
                }
            });
            expect(diagnostics.timeoutSummary).toContain('nvidia');
            expect(diagnostics.timeoutSummary).toContain(model);
            expect(diagnostics.timeoutSummary).toContain('waitedMs=');
            expect(diagnostics.timeoutSummary).toContain('timeouts=1');
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('records status, body excerpt and token counts from a timed-out adapter attempt error', async () => {
        const seen: any[] = [];
        let calls = 0;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async () => {
            calls += 1;
            if (calls === 1) {
                const err: any = new Error('Request timed out after 150000ms');
                err.name = 'TimeoutError';
                err.status = 504;
                err.responseBody = '{"error":"upstream timeout detail"}';
                err.tokenUsage = { promptTokens: 120, completionTokens: 0, totalTokens: 120 };
                throw err;
            }
            return {
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({ choices: [{ message: { content: '{"ok":true}' } }] })
            } as any;
        }) as any);

        try {
            const { executeOpenAiCompatibleChat } = await import('./providers/baseOpenAi.ts');
            const result = await executeOpenAiCompatibleChat(
                { modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b', prompt: 'test', apiKey: 'test-key', timeoutMs: 1000, onTimeoutAttempt: (attempt) => seen.push(attempt) },
                {
                    providerName: 'nvidia',
                    providerLabel: 'NVIDIA',
                    endpoint: 'https://example.invalid/v1/chat/completions',
                    apiKey: 'test-key',
                    modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                    messages: [{ role: 'user', content: 'test' }],
                    maxTokens: 16,
                    isJson: false,
                    timeoutMs: 1000,
                    retryOnTimeout: true
                }
            );
            expect(result).toContain('ok');
            expect(calls).toBe(2);
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({
                provider: 'nvidia',
                model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
                elapsedMs: expect.any(Number),
                errorType: 'timeout',
                httpStatus: 504,
                errorMessage: expect.stringContaining('timed out'),
                errorBody: expect.stringContaining('upstream timeout detail'),
                promptChars: 'test'.length,
                estimatedPromptTokens: Math.ceil('test'.length / 4),
                promptTokens: 120,
                completionTokens: 0,
                totalTokens: 120
            });
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('caps a transport failure path at two HTTP attempts with no nested Agent retry', async () => {
        const model = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
        let fetchCalls = 0;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((async (_url: any, init?: any) => {
            const bodyText = typeof init?.body === 'string' ? init.body : '';
            if (!bodyText.includes('Audit this slate')) {
                return {
                    ok: true,
                    status: 200,
                    headers: new Headers(),
                    json: async () => ({
                        choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
                    })
                } as any;
            }
            fetchCalls += 1;
            const err: any = new Error('Request timed out after 60000ms');
            err.name = 'TimeoutError';
            throw err;
        }) as any);
        try {
            const context = new SwarmContext();
            const agent = new Agent('Risk Critic', model, 'nvidia', 'nvidia-test', undefined, [], lbStub, 'critic');
            agent.preserveFallbackOrder = true;
            await expect(agent.run('Audit this slate', context, {
                responseMimeType: 'application/json',
                bypassCache: true
            })).rejects.toThrow(/TIMEOUT|timed out/i);
            expect(fetchCalls).toBe(2);
            const attempts = context.events.filter((e) => e.action === 'Seat Attempt');
            expect(attempts).toHaveLength(2);
            expect(attempts.every((e) => e.output?.outcome === 'error' && e.output?.errorType === 'timeout')).toBe(true);
            expect(context.events.filter((e) => e.action === 'Provider Failover Triggered' && (e as any).output?.toProvider)).toHaveLength(0);
        } finally {
            fetchSpy.mockRestore();
        }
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
