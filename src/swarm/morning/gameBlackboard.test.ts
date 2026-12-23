import { describe, it, expect, afterEach, vi } from 'vitest';
import {
    runMorningSlate,
    resetMorningSingleFlight,
    createMorningClaimStore
} from './index.ts';
import type { SlateGame } from './types.ts';
import {
    MORNING_GAME_BLACKBOARD_ENV,
    MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV,
    MORNING_GAME_BLACKBOARD_MAX_CHARS,
    MORNING_GAME_BLACKBOARD_PERSIST_MAX_CHARS,
    isMorningGameBlackboardEnabled,
    readMorningGameBlackboardMaxGames,
    createGameBlackboard,
    addGameBlackboardFact,
    addGameBlackboardToolFacts,
    recordProposerBlackboardStage,
    recordCriticBlackboardStage,
    recordJudgeBlackboardStage,
    normalizeGameBlackboard,
    getGameBlackboardSize,
    getGameBlackboardStats,
    renderProposerBlackboardView,
    renderCriticBlackboardView,
    renderJudgeBlackboardView,
    buildGameBlackboardPersistence,
    formatGameBlackboardLog
} from './gameBlackboard.ts';
import { formatGameToColumnar } from './judgePrompt.ts';
import { compileSynthesisPrompt } from '../engine/synthesisPipeline.ts';
import { createAnalystExecutor } from '../engine/analystExecution.ts';
import { isScorecardMode } from '../engine/scorecard.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';

const game: SlateGame = {
    eventId: 'nfl-g1',
    sport: 'football',
    league: 'nfl',
    homeTeam: 'Home g1',
    awayTeam: 'Away g1',
    commenceTime: '2026-10-15T18:00:00Z',
    gameDate: '2026-10-15',
    weatherSnapshot: null,
    oddsSnapshot: { spread: -3, overUnder: 48, details: 'HOME -3.0' }
};

const espnEvent = (id: string) => ({
    id,
    date: '2026-10-15T18:00:00Z',
    competitions: [
        {
            competitors: [
                { homeAway: 'home', team: { displayName: `Home ${id}` } },
                { homeAway: 'away', team: { displayName: `Away ${id}` } }
            ],
            odds: [{ details: 'HOME -3.0', spread: -3, overUnder: 48 }]
        }
    ]
});

function makeFetch(events: any[], writes: any[]): typeof fetch {
    return vi.fn().mockImplementation(async (url: string, init?: any) => {
        const u = String(url);
        if (u.includes('/sports/football/nfl/')) {
            return new Response(JSON.stringify({ events }), { status: 200 });
        }
        if (u.includes('apis/site/v2/sports/')) {
            return new Response(JSON.stringify({ events: [] }), { status: 200 });
        }
        if (u.includes('supabase.co')) {
            if (init?.method && init.method !== 'GET') {
                let body: any = init.body;
                try {
                    body = JSON.parse(String(init.body));
                } catch {
                    /* raw */
                }
                if (u.includes('game_judgments')) writes.push(body);
                return new Response(null, { status: 201 });
            }
            return new Response('[]', { status: 200 });
        }
        return new Response(null, { status: 201 });
    }) as any;
}

const VALID_V2 = {
    side: 'home',
    projMargin: 4,
    projTotal: 50,
    totalLean: 'over',
    confidence: 0.6,
    reasons: ['Home offense is strong [F1]']
};

const BASE_ENV = {
    GEMINI_API_KEY: 'test-key',
    JUDGMENT_SCHEMA_V2: '1',
    SUPABASE_URL: 'https://mock.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 's'
};

afterEach(() => {
    resetMorningSingleFlight();
    vi.restoreAllMocks();
});

describe('AG7 GameBlackboard module', () => {
    it('is default off, reads the flag, and defaults the pilot cap to 3', () => {
        expect(isMorningGameBlackboardEnabled({})).toBe(false);
        expect(isMorningGameBlackboardEnabled({ [MORNING_GAME_BLACKBOARD_ENV]: '0' })).toBe(false);
        expect(isMorningGameBlackboardEnabled({ [MORNING_GAME_BLACKBOARD_ENV]: 'true' })).toBe(true);
        expect(isMorningGameBlackboardEnabled({ [MORNING_GAME_BLACKBOARD_ENV]: '1' })).toBe(true);
        expect(readMorningGameBlackboardMaxGames({})).toBe(3);
        expect(readMorningGameBlackboardMaxGames({ [MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV]: '7' })).toBe(7);
        expect(readMorningGameBlackboardMaxGames({ [MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV]: 'bad' })).toBe(3);
    });

    it('creates game and pregame facts with stable ids', () => {
        const board = createGameBlackboard(game, {
            lineMovement: null,
            teamHistory: null,
            formattedBlock: 'Line Movement: Side Steam: home_steam\nTeam Calibration: sample=5'
        } as any);
        expect(board.facts[0]?.id).toBe('F1');
        expect(board.facts[0]?.kind).toBe('game');
        expect(board.facts[0]?.text).toContain('event_id=nfl-g1');
        expect(board.facts[0]?.text).toContain('Away g1 @ Home g1');
        expect(board.facts[1]?.kind).toBe('market');
        expect(board.facts.some((f) => f.kind === 'pregame' && f.text.includes('home_steam'))).toBe(true);
        expect(board.game.postedSpread).toBe(-3);
        expect(board.game.postedTotal).toBe(48);
    });

    it('shares the same fact id across proposer claim, critic verdict and judge output', async () => {
        const board = createGameBlackboard(game, {
            formattedBlock: 'Line Movement: Side Steam: home_steam'
        } as any);
        const factId = board.facts[0]!.id;
        recordProposerBlackboardStage(board, {
            seat: 'a1',
            role: 'Quant Proposer',
            inputLength: 400,
            report: { summary: 'Home offense is strong' },
            rawOutput: JSON.stringify({
                claims: [{ text: 'Home offense is strong', factIds: [factId], status: 'supported' }]
            })
        });
        const claim = board.claims.find((c) => c.factIds.includes(factId));
        expect(claim).toBeTruthy();
        expect(claim?.status).toBe('supported');

        recordCriticBlackboardStage(board, {
            seat: 'critic',
            role: 'Risk Critic',
            inputLength: 500,
            report: { pass: true, verdict: 'approve', summary: 'approve' },
            rawOutput: JSON.stringify({
                claimVerdicts: [{ claimId: claim!.id, status: 'supported', reason: `Matches ${factId}`, factIds: [factId] }],
                vetoes: []
            })
        });
        const verdict = board.claimVerdicts.find((v) => v.claimId === claim!.id);
        expect(verdict?.factIds).toContain(factId);

        recordJudgeBlackboardStage(board, {
            seat: 'manager',
            inputLength: 700,
            output: { reasons: [`Home offense is strong [${factId}]`] }
        });
        const judgeEntry = board.stageLog.find((s) => s.stage === 'judge');
        expect(judgeEntry?.factIds).toContain(factId);

        const persistence = buildGameBlackboardPersistence(board);
        expect(persistence).toBeTruthy();
        expect(persistence?.summary).toContain(`judgeRefs=${factId}`);
        expect(persistence?.summary).toContain(`consulted=${factId}`);
        expect(persistence?.stageLog.some((s) => s.stage === 'judge' && s.factIds?.includes(factId))).toBe(true);
        // Persist only compact summary + stage log, not the full board.
        expect(Object.keys(persistence!).sort()).toEqual(['stageLog', 'summary']);
    });

    it('keeps a vetoed claim out of the judge view while critic view carries the claims table', () => {
        const board = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any);
        const toolFactId = addGameBlackboardFact(board, {
            kind: 'tool',
            source: 'tool:get_injury_and_roster_delta',
            text: 'Away injury report has no hidden injury listing',
            confidence: 0.9
        })!;
        recordProposerBlackboardStage(board, {
            seat: 'a1',
            inputLength: 300,
            report: { summary: 'Home offense is elite' },
            rawOutput: JSON.stringify({
                claims: [
                    { text: 'Home offense is elite', factIds: ['F1'], status: 'supported' },
                    { text: 'Away has hidden injury', factIds: [toolFactId], status: 'supported' }
                ]
            })
        });
        const criticView = renderCriticBlackboardView(board);
        expect(criticView).toContain('C1');
        expect(criticView).toContain('C2');
        expect(criticView).toContain(toolFactId);

        recordCriticBlackboardStage(board, {
            seat: 'critic',
            inputLength: 300,
            report: { pass: false, verdict: 'veto C2' },
            rawOutput: JSON.stringify({
                claimVerdicts: [
                    { claimId: 'C1', status: 'supported', reason: 'F1 backs it', factIds: ['F1'] },
                    { claimId: 'C2', status: 'conflict', reason: `${toolFactId} does not support away hidden injury`, factIds: [toolFactId] }
                ],
                vetoes: [{ claimId: 'C2', text: 'Veto C2: Away has hidden injury', factIds: [toolFactId] }]
            })
        });

        const judgeView = renderJudgeBlackboardView(board);
        expect(judgeView).toContain('CONFIRMED FACTS');
        expect(judgeView).toContain('F1');
        expect(judgeView).toContain('CRITIC VERDICTS');
        expect(judgeView).toContain('VETO C2');
        expect(judgeView).not.toContain('Away has hidden injury');
        expect(judgeView).not.toContain('Away injury report has no hidden injury listing');
    });

    it('keeps the board and rendered views within the size cap', () => {
        const board = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any, {
            maxChars: 1400
        });
        for (let i = 0; i < 25; i++) {
            addGameBlackboardFact(board, {
                kind: 'tool',
                source: `tool:test_${i}`,
                text: `Long tool evidence ${i} ${'detail '.repeat(40)}`,
                confidence: 0.9
            });
            addGameBlackboardToolFacts(board, [
                { tool: 'get_matchup_fundamentals', eventId: game.eventId, summary: `More evidence ${i} ${'x'.repeat(180)}` }
            ]);
            recordProposerBlackboardStage(board, {
                seat: 'a1',
                inputLength: 1000,
                report: { summary: `Claim ${i} ${'y'.repeat(160)}` },
                rawOutput: JSON.stringify({ claims: [{ text: `Claim ${i}`, factIds: ['F1'], status: 'supported' }] })
            });
            recordCriticBlackboardStage(board, {
                seat: 'critic',
                inputLength: 1000,
                report: { pass: true, verdict: 'approve' },
                rawOutput: JSON.stringify({ claimVerdicts: [{ claimId: 'C1', status: 'supported', factIds: ['F1'] }] })
            });
            recordJudgeBlackboardStage(board, {
                seat: 'manager',
                inputLength: 1000,
                output: { reasons: [`Claim ${i} [F1]`] }
            });
        }
        expect(getGameBlackboardSize(board)).toBeLessThanOrEqual(1400);
        expect(renderProposerBlackboardView(board, 'a1', { maxChars: 300 }).length).toBeLessThanOrEqual(300);
        expect(renderCriticBlackboardView(board, { maxChars: 300 }).length).toBeLessThanOrEqual(300);
        expect(renderJudgeBlackboardView(board, { maxChars: 300 }).length).toBeLessThanOrEqual(300);
        const persistence = buildGameBlackboardPersistence(board);
        expect(persistence).toBeTruthy();
        expect(JSON.stringify(persistence).length).toBeLessThanOrEqual(MORNING_GAME_BLACKBOARD_PERSIST_MAX_CHARS);
    });

    it('keeps stage parsing working when the model leaves board fields empty', () => {
        const board = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any);
        recordProposerBlackboardStage(board, {
            seat: 'a1',
            inputLength: 120,
            report: { summary: 'Fallback claim from summary', insights: [] },
            rawOutput: JSON.stringify({ side: 'home', summary: 'Fallback claim from summary', claims: [] })
        });
        expect(board.claims).toHaveLength(1);
        expect(board.claims[0]?.text).toBe('Fallback claim from summary');
        expect(board.claims[0]?.status).toBe('unsupported');

        recordCriticBlackboardStage(board, {
            seat: 'critic',
            inputLength: 120,
            report: { pass: true, verdict: 'approve', summary: 'approve' },
            rawOutput: JSON.stringify({ criticApproved: true, pass: true, verdict: 'approve', flags: [] })
        });
        expect(board.stageLog.some((s) => s.stage === 'critic')).toBe(true);
        expect(() => recordCriticBlackboardStage(board, {
            seat: 'critic',
            rawOutput: 'not json',
            report: {}
        })).not.toThrow();
    });

    it('falls back safely on malformed or empty boards', () => {
        const malformed: any[] = [null, undefined, 'bad', [], { facts: 'bad' }, { facts: [] }, { facts: [{ id: 'F1' }] }];
        for (const input of malformed) {
            expect(normalizeGameBlackboard(input)).toBeUndefined();
            expect(renderProposerBlackboardView(input, 'a1')).toBe('');
            expect(renderCriticBlackboardView(input)).toBe('');
            expect(renderJudgeBlackboardView(input)).toBe('');
            expect(buildGameBlackboardPersistence(input)).toBeUndefined();
            expect(getGameBlackboardStats(input).factCount).toBe(0);
            expect(() => recordProposerBlackboardStage(input, { seat: 'a1', rawOutput: '{}' })).not.toThrow();
            expect(() => recordCriticBlackboardStage(input, { seat: 'critic', rawOutput: '{}' })).not.toThrow();
            expect(() => recordJudgeBlackboardStage(input, { output: { reasons: ['[F1]'] } })).not.toThrow();
            expect(formatGameBlackboardLog('nfl-g1', input)).toContain('boardChars=0');
        }
    });

    it('shows proposers game/pregame facts, critic the claims table, and judge only confirmed facts/conflicts/verdicts', () => {
        const board = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any);
        recordProposerBlackboardStage(board, {
            seat: 'a1',
            inputLength: 200,
            report: { summary: 'Home form edge' },
            rawOutput: JSON.stringify({ claims: [{ text: 'Home form edge', factIds: ['F1'], status: 'supported' }] })
        });
        const proposerView = renderProposerBlackboardView(board, 'a1');
        expect(proposerView).toContain('[F1]');
        expect(proposerView).toContain('home_steam');
        expect(proposerView).not.toContain('Home form edge');

        const criticView = renderCriticBlackboardView(board);
        expect(criticView).toContain('CLAIMS:');
        expect(criticView).toContain('C1');
        expect(criticView).toContain('F1');

        const judgeView = renderJudgeBlackboardView(board);
        expect(judgeView).toContain('CONFIRMED FACTS');
        expect(judgeView).toContain('F1');
        expect(judgeView).not.toContain('CLAIMS:');
        expect(judgeView).not.toContain('Home form edge');
    });

    it('keeps chat scorecardMode unchanged for chat and morning_judge', () => {
        expect(isScorecardMode({}, { scorecardMode: true })).toBe(true);
        expect(isScorecardMode({ scorecardMode: false }, { scorecardMode: true })).toBe(false);
        expect(isScorecardMode({}, { scorecardMode: true, responseSchema: 'morning_judge' })).toBe(false);
        expect(isScorecardMode({ scorecardMode: true }, { responseSchema: 'morning_judge' })).toBe(false);
    });
});

describe('AG7 morning engine/seat integration', () => {
    it('injects scoped views into proposer and critic prompts and records their claims/verdicts', async () => {
        const board = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any);
        const chunk = formatGameToColumnar(game);
        const context = new SwarmContext();
        const settings: any = {
            responseSchema: 'morning_judge',
            disableMemoryRetrieval: true,
            systemPrompts: {
                a1: 'ROLE BRIEF: You are the Quant Proposer.',
                'Quant Proposer': 'ROLE BRIEF: You are the Quant Proposer.'
            },
            morningGameBlackboard: board
        };
        const executeAnalyst = createAnalystExecutor({
            task: 'EVENT: Away g1 @ Home g1\nSPORT: football\nCOMMENCE: 2026-10-15T18:00:00Z',
            chunks: [chunk],
            profile: {},
            historicalContext: '',
            targetAppId: 'duelodds',
            settings,
            context,
            toolRegistry: new ToolRegistry([]),
            analystClusterMap: new Map(),
            bypassCache: true,
            disableAdHocTools: true,
            disableMemoryRetrieval: true,
            eventIds: [game.eventId]
        } as any);

        let proposerPrompt = '';
        let proposerInstruction = '';
        let criticPrompt = '';
        let criticInstruction = '';
        const proposer = {
            id: 'a1',
            role: 'Quant Proposer',
            provider: 'gemini',
            modelName: 'test-model',
            setSystemInstruction: vi.fn((value: string) => { proposerInstruction = value; }),
            async run(value: string, _ctx: unknown, config: any) {
                proposerPrompt = value;
                if (config?.systemInstruction) proposerInstruction = config.systemInstruction;
                return JSON.stringify({
                    side: 'home',
                    projMargin: 4,
                    projTotal: 50,
                    totalLean: 'over',
                    confidence: 0.6,
                    reasons: ['Home offense [F1]'],
                    summary: 'Home offense is strong',
                    insights: [],
                    anomalies: [],
                    claims: [{ text: 'Home offense is strong', factIds: ['F1'], status: 'supported' }]
                });
            }
        };
        const critic = {
            id: 'critic',
            role: 'Risk Critic',
            provider: 'gemini',
            modelName: 'test-model',
            setSystemInstruction: vi.fn((value: string) => { criticInstruction = value; }),
            async run(value: string, _ctx: unknown, config: any) {
                criticPrompt = value;
                if (config?.systemInstruction) criticInstruction = config.systemInstruction;
                return JSON.stringify({
                    criticApproved: true,
                    pass: true,
                    verdict: 'approve',
                    summary: 'approve',
                    flags: [],
                    claimVerdicts: [{ claimId: 'C1', status: 'supported', reason: 'F1 backs it', factIds: ['F1'] }],
                    vetoes: []
                });
            }
        };

        const proposerResult = await executeAnalyst(proposer as any, chunk, 0);
        expect(proposerResult).toBeTruthy();
        expect(proposerPrompt).toContain('Game Blackboard facts for a1');
        expect(proposerPrompt).toContain('[F1]');
        expect(proposerPrompt).toContain('home_steam');
        expect(proposerInstruction).toContain('ROLE BRIEF');
        expect(proposerInstruction).toContain('BLACKBOARD RULE');
        expect(board.claims.some((c) => c.id === 'C1' && c.factIds.includes('F1'))).toBe(true);

        const criticResult = await executeAnalyst(critic as any, chunk, 0, {
            summaryText: 'Quant Proposer proposed Home offense is strong [F1]',
            targetGameIds: [game.eventId],
            proposerReports: [proposerResult],
            proposedPicks: []
        } as any);
        expect(criticResult).toBeTruthy();
        expect(criticPrompt).toContain('Game Blackboard for critic audit');
        expect(criticPrompt).toContain('C1');
        expect(criticInstruction).toContain('BLACKBOARD RULE');
        expect(board.claimVerdicts.some((v) => v.claimId === 'C1' && v.factIds.includes('F1'))).toBe(true);
    });

    it('replaces raw reports with the judge view in compileSynthesisPrompt and falls back when board is malformed', () => {
        const manager = new Agent('GodView Compiler', 'mock-model', 'gemini', 'mock-key');
        const analyst = new Agent('Quant Proposer', 'mock-model', 'gemini', 'mock-key');
        const validBoard = createGameBlackboard(game, { formattedBlock: 'Line Movement: Side Steam: home_steam' } as any);
        recordProposerBlackboardStage(validBoard, {
            seat: 'a1',
            inputLength: 100,
            report: { summary: 'Home offense is strong' },
            rawOutput: JSON.stringify({ claims: [{ text: 'Home offense is strong', factIds: ['F1'], status: 'supported' }] })
        });
        recordCriticBlackboardStage(validBoard, {
            seat: 'critic',
            inputLength: 100,
            report: { pass: true, verdict: 'approve' },
            rawOutput: JSON.stringify({
                claimVerdicts: [{ claimId: 'C1', status: 'supported', factIds: ['F1'] }]
            })
        });
        const rawReportMarker = 'RAW_SEAT_REPORT_SHOULD_NOT_REACH_JUDGE';
        const compiled = compileSynthesisPrompt({
            task: 'Judge nfl-g1 Away g1 @ Home g1',
            rawInput: formatGameToColumnar(game),
            analysts: [analyst],
            managerAgent: manager,
            allAnalystReports: [[{ role: 'Quant Proposer', summary: rawReportMarker, insights: [rawReportMarker] }]],
            clusterDigests: {},
            historicalContext: '',
            settings: { responseSchema: 'morning_judge', morningGameBlackboard: validBoard },
            context: new SwarmContext(),
            params: { task: 'Judge nfl-g1 Away g1 @ Home g1' } as any,
            bypassCache: true
        });
        expect(compiled.effectiveDynamicPrompt).toContain('Game Blackboard (confirmed facts, unresolved conflicts, critic verdicts):');
        expect(compiled.effectiveDynamicPrompt).toContain('[F1]');
        expect(compiled.effectiveDynamicPrompt).not.toContain(rawReportMarker);
        expect(compiled.effectiveCompiledReports).toContain('CONFIRMED FACTS');

        const malformed = compileSynthesisPrompt({
            task: 'Judge nfl-g1 Away g1 @ Home g1',
            rawInput: formatGameToColumnar(game),
            analysts: [analyst],
            managerAgent: manager,
            allAnalystReports: [[{ role: 'Quant Proposer', summary: rawReportMarker, insights: [rawReportMarker] }]],
            clusterDigests: {},
            historicalContext: '',
            settings: { responseSchema: 'morning_judge', morningGameBlackboard: { facts: 'bad', claims: null } as any },
            context: new SwarmContext(),
            params: { task: 'Judge nfl-g1 Away g1 @ Home g1' } as any,
            bypassCache: true
        });
        expect(malformed.effectiveDynamicPrompt).toContain(rawReportMarker);
        expect(malformed.effectiveDynamicPrompt).not.toContain('Game Blackboard (confirmed facts, unresolved conflicts, critic verdicts):');
    });
});

describe('AG7 morning slate wiring', () => {
    it('flag-off workflow settings and snapshot match current behavior (no board)', async () => {
        const writesOff: any[] = [];
        const capturesOff: any[] = [];
        const executeOff = vi.fn(async (p: any) => {
            capturesOff.push(p.settings);
            return { workflowId: 'wf-1', finalAnalysis: JSON.stringify(VALID_V2) };
        });
        const resOff = await runMorningSlate({
            dateInput: '2026-10-15',
            env: { ...BASE_ENV, [MORNING_GAME_BLACKBOARD_ENV]: '0' },
            fetchFn: makeFetch([espnEvent('nfl-g1')], writesOff),
            executeWorkflowFn: executeOff as any,
            claims: createMorningClaimStore()
        });
        expect(resOff.judged).toBe(1);
        expect(capturesOff[0]).not.toHaveProperty('morningGameBlackboard');
        expect(writesOff[0].model_snapshot).not.toHaveProperty('game_blackboard');

        const writesBase: any[] = [];
        const capturesBase: any[] = [];
        const executeBase = vi.fn(async (p: any) => {
            capturesBase.push(p.settings);
            return { workflowId: 'wf-1', finalAnalysis: JSON.stringify(VALID_V2) };
        });
        const resBase = await runMorningSlate({
            dateInput: '2026-10-15',
            env: { ...BASE_ENV },
            fetchFn: makeFetch([espnEvent('nfl-g1')], writesBase),
            executeWorkflowFn: executeBase as any,
            claims: createMorningClaimStore()
        });
        expect(resBase.judged).toBe(1);
        expect(capturesBase[0]).not.toHaveProperty('morningGameBlackboard');
        const normalizeMorningRecordTimestamp = (snapshot: any) => ({
            ...snapshot,
            morning_record: snapshot?.morning_record
                ? { ...snapshot.morning_record, recordedAt: '<timestamp>' }
                : snapshot?.morning_record
        });
        expect(normalizeMorningRecordTimestamp(writesOff[0].model_snapshot)).toEqual(
            normalizeMorningRecordTimestamp(writesBase[0].model_snapshot)
        );
        expect(writesOff[0].model_snapshot.morning_record).toBeDefined();
        expect(writesOff[0].reasons).toEqual(writesBase[0].reasons);
        expect(writesOff[0].side).toBe(writesBase[0].side);
    });

    it('persists compact summary/stage log for a flag-on game and logs size/stage counts', async () => {
        const writes: any[] = [];
        const boards: any[] = [];
        const logs: string[] = [];
        vi.spyOn(console, 'log').mockImplementation((...args: any[]) => { logs.push(args.map(String).join(' ')); });
        const execute = vi.fn(async (p: any) => {
            const board = p.settings?.morningGameBlackboard;
            expect(board).toBeTruthy();
            boards.push(board);
            recordProposerBlackboardStage(board, {
                seat: 'a1',
                role: 'Quant Proposer',
                inputLength: 400,
                report: { summary: 'Home offense is strong' },
                rawOutput: JSON.stringify({ claims: [{ text: 'Home offense is strong', factIds: ['F1'], status: 'supported' }] })
            });
            recordCriticBlackboardStage(board, {
                seat: 'critic',
                role: 'Risk Critic',
                inputLength: 500,
                report: { pass: true, verdict: 'approve', summary: 'approve' },
                rawOutput: JSON.stringify({
                    claimVerdicts: [{ claimId: 'C1', status: 'supported', reason: 'F1 backs it', factIds: ['F1'] }],
                    vetoes: []
                })
            });
            return { workflowId: 'wf-1', finalAnalysis: JSON.stringify(VALID_V2) };
        });
        const res = await runMorningSlate({
            dateInput: '2026-10-15',
            env: { ...BASE_ENV, [MORNING_GAME_BLACKBOARD_ENV]: '1' },
            fetchFn: makeFetch([espnEvent('nfl-g1')], writes),
            executeWorkflowFn: execute as any,
            claims: createMorningClaimStore()
        });
        expect(res.judged).toBe(1);
        expect(boards).toHaveLength(1);
        const board = boards[0];
        expect(board.claims[0].factIds).toEqual(['F1']);
        expect(board.claimVerdicts[0].factIds).toEqual(['F1']);
        const judgeStage = board.stageLog.find((s: any) => s.stage === 'judge');
        expect(judgeStage?.factIds).toContain('F1');

        const snapshot = writes[0].model_snapshot;
        expect(snapshot.game_blackboard).toBeTruthy();
        expect(Object.keys(snapshot.game_blackboard).sort()).toEqual(['stageLog', 'summary']);
        expect(snapshot.game_blackboard.summary).toContain('judgeRefs=F1');
        expect(snapshot.game_blackboard.summary).toContain('stages=proposer:1,critic:1,judge:1');
        expect(snapshot.game_blackboard.stageLog.some((s: any) => s.stage === 'judge' && s.factIds?.includes('F1'))).toBe(true);
        expect(writes[0].reasons).toEqual(['Home offense is strong [F1]']);
        expect(logs.some((line) => line.includes('[GameBlackboard]') && line.includes('boardChars=') && line.includes('stages=proposer:1,critic:1,judge:1'))).toBe(true);
    });

    it('pilot cap limits how many slate games use the board', async () => {
        const writes: any[] = [];
        const boardsByCall: Array<string | null> = [];
        const execute = vi.fn(async (p: any) => {
            boardsByCall.push(p.settings?.morningGameBlackboard?.eventId ?? null);
            return { workflowId: 'wf', finalAnalysis: JSON.stringify(VALID_V2) };
        });
        const events = ['g1', 'g2', 'g3', 'g4'].map((id) => espnEvent(id));
        const res = await runMorningSlate({
            dateInput: '2026-10-15',
            env: {
                ...BASE_ENV,
                [MORNING_GAME_BLACKBOARD_ENV]: '1',
                [MORNING_GAME_BLACKBOARD_MAX_GAMES_ENV]: '2'
            },
            fetchFn: makeFetch(events, writes),
            executeWorkflowFn: execute as any,
            claims: createMorningClaimStore()
        });
        expect(res.judged).toBe(4);
        expect(execute).toHaveBeenCalledTimes(4);
        expect(boardsByCall.slice(0, 2).every(Boolean)).toBe(true);
        expect(boardsByCall.slice(2).every((id) => id === null)).toBe(true);
        expect(boardsByCall.filter(Boolean)).toHaveLength(2);
        expect(writes.filter((w) => w.model_snapshot?.game_blackboard).length).toBe(2);
        expect(writes.filter((w) => !w.model_snapshot?.game_blackboard).length).toBe(2);
    });
});
