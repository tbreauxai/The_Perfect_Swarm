import { describe, it, expect } from 'vitest';
import { buildRowLineFreshness, buildSnapshotBoardFreshness, formatBoardFreshnessPrompt, runSteamSummary } from './lineFreshness.ts';
import {
  buildMovementRuleText,
  buildRowLineMovement,
  isFreshContraSteamMovement,
  SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE,
  SHADOW_STEAM_MOVE_THRESHOLD_POINTS,
  SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME,
  SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME,
  SHADOW_STEAM_WINDOW_MINUTES,
} from './lineMovement.ts';
import {
  buildCriticLineCheck,
  SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE as CRITIC_ML_THRESHOLD,
  SHADOW_STEAM_MOVE_THRESHOLD_POINTS as CRITIC_POINTS_THRESHOLD,
  SHADOW_STEAM_WINDOW_MINUTES as CRITIC_WINDOW_MINUTES,
} from './criticLineSource.ts';
import {
  buildCriticSeatPrompt,
  buildProposerSeatPrompt,
  SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
} from './prompts.ts';
import { reviseCriticLineMovementVerdicts } from './contracts.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import type { GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type { RowOptionEntry } from '../../src/swarm/tools/marketRowBinding.ts';

const AS_OF = '2026-12-19T17:00:00.000Z';
const HEADER: GameHeader = {
  eventId: 'nba-1',
  sport: 'basketball_nba',
  away: 'Away A',
  home: 'Home A',
  commence: '2026-12-19T19:00:00.000Z',
  options: [],
} as any;

function market(openCurrent: string, extra = ''): string {
  return `SPR Home A -2.5(-110) / Away A +2.5(-110) | ${openCurrent}${extra ? ` | ${extra}` : ''} | as of ${AS_OF}`;
}

function movementFor(params: {
  label: string;
  market: string;
  side: string;
  header?: GameHeader;
}) {
  const freshness = buildRowLineFreshness({
    placedLine: params.label,
    market: params.market,
    header: params.header,
    referenceTimeMs: Date.parse(AS_OF),
  });
  return {
    freshness,
    movement: buildRowLineMovement({
      placedLine: params.label,
      market: params.market,
      header: params.header,
      freshness,
    }),
  };
}

function makePromptSnapshot(marketText: string, awayLabel: string, homeLabel: string) {
  const data = [
    '=== COMPACT SLATE ===',
    `event_id=nba-1 | sport=basketball_nba | Away A @ Home A | commence=2026-12-19T19:00:00.000Z | rows=R1:SPR ${awayLabel},R2:SPR ${homeLabel}`,
    '',
    '=== GAME DOSSIER: nba-1 ===',
    `Rows: R1:SPR ${awayLabel} | R2:SPR ${homeLabel}`,
    `Market: ${marketText}`,
    'Gaps:',
  ].join('\n');
  return adaptShadowSnapshot({
    task: 'Analyze this 1-game slate and pick the best row.',
    eventIds: ['nba-1'],
    data,
    scorecardMode: true,
    allowParlay: false,
    allowSameGame: false,
    domain: 'basketball_nba',
    settings: { disableFallback: true, forceFullSwarm: true },
  });
}

describe('shadow opening/current line movement and steam contract', () => {
  it('unmoved row is not steam and carries opening/current quotes with own as-of and source', () => {
    const marketText = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) | (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -2.5(-110) / Away A +2.5(-110)'
    );
    const { movement, freshness } = movementFor({
      label: 'SPR Home A -2.5(-110)',
      market: marketText,
      side: 'Home A',
      header: HEADER,
    });
    expect(movement.opening.status).toBe('present');
    expect(movement.opening.value).toBe(-2.5);
    expect(movement.opening.asOf).toBe('2026-12-19T16:50:00.000Z');
    expect(movement.opening.source).toBe('snapshot_market_open');
    expect(movement.current.value).toBe(-2.5);
    expect(movement.current.asOf).toBe(AS_OF);
    expect(movement.current.source).toBe('snapshot_market_current');
    expect(movement.delta).toBe(0);
    expect(movement.direction).toBe('flat');
    expect(movement.steam).toBe(false);
    expect(movement.steamStatus).toBe('not_steam');
    expect(movement.currentAgeMinutes).toBe(freshness.ageMinutes);
    expect(movement.windowBasis).toBe('open_to_current_asof');
    expect(movement.windowMinutes).toBe(10);
    expect(buildMovementRuleText()).toContain(`${SHADOW_STEAM_MOVE_THRESHOLD_POINTS} points`);

    const snapshot = makePromptSnapshot(marketText, 'Away A +2.5(-110)', 'Home A -2.5(-110)');
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date(AS_OF) });
    const promptText = formatBoardFreshnessPrompt(board);
    expect(promptText).toContain('steam=false');
    expect(promptText).toContain('opening=-2.5');
    expect(promptText).toContain('current=-2.5');
    expect(promptText).toContain('delta=0');
    expect(promptText).toContain('direction=flat');
    const proposer = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board);
    expect(proposer.prompt).toContain('opening=-2.5');
    expect(proposer.prompt).toContain('current=-2.5');
    expect(proposer.prompt).toContain('delta=0');
    expect(proposer.prompt).toContain('steam=false');
  });

  it('keeps spread direction when an explicit line crosses zero in either direction', () => {
    const makeEntry = (marketText: string) => ({
      eventId: 'nba-1',
      matchup: 'Away A @ Home A',
      sport: 'basketball_nba',
      fundamentals: '',
      injuries: '',
      market: marketText,
      hasDirectionalSteam: true,
      outCountDiff: 0,
      netMarginGap: 0,
    });

    // Home line moves from -1.5 to +0.5: movement is toward Away, against the Home leg.
    const towardAwayMarket =
      'SPR Home A +0.5(-110) / Away A -0.5(-110) | Open: SPR Home A -1.5(-110) / Away A +1.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A +0.5(-110) / Away A -0.5(-110) | as of 2026-12-19T17:00:00.000Z';
    const towardAway = movementFor({
      label: 'SPR Home A +0.5(-110)',
      market: towardAwayMarket,
      side: 'Home A',
      header: HEADER,
    });
    expect(towardAway.movement.opening.value).toBe(-1.5);
    expect(towardAway.movement.current.value).toBe(0.5);
    expect(towardAway.movement.delta).toBe(2);
    expect(towardAway.movement.steam).toBe(true);
    expect(towardAway.movement.steamAgainstLeg).toBe(true);
    expect(towardAway.movement.steamForLeg).toBe(false);
    expect(isFreshContraSteamMovement(towardAway.movement)).toBe(true);
    const towardAwayCheck = buildCriticLineCheck({
      row: 'R1',
      label: 'SPR Home A +0.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      rowEntry: {
        rowId: 'R1',
        text: 'SPR Home A +0.5(-110)',
        eventId: 'nba-1',
        lineFreshness: towardAway.freshness,
        lineMovement: towardAway.movement,
      },
      header: HEADER,
      entry: makeEntry(towardAwayMarket),
    });
    expect(towardAwayCheck.status).toBe('steam_against_leg');
    expect(towardAwayCheck.movement).toBe('against');
    expect(towardAwayCheck.reason).toContain('opening -1.5 current +0.5 delta +2');

    // Home line moves from +1.5 to -0.5: movement is toward Home, for the Home leg.
    const towardHomeMarket =
      'SPR Home A -0.5(-110) / Away A +0.5(-110) | Open: SPR Home A +1.5(-110) / Away A -1.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -0.5(-110) / Away A +0.5(-110) | as of 2026-12-19T17:00:00.000Z';
    const towardHome = movementFor({
      label: 'SPR Home A -0.5(-110)',
      market: towardHomeMarket,
      side: 'Home A',
      header: HEADER,
    });
    expect(towardHome.movement.opening.value).toBe(1.5);
    expect(towardHome.movement.current.value).toBe(-0.5);
    expect(towardHome.movement.delta).toBe(-2);
    expect(towardHome.movement.steam).toBe(true);
    expect(towardHome.movement.steamForLeg).toBe(true);
    expect(towardHome.movement.steamAgainstLeg).toBe(false);
    expect(isFreshContraSteamMovement(towardHome.movement)).toBe(false);
    const towardHomeCheck = buildCriticLineCheck({
      row: 'R1',
      label: 'SPR Home A -0.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      rowEntry: {
        rowId: 'R1',
        text: 'SPR Home A -0.5(-110)',
        eventId: 'nba-1',
        lineFreshness: towardHome.freshness,
        lineMovement: towardHome.movement,
      },
      header: HEADER,
      entry: makeEntry(towardHomeMarket),
    });
    expect(towardHomeCheck.status).toBe('matched');
    expect(towardHomeCheck.movement).toBe('for');
    expect(towardHomeCheck.reason).toContain('opening +1.5 current -0.5 delta -2');
  });

  it('moved row is steam and Critic names steam_against_leg instead of silently approving', () => {
    // Away side opened +2.5, moved to +4.5: delta +2 is steam TOWARD home, AGAINST the away leg.
    const marketText = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)',
      'Steam: TOWARD home Home A (-2.5 -> -4.5, 2.0 pts)'
    );
    const { movement } = movementFor({
      label: 'SPR Away A +4.5(-110)',
      market: marketText,
      side: 'Away A',
      header: HEADER,
    });
    expect(movement.opening.status).toBe('present');
    expect(movement.opening.value).toBe(2.5);
    expect(movement.current.value).toBe(4.5);
    expect(movement.delta).toBe(2);
    expect(movement.direction).toBe('up');
    expect(movement.steam).toBe(true);
    expect(movement.steamStatus).toBe('steam');
    expect(movement.steamAgainstLeg).toBe(true);
    expect(movement.steamForLeg).toBe(false);
    expect(movement.steamUnavailableReason).toBeNull();
    expect(movement.steamThreshold).toBe(SHADOW_STEAM_MOVE_THRESHOLD_POINTS);
    expect(movement.windowMinutes).toBeLessThanOrEqual(SHADOW_STEAM_WINDOW_MINUTES);

    const rowEntry: RowOptionEntry = {
      rowId: 'R1',
      text: 'SPR Away A +4.5(-110)',
      eventId: 'nba-1',
      lineFreshness: buildRowLineFreshness({
        placedLine: 'SPR Away A +4.5(-110)',
        market: marketText,
        header: HEADER,
        referenceTimeMs: Date.parse(AS_OF),
      }),
    };
    rowEntry.lineMovement = movement;
    const lineCheck = buildCriticLineCheck({
      row: 'R1',
      label: rowEntry.text,
      marketKind: 'spread',
      side: 'Away A',
      rowEntry,
      header: HEADER,
      entry: {
        eventId: 'nba-1',
        matchup: 'Away A @ Home A',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: marketText,
        hasDirectionalSteam: true,
        outCountDiff: 0,
        netMarginGap: 0,
      },
    });
    expect(lineCheck.status).toBe('steam_against_leg');
    expect(lineCheck.movement).toBe('against');
    expect(lineCheck.reason).toContain('steam_against_leg');
    expect(lineCheck.reason).toContain('opening +2.5');
    expect(lineCheck.reason).toContain('current +4.5');
    expect(lineCheck.reason).toContain('delta +2');
    expect(lineCheck.reason).toContain(`threshold ${SHADOW_STEAM_MOVE_THRESHOLD_POINTS}`);
    expect(lineCheck.reason).toContain(`${SHADOW_STEAM_WINDOW_MINUTES}m`);

    const revised = reviseCriticLineMovementVerdicts({
      verdictCard: {
        seat: 'critic',
        verdicts: [{ row: 'R1', verdict: 'approve', note: 'looks fine' }],
      },
      taskEntries: [
        {
          row: 'R1',
          market: 'spread',
          side: 'Away A',
          label: rowEntry.text,
          analystReason: 'a1: edge',
          analystReasons: [{ seat: 'a1', reason: 'edge' }],
          lineCheck,
        },
      ],
    });
    expect(revised.changed).toBe(true);
    expect(revised.scorecard.verdicts[0].verdict).toBe('veto');
    expect(revised.scorecard.verdicts[0].note).toContain('steam_against_leg');
    expect(revised.adjustments[0]).toMatchObject({
      row: 'R1',
      from: 'approve',
      to: 'veto',
      action: 'vetoed_steam_against_leg',
      basis: 'steam_against_leg',
    });

    const snapshot = makePromptSnapshot(marketText, 'Away A +4.5(-110)', 'Home A -4.5(-110)');
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date(AS_OF) });
    const proposer = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board);
    expect(proposer.prompt).toContain('opening=+2.5');
    expect(proposer.prompt).toContain('current=+4.5');
    expect(proposer.prompt).toContain('delta=+2');
    expect(proposer.prompt).toContain('direction=up');
    expect(proposer.prompt).toContain('steam=true');
    expect(proposer.prompt).toContain('steam_against_leg');
    const criticPrompt = buildCriticSeatPrompt(
      {
        brief: snapshot.task,
        data: snapshot.data,
        board: snapshot.data,
        boardHeaders: [],
        boardEntries: [],
        scorecards: [],
        citedRows: [],
      } as any,
      [
        {
          row: 'R1',
          market: 'spread',
          side: 'Away A',
          label: rowEntry.text,
          analystReason: 'a1: edge',
          analystReasons: [{ seat: 'a1', reason: 'edge' }],
          lineCheck,
        },
      ],
      board.rows,
      board.movements
    );
    expect(criticPrompt.prompt).toContain('opening=+2.5');
    expect(criticPrompt.prompt).toContain('current=+4.5');
    expect(criticPrompt.prompt).toContain('delta=+2');
    expect(criticPrompt.prompt).toContain('steam=true');
    expect(criticPrompt.prompt).toContain('steam_against_leg');
  });

  it('names a missing opening line instead of zero or the current line', () => {
    const marketText = market('SPR Home A -2.5(-110) / Away A +2.5(-110) | Steam: neutral (0 pts)');
    const { movement } = movementFor({
      label: 'SPR Away A +2.5(-110)',
      market: marketText,
      side: 'Away A',
      header: HEADER,
    });
    expect(movement.opening.status).toBe('opening_missing');
    expect(movement.opening.missing).toBe('opening_missing');
    expect(movement.opening.line).toBeNull();
    expect(movement.opening.value).toBeNull();
    expect(movement.opening.asOf).toBeNull();
    expect(movement.opening.source).toBeNull();
    expect(movement.current.value).toBe(2.5);
    expect(movement.current.asOf).toBe(AS_OF);
    expect(movement.delta).toBeNull();
    expect(movement.deltaStatus).toBe('opening_missing');
    expect(movement.direction).toBe('unknown');
    expect(movement.steam).toBe(false);
    expect(movement.steamStatus).toBe('opening_missing');
    expect(movement.steamReason).toContain('opening_missing');
    expect(movement.opening.value).not.toBe(0);
    expect(movement.opening.value).not.toBe(movement.current.value);

    const snapshot = makePromptSnapshot(marketText, '+2.5(-110)', '-2.5(-110)');
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date(AS_OF) });
    expect(board.openingMissingRowIds).toEqual(['R1', 'R2']);
    expect(board.movements.get('R1')?.opening.status).toBe('opening_missing');
    expect(board.movements.get('R2')?.opening.status).toBe('opening_missing');
    const promptText = formatBoardFreshnessPrompt(board);
    expect(promptText).toContain('opening_missing');
    expect(promptText).toContain('delta=missing');
    expect(promptText).toContain('steam=false');
    expect(promptText).not.toContain('opening=0');
    const proposer = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board);
    expect(proposer.prompt).toContain('opening_missing');
    expect(proposer.prompt).not.toContain('opening=0');

    const openingOnlyAsOfMarket =
      'SPR Home A -2.5(-110) / Away A +2.5(-110) | Open: SPR Home A -2.5(-110) / Away A +2.5(-110) | (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -2.5(-110) / Away A +2.5(-110)';
    const openingOnlyFreshness = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market: openingOnlyAsOfMarket,
      header: HEADER,
      referenceTimeMs: Date.parse(AS_OF),
    });
    expect(openingOnlyFreshness.asOf).toBeNull();
    expect(openingOnlyFreshness.ageStatus).toBe('age_unavailable');
    const openingOnlyMovement = buildRowLineMovement({
      placedLine: 'SPR Home A -2.5(-110)',
      market: openingOnlyAsOfMarket,
      header: HEADER,
      freshness: openingOnlyFreshness,
    });
    expect(openingOnlyMovement.opening.asOf).toBe('2026-12-19T16:50:00.000Z');
    expect(openingOnlyMovement.current.asOf).toBeNull();
    expect(openingOnlyMovement.current.asOfStatus).toBe('age_unavailable');
    expect(openingOnlyMovement.steam).toBe(false);
    expect(openingOnlyMovement.steamStatus).toBe('window_unavailable');
  });

  it('requires a real opening timestamp for steam and names unavailable reasons', () => {
    const missingOpeningTimeMarket = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)'
    );
    const missing = movementFor({
      label: 'SPR Away A +4.5(-110)',
      market: missingOpeningTimeMarket,
      side: 'Away A',
      header: HEADER,
    }).movement;
    expect(missing.opening.status).toBe('present');
    expect(missing.opening.asOf).toBeNull();
    expect(missing.opening.asOfStatus).toBe('opening_as_of_missing');
    expect(missing.delta).toBe(2);
    expect(missing.steam).toBe(false);
    expect(missing.steamStatus).toBe('window_unavailable');
    expect(missing.steamUnavailableReason).toBe(SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME);
    expect(missing.steamReason).toContain(SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME);
    expect(missing.windowMinutes).toBeNull();
    expect(missing.windowBasis).toBe('unavailable');
    expect(missing.withinSteamWindow).toBe(false);
    const missingBoard = buildSnapshotBoardFreshness(
      makePromptSnapshot(missingOpeningTimeMarket, 'Away A +4.5(-110)', 'Home A -4.5(-110)'),
      { now: new Date(AS_OF) }
    );
    expect(formatBoardFreshnessPrompt(missingBoard)).toContain(SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME);
    expect(runSteamSummary(missingBoard)).toMatchObject({
      steamCount: 0,
      steamUnavailableCount: 2,
      steamUnavailableRowIds: ['R1', 'R2'],
      steamUnavailableReasons: [
        { rowId: 'R1', reason: SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME },
        { rowId: 'R2', reason: SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME },
      ],
    });

    const staleOpeningMarket = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T10:00:00.000Z) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)'
    );
    const stale = movementFor({
      label: 'SPR Away A +4.5(-110)',
      market: staleOpeningMarket,
      side: 'Away A',
      header: HEADER,
    }).movement;
    expect(stale.opening.status).toBe('present');
    expect(stale.opening.asOf).toBe('2026-12-19T10:00:00.000Z');
    expect(stale.delta).toBe(2);
    expect(stale.steam).toBe(false);
    expect(stale.steamStatus).toBe('window_unavailable');
    expect(stale.steamUnavailableReason).toBe(SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME);
    expect(stale.steamReason).toContain(SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME);
    expect(stale.windowMinutes).toBe(420);
    expect(stale.windowBasis).toBe('open_to_current_asof');
    expect(stale.withinSteamWindow).toBe(false);
    const staleBoard = buildSnapshotBoardFreshness(
      makePromptSnapshot(staleOpeningMarket, 'Away A +4.5(-110)', 'Home A -4.5(-110)'),
      { now: new Date(AS_OF) }
    );
    expect(formatBoardFreshnessPrompt(staleBoard)).toContain(SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME);
    expect(runSteamSummary(staleBoard)).toMatchObject({
      steamCount: 0,
      steamUnavailableCount: 2,
      steamUnavailableRowIds: ['R1', 'R2'],
    });

    const realSteamMarket = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)'
    );
    const realSteam = movementFor({
      label: 'SPR Away A +4.5(-110)',
      market: realSteamMarket,
      side: 'Away A',
      header: HEADER,
    }).movement;
    expect(realSteam.steam).toBe(true);
    expect(realSteam.steamStatus).toBe('steam');
    expect(realSteam.steamUnavailableReason).toBeNull();
    expect(realSteam.delta).toBe(2);
    expect(realSteam.direction).toBe('up');
    expect(realSteam.windowMinutes).toBe(10);
    expect(realSteam.windowBasis).toBe('open_to_current_asof');
    expect(realSteam.withinSteamWindow).toBe(true);
    expect(realSteam.steamAgainstLeg).toBe(true);
    expect(realSteam.steamForLeg).toBe(false);
    const realSteamBoard = buildSnapshotBoardFreshness(
      makePromptSnapshot(realSteamMarket, 'Away A +4.5(-110)', 'Home A -4.5(-110)'),
      { now: new Date(AS_OF) }
    );
    expect(runSteamSummary(realSteamBoard)).toMatchObject({
      steamCount: 2,
      steamRowIds: ['R1', 'R2'],
      steamUnavailableCount: 0,
      steamUnavailableRowIds: [],
      steamUnavailableReasons: [],
    });
  });

  it('unavailable or stale steam never reports movement against a leg', () => {
    const staleTextMarket = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T10:00:00.000Z) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)',
      'Steam: TOWARD home Home A (-2.5 -> -4.5, 2.0 pts) | AGAINST away Away A'
    );
    const staleFreshness = buildRowLineFreshness({
      placedLine: 'SPR Away A +4.5(-110)',
      market: staleTextMarket,
      header: HEADER,
      referenceTimeMs: Date.parse(AS_OF),
    });
    const staleMovement = buildRowLineMovement({
      placedLine: 'SPR Away A +4.5(-110)',
      market: staleTextMarket,
      header: HEADER,
      freshness: staleFreshness,
    });
    expect(staleMovement.steam).toBe(false);
    expect(staleMovement.steamUnavailableReason).toBe(SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME);
    expect(isFreshContraSteamMovement(staleMovement)).toBe(false);

    const staleRowEntry: RowOptionEntry = {
      rowId: 'R1',
      text: 'SPR Away A +4.5(-110)',
      eventId: 'nba-1',
      lineFreshness: staleFreshness,
      lineMovement: staleMovement,
    };
    const staleCheck = buildCriticLineCheck({
      row: 'R1',
      label: staleRowEntry.text,
      marketKind: 'spread',
      side: 'Away A',
      rowEntry: staleRowEntry,
      header: HEADER,
      entry: {
        eventId: 'nba-1',
        matchup: 'Away A @ Home A',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: staleTextMarket,
        hasDirectionalSteam: true,
        outCountDiff: 0,
        netMarginGap: 0,
      },
    });
    expect(staleCheck.status).toBe('matched');
    expect(staleCheck.movement).not.toBe('against');
    expect(staleCheck.reason).not.toContain('steam_against_leg');
    expect(staleCheck.reason).not.toContain('fresh source movement is against pick');
    expect(staleCheck.reason).toContain('movement unknown');

    // Fresh computed movement steam passes the shared rule.
    const freshMarket = market(
      'Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -4.5(-110) / Away A +4.5(-110)',
      'Steam: TOWARD home Home A (-2.5 -> -4.5, 2.0 pts)'
    );
    const freshFreshness = buildRowLineFreshness({
      placedLine: 'SPR Away A +4.5(-110)',
      market: freshMarket,
      header: HEADER,
      referenceTimeMs: Date.parse(AS_OF),
    });
    const freshMovement = buildRowLineMovement({
      placedLine: 'SPR Away A +4.5(-110)',
      market: freshMarket,
      header: HEADER,
      freshness: freshFreshness,
    });
    expect(isFreshContraSteamMovement(freshMovement)).toBe(true);
  });

  it('proposer and Critic read the same steam constants and threshold boundary', () => {
    const oneSidedMarket =
      'SPR Home A -4.5(-110) / Away A +4.5(-110) | Open: -2.5 (as of 2026-12-19T16:50:00.000Z) -> Current: -4.5 | Steam: TOWARD home Home A (-2.5 -> -4.5, 2.0 pts) | as of 2026-12-19T17:00:00.000Z';
    const oneSidedAway = movementFor({
      label: 'SPR Away A +4.5(-110)',
      market: oneSidedMarket,
      side: 'Away A',
      header: HEADER,
    }).movement;
    expect(oneSidedAway.opening.value).toBe(2.5);
    expect(oneSidedAway.current.value).toBe(4.5);
    expect(oneSidedAway.delta).toBe(2);
    expect(oneSidedAway.steam).toBe(true);
    expect(oneSidedAway.steamAgainstLeg).toBe(true);

    expect(CRITIC_POINTS_THRESHOLD).toBe(SHADOW_STEAM_MOVE_THRESHOLD_POINTS);
    expect(CRITIC_ML_THRESHOLD).toBe(SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE);
    expect(CRITIC_WINDOW_MINUTES).toBe(SHADOW_STEAM_WINDOW_MINUTES);

    const atThresholdMarket = market(
      `Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS}(-110) / Away A +${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS}(-110)`
    );
    const atThreshold = movementFor({
      label: `SPR Home A -${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS}(-110)`,
      market: atThresholdMarket,
      side: 'Home A',
      header: HEADER,
    }).movement;
    expect(atThreshold.delta).not.toBeNull();
    expect(Math.abs(atThreshold.delta as number)).toBe(SHADOW_STEAM_MOVE_THRESHOLD_POINTS);
    expect(atThreshold.steam).toBe(false);

    const aboveThresholdMarket = market(
      `Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-19T16:50:00.000Z) -> Current: SPR Home A -${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS + 0.5}(-110) / Away A +${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS + 0.5}(-110)`
    );
    const aboveThreshold = movementFor({
      label: `SPR Home A -${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS + 0.5}(-110)`,
      market: aboveThresholdMarket,
      side: 'Home A',
      header: HEADER,
    }).movement;
    expect(aboveThreshold.steam).toBe(true);
    expect(aboveThreshold.steamForLeg).toBe(true);
    expect(aboveThreshold.steamAgainstLeg).toBe(false);
    expect(buildMovementRuleText()).toContain(`${SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE} ML`);
    expect(buildMovementRuleText()).toContain(`${SHADOW_STEAM_WINDOW_MINUTES} minutes`);

    const snapshot = makePromptSnapshot(aboveThresholdMarket, `+${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS + 0.5}(-110)`, `-${2.5 + SHADOW_STEAM_MOVE_THRESHOLD_POINTS + 0.5}(-110)`);
    const proposer = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, buildSnapshotBoardFreshness(snapshot, { now: new Date(AS_OF) }));
    expect(proposer.prompt).toContain('Engine veto precomputed');
    expect(proposer.prompt).toContain('engineVeto');
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('engineVeto');
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('contra_steam_leg');
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('steam_against_leg');
  });
});
