import { describe, expect, it } from 'vitest';
import { serializeSwarmResult } from './helpers.ts';

function contextShim() {
    return {
        env: {},
        newResponse: (body: string, status: number, headers: Record<string, string>) =>
            new Response(body, { status, headers }),
        json: (o: unknown) => Response.json(o),
    };
}

describe('serializeSwarmResult', () => {
    it('keeps interimDigests when the live response repeats the digest map', async () => {
        const digests = {
            'general-pod': {
                clusterId: 'general-pod',
                specialistCount: 3,
                specialistRoles: ['Quant Proposer', 'Market Proposer', 'Risk Critic'],
                keyFindings: [
                    'No NBA games are scheduled on the FanDuel slate.',
                    'No picks proposed',
                ],
                summary:
                    'No NBA games are scheduled on the FanDuel slate. | Market Proposer analytical assessment completed (1 insight). | No picks proposed',
                originalTokensEstimate: 150,
                compressedTokensEstimate: 130,
            },
        };

        const result = {
            workflowId: 'wf-live-analyze-shape',
            status: 'complete',
            partial: false,
            degraded: [],
            tools_called: [],
            diagnostics: { interimDigests: digests },
            events: [{ agentRole: 'Payload Cache', action: 'Cache Hit (Zero-Drift Execution)' }],
            finalAnalysis: {
                ui_title: 'Swarm Analysis',
                summary: 'No games are scheduled on the slate.',
                analysis: 'No picks proposed',
                picks: [],
                wageringPass: true,
                criticApproved: true,
                interimDigests: digests,
                diagnostics: { interimDigests: digests },
            },
            metrics: { interimDigests: digests },
        };

        const res = serializeSwarmResult(contextShim(), result);
        const json: any = await res.json();

        expect(json.finalAnalysis.interimDigests['general-pod'].specialistRoles).toEqual([
            'Quant Proposer',
            'Market Proposer',
            'Risk Critic',
        ]);
        expect(json.finalAnalysis.interimDigests['general-pod'].summary).toContain(
            'No picks proposed',
        );
        expect(json.diagnostics.interimDigests['general-pod'].specialistCount).toBe(3);
        expect(json.metrics.interimDigests['general-pod'].specialistCount).toBe(3);
    });

    it('still replaces a real cycle with [Circular]', async () => {
        const cyclic: any = { status: 'ok' };
        cyclic.self = cyclic;

        const res = serializeSwarmResult(contextShim(), {
            workflowId: 'wf-cycle',
            finalAnalysis: { analysis: 'cycle', cycle: cyclic },
        });
        const json: any = await res.json();

        expect(json.finalAnalysis.cycle.status).toBe('ok');
        expect(json.finalAnalysis.cycle.self).toBe('[Circular]');
    });
});
