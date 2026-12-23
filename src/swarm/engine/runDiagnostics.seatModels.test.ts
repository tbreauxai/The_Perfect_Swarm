import { describe, it, expect } from 'vitest';
import { buildCompactRunDiagnostics, buildSeatModelSummary } from './runDiagnostics.ts';

function started(role: string, provider: string, model: string): any {
    return {
        id: `start-${role}`,
        timestamp: new Date().toISOString(),
        agentRole: role,
        action: 'Started execution',
        modelName: `${provider} / ${model}`,
        prompt: 'task'
    };
}

function failoverTriggered(role: string, fromProvider: string, fromModel: string, toProvider: string, toModel: string, opts: { status?: number | null; errorSnippet?: string; durationMs?: number } = {}): any {
    return {
        id: `fo-${role}-${fromProvider}-${toProvider}`,
        timestamp: new Date().toISOString(),
        agentRole: role,
        action: 'Provider Failover Triggered',
        modelName: `${fromProvider} -> ${toProvider}`,
        prompt: 'failover',
        failover: {
            fromProvider,
            fromModel,
            toProvider,
            toModel,
            status: opts.status ?? 503,
            errorSnippet: opts.errorSnippet ?? 'upstream error',
            durationMs: opts.durationMs ?? 1200
        }
    };
}

function completedViaFailover(role: string, provider: string, model: string, promptChars = 100): any {
    return {
        id: `done-${role}-${provider}`,
        timestamp: new Date().toISOString(),
        agentRole: role,
        action: `Completed execution via failover (${provider})`,
        modelName: `${provider} / ${model}`,
        prompt: 'p'.repeat(promptChars),
        output: { ok: true },
        durationMs: 2200
    };
}

describe('stability audit: diagnostics retention and top-level seat fields', () => {
    it('retains every failover entry even when JSON exceeds 2 KB', () => {
        const events: any[] = Array.from({ length: 30 }, (_, idx) => ({
            id: `fo-${idx}`,
            timestamp: new Date().toISOString(),
            agentRole: `Seat ${idx}`,
            action: 'Provider Failover Triggered',
            failover: {
                fromProvider: 'nvidia',
                fromModel: `nemotron-${idx}`,
                toProvider: 'cloudflare',
                toModel: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
                status: 503,
                errorSnippet: `verbose error #${idx} ${'x'.repeat(180)}`,
                durationMs: 1000 + idx
            }
        }));
        const diag = buildCompactRunDiagnostics({ events, totalMs: 60000 });
        expect(diag.failovers).toHaveLength(30);
        expect(new TextEncoder().encode(JSON.stringify(diag)).length).toBeGreaterThan(2048);
    });

    it('uses the real unfit failure reason instead of a synthetic failover error', () => {
        const events: any[] = [
            started('Risk Critic', 'groq', 'openai/gpt-oss-20b'),
            {
                id: 'unfit-critic',
                timestamp: new Date().toISOString(),
                agentRole: 'Risk Critic',
                action: 'Seat Content Unfit for Model',
                modelName: 'groq / openai/gpt-oss-20b',
                prompt: 'Critic content does not fit groq/openai/gpt-oss-20b unchanged; skipped backup.',
                output: {
                    provider: 'groq',
                    model: 'openai/gpt-oss-20b',
                    reason: 'critic_content_unfit_for_model'
                },
                durationMs: 0
            },
            completedViaFailover('Risk Critic', 'gemini', 'gemini-3.5-flash-lite')
        ];
        const diag = buildCompactRunDiagnostics({ events, totalMs: 3000 });
        expect(diag.failovers).toHaveLength(1);
        expect(diag.failovers[0]).toMatchObject({
            seat: 'critic',
            from: 'groq/openai/gpt-oss-20b',
            to: 'gemini/gemini-3.5-flash-lite',
            reason: 'seat_content_unfit_for_model'
        });
        expect(diag.failovers[0]!.error).not.toContain('Failover transition executed without failure event');
    });

    it('records each seat actual provider/model plus substitutions and timeouts', () => {
        const events: any[] = [
            started('Quant Proposer', 'nvidia', 'nvidia/nemotron-3-ultra-550b-a55b'),
            failoverTriggered('Quant Proposer', 'nvidia', 'nvidia/nemotron-3-ultra-550b-a55b', 'groq', 'openai/gpt-oss-120b', {
                status: 408,
                errorSnippet: 'NVIDIA request timed out after 75000ms',
                durationMs: 75000
            }),
            completedViaFailover('Quant Proposer', 'groq', 'openai/gpt-oss-120b'),
            started('Manager Node', 'mistral', 'mistral-small-latest'),
            failoverTriggered('Manager Node', 'mistral', 'mistral-small-latest', 'cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
                status: 503,
                errorSnippet: 'Mistral overloaded',
                durationMs: 1500
            }),
            completedViaFailover('Manager Node', 'cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
            started('Risk Critic', 'nvidia', 'nvidia/nemotron-3-ultra-550b-a55b'),
            failoverTriggered('Risk Critic', 'nvidia', 'nvidia/nemotron-3-ultra-550b-a55b', 'groq', 'openai/gpt-oss-120b', {
                status: 408,
                errorSnippet: 'NVIDIA timed out after 75000ms [TIMEOUT]',
                durationMs: 75000
            })
        ];

        const diag = buildCompactRunDiagnostics({
            events,
            totalMs: 91000,
            activeInFlight: [
                { seat: 'Risk Critic', provider: 'groq', model: 'openai/gpt-120b', startedAt: 91000 - 1000 }
            ],
            nowMs: 91000
        });
        expect(diag.failovers).toHaveLength(3);

        const { seat_models, model_substitutions } = buildSeatModelSummary(diag);
        expect(seat_models.a1).toMatchObject({
            provider: 'groq',
            model: 'openai/gpt-oss-120b',
            status: 'failover',
            substitutions: 1,
            timeouts: 1
        });
        expect(seat_models.manager).toMatchObject({
            provider: 'cloudflare',
            model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            status: 'failover',
            substitutions: 1,
            timeouts: 0
        });
        expect(seat_models.critic).toMatchObject({
            provider: 'groq',
            model: 'openai/gpt-120b',
            status: 'timeout'
        });
        expect(model_substitutions).toHaveLength(3);
        expect(model_substitutions[0]).toMatchObject({
            seat: 'a1',
            from: 'nvidia/nemotron-3-ultra-550b-a55b',
            to: 'groq/openai/gpt-oss-120b',
            status: 408,
            timeout: true
        });
        expect(model_substitutions[1]).toMatchObject({
            seat: 'manager',
            to: 'cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast',
            timeout: false
        });
        expect(model_substitutions[2]).toMatchObject({
            seat: 'critic',
            timeout: true
        });
    });
});
