import { describe, expect, it } from 'vitest';
import {
    AFTERNOON_SEAT_SCOPE_FLAG,
    buildCriticPrompt,
    buildGapFillPrompt,
    buildManagerPrompt,
    buildSeatScopeEventContext,
    collectProposedLegs,
    isAfternoonSeatScopeActive,
    isAfternoonSeatScopeEnabled,
    parseCriticRisks,
    parseManagerDecision,
    priceFromLiveLines,
    priceMovedPastAccepted,
    recheckAcceptedLegPrices,
    runSeatScopedSynthesis,
    type ProposedLeg
} from './seatScope.ts';

const LEGS: ProposedLeg[] = [
    {
        legId: 'L1',
        row: 'R1',
        eventId: 'evt-1',
        game: 'BOS @ LAL',
        selection: 'BOS -2.5 (-110)',
        price: '-110',
        analystSeat: 'a1',
        analystRole: 'Quant Proposer',
        reason: 'Line value on the road favorite.',
        dossier: {
            keyNumbers: 'spread -2.5, total 221.5',
            injuries: 'LAL guard OUT',
            ratings: 'BOS 4th, LAL 12th',
            form: 'BOS 7-3 L10',
            weather: 'dome',
            lineMove: 'Steam toward BOS'
        }
    },
    {
        legId: 'L2',
        row: 'R2',
        eventId: 'evt-2',
        game: 'NYK @ MIA',
        selection: 'Under 215.5 (-110)',
        price: '-110',
        analystSeat: 'a2',
        analystRole: 'Market Proposer',
        reason: 'Pace and injury news lean under.',
        dossier: { keyNumbers: 'total 215.5', lineMove: 'total down 2 points' }
    },
    {
        legId: 'L3',
        row: 'R3',
        eventId: 'evt-3',
        game: 'KC @ BUF',
        selection: 'BUF -1.5 (-105)',
        price: '-105',
        analystSeat: 'a1',
        analystRole: 'Quant Proposer',
        reason: 'Home field and healthier offensive line.'
    }
];

const criticRisksJson = JSON.stringify({
    seat: 'critic',
    veto: true,
    status: 'no_play',
    legs: [
        {
            legId: 'L1',
            row: 'R1',
            severity: 'high',
            veto: true,
            pass: false,
            risks: [{ risk: 'Guard is out', severity: 'high', whyLegMayFail: 'Interior defense weakens', pass: false }]
        },
        { legId: 'L2', row: 'R2', severity: 'low', risks: [] },
        { legId: 'L3', row: 'R3', severity: 'medium', risks: [{ risk: 'Weather', severity: 'medium', whyLegMayFail: 'Wind affects kicks' }] }
    ]
});

describe('AFTERNOON_SEAT_SCOPE flag', () => {
    it('is default off and only on for exact 1/true', () => {
        expect(isAfternoonSeatScopeEnabled({})).toBe(false);
        expect(isAfternoonSeatScopeEnabled({ [AFTERNOON_SEAT_SCOPE_FLAG]: '0' })).toBe(false);
        expect(isAfternoonSeatScopeEnabled({ [AFTERNOON_SEAT_SCOPE_FLAG]: 'false' })).toBe(false);
        expect(isAfternoonSeatScopeEnabled({ [AFTERNOON_SEAT_SCOPE_FLAG]: '1' })).toBe(true);
        expect(isAfternoonSeatScopeEnabled({ [AFTERNOON_SEAT_SCOPE_FLAG]: 'true' })).toBe(true);
    });

    it('flag off means seat-scope path is not selected', () => {
        const env = { [AFTERNOON_SEAT_SCOPE_FLAG]: '0' };
        const seatScopeSelected = isAfternoonSeatScopeEnabled(env) && true;
        expect(seatScopeSelected).toBe(false);
        // The flag gate is the only switch: with it off the old scorecard path stays in place.
        expect(isAfternoonSeatScopeEnabled({})).toBe(false);
    });
});

describe('effective AFTERNOON_SEAT_SCOPE gate', () => {
    it('requires both the request flag and resolved scorecard mode', () => {
        expect(isAfternoonSeatScopeActive(undefined, true)).toBe(false);
        expect(isAfternoonSeatScopeActive({}, true)).toBe(false);
        expect(isAfternoonSeatScopeActive({ afternoonSeatScope: false }, true)).toBe(false);
        expect(isAfternoonSeatScopeActive({ afternoonSeatScope: true }, false)).toBe(false);
        expect(isAfternoonSeatScopeActive({ afternoonSeatScope: true }, true)).toBe(true);
    });
});

describe('critic seat scope', () => {
    it('prompt contains only the proposed legs and none of the other games', () => {
        const prompt = buildCriticPrompt({ legs: LEGS });
        expect(prompt).toContain('LEG L1');
        expect(prompt).toContain('LEG L2');
        expect(prompt).toContain('LEG L3');
        expect(prompt).toContain('Analyst stated reason: Line value on the road favorite.');
        expect(prompt).toContain('Price: -110');
        expect(prompt).toContain('Line move: Steam toward BOS');
        expect(prompt).not.toContain('PHI @ DAL');
        expect(prompt).not.toContain('Colorado Avalanche');
        expect(prompt).not.toContain('Full Board');
    });

    it('critic output is risks only and never a veto', () => {
        const parsed = parseCriticRisks(criticRisksJson, LEGS);
        const serialized = JSON.stringify(parsed).toLowerCase();
        expect(serialized).not.toContain('veto');
        expect(serialized).not.toContain('"pass"');
        expect(parsed.legs).toHaveLength(3);
        const l1 = parsed.legs.find((l) => l.legId === 'L1')!;
        expect(l1.severity).toBe('high');
        expect(l1.risks[0]!.risk).toBe('Guard is out');
        expect(l1.risks[0]!.whyLegMayFail).toBe('Interior defense weakens');
        expect(Object.keys(parsed)).toEqual(['seat', 'legs']);
    });

    it('drops critic entries for legs that were not proposed', () => {
        const parsed = parseCriticRisks(
            JSON.stringify({ legs: [{ legId: 'L99', row: 'R99', severity: 'high', risks: ['nope'] }] }),
            LEGS
        );
        expect(parsed.legs.map((l) => l.legId)).toEqual(['L1', 'L2', 'L3']);
        expect(parsed.legs.every((l) => l.risks.length === 0)).toBe(true);
    });
});

describe('manager seat scope', () => {
    it('prompt contains no board games it was not given proposals for', () => {
        const critic = parseCriticRisks(criticRisksJson, LEGS);
        const prompt = buildManagerPrompt({
            legs: LEGS,
            critic,
            targetLegs: 3,
            constraints: ['Same-game legs not allowed.']
        });
        expect(prompt).toContain('Requested parlay scope: 3 leg(s)');
        expect(prompt).toContain('Same-game legs not allowed.');
        expect(prompt).toContain('Analyst stated reason: Pace and injury news lean under.');
        expect(prompt).toContain('HIGH risk');
        expect(prompt).not.toContain('PHI @ DAL');
        expect(prompt).not.toContain('Colorado Avalanche');
        expect(prompt).not.toContain('FULL BOARD');
    });

    it('requires a reason when keeping a high-risk leg', () => {
        const critic = parseCriticRisks(criticRisksJson, LEGS);
        const withoutReason = parseManagerDecision(
            JSON.stringify({
                seat: 'manager',
                decisions: [
                    { legId: 'L1', row: 'R1', decision: 'accept', reason: 'I like it' },
                    { legId: 'L2', row: 'R2', decision: 'accept', reason: 'Good under' },
                    { legId: 'L3', row: 'R3', decision: 'accept', reason: 'Good side' }
                ],
                parlay: { legIds: ['L1', 'L2', 'L3'], reason: 'Best three' }
            }),
            { legs: LEGS, critic, targetLegs: 3 }
        );
        const l1 = withoutReason.decisions.find((d) => d.legId === 'L1')!;
        expect(l1.decision).toBe('decline');
        expect(withoutReason.parlay.legIds).not.toContain('L1');

        const withReason = parseManagerDecision(
            JSON.stringify({
                seat: 'manager',
                decisions: [
                    {
                        legId: 'L1',
                        row: 'R1',
                        decision: 'accept',
                        reason: 'I like it',
                        riskAcceptanceReason: 'The injury is already priced in and BOS bench depth covers it.'
                    },
                    { legId: 'L2', row: 'R2', decision: 'accept', reason: 'Good under' },
                    { legId: 'L3', row: 'R3', decision: 'accept', reason: 'Good side' }
                ],
                parlay: {
                    legIds: ['L1', 'L2', 'L3'],
                    reason: 'Best three',
                    riskAcceptanceReason: 'Accepts L1 injury risk because the line has not moved enough.'
                }
            }),
            { legs: LEGS, critic, targetLegs: 3 }
        );
        const acceptedL1 = withReason.decisions.find((d) => d.legId === 'L1')!;
        expect(acceptedL1.decision).toBe('accept');
        expect(acceptedL1.riskAcceptanceReason).toContain('priced in');
        expect(withReason.parlay.legIds).toEqual(['L1', 'L2', 'L3']);
    });

    it('ignores manager decisions on legs that were not proposed', () => {
        const critic = parseCriticRisks(criticRisksJson, LEGS);
        const decision = parseManagerDecision(
            JSON.stringify({
                decisions: [
                    { legId: 'L99', row: 'R99', decision: 'accept', reason: 'Unrelated game' },
                    { legId: 'L1', row: 'R1', decision: 'decline', reason: 'Too risky' }
                ]
            }),
            { legs: LEGS, critic, targetLegs: 3 }
        );
        expect(decision.decisions.some((d) => d.legId === 'L99')).toBe(false);
        expect(decision.acceptedLegIds).toEqual([]);
    });
});

const criticRun = async () => criticRisksJson;
const managerRun = (accepted: string[]) => async () =>
    JSON.stringify({
        seat: 'manager',
        decisions: LEGS.map((leg) => ({
            legId: leg.legId,
            row: leg.row,
            decision: accepted.includes(leg.legId) ? 'accept' : 'decline',
            reason: accepted.includes(leg.legId) ? 'Accepted' : 'Not in scope',
            ...(leg.legId === 'L1' && accepted.includes('L1')
                ? { riskAcceptanceReason: 'Accepts the high-risk injury because the price compensates.' }
                : {})
        })),
        parlay: {
            legIds: accepted,
            reason: 'Manager final call',
            ...(accepted.includes('L1') ? { riskAcceptanceReason: 'Accepts L1 high risk for value.' } : {})
        },
        needsSecondRound: accepted.length < 3
    });

describe('second analysis round', () => {
    it('runs at most once and marks accepted legs in the brief', async () => {
        const calls: string[] = [];
        const prompts: string[] = [];
        const result = await runSeatScopedSynthesis({
            targetLegs: 3,
            constraints: ['Same-game legs not allowed.'],
            round1Legs: LEGS,
            fullBoardText: 'FULL BOARD WITH ALL GAMES',
            runSeat: async (args) => {
                calls.push(`${args.seat}:${args.round}`);
                if (args.seat === 'critic') return criticRun();
                if (args.round === 1) return managerRun(['L2', 'L3'])();
                return JSON.stringify({
                    seat: 'manager',
                    decisions: [
                        { legId: 'L1', row: 'R1', decision: 'decline', reason: 'Not in scope' },
                        { legId: 'L2', row: 'R2', decision: 'accept', reason: 'Accepted' },
                        { legId: 'L3', row: 'R3', decision: 'accept', reason: 'Accepted' },
                        { legId: 'R2-L1', row: 'R10', decision: 'accept', reason: 'Gap filler accepted' }
                    ],
                    parlay: { legIds: ['L2', 'L3', 'R2-L1'], reason: 'Manager final call' },
                    needsSecondRound: false
                });
            },
            runAnalystRound2: async (prompt) => {
                calls.push('analysts:round2');
                prompts.push(prompt);
                return [
                    {
                        legId: 'X',
                        row: 'R10',
                        eventId: 'evt-10',
                        game: 'PHI @ DAL',
                        selection: 'Over 48.5 (-110)',
                        price: '-110',
                        analystSeat: 'a1',
                        reason: 'Gap filler total.',
                        round: 2
                    }
                ];
            }
        });
        expect(calls.filter((c) => c === 'analysts:round2')).toHaveLength(1);
        expect(calls.filter((c) => c === 'manager:2')).toHaveLength(1);
        expect(calls.filter((c) => c === 'critic:2')).toHaveLength(1);
        expect(result.metrics.secondRoundUsed).toBe(true);
        const briefPrompt = prompts[0]!;
        expect(briefPrompt).toContain('L2');
        expect(briefPrompt).toContain('L3');
        expect(briefPrompt).toContain('[DONE]');
        expect(briefPrompt).toContain('Manager brief');
        expect(briefPrompt).toContain('GAP FILLERS ONLY');
        expect(briefPrompt).toContain('FULL BOARD WITH ALL GAMES');
        expect(result.finalAnalysis.seatScope.acceptedLegIds).toEqual(['L2', 'L3', 'R2-L1']);
    });

    it('does not run a second round when the manager fills scope in round 1', async () => {
        const calls: string[] = [];
        let secondRound = 0;
        const result = await runSeatScopedSynthesis({
            targetLegs: 3,
            constraints: [],
            round1Legs: LEGS,
            runSeat: async (args) => {
                calls.push(`${args.seat}:${args.round}`);
                if (args.seat === 'critic') return criticRun();
                return managerRun(['L1', 'L2', 'L3'])();
            },
            runAnalystRound2: async () => {
                secondRound++;
                return [];
            }
        });
        expect(secondRound).toBe(0);
        expect(calls).toEqual(['critic:1', 'manager:1']);
        expect(result.metrics.secondRoundUsed).toBe(false);
        expect(result.metrics.callsWithoutSecondRound).toBe(4);
        expect(result.metrics.callsWithSecondRound).toBe(8);
    });
});

describe('scoped prompts trim lessons to fit provider budget', () => {
    const longLessons = 'Retrieved 40 relevant historical baselines from memory:\n' +
        Array.from({ length: 40 }, (_, i) => `[Baseline ${i + 1}]: Lesson ${i + 1} ${'detail '.repeat(85)}`).join('\n');

    it('fits a scoped critic prompt with a long lesson block under 5,600 chars, keeps top lessons, and runs the critic', async () => {
        const criticPrompts: string[] = [];
        const managerPrompts: string[] = [];
        const result = await runSeatScopedSynthesis({
            targetLegs: 3,
            constraints: ['Same-game legs not allowed.'],
            round1Legs: LEGS,
            historicalContext: longLessons,
            criticPromptMaxChars: 5600,
            managerPromptMaxChars: 5600,
            runSeat: async (args) => {
                expect(args.systemInstruction.length + args.prompt.length).toBeLessThanOrEqual(5600);
                if (args.seat === 'critic') {
                    criticPrompts.push(args.prompt);
                    return criticRisksJson;
                }
                managerPrompts.push(args.prompt);
                return managerRun(['L1', 'L2', 'L3'])();
            }
        });
        expect(criticPrompts).toHaveLength(1);
        expect(managerPrompts.length).toBeGreaterThan(0);
        const prompt = criticPrompts[0]!;
        expect(prompt).toContain('Lessons:');
        expect(prompt).toContain('[Baseline 1]:');
        expect(prompt).not.toContain('[Baseline 40]:');
        expect(prompt).toContain('PROPOSED LEGS - REVIEW ONLY THESE LEGS');
        expect(prompt).toContain('LEG L1');
        expect(prompt).toContain('Key numbers: spread -2.5, total 221.5');
        const metric = result.metrics.criticLessons!;
        expect(metric.totalLessons).toBe(40);
        expect(metric.keptLessons).toBeGreaterThan(0);
        expect(metric.keptLessons).toBeLessThan(40);
        expect(metric.droppedLessons).toBe(40 - metric.keptLessons);
        expect(metric.droppedLessonIds).toContain('Baseline 40');
        expect(metric.trimmed).toBe(true);
    });

    it('refuses a scoped critic prompt that cannot fit even with zero lessons and names the oversized part', () => {
        expect(() => buildCriticPrompt({
            legs: LEGS,
            lessons: longLessons,
            maxPromptChars: 500
        })).toThrow(/even with zero lessons; oversized part:/);
    });
});

describe('price re-check before lock', () => {
    it('reads the live board line, not the morning compact snapshot, before lock', async () => {
        const morningPayload = 'GAME evt-1 | BOS @ LAL | rows=R1:SPR BOS -2.5(-110) | morning: HOME conf=60% | FanDuel(fanduel): spread -2.5/2.5, total 221.5, ML -140/120';
        const liveBoard = 'event_id=evt-1 | sport=basketball_nba | BOS @ LAL | rows=R1:SPR BOS -2.5(-125),R2:SPR LAL +2.5(-110)';
        expect(priceFromLiveLines({ liveBoardData: liveBoard, data: morningPayload }, 'R1')).toBe('-125');
        expect(priceFromLiveLines({ data: morningPayload }, 'R1')).toBe('-110');

        const accepted = [{ legId: 'L1', row: 'R1', decision: 'accept' as const, reason: 'ok', severity: 'low' as const }];
        const res = await recheckAcceptedLegPrices({
            accepted,
            legsById: new Map([['L1', LEGS[0]!]]),
            latestPriceForRow: (row) => priceFromLiveLines({ liveBoardData: liveBoard, data: morningPayload }, row)
        });
        expect(res.accepted).toHaveLength(0);
        expect(res.dropped[0]!.reason).toContain('-110 to -125');
    });

    it('detects a moved price and drops a leg that a quick look does not clear', async () => {
        expect(priceMovedPastAccepted('-110', '-110')).toBe(false);
        expect(priceMovedPastAccepted('-110', '-125')).toBe(true);
        expect(priceMovedPastAccepted('-110', undefined)).toBe(true);
        const critic = parseCriticRisks(criticRisksJson, LEGS);
        const decision = parseManagerDecision(
            JSON.stringify({
                decisions: [
                    { legId: 'L1', row: 'R1', decision: 'accept', reason: 'ok', riskAcceptanceReason: 'Value still good.' },
                    { legId: 'L2', row: 'R2', decision: 'accept', reason: 'ok' },
                    { legId: 'L3', row: 'R3', decision: 'accept', reason: 'ok' }
                ],
                parlay: { legIds: ['L1', 'L2', 'L3'], reason: '3 legs', riskAcceptanceReason: 'Value still good.' }
            }),
            { legs: LEGS, critic, targetLegs: 3 }
        );
        const legsById = new Map(LEGS.map((l) => [l.legId, l]));
        const latest: Record<string, string> = { R1: '-110', R2: '-125', R3: '-105' };
        const result = await recheckAcceptedLegPrices({
            accepted: decision.decisions.filter((d) => d.decision === 'accept'),
            legsById,
            latestPriceForRow: (row) => latest[row],
            quickLook: async ({ leg }) => leg.legId === 'L1' // L2 moved and is not cleared
        });
        expect(result.dropped.map((d) => d.legId)).toEqual(['L2']);
        expect(result.dropped[0]!.reason).toContain('-110 to -125');
        expect(result.accepted.map((d) => d.legId)).toEqual(['L1', 'L3']);
    });

    it('rechecks a moved leg once and keeps it only if the quick look clears it', async () => {
        const accepted = [{ legId: 'L1', row: 'R1', decision: 'accept' as const, reason: 'ok', severity: 'low' as const }];
        const legs = new Map<string, ProposedLeg>([['L1', LEGS[0]!]]);
        let looks = 0;
        const res = await recheckAcceptedLegPrices({
            accepted,
            legsById: legs,
            latestPriceForRow: () => '-120',
            quickLook: async () => {
                looks++;
                return { accept: true, reason: 'Manager still likes it at -120.' };
            }
        });
        expect(looks).toBe(1);
        expect(res.rechecked[0]!.kept).toBe(true);
        expect(res.accepted).toHaveLength(1);
    });

    it('drops a leg with no current price snapshot instead of locking a stale price', async () => {
        const accepted = [{ legId: 'L1', row: 'R1', decision: 'accept' as const, reason: 'ok' }];
        const res = await recheckAcceptedLegPrices({
            accepted,
            legsById: new Map([['L1', LEGS[0]!]]),
            latestPriceForRow: () => undefined
        });
        expect(res.accepted).toHaveLength(0);
        expect(res.dropped[0]!.reason).toContain('stale price not locked');
    });

    it('drops a moved leg during full synthesis before lock', async () => {
        const result = await runSeatScopedSynthesis({
            targetLegs: 3,
            constraints: [],
            round1Legs: LEGS,
            runSeat: async (args) => (args.seat === 'critic' ? criticRun() : managerRun(['L1', 'L2', 'L3'])()),
            latestPriceForRow: (row) => (row === 'R3' ? '-130' : row === 'R1' ? '-110' : '-110')
        });
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L1', 'L2']);
        expect(result.finalAnalysis.seatScope.acceptedLegIds).not.toContain('L3');
        expect(result.priceRecheck.dropped.map((d) => d.legId)).toEqual(['L3']);
        expect(result.finalAnalysis.wageringPass).toBe(false);
    });
});

describe('seat-scope game key numbers from the unified dossier', () => {
    const entry = {
        eventId: 'nfl-401873140',
        matchup: 'Houston Texans @ Baltimore Ravens',
        sport: 'americanfootball_nfl',
        rows: 'R1:ML Houston Texans (-135) | R2:SPR Houston Texans +2.5',
        fundamentals: '[MATCHUP FUNDAMENTALS: nfl-401873140]\nHome (Baltimore Ravens): W-L 9-4 | PF/PA 25.0 / 19.0 | Net Margin 6.0 | L5: 4-1 WWWLW\nAway (Houston Texans): W-L 8-5 | PF/PA 23.0 / 21.0 | Net Margin 2.0 | L5: 3-2 WLWLW',
        injuries: '[INJURY & ROSTER DELTA: nfl-401873140]\nSummary: Houston Texans (1 OUT, 0 Q) vs Baltimore Ravens (0 OUT, 1 Q) | Health Balance: home_advantage | Away key OUTs: WR1',
        market: '[MARKET MOVEMENT: nfl-401873140 | spread] Open: home Baltimore Ravens -2.5 (-110) -> Current: home Baltimore Ravens -3.0 (-110) | Delta: -0.5\nSteam: TOWARD home Baltimore Ravens (-2.5 -> -3.0, 0.5 pts) | AGAINST away Houston Texans | Divergence: none',
        weather: 'Conditions: Clear | Temp: 44°F | Wind: 6 mph | Precip: 5%',
        pFinal: 0.58,
        edgeHurdle: 'edge >= 3%',
        hasDirectionalSteam: true,
        outCountDiff: -1,
        netMarginGap: 4.0,
        injuryStatus: 'available',
    } as any;

    it('feeds both critic and manager compact key numbers for the proposed leg event only', () => {
        const { gameByRow, dossierByEvent } = buildSeatScopeEventContext([entry]);
        expect(gameByRow.R2).toMatchObject({ eventId: 'nfl-401873140', game: 'Houston Texans @ Baltimore Ravens' });
        const legs = collectProposedLegs({
            scorecards: [
                {
                    seat: 'a1',
                    role: 'Quant Proposer',
                    picks: [{ row: 'R2', line: 'SPR Houston Texans +2.5 (-110)', price: '-110', reason: 'Houston run defense edge.' }],
                },
            ],
            citedRows: [],
            data: '',
            gameByRow,
            dossierByEvent,
        });
        expect(legs).toHaveLength(1);
        expect(legs[0]!.eventId).toBe('nfl-401873140');
        expect(legs[0]!.game).toBe('Houston Texans @ Baltimore Ravens');
        expect(legs[0]!.dossier?.form).toContain('Houston Texans: 8-5 net 2.0 L5 3-2');
        expect(legs[0]!.dossier?.injuries).toContain('Health Balance: home_advantage');
        expect(legs[0]!.dossier?.injuries).toContain('OUT count 1 vs 0');
        expect(legs[0]!.dossier?.lineMove).toContain('Steam: TOWARD home Baltimore Ravens');
        expect(legs[0]!.dossier?.pFinal).toBe('0.58');
        expect(legs[0]!.dossier?.edgeHurdle).toBe('edge >= 3%');
        expect(legs[0]!.dossier?.dataGaps).toBe('none reported');

        const criticPrompt = buildCriticPrompt({ legs });
        const managerPrompt = buildManagerPrompt({
            legs,
            critic: { seat: 'critic', legs: [{ legId: 'L1', row: 'R2', severity: 'low', risks: [] }] },
            targetLegs: 1,
            constraints: [],
        });
        for (const prompt of [criticPrompt, managerPrompt]) {
            expect(prompt).toContain('Game: Houston Texans @ Baltimore Ravens | event_id=nfl-401873140');
            expect(prompt).toContain('Houston Texans: 8-5 net 2.0 L5 3-2');
            expect(prompt).toContain('Baltimore Ravens: 9-4 net 6.0 L5 4-1');
            expect(prompt).toContain('Injuries: Health Balance: home_advantage');
            expect(prompt).toContain('OUT count 1 vs 0');
            expect(prompt).toContain('Line move: Steam: TOWARD home Baltimore Ravens');
            expect(prompt).toContain('pFinal: 0.58');
            expect(prompt).toContain('Edge hurdle: edge >= 3%');
            expect(prompt).toContain('Data gaps: none reported');
            expect(prompt).toContain('- Market: open home Baltimore Ravens -2.5 (-110) -> current home Baltimore Ravens -3.0 (-110) (move -0.5)');
            expect(prompt).not.toContain('spread]');
            // Only the proposed leg's event is present; no other game or full board.
            expect(prompt).not.toContain('Kansas City Chiefs');
            expect(prompt).not.toContain('Buffalo Bills');
            expect(prompt).not.toContain('PHI @ DAL');
            expect(prompt).not.toContain('FULL BOARD');
        }
        expect(criticPrompt).toContain('Use the supplied game key numbers');
        expect(managerPrompt).toContain('Use the supplied game key numbers');
    });

    it('parses the real NFL market summary without bracket fragments and keeps open, current, and delta', () => {
        const nflMarket = '[MARKET MOVEMENT: nfl-401873140 | spread]\n' +
            'Open: away Houston Texans -5.5 (-110) -> Current: away Houston Texans -6.5 (-110) | Delta: -1\n' +
            'Steam: TOWARD away Houston Texans (-5.5 -> -6.5, 1.0 pts) | AGAINST home Philadelphia Eagles (+5.5 -> +6.5) | Divergence: none';
        const { gameByRow, dossierByEvent } = buildSeatScopeEventContext([
            { ...entry, matchup: 'Houston Texans @ Philadelphia Eagles', market: nflMarket }
        ]);
        const dossier = dossierByEvent['nfl-401873140']!;
        expect(dossier.keyNumbers).toBe('Market: open away Houston Texans -5.5 (-110) -> current away Houston Texans -6.5 (-110) (move -1)');
        expect(dossier.keyNumbers).not.toContain(']');
        expect(dossier.keyNumbers).not.toContain('spread]');
        expect(dossier.keyNumbers).toContain('-5.5');
        expect(dossier.keyNumbers).toContain('-6.5');
        expect(dossier.keyNumbers).toContain('move -1');
        expect(dossier.keyNumbers).not.toContain('Divergence: none');

        const legs = collectProposedLegs({
            scorecards: [{ seat: 'a1', role: 'Quant Proposer', picks: [{ row: 'R1', line: 'SPR HOU -6.5', price: '-110', reason: 'Houston form edge.' }] }],
            citedRows: [],
            data: '',
            gameByRow,
            dossierByEvent
        });
        const criticPrompt = buildCriticPrompt({ legs });
        expect(criticPrompt).toContain('- Market: open away Houston Texans -5.5 (-110) -> current away Houston Texans -6.5 (-110) (move -1)');
        expect(criticPrompt).not.toContain('spread]');

        const withDivergence = buildSeatScopeEventContext([
            { ...entry, market: nflMarket.replace('Divergence: none', 'Divergence: single_book') }
        ]);
        expect(withDivergence.dossierByEvent['nfl-401873140']!.keyNumbers).toContain('Divergence: single_book');
    });
});

describe('gap-fill prompt', () => {
    it('marks accepted legs DONE and requires full board for the analysts', () => {
        const critic = parseCriticRisks(criticRisksJson, LEGS);
        const decision = parseManagerDecision(
            JSON.stringify({
                decisions: [
                    { legId: 'L1', row: 'R1', decision: 'decline', reason: 'Injury risk' },
                    { legId: 'L2', row: 'R2', decision: 'accept', reason: 'Good under' }
                ],
                managerBriefDeclines: [
                    { legId: 'L1', row: 'R1', acceptableAlternative: 'A safer spread or a different market' }
                ],
                needsSecondRound: true
            }),
            { legs: LEGS, critic, targetLegs: 3 }
        );
        const prompt = buildGapFillPrompt({
            fullBoardText: 'FULL BOARD ALL GAMES',
            acceptedLegs: [LEGS[1]!],
            decision,
            targetLegs: 3,
            constraints: ['Same-game legs not allowed.']
        });
        expect(prompt).toContain('L2');
        expect(prompt).toContain('[DONE]');
        expect(prompt).toContain('Injury risk');
        expect(prompt).toContain('A safer spread or a different market');
        expect(prompt).toContain('other markets on games already on the board');
        expect(prompt).toContain('FULL BOARD ALL GAMES');
    });
});

describe('parlay leg chalk and negative-EV guard (2026-12-29 16:14Z fixture)', () => {
    const makeLeg = (
        legId: string,
        row: string,
        selection: string,
        price: string,
        ev: number,
        extra: Partial<ProposedLeg> = {}
    ): ProposedLeg => ({
        legId,
        row,
        eventId: `evt-${legId}`,
        game: `Away ${legId} @ Home ${legId}`,
        market: 'moneyline',
        selection,
        price,
        analystSeat: legId === 'L2' ? 'a2' : 'a1',
        reason: `${selection} is the Manager's preferred side.`,
        codeEv: ev,
        codeKelly: ev > 0 ? 0.01 : 0,
        ...extra
    });

    // Exact 16:14Z ticket shape: -10000, -3000, and -2000 moneylines, all negative EV.
    const LIVE_1614Z_LEGS: ProposedLeg[] = [
        makeLeg('L1', 'R1', 'ML Michigan St (-10000)', '-10000', -1.2),
        makeLeg('L2', 'R2', 'ML Kansas St (-3000)', '-3000', -2.4),
        makeLeg('L3', 'R3', 'ML Northwestern (-2000)', '-2000', -1.8)
    ];
    const GOOD_LEG_A = makeLeg('L2', 'R2', 'ML Duke (-150)', '-150', 2.3);
    const GOOD_LEG_B = makeLeg('L3', 'R3', 'ML Virginia (-120)', '-120', 2.1);

    const criticFor = (legs: ProposedLeg[]) => JSON.stringify({
        seat: 'critic',
        legs: legs.map((leg) => ({ legId: leg.legId, row: leg.row, severity: 'low', risks: [] }))
    });

    const managerFor = (
        legs: ProposedLeg[],
        acceptedIds: string[] = legs.map((leg) => leg.legId),
        paddingIds: string[] = []
    ) => JSON.stringify({
        seat: 'manager',
        targetLegs: 3,
        decisions: legs.map((leg) => ({
            legId: leg.legId,
            row: leg.row,
            decision: acceptedIds.includes(leg.legId) ? 'accept' : 'decline',
            reason: acceptedIds.includes(leg.legId) ? 'Accepted.' : 'Declined.',
            ...(paddingIds.includes(leg.legId)
                ? { riskAcceptanceReason: 'needed to fill the 3-leg scope' }
                : {})
        })),
        parlay: { legIds: acceptedIds, reason: 'Manager final call.' },
        needsSecondRound: false
    });

    const runCase = async (legs: ProposedLeg[], paddingIds: string[] = []) =>
        runSeatScopedSynthesis({
            targetLegs: 3,
            constraints: [],
            round1Legs: legs,
            runSeat: async (args) =>
                args.seat === 'critic'
                    ? criticFor(legs)
                    : managerFor(legs, legs.map((leg) => leg.legId), paddingIds)
        });

    it('drops a -10000 negative-EV leg the Manager accepted and returns the rest without it', async () => {
        const legs = [LIVE_1614Z_LEGS[0]!, GOOD_LEG_A, GOOD_LEG_B];
        const result = await runCase(legs);
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L2', 'L3']);
        expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(['R2', 'R3']);
        // L1 is the -10000 leg; only the two good legs survive.
        const dropped = result.decision.decisions.find((d) => d.legId === 'L1')!;
        expect(dropped.decision).toBe('decline');
        expect(dropped.reason).toMatch(/negative EV/i);
    });

    it('keeps a -3000 leg when its own EV edge is above 5% (waiver path)', async () => {
        const waiverLeg = makeLeg('L1', 'R1', 'ML Kansas St (-3000)', '-3000', 6.0);
        const legs = [waiverLeg, GOOD_LEG_A];
        const result = await runCase(legs);
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L1', 'L2']);
        expect(result.finalAnalysis.picks[0]!.price).toBe('-3000');
        expect(result.decision.decisions.find((d) => d.legId === 'L1')!.decision).toBe('accept');
        expect(result.finalAnalysis.ticketType).toBe('double');
    });

    it('collapses three bad 16:14Z legs to wageringPass with empty picks instead of a padded ticket', async () => {
        const result = await runCase(LIVE_1614Z_LEGS, ['L1']);
        expect(result.finalAnalysis.picks).toEqual([]);
        expect(result.finalAnalysis.wageringPass).toBe(true);
        expect(result.finalAnalysis.ticketType).toBe('none');
        expect(result.finalAnalysis.ui_title).toBe('No play');
        expect(result.finalAnalysis.parlay.legIds).toEqual([]);
        expect(result.finalAnalysis.seatScope.shortfall).toBe(3);
    });

    it('returns a double when two good legs survive, not a single and not a padded triple', async () => {
        const legs = [GOOD_LEG_A, GOOD_LEG_B, LIVE_1614Z_LEGS[0]!];
        const result = await runCase(legs);
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L2', 'L3']);
        expect(result.finalAnalysis.picks).toHaveLength(2);
        expect(result.finalAnalysis.ticketType).toBe('double');
        expect(result.finalAnalysis.ui_title).toBe('Double');
        expect(result.finalAnalysis.parlay).toMatchObject({ legCount: 2, ticketType: 'double', isParlay: true });
        expect(result.finalAnalysis.wageringPass).toBe(false);
    });

    it('returns a single wager when one good leg survives', async () => {
        const legs = [GOOD_LEG_A, LIVE_1614Z_LEGS[0]!, LIVE_1614Z_LEGS[2]!];
        const result = await runCase(legs);
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L2']);
        expect(result.finalAnalysis.ticketType).toBe('single');
        expect(result.finalAnalysis.ui_title).toBe('Single Wager');
        expect(result.finalAnalysis.ui_title).not.toMatch(/1-leg parlay/i);
        expect(result.finalAnalysis.parlay).toMatchObject({ legCount: 1, ticketType: 'single', isParlay: false });
        expect(result.finalAnalysis.wageringPass).toBe(false);
    });

    it('rejects "needed to fill the 3-leg scope" as an accepted risk reason', async () => {
        const legs = [GOOD_LEG_A, GOOD_LEG_B];
        const result = await runCase(legs, ['L2']);
        const dropped = result.decision.decisions.find((d) => d.legId === 'L2')!;
        expect(dropped.decision).toBe('decline');
        expect(dropped.reason).toMatch(/padding acceptance reason/i);
        expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L3']);
        expect(result.finalAnalysis.picks.some((p: any) => p.risk_acceptance_reason)).toBe(false);
        expect(result.finalAnalysis.ticketType).toBe('single');
    });
});
