import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
    buildManagerRecoveryFromSpecialists,
    compileSynthesisPrompt,
    executeManagerSynthesis,
    MANAGER_SYNTHESIS_CALL_TIMEOUT_MS,
    MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS
} from './synthesisPipeline.ts';
import { createRunMemoryBudget } from './memoryGrounding.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { NvidiaAdapter } from '../providers/nvidia.ts';
import { CloudflareAdapter } from '../providers/cloudflare.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { globalTokenBudgetManager } from '../loadBalancer.ts';
import type { ClusterDigest } from '../communication.ts';

describe('Adaptive Manager Synthesis & Context Ceiling Protection (synthesisPipeline.ts)', () => {
    function createMockAgent(role: string, provider: string, model: string = 'mock-model') {
        const agent = new Agent(role, model, provider as any, 'mock-key');
        return agent;
    }

    it('automatically applies recursive reduction when compiled analyst reports exceed provider context ceiling', () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const analysts = [
            createMockAgent('Database Specialist', 'groq'),
            createMockAgent('Security Analyst', 'groq'),
            createMockAgent('Performance Engineer', 'groq'),
            createMockAgent('Network Architect', 'groq')
        ];

        // Generate 20 large reports across specialists (5 chunks per specialist, ~1000 tokens per chunk)
        const allAnalystReports: any[][] = analysts.map((analyst) => {
            const reports = [];
            for (let c = 0; c < 5; c++) {
                reports.push({
                    _chunkIndex: c,
                    role: analyst.role,
                    insights: [
                        `High volume telemetry finding for chunk ${c}: ` + 'repeated_metric_pattern_'.repeat(50),
                        `Secondary pattern observation chunk ${c}: ` + 'telemetry_drift_evidence_'.repeat(40)
                    ],
                    anomalies: c % 2 === 0 ? [`Anomaly detected in chunk ${c}: Memory spike above threshold`] : [],
                    summary: `Executive summary of chunk ${c} evaluation for ${analyst.role}: ` + 'detailed_summary_data_'.repeat(50)
                });
            }
            return reports;
        });

        const clusterDigests: Record<string, ClusterDigest> = {
            'data-cluster': {
                clusterId: 'data-cluster',
                specialistCount: 2,
                specialistRoles: ['Database Specialist', 'Security Analyst'],
                keyFindings: ['Sustained write load', 'Token saturation warning'],
                anomalies: ['Memory spike at chunk 2'],
                summary: 'Aggregated findings from data cluster specialists.',
                originalTokensEstimate: 1000,
                compressedTokensEstimate: 400,
                tokenReductionRatio: 0.6
            }
        };

        const context = new SwarmContext();

        // Call compileSynthesisPrompt WITHOUT explicit compressionSettings.enabled
        const result = compileSynthesisPrompt({
            task: 'Synthesize 20-chunk high-volume telemetry audit',
            rawInput: '',
            analysts,
            managerAgent: manager,
            allAnalystReports,
            clusterDigests,
            historicalContext: 'Historical baseline: 99.9% uptime, average p95 120ms.',
            context,
            params: { task: 'Synthesize 20-chunk high-volume telemetry audit' },
            bypassCache: false
        });

        const promptTokens = Math.ceil(result.effectiveDynamicPrompt.length / 4);

        // For Groq manager (ceiling ~6,000 tokens), prompt must automatically fit under the safe ceiling
        expect(promptTokens).toBeLessThanOrEqual(6000);

        // Reduction must have saved tokens automatically
        expect(result.workflowPromptTokensSaved).toBeGreaterThan(0);

        // Critical cluster digest anomalies and findings must be retained
        expect(result.effectiveDynamicPrompt).toContain('Memory spike at chunk 2');
        expect(result.effectiveDynamicPrompt).toContain('Sustained write load');
    });

    it('enforces fail-safe prompt trimming in executeManagerSynthesis before calling provider', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const context = new SwarmContext();

        let interceptedPrompt = '';
        vi.spyOn(manager, 'run').mockImplementation(async (prompt: string) => {
            interceptedPrompt = prompt;
            return {
                ui_title: 'Manager Synthesis',
                summary: 'Synthesis successful'
            };
        });

        // Massive 80,000-character prompt (~20,000 tokens)
        const massivePrompt = 'Task:\n<user_task>\nAnalyze telemetry\n</user_task>\n' + 'huge_report_block_'.repeat(4000);

        await executeManagerSynthesis(manager, massivePrompt, context);

        expect(interceptedPrompt).toBeDefined();
        const interceptedTokens = Math.ceil(interceptedPrompt.length / 4);

        // Groq safe input budget is <= 6000 tokens; prompt must be trimmed to avoid 400 context_length_exceeded
        expect(interceptedTokens).toBeLessThanOrEqual(6000);
        expect(interceptedPrompt).toContain('[trimmed for manager context ceiling]');
    });

    it('appends agreement=<level> <score%> to App-computed counts and strips "N/N seats agree" when divergent', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const analysts = [
            createMockAgent('Quant Analyst', 'groq'),
            createMockAgent('Market Analyst', 'groq'),
            createMockAgent('Risk Critic', 'groq')
        ];
        const context = new SwarmContext();

        const compiled = compileSynthesisPrompt({
            task: 'Evaluate NBA slate',
            rawInput: 'event_id=nba-1 | sport=nba | NYK @ BOS | options: R1 BOS -4.5 (-110)',
            analysts,
            managerAgent: manager,
            allAnalystReports: [
                [{ role: 'Quant Analyst', summary: 'Lean BOS', coveredEventIds: ['nba-1'], picks: [] }],
                [{ role: 'Market Analyst', summary: 'Lean NYK', coveredEventIds: ['nba-1'], picks: [] }],
                [{ role: 'Risk Critic', summary: 'Pass', coveredEventIds: ['nba-1'], picks: [] }]
            ],
            clusterDigests: {},
            historicalContext: '',
            context,
            params: { task: 'Evaluate NBA slate', isBettingRun: true } as any,
            settings: { responseSchema: 'betting_card' } as any,
            bypassCache: false,
            workflowConsensus: {
                agreementLevel: 'divergent',
                consensusScore: 0.33,
                confidenceScore: 0.4,
                unanimousFindings: [],
                majorityFindings: [],
                conflictingViews: [],
                dissentingOpinions: [],
                disagreements: ['Quant vs Market']
            } as any
        });

        expect(compiled.appComputedCounts).toContain('agreement=divergent 33%');
        expect(compiled.effectiveDynamicPrompt).toContain('agreement=divergent 33%');

        vi.spyOn(manager, 'run').mockResolvedValue({
            ui_title: 'BOS -4.5 (3/3 seats agree)',
            summary: '3/3 seats agree on Boston Celtics. Edge looks solid.',
            insights: ['3/3 seats agree that BOS covers', 'Market line steady']
        });

        const finalResult = await executeManagerSynthesis(
            manager,
            compiled.effectiveDynamicPrompt,
            context
        );

        expect(JSON.stringify(finalResult)).not.toMatch(/3\/3\s+seats\s+agree/i);
        expect(finalResult.summary).toContain('Edge looks solid.');
    });
});

describe('O19 manager prompt scopes reports/context to the current game and keeps the full board', () => {
    function createMockAgent(role: string, provider: string, model: string = 'mock-model') {
        return new Agent(role, model, provider as any, 'mock-key');
    }

    const SLATE = 'event_id=nba-1 | sport=nba | BOS @ NYK | options: R1 BOS -4.5 (-110)\nevent_id=nba-2 | sport=nba | LAL @ DEN | options: R2 LAL +3.5 (-110)';

    it('keeps only the current game reports and context, and logs dropped counts', () => {
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const manager = createMockAgent('Executive Manager', 'openrouter');
            const analysts = [createMockAgent('Quant Analyst', 'groq'), createMockAgent('Market Analyst', 'groq')];
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate game nba-1',
                rawInput: SLATE,
                analysts,
                managerAgent: manager,
                allAnalystReports: [
                    [{
                        role: 'Quant Analyst',
                        eventId: 'nba-1',
                        summary: 'CURRENT_GAME_SENTINEL BOS edge',
                        insights: ['BOS strong'],
                        coveredEventIds: ['nba-1'],
                        picks: [{ event_id: 'nba-1', row: 'R1', side: 'BOS -4.5' }]
                    }],
                    [{
                        role: 'Market Analyst',
                        eventId: 'nba-2',
                        summary: 'OTHER_GAME_SENTINEL LAL edge',
                        insights: ['LAL strong'],
                        coveredEventIds: ['nba-2'],
                        picks: [{ event_id: 'nba-2', row: 'R2', side: 'LAL +3.5' }]
                    }]
                ],
                clusterDigests: {},
                historicalContext: 'Current context nba-1.\nOther context nba-2.',
                context: new SwarmContext(),
                params: {
                    task: 'Evaluate game nba-1',
                    eventIds: ['nba-1'],
                    callerAppId: 'duelodds',
                    isBettingRun: true
                } as any,
                bypassCache: true
            });

            expect(compiled.effectiveDynamicPrompt).toContain('CURRENT_GAME_SENTINEL');
            expect(compiled.effectiveDynamicPrompt).not.toContain('OTHER_GAME_SENTINEL');
            expect(compiled.effectiveDynamicPrompt).toContain('BOS @ NYK');
            // Full board: the manager sees every game, while reports/context stay scoped.
            expect(compiled.effectiveDynamicPrompt).toContain('LAL @ DEN');
            expect(compiled.effectiveDynamicPrompt).toContain('Current context nba-1.');
            expect(compiled.effectiveDynamicPrompt).not.toContain('Other context nba-2.');
            expect(compiled.effectiveCompiledReports).toContain('CURRENT_GAME_SENTINEL');
            expect(compiled.effectiveCompiledReports).not.toContain('OTHER_GAME_SENTINEL');

            const debugLines = debugSpy.mock.calls.map(call => call.map(String).join(' '));
            expect(debugLines.some(line =>
                line.includes('current_game=nba-1') &&
                line.includes('kept=1') &&
                line.includes('dropped=1') &&
                line.includes('total=2')
            )).toBe(true);
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('handles an empty filtered report list with a short note and no whole-batch fallback', () => {
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const manager = createMockAgent('Executive Manager', 'openrouter');
            const analysts = [createMockAgent('Quant Analyst', 'groq')];
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate game nba-1',
                rawInput: SLATE,
                analysts,
                managerAgent: manager,
                allAnalystReports: [[{
                    role: 'Quant Analyst',
                    eventId: 'nba-2',
                    summary: 'OTHER_GAME_SENTINEL only report',
                    coveredEventIds: ['nba-2'],
                    picks: []
                }]],
                clusterDigests: {},
                historicalContext: '',
                context: new SwarmContext(),
                params: {
                    task: 'Evaluate game nba-1',
                    eventIds: ['nba-1'],
                    callerAppId: 'duelodds',
                    isBettingRun: true
                } as any,
                bypassCache: true
            });

            expect(compiled.effectiveDynamicPrompt).toContain('(No analyst reports for current game nba-1.)');
            expect(compiled.effectiveDynamicPrompt).not.toContain('OTHER_GAME_SENTINEL');
            // Full board still includes the other game on the slate.
            expect(compiled.effectiveDynamicPrompt).toContain('LAL @ DEN');
            expect(compiled.effectiveCompiledReports).toContain('(No analyst reports for current game nba-1.)');
            expect(compiled.effectiveCompiledReports).not.toContain('OTHER_GAME_SENTINEL');
            expect(debugSpy).toHaveBeenCalled();
            const debugLines = debugSpy.mock.calls.map(call => call.map(String).join(' '));
            expect(debugLines.some(line =>
                line.includes('current_game=nba-1') &&
                line.includes('kept=0') &&
                line.includes('dropped=1') &&
                line.includes('total=1')
            )).toBe(true);
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('scopes a single-header morning-style run and handles an empty non-betting report list', () => {
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const manager = createMockAgent('Executive Manager', 'openrouter');
            const analysts = [createMockAgent('Quant Analyst', 'groq')];
            const compiled = compileSynthesisPrompt({
                task: 'Judge single game',
                rawInput: 'event_id=nba-1 | sport=nba | BOS @ NYK | options: R1 BOS -4.5 (-110)',
                analysts,
                managerAgent: manager,
                allAnalystReports: [[{
                    role: 'Quant Analyst',
                    eventId: 'nba-2',
                    summary: 'OTHER_GAME_SENTINEL stale report',
                    coveredEventIds: ['nba-2'],
                    picks: []
                }]],
                clusterDigests: {},
                historicalContext: '',
                context: new SwarmContext(),
                params: { task: 'Judge single game' } as any,
                settings: { responseSchema: 'morning_judge' } as any,
                bypassCache: true
            });

            expect(compiled.effectiveDynamicPrompt).toContain('(No analyst reports for current game nba-1.)');
            expect(compiled.effectiveDynamicPrompt).not.toContain('OTHER_GAME_SENTINEL');
            expect(compiled.effectiveCompiledReports).toContain('(No analyst reports for current game nba-1.)');
            expect(compiled.effectiveCompiledReports).not.toContain('OTHER_GAME_SENTINEL');
            expect(debugSpy).toHaveBeenCalled();
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('leaves the multi-game slate path unchanged', () => {
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const manager = createMockAgent('Executive Manager', 'openrouter');
            const analysts = [createMockAgent('Quant Analyst', 'groq'), createMockAgent('Market Analyst', 'groq')];
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate slate',
                rawInput: SLATE,
                analysts,
                managerAgent: manager,
                allAnalystReports: [
                    [{
                        role: 'Quant Analyst',
                        eventId: 'nba-1',
                        summary: 'GAME_ONE_SENTINEL edge',
                        coveredEventIds: ['nba-1'],
                        picks: [{ event_id: 'nba-1', row: 'R1', side: 'BOS -4.5' }]
                    }],
                    [{
                        role: 'Market Analyst',
                        eventId: 'nba-2',
                        summary: 'GAME_TWO_SENTINEL edge',
                        coveredEventIds: ['nba-2'],
                        picks: [{ event_id: 'nba-2', row: 'R2', side: 'LAL +3.5' }]
                    }]
                ],
                clusterDigests: {},
                historicalContext: '',
                context: new SwarmContext(),
                params: { task: 'Evaluate slate', callerAppId: 'duelodds', isBettingRun: true } as any,
                bypassCache: true
            });

            expect(compiled.effectiveDynamicPrompt).toContain('GAME_ONE_SENTINEL');
            expect(compiled.effectiveDynamicPrompt).toContain('GAME_TWO_SENTINEL');
            expect(compiled.effectiveDynamicPrompt).toContain('App-computed counts: games=2');
            const debugLines = debugSpy.mock.calls.map((call) => call.map(String).join(' '));
            expect(debugLines.filter((line) => !line.startsWith('[VigFree]'))).toEqual([]);
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('returns the no-lessons shape, reason, and one log line when the shared run budget is spent', () => {
        const manager = createMockAgent('Executive Manager', 'groq');
        const runBudget = createRunMemoryBudget({ lessonLimit: 2 });
        runBudget.usedLessons = 2;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate slate',
                rawInput: '',
                analysts: [createMockAgent('Quant Analyst', 'groq')],
                managerAgent: manager,
                allAnalystReports: [[]],
                clusterDigests: {},
                historicalContext: 'Retrieved 2 lessons: NEVER_SHOW_THIS_LESSON',
                context: new SwarmContext(),
                params: { task: 'Evaluate slate' } as any,
                bypassCache: true,
                runBudget,
                memoryCaller: 'manager_critic_synthesis'
            });

            expect(compiled.effectiveHistoricalContext).toBe('');
            expect(compiled.effectiveDynamicPrompt).not.toContain('NEVER_SHOW_THIS_LESSON');
            expect(compiled.reason).toBe('lesson_limit_reached');
            expect(compiled.memoryBudget?.runBudget).toBe(runBudget);
            expect(warn).toHaveBeenCalledTimes(1);
        } finally {
            warn.mockRestore();
        }
    });

    it('keeps historical lessons when the shared run budget has lessons left', () => {
        const manager = createMockAgent('Executive Manager', 'groq');
        const runBudget = createRunMemoryBudget({ lessonLimit: 2 });
        runBudget.usedLessons = 1;
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const compiled = compileSynthesisPrompt({
                task: 'Evaluate slate',
                rawInput: '',
                analysts: [createMockAgent('Quant Analyst', 'groq')],
                managerAgent: manager,
                allAnalystReports: [[]],
                clusterDigests: {},
                historicalContext: 'Retrieved 1 lessons: KEEP_THIS_LESSON',
                context: new SwarmContext(),
                params: { task: 'Evaluate slate' } as any,
                bypassCache: true,
                runBudget,
                memoryCaller: 'manager_critic_synthesis'
            });

            expect(compiled.effectiveHistoricalContext).toContain('KEEP_THIS_LESSON');
            expect(compiled.reason).toBeUndefined();
            expect(warn).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    it('L44: recovers critic-approved cited specialist legs when manager returns null-shell or malformed JSON (fixture R65 conflict must not drop R11/R24)', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110), R65 SPR TR +6.5(-110)';
        const specialistPicks = [
            { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
            { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
        ];
        const groundingContext = {
            rawBoard: slate,
            specialistPicks,
            criticVerdictApproved: true,
            criticScorecard: {
                seat: 'critic',
                status: 'ok',
                picks: [{ row: 'R11', note: 'clean' }, { row: 'R24', note: 'clean' }],
                edge: 1.5,
                key_risk: 'late injury report',
                confidence: 0.6
            },
            criticAuditFailed: false,
            criticBlanketVeto: false,
            vetoedLegs: [{
                rowId: 'R65',
                eventId: 'nba-40191000',
                teamAliases: [],
                reason: 'row_side_mismatch: fixture row R65 +6.5 vs tool spread -8.5'
            }]
        };
        const replies: any[] = [
            { _repaired: true, ui_title: null, summary: null, picks: null },
            '"{\\"ui_title\\":\\"Broken\\",\\"summary\\":\\"cut'
        ];
        for (const reply of replies) {
            vi.spyOn(manager, 'run').mockResolvedValueOnce(reply);
            const result = await executeManagerSynthesis(
                manager,
                `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
                new SwarmContext(),
                undefined,
                true,
                undefined,
                undefined,
                groundingContext
            );
            expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
            expect(result.criticApproved).toBe(true);
            expect(result.wageringPass).toBe(false);
            expect(result.pass).toBe(false);
            expect(result.managerSynthesisRecovered).toBe(true);
            expect(result.summary).toContain('R11');
            expect(result.summary).toContain('R24');
        }
    });

    it('L44: hydrates approved cited rows even when an unrelated R65 veto exists', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110), R65 SPR TR +6.5(-110)';
        vi.spyOn(manager, 'run').mockResolvedValueOnce({
            ui_title: '2-Leg Parlay',
            summary: 'Recommended legs: R11 and R24. Proceed with this 2-leg parlay.',
            analysis: 'Recommended legs: R11 and R24. Proceed with this 2-leg parlay.',
            components: [],
            criticApproved: true,
            wageringPass: false,
            pass: false
        });
        const result = await executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            new SwarmContext(),
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks: [
                    { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
                    { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
                ],
                criticVerdictApproved: true,
                vetoedLegs: [{
                    rowId: 'R65',
                    eventId: 'nba-40191000',
                    teamAliases: [],
                    reason: 'spread_side_mismatch: fixture +6.5 vs tool -8.5'
                }]
            }
        );
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
    });

    it('L55: rejects a valid empty-pick manager pass when the critic scorecard is ok with approved specialist picks', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110), R97 SPR UAB +6.5(-110)';
        vi.spyOn(manager, 'run').mockResolvedValueOnce({
            ui_title: 'Pass',
            summary: 'Pass: no qualified wagers on this slate; no bets recommended.',
            analysis: 'Pass: no qualified wagers on this slate; no bets recommended.',
            components: [],
            picks: [],
            wageringPass: true,
            pass: true,
            criticApproved: false
        });
        const result = await executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            new SwarmContext(),
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks: [
                    { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
                    { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
                ],
                criticVerdictApproved: true,
                criticScorecard: {
                    seat: 'critic',
                    status: 'ok',
                    picks: [{ row: 'R11', note: 'clean' }, { row: 'R24', note: 'clean' }],
                    edge: 1.5,
                    key_risk: 'late injury report',
                    confidence: 0.6
                },
                vetoedLegs: [{
                    rowId: 'R97',
                    eventId: 'mens-college-basketball-401922236',
                    teamAliases: ['unc asheville bulldogs'],
                    reason: 'Veto: Row side mismatch — Row R97 is "SPR UAB +6.5(-110)" (+6.5), does not match picked line (+7).'
                }]
            }
        );
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
        expect(result.pass).toBe(false);
        expect(result.status).not.toBe('no_play');
        expect(result.managerSynthesisRecovered).toBe(true);
        expect(result.verdict_v1?.vetoedLegs ?? []).toEqual([]);
    });

    it('L55: keeps a legitimate manager NO PLAY pass valid when there are no critic-approved picks', async () => {
        const manager = createMockAgent('Executive Manager', 'groq', 'llama-3.3-70b-versatile');
        const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110)';
        vi.spyOn(manager, 'run').mockResolvedValueOnce({
            ui_title: 'Pass',
            summary: 'Pass: no qualified wagers on this slate; no bets recommended.',
            analysis: 'Pass: no qualified wagers on this slate; no bets recommended.',
            components: [],
            picks: [],
            wageringPass: true,
            pass: true,
            criticApproved: false
        });
        const result = await executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            new SwarmContext(),
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks: [
                    { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
                    { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
                ],
                criticVerdictApproved: false,
                criticScorecard: {
                    seat: 'critic',
                    status: 'no_play',
                    picks: [],
                    edge: 0,
                    key_risk: 'no approved plays',
                    confidence: 0.25
                }
            }
        );
        expect(result.picks).toEqual([]);
        expect(result.criticApproved).toBe(false);
        expect(result.wageringPass).toBe(true);
        expect(result.pass).toBe(true);
        expect(result.status).toBe('no_play');
        expect(result.managerSynthesisRecovered).not.toBe(true);
    });
});

describe('Intel-only guard for betting requests without priced board rows', () => {
    function createMockAgent(role: string, provider: string, model: string = 'mock-model') {
        return new Agent(role, model, provider as any, 'mock-key');
    }

    const INTEL_ONLY_PAYLOAD = [
        '=== MATCHUP & ENVIRONMENTAL INTEL ===',
        'Matchup: Virginia @ Clemson. Clemson has multiple injuries; steam toward Virginia.',
        'ROW 14: Virginia team total over 68.5 (no line supplied).',
        'ROW 15: Virginia ML lean (no price supplied).'
    ].join('\n');
    const PRICED_SLATE = 'event_id=nba-1 | sport=nba | BOS @ NYK | options: R1 BOS -4.5 (-110)';

    it('returns intel-only with no_priced_board_rows for a distiller-only payload and skips the Manager call', async () => {
        const manager = createMockAgent('Manager Node', 'gemini', 'gemini-3.5-flash-lite');
        const distiller = createMockAgent('Intel Distiller', 'gemini', 'gemini-3.1-flash-lite');
        const settings = {
            responseSchema: 'betting_card',
            agents: [
                { id: 'distiller', role: 'Intel Distiller', provider: 'gemini', model: 'gemini-3.1-flash-lite' }
            ]
        } as any;
        const context = new SwarmContext();
        const compiled = compileSynthesisPrompt({
            task: 'Hourly intel brief',
            rawInput: INTEL_ONLY_PAYLOAD,
            analysts: [distiller],
            managerAgent: manager,
            allAnalystReports: [[{ role: 'Intel Distiller', summary: 'Virginia lean', insights: ['Clemson injuries', 'Steam toward Virginia'] }]],
            clusterDigests: {},
            historicalContext: '',
            context,
            params: { task: 'Hourly intel brief', isBettingRun: true, callerAppId: 'duelodds' } as any,
            settings,
            bypassCache: false
        });

        expect(compiled.intelOnly).toBe(true);
        expect(compiled.reason).toBe('no_priced_board_rows');
        expect(compiled.effectiveDynamicPrompt).toBe('');

        const runSpy = vi.spyOn(manager, 'run').mockResolvedValue({ ui_title: 'should not run', summary: 'should not run' });
        const result = await executeManagerSynthesis(
            manager,
            compiled.effectiveDynamicPrompt,
            context,
            undefined,
            false,
            settings,
            [],
            { intelOnlyReason: compiled.reason }
        );

        expect(runSpy).not.toHaveBeenCalled();
        expect(result.intelOnly).toBe(true);
        expect(result.reason).toBe('no_priced_board_rows');
        expect(result.finalOutcome).toBe('intel_only');
        expect(result.wageringPass).toBe(false);
        expect(result.picks).toEqual([]);
    });

    it('keeps the priced compact-slate path and reaches the Manager exactly as before', async () => {
        const manager = createMockAgent('Manager Node', 'gemini', 'gemini-3.5-flash-lite');
        const distiller = createMockAgent('Intel Distiller', 'gemini', 'gemini-3.1-flash-lite');
        const settings = {
            responseSchema: 'betting_card',
            agents: [
                { id: 'distiller', role: 'Intel Distiller', provider: 'gemini', model: 'gemini-3.1-flash-lite' },
                { id: 'manager', role: 'Manager Node', provider: 'gemini', model: 'gemini-3.5-flash-lite' }
            ]
        } as any;
        const context = new SwarmContext();
        const compiled = compileSynthesisPrompt({
            task: 'Evaluate NBA slate',
            rawInput: PRICED_SLATE,
            analysts: [distiller],
            managerAgent: manager,
            allAnalystReports: [[{ role: 'Intel Distiller', summary: 'BOS lean', insights: ['BOS -4.5 priced'] }]],
            clusterDigests: {},
            historicalContext: '',
            context,
            params: { task: 'Evaluate NBA slate', isBettingRun: true, callerAppId: 'duelodds' } as any,
            settings,
            bypassCache: false
        });

        expect(compiled.intelOnly).toBeUndefined();
        expect(compiled.reason).toBeUndefined();
        expect(compiled.effectiveDynamicPrompt).toContain('Game Slate:');
        expect(compiled.effectiveDynamicPrompt).toContain('event_id=nba-1');
        expect(compiled.effectiveDynamicPrompt).toContain('R1 BOS -4.5 (-110)');

        const runSpy = vi.spyOn(manager, 'run').mockResolvedValue({
            ui_title: 'BOS -4.5',
            summary: 'BOS -4.5 is the priced lean.',
            picks: [{ event_id: 'nba-1', row: 'R1', selection: 'BOS -4.5' }]
        });
        await executeManagerSynthesis(
            manager,
            compiled.effectiveDynamicPrompt,
            context,
            undefined,
            false,
            settings,
            [],
            { rawBoard: PRICED_SLATE }
        );

        expect(runSpy).toHaveBeenCalledTimes(1);
        expect(runSpy.mock.calls[0]?.[0]).toContain('Game Slate:');
        expect(runSpy.mock.calls[0]?.[0]).toContain('event_id=nba-1');
    });
});

describe('L61 critic scorecard pick allowlist', () => {
    const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110)';
    const specialistPicks = [
        { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
        { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
    ];
    const criticCard = (pickRows: string[]) => ({
        seat: 'critic',
        status: 'ok',
        picks: pickRows.map((row) => ({ row, note: 'clean' })),
        edge: 1.5,
        key_risk: 'late injury report',
        confidence: 0.6,
        row_risks: pickRows.map((row) => ({ row, key_risk: 'late injury report' }))
    });
    async function run(managerPicks: string[], criticPicks: string[]) {
        const manager = new Agent('Executive Manager', 'llama-3.3-70b-versatile', 'groq', 'mock-key');
        vi.spyOn(manager, 'run').mockResolvedValueOnce({
            ui_title: '2-Leg Parlay',
            summary: 'Legs R11 + R24.',
            analysis: 'Legs R11 + R24.',
            components: [],
            picks: managerPicks.map((row) => ({
                row,
                side: row === 'R11' ? 'ML CC(+131)' : 'SPR TR -5.5(-110)'
            })),
            wageringPass: false,
            pass: false,
            criticApproved: true
        });
        return executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            new SwarmContext(),
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks,
                criticVerdictApproved: true,
                criticScorecard: criticCard(criticPicks)
            }
        );
    }

    it('removes a manager pick outside the critic scorecard picks (critic R11, manager R11+R24)', async () => {
        const result = await run(['R11', 'R24'], ['R11']);
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
        expect(result.pass).toBe(false);
        expect(result.ui_title).toBe('Single Wager');
    });

    it('keeps both manager picks when the critic scorecard picked R11 and R24', async () => {
        const result = await run(['R11', 'R24'], ['R11', 'R24']);
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
    });

    it('recovers the critic-approved proposed leg when the manager only picked a row outside the allowlist', async () => {
        const result = await run(['R24'], ['R11']);
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
    });
});

describe('L62 manager recovery respects critic allowlist', () => {
    const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110)';
    const specialistPicks = [
        { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' },
        { row: 'R24', side: 'SPR TR -5.5(-110)', eventId: 'nba-40191000', market: 'spread', reason: 'R24 row supports TR -5.5.' }
    ];
    const criticCard = (pickRows: string[]) => ({
        seat: 'critic',
        status: 'ok',
        picks: pickRows.map((row) => ({ row, note: 'clean' })),
        edge: 1.5,
        key_risk: 'late injury report',
        confidence: 0.6,
        row_risks: pickRows.map((row) => ({ row, key_risk: 'late injury report' }))
    });
    const recoveryOptions = {
        specialistPicks,
        slateText: slate,
        criticVerdictApproved: true,
        criticAuditFailed: false,
        criticBlanketVeto: false
    };

    it('recovers only critic-approved specialist rows when manager synthesis fails (critic R11, specialists R11+R24)', async () => {
        const manager = new Agent('Executive Manager', 'llama-3.3-70b-versatile', 'groq', 'mock-key');
        vi.spyOn(manager, 'run').mockRejectedValueOnce(new Error('manager provider failed'));
        const result = await executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            new SwarmContext(),
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks,
                criticVerdictApproved: true,
                criticScorecard: criticCard(['R11'])
            }
        );
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11']);
        expect(result.criticApproved).toBe(true);
        expect(result.wageringPass).toBe(false);
        expect(result.managerSynthesisRecovered).toBe(true);
    });

    it('recovers both proposed legs when the critic scorecard picked R11 and R24', () => {
        const result = buildManagerRecoveryFromSpecialists({
            ...recoveryOptions,
            criticScorecard: criticCard(['R11', 'R24'])
        });
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
        expect(result.criticApproved).toBe(true);
        expect(result.managerSynthesisRecovered).toBe(true);
    });

    it('refuses recovery when critic approval is only a boolean with no row allowlist', () => {
        const result = buildManagerRecoveryFromSpecialists({ ...recoveryOptions });
        expect(result).toBeNull();
    });

    it('keeps critic unavailable, blanket veto, and explicit veto fail-closed', () => {
        expect(buildManagerRecoveryFromSpecialists({
            ...recoveryOptions,
            criticScorecard: criticCard(['R11']),
            criticAuditFailed: true
        })).toBeNull();
        expect(buildManagerRecoveryFromSpecialists({
            ...recoveryOptions,
            criticScorecard: criticCard(['R11']),
            criticBlanketVeto: true
        })).toBeNull();
        expect(buildManagerRecoveryFromSpecialists({
            ...recoveryOptions,
            criticScorecard: criticCard(['R11']),
            criticVerdictApproved: false,
            existing: { criticApproved: true }
        })).toBeNull();
    });
});

describe('L83 manager synthesis deadline and hung-provider failover', () => {
    const lbStub: any = {
        calculateScore: () => 0,
        executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn()
    };
    const managerOk = JSON.stringify({
        ui_title: 'Manager ok',
        summary: 'failover summary',
        analysis: 'failover summary',
        picks: [],
        criticApproved: true,
        wageringPass: false,
        pass: false,
        components: []
    });
    const slate = 'event_id=nba-40191000 | sport=basketball_nba | Away @ Home | options: R11 ML CC(+131), R24 SPR TR -5.5(-110)';

    beforeEach(() => {
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
    });

    afterEach(() => {
        ProviderRegistry.register(new NvidiaAdapter());
        ProviderRegistry.register(new CloudflareAdapter());
        globalProviderLimiter.reset();
        globalTokenBudgetManager.reset();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('L83: hung NVIDIA lightning synthesis fails over to the backup and finishes within the per-call timeout', async () => {
        vi.useFakeTimers();
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let primaryCalls = 0;
        let primaryTimeoutMs: number | undefined;
        let backupCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call(opts: any) {
                primaryCalls++;
                primaryTimeoutMs = opts.timeoutMs;
                await new Promise<void>((_, reject) => {
                    setTimeout(() => {
                        reject(new Error(`[TIMEOUT] nvidia simulated hang after ${opts.timeoutMs}ms`));
                    }, opts.timeoutMs);
                });
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call() {
                backupCalls++;
                return managerOk;
            }
        } as any);

        const manager = new Agent(
            'Manager Node',
            'nvidia/nemotron-3.5-lightning-30b-a3b',
            'nvidia',
            'nvapi-test',
            undefined,
            [{ provider: 'cloudflare' as any, modelName: 'cf-manager-model', apiKey: 'cf-test' }],
            lbStub,
            'manager'
        );
        manager.preserveFallbackOrder = true;
        const context = new SwarmContext();
        const pending = executeManagerSynthesis(
            manager,
            'Task:\n<user_task>\nSynthesize slate\n</user_task>',
            context,
            undefined,
            true
        );

        await vi.advanceTimersByTimeAsync(MANAGER_SYNTHESIS_CALL_TIMEOUT_MS);
        const result: any = await pending;

        expect(primaryCalls).toBe(1);
        expect(primaryTimeoutMs).toBeDefined();
        expect(primaryTimeoutMs!).toBeLessThanOrEqual(MANAGER_SYNTHESIS_CALL_TIMEOUT_MS);
        expect(primaryTimeoutMs!).toBe(75_000);
        expect(backupCalls).toBe(1);
        expect(result.summary).toContain('failover summary');
        expect(
            context.events.some(
                (e) =>
                    e.action === 'Provider Failover Triggered' &&
                    (e as any).failover?.fromProvider === 'nvidia' &&
                    (e as any).failover?.toProvider === 'cloudflare'
            )
        ).toBe(true);
    });

    it('L83: hung primary plus hung backup stops at the manager total deadline, stays under 240s, and recovers specialist picks', async () => {
        vi.useFakeTimers();
        vi.setSystemTime(0);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        let primaryCalls = 0;
        let backupCalls = 0;
        ProviderRegistry.register({
            providerName: 'nvidia',
            async call(opts: any) {
                primaryCalls++;
                await new Promise<void>((_, reject) => {
                    setTimeout(() => {
                        reject(new Error(`[TIMEOUT] nvidia simulated hang after ${opts.timeoutMs}ms`));
                    }, opts.timeoutMs);
                });
            }
        } as any);
        ProviderRegistry.register({
            providerName: 'cloudflare',
            async call(opts: any) {
                backupCalls++;
                await new Promise<void>((_, reject) => {
                    const abort = () => reject(Object.assign(new Error('manager_synthesis_timeout'), { name: 'AbortError' }));
                    if (opts.signal?.aborted) abort();
                    else opts.signal?.addEventListener('abort', abort, { once: true });
                });
            }
        } as any);

        const manager = new Agent(
            'Manager Node',
            'nvidia/nemotron-3.5-lightning-30b-a3b',
            'nvidia',
            'nvapi-test',
            undefined,
            [{ provider: 'cloudflare' as any, modelName: 'cf-manager-model', apiKey: 'cf-test' }],
            lbStub,
            'manager'
        );
        manager.preserveFallbackOrder = true;
        const context = new SwarmContext();
        const runController = new AbortController();
        Object.defineProperty(runController.signal, 'deadlineAt', {
            value: Date.now() + 240_000,
            enumerable: false,
            configurable: true
        });
        (context as any).abortSignal = runController.signal;
        const specialistPicks = [
            { row: 'R11', side: 'ML CC(+131)', eventId: 'nba-40191000', market: 'moneyline', reason: 'R11 row supports CC moneyline.' }
        ];
        const pending = executeManagerSynthesis(
            manager,
            `Task:\n<user_task>\nSynthesize slate\n</user_task>\n${slate}`,
            context,
            undefined,
            true,
            undefined,
            undefined,
            {
                rawBoard: slate,
                specialistPicks,
                criticVerdictApproved: true,
                criticScorecard: {
                    seat: 'critic',
                    status: 'ok',
                    picks: [{ row: 'R11', note: 'clean' }],
                    edge: 1.5,
                    key_risk: 'late injury report',
                    confidence: 0.6
                }
            }
        );

        await vi.advanceTimersByTimeAsync(MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS);
        const result: any = await pending;

        expect(Date.now()).toBeLessThanOrEqual(MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS);
        expect(Date.now()).toBeLessThan(240_000);
        expect(primaryCalls).toBe(1);
        expect(backupCalls).toBe(1);
        expect(result.managerSynthesisRecovered).toBe(true);
        expect(result.picks.map((p: any) => p.row)).toEqual(['R11']);
    });
});
