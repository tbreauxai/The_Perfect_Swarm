/**
 * Dry build for AFTERNOON_CRITIC_LEG_SCOPE.
 * Uses the fixed 20-game fixture with synthetic full dossiers. No LLM seats are called.
 * Reports critic prompt characters and estimated tokens before/after scoping.
 */
import { buildFixtureData, fixtureEvents } from './live-verify/fixtures.ts';
import { buildBlackboard } from '../src/swarm/engine/blackboard.ts';
import {
    renderCriticPrompt,
    SCORECARD_CRITIC_SYSTEM_INSTRUCTION,
} from '../src/swarm/engine/scorecardCritic.ts';
import {
    AFTERNOON_CRITIC_LEG_SCOPE_FLAG,
    buildCriticLegScope,
    isAfternoonCriticLegScopeEnabled,
} from '../src/swarm/engine/criticLegScope.ts';
import { TokenEstimator } from '../src/swarm/compression/tokenEstimator.ts';

const data = buildFixtureData('main');
const events = fixtureEvents('main');
const allLines = data.split('\n');
const slateLines = allLines.filter((line) => line.startsWith('event_id='));
const intelLines = allLines.filter((line) => line.startsWith('Matchup: '));
const injuryStart = allLines.findIndex((line) => line.startsWith('=== CRITICAL INJURIES'));
const injuryLines = allLines
    .slice(injuryStart + 1)
    .filter((line) => line.trim() && !line.startsWith('==='));

const entries = events.map((event, i) => {
    const slateLine = slateLines.find((line) => line.includes(`event_id=${event.id}`)) || '';
    const rows = slateLine.match(/\brows=(.*)$/)?.[1]?.trim() || '';
    const intel = intelLines[i] || '';
    return {
        eventId: event.id,
        matchup: `${event.away} @ ${event.home}`,
        sport: event.sport,
        rows,
        fundamentals: `Ratings: ${event.home} top half; ${event.away} middle. ${intel}`,
        injuries: injuryLines[i] || `${event.home} 0 OUT 1 Q vs ${event.away} 1 OUT 1 Q`,
        market: `Steam: toward ${event.home} | Line move: spread moved 0.5 | Divergence: single_book`,
        weather: i % 2 === 0 ? 'Clear 55F wind 8mph' : 'dome',
        hasDirectionalSteam: i % 2 === 0,
        outCountDiff: 0,
        netMarginGap: 3.2,
    };
});

const rows = [1, 8, 15]; // three games spread across the slate
const cards = rows.map((row, i) => {
    const event = events[i]!;
    return {
        seat: i === 0 ? 'a1' : 'a2',
        role: i === 0 ? 'Quant Proposer' : 'Market Proposer',
        picks: [{ row: `R${row}`, note: `Fixture reason for R${row}: ${event.home} edge` }],
        parlay: { rows: [`R${row}`], targetFit: 'in' },
        edge: 2.1,
        key_risk: `Fixture risk note for R${row}`,
        confidence: 0.61,
        status: 'ok',
    };
});

const blackboard = buildBlackboard({
    brief: "Analyze today's full 20-game slate and build the best 3-leg parlay using only the slate rows.",
    data,
    analysts: cards.map((card) => ({ id: card.seat, role: card.role })) as any,
    allAnalystReports: cards.map((card) => [{ scorecard: card, seat: card.seat, role: card.role }]),
    degraded: [],
    unifiedDossier: entries as any,
    eventIds: events.map((event) => event.id),
});

const beforePrompt = renderCriticPrompt(blackboard as any, false);
const scope = buildCriticLegScope(blackboard as any, blackboard.boardHeaders, blackboard.boardEntries);
const started = performance.now();
const afterPrompt = renderCriticPrompt(blackboard as any, false, { legScope: scope });
const promptBuildMs = Math.round((performance.now() - started) * 100) / 100;

const countPromptTokens = (prompt: string) =>
    TokenEstimator.estimatePayloadTokens(`${SCORECARD_CRITIC_SYSTEM_INSTRUCTION}\n${prompt}`);

const out = {
    flag: AFTERNOON_CRITIC_LEG_SCOPE_FLAG,
    flagDefaultOff: !isAfternoonCriticLegScopeEnabled({}),
    source: 'fixture:scripts/live-verify/fixtures.ts (20 games, 131 rows) with synthetic full dossiers',
    gamesOnBoard: events.length,
    proposedLegs: scope.legs.length,
    proposedRows: scope.rowIds,
    criticPromptCharsBefore: beforePrompt.length,
    criticPromptCharsAfter: afterPrompt.length,
    criticPromptCharsSaved: beforePrompt.length - afterPrompt.length,
    criticTotalCharsBefore: SCORECARD_CRITIC_SYSTEM_INSTRUCTION.length + 1 + beforePrompt.length,
    criticTotalCharsAfter: SCORECARD_CRITIC_SYSTEM_INSTRUCTION.length + 1 + afterPrompt.length,
    criticPromptEstimatedTokensBefore: countPromptTokens(beforePrompt),
    criticPromptEstimatedTokensAfter: countPromptTokens(afterPrompt),
    promptBuildMs,
    note: 'dry prompt build only; no LLM seats called, so inference wall time is not measured',
};
console.log(JSON.stringify(out, null, 2));
