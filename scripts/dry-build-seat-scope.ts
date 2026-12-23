/**
 * Dry build of AFTERNOON_SEAT_SCOPE prompts and call counts.
 * Uses the fixed 20-game fixture. No LLM seats are called; seat responses are stubs.
 */
import { buildFixtureData, fixtureEvents } from './live-verify/fixtures.ts';
import { buildBlackboard } from '../src/swarm/engine/blackboard.ts';
import { renderCriticPrompt } from '../src/swarm/engine/scorecardCritic.ts';
import { renderScorecardManagerPrompt } from '../src/swarm/engine/scorecardManager.ts';
import {
    collectProposedLegs,
    isAfternoonSeatScopeEnabled,
    runSeatScopedSynthesis
} from '../src/swarm/engine/seatScope.ts';

const data = buildFixtureData('main');
const events = fixtureEvents('main');
const rows = [1, 8, 15]; // three games spread across the slate
const legsInput = rows.map((row, i) => {
    const ev = events[i]!;
    const line = `event_id=${ev.id} | sport=${ev.sport} | ${ev.away} @ ${ev.home} | sp -2.5 | ml -150/+130 | tot 221.5 | rows=R${row}:SPR ${ev.home.slice(0, 3).toUpperCase()} -2.5(-110)`;
    return {
        seat: i === 0 ? 'a1' : 'a2',
        role: i === 0 ? 'Quant Proposer' : 'Market Proposer',
        picks: [{ row: `R${row}`, note: `Fixture reason for R${row}`, reason: `Fixture reason for R${row}` }],
        parlay: { rows: [`R${row}`] },
        key_risk: `Fixture risk note for R${row}`
    };
});
const citedRows = legsInput.map((sc) => ({
    row: sc.picks[0]!.row,
    line: data.split('\n').find((l) => l.includes(`R${sc.picks[0]!.row}:`))?.split('|').find((p) => p.includes(`R${sc.picks[0]!.row}:`))?.trim() || ''
}));

const blackboard = buildBlackboard({
    brief: "Analyze today's full 20-game slate and build the best 3-leg parlay using only the slate rows.",
    data,
    analysts: legsInput.map((sc) => ({ id: sc.seat, role: sc.role })) as any,
    allAnalystReports: legsInput.map((sc) => [{ scorecard: sc, seat: sc.seat, role: sc.role }]),
    degraded: [],
    eventIds: events.map((e) => e.id)
});
const legs = collectProposedLegs({
    scorecards: blackboard.scorecards as any[],
    citedRows: blackboard.citedRows,
    data
});

const criticBefore = renderCriticPrompt(blackboard as any, false).length;
const managerBefore = renderScorecardManagerPrompt(blackboard as any).length;

const criticResponse = JSON.stringify({
    seat: 'critic',
    legs: legs.map((leg, i) => ({
        legId: leg.legId,
        row: leg.row,
        severity: i === 0 ? 'high' : 'low',
        risks: [{ risk: `Fixture risk for ${leg.row}`, severity: i === 0 ? 'high' : 'low', whyLegMayFail: 'Fixture reason it may fail' }]
    }))
});
const managerResponse = (ids: string[]) =>
    JSON.stringify({
        seat: 'manager',
        decisions: legs.map((leg) => ({
            legId: leg.legId,
            row: leg.row,
            decision: ids.includes(leg.legId) ? 'accept' : 'decline',
            reason: ids.includes(leg.legId) ? 'Accepted in dry build' : 'Declined in dry build',
            ...(leg.legId === 'L1' && ids.includes('L1') ? { riskAcceptanceReason: 'Dry build accepts the high-risk leg for value.' } : {})
        })),
        parlay: {
            legIds: ids,
            reason: 'Dry build manager final call',
            ...(ids.includes('L1') ? { riskAcceptanceReason: 'Dry build accepts L1 high risk.' } : {})
        },
        needsSecondRound: ids.length < 3,
        managerBrief: 'Dry build brief.'
    });

async function main() {
    let noRoundCalls = 0;
    const noRound = await runSeatScopedSynthesis({
        targetLegs: 3,
        constraints: ['Same-game legs not allowed.', 'Parlay allowed.'],
        round1Legs: legs,
        baselineCriticPromptChars: criticBefore,
        baselineManagerPromptChars: managerBefore,
        runSeat: async (args) => {
            noRoundCalls++;
            return args.seat === 'critic' ? criticResponse : managerResponse(['L1', 'L2', 'L3']);
        }
    });

    let withRoundCalls = 0;
    const gapLeg = {
        legId: 'X',
        row: 'R120',
        eventId: events[19]!.id,
        game: `${events[19]!.away} @ ${events[19]!.home}`,
        selection: 'R120:Fixture gap leg',
        price: '-110',
        analystSeat: 'a1',
        reason: 'Gap filler leg.',
        round: 2
    };
    const withRound = await runSeatScopedSynthesis({
        targetLegs: 3,
        constraints: ['Same-game legs not allowed.', 'Parlay allowed.'],
        round1Legs: legs,
        fullBoardText: blackboard.board || data,
        baselineCriticPromptChars: criticBefore,
        baselineManagerPromptChars: managerBefore,
        runSeat: async (args) => {
            withRoundCalls++;
            if (args.seat === 'critic') {
                if (args.round === 2) {
                    return JSON.stringify({
                        seat: 'critic',
                        legs: [{ legId: 'R2-L1', row: gapLeg.row, severity: 'low', risks: [] }]
                    });
                }
                return criticResponse;
            }
            if (args.round === 1) return managerResponse(['L1', 'L2']);
            return JSON.stringify({
                seat: 'manager',
                decisions: [
                    { legId: 'L1', row: 'R1', decision: 'accept', reason: 'Accepted in dry build', riskAcceptanceReason: 'Dry build accepts the high-risk leg for value.' },
                    { legId: 'L2', row: 'R2', decision: 'accept', reason: 'Accepted in dry build' },
                    { legId: 'L3', row: 'R3', decision: 'decline', reason: 'Declined in dry build' },
                    { legId: 'R2-L1', row: gapLeg.row, decision: 'accept', reason: 'Gap filler accepted in dry build' }
                ],
                parlay: { legIds: ['L1', 'L2', 'R2-L1'], reason: 'Dry build manager final call', riskAcceptanceReason: 'Dry build accepts L1 high risk.' },
                needsSecondRound: false,
                managerBrief: 'Dry build brief.'
            });
        },
        runAnalystRound2: async () => {
            withRoundCalls++;
            return [gapLeg];
        }
    });

    const out = {
        flag: 'AFTERNOON_SEAT_SCOPE',
        flagDefaultOff: !isAfternoonSeatScopeEnabled({}),
        source: 'fixture:scripts/live-verify/fixtures.ts (20 games, 131 rows)',
        gamesOnBoard: events.length,
        proposedLegs: legs.length,
        criticPromptCharsBefore: criticBefore,
        criticPromptCharsAfter: noRound.metrics.criticPromptCharsAfter,
        managerPromptCharsBefore: managerBefore,
        managerPromptCharsAfter: noRound.metrics.managerPromptCharsAfter,
        criticPromptCharsAfterSecondRound: withRound.metrics.criticPromptCharsAfter,
        managerPromptCharsAfterSecondRound: withRound.metrics.managerPromptCharsAfter,
        expectedCallCountFor3LegRun: {
            withoutSecondRound: noRound.metrics.callsWithoutSecondRound,
            withSecondRound: noRound.metrics.callsWithSecondRound
        },
        dryRunActualCallCounts: {
            withoutSecondRound: noRoundCalls,
            withSecondRound: withRoundCalls
        },
        acceptedWithoutSecondRound: noRound.finalAnalysis.seatScope.acceptedLegIds,
        acceptedWithSecondRound: withRound.finalAnalysis.seatScope.acceptedLegIds,
        note: 'dry prompt build only; no LLM seats called'
    };
    console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
