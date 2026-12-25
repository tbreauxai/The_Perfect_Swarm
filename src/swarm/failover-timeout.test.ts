import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GeminiEmbeddingProvider } from './memory.ts';
import { SwarmClient } from './client.ts';
import { createTokenChunks } from './profiler.ts';
import { ModelRouter } from './router.ts';
import { ManagerResponseSchema } from './schemas.ts';

describe('Phase 1: Failover, Timeout Guards, and Stream Error Handling', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('immediately cascades to fallback provider on 429 without waiting through 4 retries', async () => {
        let primaryCallCount = 0;
        let backupCallCount = 0;

        ProviderRegistry.register({
            providerName: 'test-primary-429' as any,
            async call() {
                primaryCallCount++;
                throw new Error('[RATE_LIMIT_429] Provider rate limit exceeded (429)');
            }
        });

        ProviderRegistry.register({
            providerName: 'test-backup-success' as any,
            async call() {
                backupCallCount++;
                return JSON.stringify({ success: true, source: 'backup' });
            }
        });

        const agent = new Agent(
            'Test Agent',
            'primary-model',
            'test-primary-429' as any,
            'key-1',
            undefined,
            [{ provider: 'test-backup-success' as any, apiKey: 'key-2', modelName: 'backup-model' }]
        );

        const context = new SwarmContext();
        const startTime = Date.now();
        const result = await agent.run('Task prompt', context, { responseMimeType: 'application/json' });
        const duration = Date.now() - startTime;

        expect(result.source).toBe('backup');
        // Must fail over on attempt 1, NOT retrying 4 times with exponential backoff (which would take >14s)
        expect(primaryCallCount).toBe(1);
        expect(backupCallCount).toBe(1);
        expect(duration).toBeLessThan(3000);
    });

    it('immediately cascades to fallback provider on 404, 402, and 400 without retrying', async () => {
        let primaryCallCount = 0;
        let backupCallCount = 0;

        ProviderRegistry.register({
            providerName: 'test-primary-fatal' as any,
            async call() {
                primaryCallCount++;
                throw new Error('model_decommissioned 400 Bad Request');
            }
        });

        ProviderRegistry.register({
            providerName: 'test-backup-fatal-success' as any,
            async call() {
                backupCallCount++;
                return JSON.stringify({ success: true, source: 'backup-fatal' });
            }
        });

        const agent = new Agent(
            'Test Fatal Agent',
            'primary-model-dead',
            'test-primary-fatal' as any,
            'key-1',
            undefined,
            [{ provider: 'test-backup-fatal-success' as any, apiKey: 'key-2', modelName: 'backup-model' }]
        );

        const context = new SwarmContext();
        const startTime = Date.now();
        const result = await agent.run('Task prompt', context, { responseMimeType: 'application/json' });
        const duration = Date.now() - startTime;

        expect(result.source).toBe('backup-fatal');
        expect(primaryCallCount).toBe(1);
        expect(backupCallCount).toBe(1);
        expect(duration).toBeLessThan(3000);
    });

    it('cascades to fallback provider immediately when encountering Google high traffic error', async () => {
        let primaryCallCount = 0;
        let backupCallCount = 0;

        ProviderRegistry.register({
            providerName: 'test-primary-traffic' as any,
            async call() {
                primaryCallCount++;
                throw new Error('[GoogleGenAI Error]: The model is experiencing high traffic. Please try again later.');
            }
        });

        ProviderRegistry.register({
            providerName: 'test-backup-traffic-success' as any,
            async call() {
                backupCallCount++;
                return JSON.stringify({ success: true, source: 'backup-after-traffic' });
            }
        });

        const agent = new Agent(
            'Test Traffic Agent',
            'gemini-3.1-pro',
            'test-primary-traffic' as any,
            'key-1',
            undefined,
            [{ provider: 'test-backup-traffic-success' as any, apiKey: 'key-2', modelName: 'backup-model' }]
        );

        const context = new SwarmContext();
        const result = await agent.run('Analyze', context, { responseMimeType: 'application/json' });

        expect(result.source).toBe('backup-after-traffic');
        expect(primaryCallCount).toBe(1);
        expect(backupCallCount).toBe(1);
    });

    it('rejects GeminiAdapter call with timeout error when generateContent hangs', async () => {
        const adapter = new GeminiAdapter();
        const hangingClient: any = {
            models: {
                generateContent: vi.fn().mockImplementation(() => new Promise(() => {
                    // Never resolves
                }))
            }
        };

        await expect(adapter.call({
            apiKey: 'test-key',
            modelName: 'gemini-2.5-flash',
            prompt: 'Test prompt',
            aiClient: hangingClient,
            timeoutMs: 100
        })).rejects.toThrow(/\[TIMEOUT\] Gemini request timed out after 100ms/);
    });

    it('times out GeminiEmbeddingProvider embed when embedContent hangs', async () => {
        const hangingClient: any = {
            models: {
                embedContent: vi.fn().mockImplementation(() => new Promise(() => {
                    // Never resolves
                }))
            }
        };

        const provider = new GeminiEmbeddingProvider(hangingClient, 'text-embedding-004', 100);
        await expect(provider.embed('Test text')).rejects.toThrow(/\[TIMEOUT\] Gemini embedding request timed out/);
    });

    it('surfaces swarm_error event in SwarmClient streamRemote instead of silently ignoring it', async () => {
        const sseErrorPayload = 'event: swarm_error\ndata: {"error":"Model overloaded"}\n\n';
        const stream = new ReadableStream({
            start(controller) {
                controller.enqueue(new TextEncoder().encode(sseErrorPayload));
                controller.close();
            }
        });

        const originalFetch = globalThis.fetch;
        globalThis.fetch = vi.fn().mockResolvedValue({
            ok: true,
            body: stream
        } as any);

        try {
            const client = new SwarmClient({ mode: 'remote', serverUrl: 'http://localhost:3000' });
            const events: any[] = [];

            for await (const chunk of client.stream({ task: 'Analyze' })) {
                events.push(chunk);
            }

            const errorChunk = events.find(e => e.type === 'error' || e.error);
            expect(errorChunk).toBeDefined();
            expect(errorChunk?.error || errorChunk?.finalAnalysis?.error).toContain('Model overloaded');
        } finally {
            globalThis.fetch = originalFetch;
        }
    });

    it('splits ultra-long single-line payloads without newlines so no chunk exceeds maxTokensPerChunk', () => {
        // A single-line string of 60,000 characters without newlines (~15,000 tokens)
        const longSingleLine = 'x'.repeat(60000);
        const maxTokensPerChunk = 2000;
        const result = createTokenChunks(longSingleLine, maxTokensPerChunk, 8);

        expect(result.chunks.length).toBeGreaterThan(1);
        for (const chunk of result.chunks) {
            const tokens = Math.ceil(chunk.length / 4);
            // Must not exceed maxTokensPerChunk
            expect(tokens).toBeLessThanOrEqual(maxTokensPerChunk + 10);
        }
    });

    it('overrides fast track mode and utilizes full swarm when forceFullSwarm is true', async () => {
        const normalDecision = ModelRouter.evaluateFastPath('ping server', '');
        expect(normalDecision.eligible).toBe(true);

        const overriddenDecision = ModelRouter.evaluateFastPath('ping server', '', false, true);
        expect(overriddenDecision.eligible).toBe(false);
        expect(overriddenDecision.reason).toContain('Full swarm execution explicitly requested');

        ProviderRegistry.register({
            providerName: 'mock-test-full-swarm' as any,
            async call(opts) {
                if (opts.systemInstruction?.includes('Orchestrator') || opts.prompt.includes('Analyst Reports')) {
                    return JSON.stringify({
                        ui_title: 'Full Swarm Verification Dashboard',
                        components: [
                            { id: 'c1', type: 'MetricCard', props: { title: 'Swarm Status', value: 'Active' } }
                        ]
                    });
                }
                return JSON.stringify({
                    summary: 'Full swarm verified summary',
                    anomalies: [],
                    insights: ['Full swarm verified']
                });
            }
        });

        const client = new SwarmClient({
            mode: 'embedded',
            settings: {
                forceFullSwarm: true,
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'mock-test-full-swarm', model: 'mock-model', apiKey: 'k1' },
                    { id: 'a1', role: 'Analyst 1', provider: 'mock-test-full-swarm', model: 'mock-model', apiKey: 'k2' }
                ]
            }
        });

        const result = await client.analyze({ task: 'ping server', forceFullSwarm: true });
        const routingEvent = result.events.find(e => e.action === 'Routing & Complexity Classification');
        expect(routingEvent).toBeDefined();
        expect(routingEvent?.output?.forceFullSwarm).toBe(true);

        // Fast-path short-circuit event must NOT be present
        const shortCircuitEvent = result.events.find(e => e.action === 'Fast-Path Short-Circuit Activated');
        expect(shortCircuitEvent).toBeUndefined();
    });

    it('agent safely repairs malformed manager output with non-standard trend without throwing SCHEMA_VALIDATION_FAILED', async () => {
        ProviderRegistry.register({
            providerName: 'mock-test-malformed-schema' as any,
            async call() {
                return JSON.stringify({
                    ui_title: 'Resilient Dashboard',
                    components: [
                        {
                            id: 'c1',
                            type: 'MetricCard',
                            props: {
                                title: 'System Throughput',
                                value: 1500,
                                trend: 'increasing' // non-standard trend that caused SCHEMA_VALIDATION_FAILED previously
                            }
                        },
                        {
                            id: 'c2',
                            type: 'MetricCard',
                            props: {
                                title: 'Error Rate',
                                value: 0.01,
                                trend: 'DOWN' // uppercase variation
                            }
                        },
                        {
                            id: 'c3',
                            type: 'InsightList',
                            props: {
                                title: 'Key Observations',
                                insights: [
                                    { type: 'alert', message: 'CPU temperature spike' }
                                ]
                            }
                        }
                    ]
                });
            }
        });

        const agent = new Agent('Manager Node', 'mock-model', 'mock-test-malformed-schema' as any, 'k1');
        const context = new SwarmContext();
        const result = await agent.run('Generate dashboard', context, {
            zodSchema: ManagerResponseSchema
        });

        expect(result).toBeDefined();
        expect(result.ui_title).toBe('Resilient Dashboard');
        expect(result.components).toHaveLength(3);
        expect(result.components[0].props.trend).toBe('up');
        expect(result.components[1].props.trend).toBe('down');
        expect(result.components[2].props.insights[0].type).toBe('warning');
    });

    it('L44: rejects malformed, quoted, truncated, and null-shell manager JSON and fails over to a usable provider', async () => {
        const malformedReplies: string[] = [
            '{"ui_title": null, "summary": null, "picks": null}',
            '"{\\"ui_title\\":\\"Quoted\\",\\"summary\\":\\"ok\\",\\"picks\\":[]}"',
            '{"ui_title":"Truncated","summary":"cut off mid-reply'
        ];

        for (let i = 0; i < malformedReplies.length; i++) {
            let primaryCalls = 0;
            let backupCalls = 0;
            const primaryProvider = `test-l44-manager-bad-${i}` as any;
            const backupProvider = `test-l44-manager-good-${i}` as any;
            ProviderRegistry.register({
                providerName: primaryProvider,
                async call() {
                    primaryCalls++;
                    return malformedReplies[i]!;
                }
            });
            ProviderRegistry.register({
                providerName: backupProvider,
                async call() {
                    backupCalls++;
                    return JSON.stringify({
                        ui_title: '2-Leg Parlay',
                        summary: 'Risk Critic approved R11 and R24.',
                        analysis: 'R11 and R24.',
                        picks: [
                            { row: 'R11', side: 'ML CC(+131)' },
                            { row: 'R24', side: 'SPR TR -5.5(-110)' }
                        ],
                        criticApproved: true,
                        wageringPass: false,
                        pass: false,
                        components: []
                    });
                }
            });

            const agent = new Agent(
                'Manager Node',
                'mock-model',
                primaryProvider,
                'key-1',
                undefined,
                [{ provider: backupProvider, apiKey: 'key-2', modelName: 'backup-model' }]
            );
            const result = await agent.run('Synthesize slate', new SwarmContext(), {
                responseMimeType: 'application/json',
                zodSchema: ManagerResponseSchema,
                bypassCache: true
            });

            // Null-shell and quoted JSON fail over at once; truncated JSON retries once on the same provider first (#420).
            expect(primaryCalls).toBe(i === 2 ? 2 : 1);
            expect(backupCalls).toBe(1);
            expect(result.picks).toHaveLength(2);
            expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
            expect(result.criticApproved).toBe(true);
            expect(result._repaired).toBeUndefined();
        }
    });
});
