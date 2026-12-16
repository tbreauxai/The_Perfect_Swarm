import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { resolveSwarmAgents } from './agentResolution.ts';
import {
    applySeatIndependenceGuard,
    getManagerContextTokenCeiling,
    isSeatIndependenceEnabled,
    isManagerLongContextRoutingEnabled,
    MANAGER_1M_CONTEXT_TOKENS,
    MANAGER_1M_NVIDIA_MODEL,
    orderFallbacksForRole
} from './seatIndependence.ts';
import { compileSynthesisPrompt, executeManagerSynthesis } from './synthesisPipeline.ts';

const seatKeys = (seat: { provider: string; modelName: string; fallbacks: Array<{ provider: string; modelName?: string }> }) => {
    const key = (provider: string, model?: string) => `${provider}::${String(model || '').trim().toLowerCase()}`;
    return {
        primary: key(seat.provider, seat.modelName),
        fallbacks: seat.fallbacks.map((f) => key(String(f.provider), f.modelName))
    };
};

describe('stability audit: seat independence (off by default)', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
        vi.stubEnv('GROQ_API_KEY', 'gsk_test_key');
        vi.stubEnv('NVIDIA_API_KEY', 'nvapi-test-key');
        vi.stubEnv('MISTRAL_API_KEY', 'mistral-test-key');
        vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-key');
        vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf-test-token');
        vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cf-test-acct');
        vi.stubEnv('SWARM_SEAT_INDEPENDENCE', '');
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        globalProviderLimiter.reset();
    });

    it('keeps both seat-independence and manager long-context flags off by default', () => {
        expect(isSeatIndependenceEnabled({})).toBe(false);
        expect(isManagerLongContextRoutingEnabled({})).toBe(false);
        expect(isSeatIndependenceEnabled({ SWARM_SEAT_INDEPENDENCE: 'false' })).toBe(false);
        expect(isSeatIndependenceEnabled({ SWARM_SEAT_INDEPENDENCE: '1' })).toBe(true);
        expect(isManagerLongContextRoutingEnabled({ SWARM_MANAGER_1M_CONTEXT: 'true' })).toBe(true);
    });

    it('preserves configured duplicate primaries when the flag is off', () => {
        const resolved = resolveSwarmAgents(
            {
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
                    {
                        id: 'a2',
                        role: 'Market Analyst',
                        provider: 'gemini',
                        model: 'gemini-3.5-flash-lite',
                        fallbackProviders: [{ provider: 'groq', model: 'openai/gpt-oss-20b' }]
                    } as any,
                    { id: 'critic', role: 'Verification Critic', provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' }
                ]
            } as any,
            undefined
        );
        expect(resolved.analysts.find((a) => a.id === 'a2')?.provider).toBe('gemini');
        expect(resolved.analysts.find((a) => a.id === 'a2')?.modelName).toBe('gemini-3.5-flash-lite');
    });

    it('moves a duplicate primary to an alternative and gives seats disjoint fallbacks when enabled', () => {
        vi.stubEnv('SWARM_SEAT_INDEPENDENCE', '1');
        const resolved = resolveSwarmAgents(
            {
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
                    {
                        id: 'a2',
                        role: 'Market Analyst',
                        provider: 'gemini',
                        model: 'gemini-3.5-flash-lite',
                        fallbackProviders: [
                            { provider: 'groq', model: 'openai/gpt-oss-20b' },
                            { provider: 'cloudflare', model: '@cf/meta/llama-3.1-8b-instruct' }
                        ]
                    } as any,
                    { id: 'critic', role: 'Verification Critic', provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' }
                ]
            } as any,
            undefined
        );

        const a1 = resolved.analysts.find((a) => a.id === 'a1')!;
        const a2 = resolved.analysts.find((a) => a.id === 'a2')!;
        const critic = resolved.dedicatedCriticAgent!;
        const primaries = [
            `${resolved.managerAgent.provider}::${resolved.managerAgent.modelName}`,
            `${a1.provider}::${a1.modelName}`,
            `${a2.provider}::${a2.modelName}`,
            `${critic.provider}::${critic.modelName}`
        ];
        expect(new Set(primaries).size).toBe(primaries.length);
        expect(a2.provider).not.toBe('gemini');
        expect(a2.modelName).toBeTruthy();

        const allSeats = [resolved.managerAgent, a1, a2, critic];
        for (const seat of allSeats) {
            const ownKey = `${seat.provider}::${seat.modelName}`.toLowerCase();
            const otherPrimaryKeys = new Set(
                allSeats
                    .filter((other) => other !== seat)
                    .map((other) => `${other.provider}::${other.modelName}`.toLowerCase())
            );
            expect(otherPrimaryKeys.has(ownKey)).toBe(false);
            for (const fallback of seat.getFallbacks()) {
                expect(fallback.modelName).toBeTruthy();
            }
        }
        // a1 keeps its primary, critic keeps its primary, and manager stays cloudflare.
        expect(a1.provider).toBe('gemini');
        expect(critic.provider).toBe('nvidia');
        expect(resolved.managerAgent.provider).toBe('cloudflare');
    });

    it('guards overlapping fallback lists round-robin while alternatives exist', () => {
        const shared = { provider: 'cloudflare' as any, modelName: 'cf-shared', apiKey: 'k' };
        const otherShared = { provider: 'mistral' as any, modelName: 'mistral-shared', apiKey: 'k' };
        const seats: any[] = [
            {
                seat: 'a1',
                role: 'Quant Proposer',
                provider: 'gemini',
                modelName: 'gem-primary',
                apiKey: 'k',
                fallbacks: [shared, otherShared]
            },
            {
                seat: 'a2',
                role: 'Market Analyst',
                provider: 'nvidia',
                modelName: 'nv-primary',
                apiKey: 'k',
                fallbacks: [shared, otherShared]
            }
        ];
        applySeatIndependenceGuard(seats);
        const keys = seats.map(seatKeys);
        const firstFallbacks = keys[0]!.fallbacks;
        const secondFallbacks = keys[1]!.fallbacks;
        expect(firstFallbacks).toHaveLength(1);
        expect(secondFallbacks).toHaveLength(1);
        expect(firstFallbacks[0]).not.toBe(secondFallbacks[0]);
        expect(firstFallbacks[0]).not.toBe(keys[0]!.primary);
        expect(secondFallbacks[0]).not.toBe(keys[1]!.primary);
    });

    it('uses role-specific fallback ordering with Groq last', () => {
        const fallbacks = [
            { provider: 'groq' as any, modelName: 'g', apiKey: 'k' },
            { provider: 'cloudflare' as any, modelName: 'c', apiKey: 'k' },
            { provider: 'nvidia' as any, modelName: 'n', apiKey: 'k' },
            { provider: 'gemini' as any, modelName: 'gm', apiKey: 'k' }
        ];
        const managerOrder = orderFallbacksForRole('manager', fallbacks).map((f) => f.provider);
        const criticOrder = orderFallbacksForRole('critic', fallbacks).map((f) => f.provider);
        const analystOrder = orderFallbacksForRole('analyst', fallbacks).map((f) => f.provider);
        expect(managerOrder[managerOrder.length - 1]).toBe('groq');
        expect(criticOrder[criticOrder.length - 1]).toBe('groq');
        expect(analystOrder[analystOrder.length - 1]).toBe('groq');
        expect(managerOrder).not.toEqual(criticOrder);
        expect(criticOrder).not.toEqual(analystOrder);
    });
});

describe('stability audit: manager 1M-context routing and no-trim behavior', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
        vi.stubEnv('GEMINI_API_KEY', 'gemini-test-key');
        vi.stubEnv('GROQ_API_KEY', 'gsk_test_key');
        vi.stubEnv('NVIDIA_API_KEY', 'nvapi-test-key');
        vi.stubEnv('MISTRAL_API_KEY', 'mistral-test-key');
        vi.stubEnv('SWARM_SEAT_INDEPENDENCE', '');
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        globalProviderLimiter.reset();
    });

    it('routes manager to NVIDIA Nemotron 3.5 Super when 1M routing is enabled', () => {
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '1');
        const resolved = resolveSwarmAgents(
            {
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' }
                ]
            } as any,
            undefined
        );
        expect(resolved.managerAgent.provider).toBe('nvidia');
        expect(resolved.managerAgent.modelName).toBe(MANAGER_1M_NVIDIA_MODEL);
        expect(resolved.managerConfig.provider).toBe('nvidia');
        expect(resolved.managerModel).toBe(MANAGER_1M_NVIDIA_MODEL);
        const fallbacks = resolved.managerAgent.getFallbacks();
        expect(fallbacks[0]?.provider).toBe('gemini');
        expect(fallbacks[fallbacks.length - 1]?.provider).toBe('groq');
    });

    it('falls back to the best available free 1M-context Gemini model when NVIDIA is not keyed', () => {
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '1');
        vi.stubEnv('NVIDIA_API_KEY', '');
        const resolved = resolveSwarmAgents(
            {
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'groq', model: 'openai/gpt-oss-120b' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' }
                ]
            } as any,
            undefined
        );
        expect(resolved.managerAgent.provider).toBe('gemini');
        expect(resolved.managerAgent.modelName).toBe('gemini-3.5-flash-lite');
    });

    it('keeps manager routing unchanged when SWARM_MANAGER_1M_CONTEXT is off', () => {
        const resolved = resolveSwarmAgents(
            {
                agents: [
                    { id: 'manager', role: 'Manager Node', provider: 'groq', model: 'openai/gpt-oss-120b' },
                    { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' }
                ]
            } as any,
            undefined
        );
        expect(resolved.managerAgent.provider).toBe('groq');
        expect(resolved.managerAgent.modelName).toBe('openai/gpt-oss-120b');
    });

    it('raises the manager context ceiling to 1M only for the enabled free 1M model', () => {
        expect(getManagerContextTokenCeiling('nvidia', MANAGER_1M_NVIDIA_MODEL)).toBe(16000);
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '1');
        expect(getManagerContextTokenCeiling('nvidia', MANAGER_1M_NVIDIA_MODEL)).toBe(MANAGER_1M_CONTEXT_TOKENS);
        expect(getManagerContextTokenCeiling('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(16000);
        expect(getManagerContextTokenCeiling('groq', 'openai/gpt-120b')).toBe(6000);
    });

    it('does not trim memory or the prompt tail for a normal manager prompt on the 1M route', async () => {
        vi.stubEnv('SWARM_MANAGER_1M_CONTEXT', '1');
        const manager = new Agent('Manager Node', MANAGER_1M_NVIDIA_MODEL, 'nvidia', 'nv-key');
        const analyst = new Agent('Quant Proposer', 'groq-model', 'groq', 'groq-key');
        analyst.id = 'a1';
        const context = new SwarmContext();
        const longMemory = `Historical Baselines:\nMEMORY_START\n${'memory_evidence '.repeat(2500)}MEMORY_TAIL_SENTINEL`;
        const longReport = {
            summary: `ANALYST_REPORT_START ${'report_evidence '.repeat(500)} ANALYST_REPORT_TAIL_SENTINEL`,
            coveredEventIds: ['nba-1'],
            picks: []
        };
        const compiled = compileSynthesisPrompt({
            task: 'Compile the final betting card for nba-1',
            rawInput: 'event_id=nba-1 | sport=nba | BOS @ NYK | options: R1 BOS -4.5 (-110)',
            analysts: [analyst],
            managerAgent: manager,
            allAnalystReports: [[longReport]],
            clusterDigests: {},
            historicalContext: longMemory,
            context,
            params: { task: 'Compile the final betting card for nba-1', isBettingRun: true, eventIds: ['nba-1'] } as any,
            bypassCache: true
        });
        expect(compiled.effectiveDynamicPrompt).toContain('MEMORY_TAIL_SENTINEL');
        expect(compiled.effectiveDynamicPrompt).toContain('ANALYST_REPORT_TAIL_SENTINEL');
        expect(compiled.effectiveDynamicPrompt).not.toContain('[trimmed for manager context ceiling]');

        // Direct execution path also leaves the prompt intact when the 1M route is enabled.
        let capturedPrompt = '';
        vi.spyOn(manager, 'run').mockImplementation(async (prompt: string) => {
            capturedPrompt = prompt;
            return { summary: 'ok', picks: [] };
        });
        const bigPrompt = `Task:\n<user_task>\nCompile\n</user_task>\n\n${'x'.repeat(90000)}TAIL_SENTINEL`;
        await executeManagerSynthesis(manager, bigPrompt, new SwarmContext(), undefined, true, { responseSchema: 'betting_card' } as any);
        expect(capturedPrompt).toContain('TAIL_SENTINEL');
        expect(capturedPrompt).not.toContain('[trimmed for manager context ceiling]');
    });

    it('records a trim event when the 1M flag is off and a non-1M manager prompt must trim', async () => {
        const manager = new Agent('Manager Node', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia', 'nv-key');
        const context = new SwarmContext();
        let capturedPrompt = '';
        vi.spyOn(manager, 'run').mockImplementation(async (prompt: string) => {
            capturedPrompt = prompt;
            return { summary: 'ok', picks: [] };
        });
        const bigPrompt = `Task:\n<user_task>\nCompile\n</user_task>\n\n${'x'.repeat(90000)}TAIL_SENTINEL`;
        await executeManagerSynthesis(manager, bigPrompt, context);
        expect(capturedPrompt.length).toBeLessThan(bigPrompt.length);
        expect(capturedPrompt).not.toContain('TAIL_SENTINEL');
        expect(context.events.some((e) => e.action === 'Manager Prompt Trimmed')).toBe(true);
    });
});
