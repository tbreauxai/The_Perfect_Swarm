import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runClusterPipeline } from './clusterPipeline.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { globalSpecialistRouter, globalTokenBudgetManager } from '../loadBalancer.ts';
import { globalPredictionWorkerPool } from '../optimization.ts';
import { DEFAULT_RUN_DEADLINE_MS } from '../server/runLimits.ts';
import { RUN_CRITIC_STAGE_RESERVE_MS, RUN_AGGREGATION_RESERVE_MS } from '../capabilityRegistry.ts';
import { resolveAnalystPoolTimeoutMs } from './clusterPipeline.ts';

describe('Module 4: Pre-Flight Wave Budget Pacing', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
        ProviderRegistry.register({
            providerName: 'groq',
            async call(options: any) {
                return JSON.stringify({
                    insights: [`Analysis for ${options.prompt?.substring(0, 30)}`],
                    anomalies: [],
                    summary: 'OK'
                });
            }
        } as any);

        ProviderRegistry.register({
            providerName: 'gemini',
            async call(options: any) {
                return JSON.stringify({
                    insights: [`Gemini analysis for ${options.prompt?.substring(0, 30)}`],
                    anomalies: [],
                    summary: 'OK'
                });
            }
        } as any);
    });

    it('gives analyst submitBatch calls an explicit run-budget timeout, not the old 180s default', async () => {
        const quant = new Agent('Quant Proposer', 'test-model', 'groq' as any, 'mock-key');
        const market = new Agent('Market Proposer', 'test-model', 'groq' as any, 'mock-key');
        const critic = new Agent('Risk Critic', 'test-model', 'groq' as any, 'mock-key');
        (quant as any).id = 'a1';
        (market as any).id = 'a2';
        (critic as any).id = 'critic';
        const manager = new Agent('Manager', 'test-model', 'gemini' as any, 'mock-key');

        const analystWindowMs = DEFAULT_RUN_DEADLINE_MS - RUN_CRITIC_STAGE_RESERVE_MS - RUN_AGGREGATION_RESERVE_MS;
        expect(analystWindowMs).toBe(380000);

        const context = new SwarmContext();
        const controller = new AbortController();
        const deadlineAt = Date.now() + DEFAULT_RUN_DEADLINE_MS;
        Object.defineProperty(controller.signal, 'deadlineAt', { value: deadlineAt, configurable: true });
        (context as any).abortSignal = controller.signal;
        const toolRegistry = new ToolRegistry();
        const spy = vi.spyOn(globalPredictionWorkerPool, 'submitBatch');

        try {
            await runClusterPipeline({
                task: 'Analyze single slate',
                analysts: [quant, market, critic],
                managerAgent: manager,
                chunks: ['Chunk 1 single slate payload'],
                profile: { format: 'JSON' },
                rawInput: 'Chunk 1 single slate payload',
                historicalContext: 'No prior issues',
                targetAppId: 'app-telemetry',
                context,
                toolRegistry,
                params: {
                    task: 'Analyze single slate',
                    data: 'Chunk 1 single slate payload',
                    speculativeParallel: false
                },
                settings: {
                    speculativeParallel: false,
                    analystStaggerMs: 0,
                    optimizationSettings: { enabled: true, workerPoolConcurrency: 2 } as any
                },
                optimizationEnabled: true,
                coordinationEnabled: false,
                bypassCache: true
            });

            expect(spy).toHaveBeenCalled();
            for (const call of spy.mock.calls) {
                const options = call[1] as any;
                expect(options?.timeoutMs).toBeGreaterThanOrEqual(analystWindowMs);
                expect(options?.timeoutMs).toBeGreaterThan(180000);
                expect(options?.runDeadlineAt).toBe(deadlineAt);
            }
            expect(resolveAnalystPoolTimeoutMs(deadlineAt, deadlineAt - DEFAULT_RUN_DEADLINE_MS)).toBe(
                DEFAULT_RUN_DEADLINE_MS
            );
        } finally {
            spy.mockRestore();
        }
    });

    it('does not consume provider budget when planning two Groq seats', () => {
        const analyst1 = new Agent('Analyst 1', 'test-model', 'groq' as any, 'mock-key');
        const analyst2 = new Agent('Analyst 2', 'test-model', 'groq' as any, 'mock-key');
        globalSpecialistRouter.planDistribution(
            'Analyze report',
            ['first chunk', 'second chunk'],
            [analyst1, analyst2]
        );

        expect(globalTokenBudgetManager.getTokensUsedInWindow('groq')).toBe(0);
        expect(globalTokenBudgetManager.canAllocate('groq', 4000)).toBe(true);
    });

    it('paces wave tasks sequentially when cumulative wave tokens exceed provider budget', async () => {
        const analyst1 = new Agent('Analyst 1', 'test-model', 'groq' as any, 'mock-key');
        const analyst2 = new Agent('Analyst 2', 'test-model', 'groq' as any, 'mock-key');
        const manager = new Agent('Manager', 'test-model', 'gemini' as any, 'mock-key');

        const context = new SwarmContext();
        const toolRegistry = new ToolRegistry();

        // Mock budgetWaitMs to simulate budget constraint on Groq (wait needed when tokens > 20)
        const budgetSpy = vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockImplementation((prov, tokens) => {
            if (prov === 'groq' && tokens > 20) return 20; // 20ms required wait
            return 0;
        });

        const chunks = [
            'Record 1: System latency metric log entry for node-A with payload data',
            'Record 2: Database connection pool utilization event for cluster-B with payload data'
        ];

        try {
            const result = await runClusterPipeline({
                task: 'Analyze system telemetry',
                analysts: [analyst1, analyst2],
                managerAgent: manager,
                chunks,
                profile: { format: 'JSON' },
                rawInput: chunks.join('\n'),
                historicalContext: 'No prior issues',
                targetAppId: 'app-telemetry',
                context,
                toolRegistry,
                params: {
                    task: 'Analyze system telemetry',
                    data: chunks.join('\n'),
                    speculativeParallel: false
                },
                settings: {
                    speculativeParallel: false
                },
                optimizationEnabled: false,
                coordinationEnabled: false,
                bypassCache: true
            });

            expect(result).toBeDefined();
            expect(result.allAnalystReports).toBeDefined();
            expect(result.allAnalystReports.length).toBeGreaterThan(0);

            // Verify that Wave Budget Pacing event was recorded due to budget constraint
            const pacingEvents = context.events.filter(e => e.action === 'Wave Budget Pacing');
            expect(pacingEvents.length).toBeGreaterThan(0);
            expect(pacingEvents[0]?.output.tokensByProvider.groq).toBeGreaterThan(0);
            expect(pacingEvents[0]?.output.maxWaitMs).toBe(20);
        } finally {
            budgetSpy.mockRestore();
        }
    });

    it('dispatches concurrently without pacing when provider budget has full headroom', async () => {
        const analyst1 = new Agent('Gemini Analyst 1', 'test-model', 'gemini' as any, 'mock-key');
        const analyst2 = new Agent('Gemini Analyst 2', 'test-model', 'gemini' as any, 'mock-key');
        const manager = new Agent('Manager', 'test-model', 'gemini' as any, 'mock-key');

        const context = new SwarmContext();
        const toolRegistry = new ToolRegistry();

        const chunks = [
            'Chunk 1 data',
            'Chunk 2 data'
        ];

        const result = await runClusterPipeline({
            task: 'Analyze report',
            analysts: [analyst1, analyst2],
            managerAgent: manager,
            chunks,
            profile: { format: 'JSON' },
            rawInput: chunks.join('\n'),
            historicalContext: 'Clean',
            targetAppId: 'app-report',
            context,
            toolRegistry,
            params: {
                task: 'Analyze report',
                data: chunks.join('\n'),
                speculativeParallel: false
            },
            settings: {
                speculativeParallel: false
            },
            optimizationEnabled: false,
            coordinationEnabled: false,
            bypassCache: true
        });

        expect(result).toBeDefined();
        // Since Gemini has 8000 TPM and 0 wait, no Wave Budget Pacing event should be recorded
        const pacingEvents = context.events.filter(e => e.action === 'Wave Budget Pacing');
        expect(pacingEvents.length).toBe(0);
    });
});
