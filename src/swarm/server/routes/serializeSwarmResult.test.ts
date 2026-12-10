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
    it('keeps interimDigests when the live event repeats the digest map', async () => {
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
            events: [
                {
                    agentRole: 'Hierarchical Communication Layer',
                    action: 'Hierarchical Swarm Communication',
                    modelName: 'Local/HierarchicalBus',
                    output: {
                        digests,
                        metrics: { overallCompressionRatio: 0.13 },
                        topology: { totalPods: 1 },
                    },
                },
            ],
            finalAnalysis: {
                ui_title: 'Swarm Analysis',
                summary: 'No games are scheduled on the slate.',
                analysis: 'No picks proposed',
                picks: [],
                wageringPass: true,
                criticApproved: true,
                interimDigests: digests,
                passResult: {
                    allSpecialistsPassed: true,
                    managerOverrideBlocked: false,
                    passReason: 'all_specialists_passed',
                    specialistSeats: 3,
                    specialistPasses: 3,
                    specialistProposals: 0,
                },
                bigintValue: 123n,
            },
            metrics: { totalTokens: 0 },
        };

        const res = serializeSwarmResult(contextShim(), result);
        const json: any = await res.json();

        expect(json.events[0].output.digests['general-pod'].specialistRoles).toEqual([
            'Quant Proposer',
            'Market Proposer',
            'Risk Critic',
        ]);
        expect(json.finalAnalysis.interimDigests['general-pod'].summary).toContain(
            'No picks proposed',
        );
        expect(json.finalAnalysis.passResult).toEqual({
            allSpecialistsPassed: true,
            managerOverrideBlocked: false,
            passReason: 'all_specialists_passed',
            specialistSeats: 3,
            specialistPasses: 3,
            specialistProposals: 0,
        });
        expect(json.finalAnalysis.bigintValue).toBe('123');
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
