import { describe, it, expect } from 'vitest';
import { adaptShadowSnapshot } from './adapter.ts';
import {
  buildBoardFreshness,
  buildRowLineFreshness,
  buildSnapshotBoardFreshness,
  filterScorecardForFreshness,
  formatBoardFreshnessPrompt,
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
} from './lineFreshness.ts';
import {
  buildCriticLineCheck,
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES as CRITIC_THRESHOLD,
} from './criticLineSource.ts';
import { SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION, buildProposerSeatPrompt } from './prompts.ts';
import { buildLockedPick } from './daily.ts';

function makeFreshnessData(options: { staleAsOf?: string; omitAsOf?: boolean } = {}): string {
  const asOfFor = (index: number) => {
    if (options.omitAsOf) return '';
    if (index === 2 && options.staleAsOf) return options.staleAsOf;
    return '2026-12-19T17:00:00.000Z';
  };
  const games = [
    { id: 'nba-1', away: 'Away A', home: 'Home A', commence: '2026-12-19T19:00:00.000Z', rows: ['R1', 'R2'] },
    { id: 'nba-2', away: 'Away B', home: 'Home B', commence: '2026-12-19T19:30:00.000Z', rows: ['R3', 'R4'] },
    { id: 'nba-3', away: 'Away C', home: 'Home C', commence: '2026-12-19T20:00:00.000Z', rows: ['R5', 'R6'] },
  ];
  const headers = games.map(
    (game, i) =>
      `event_id=${game.id} | sport=basketball_nba | ${game.away} @ ${game.home} | commence=${game.commence} | rows=` +
      `${game.rows[0]}:SPR ${game.home} -2.5(-110),${game.rows[1]}:SPR ${game.away} +2.5(-110)`
  );
  const intel = games.map(
    (game) =>
      `Matchup: ${game.away} @ ${game.home} [basketball_nba, ${game.id}, ${game.commence}]\n` +
      `Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${game.id}\nWeather: indoor venue (weather not applicable)`
  );
  const injuries = games.map(
    (game, i) =>
      `[${game.id}] ${game.away} @ ${game.home}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | ` +
      `Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: ${i === 0 ? 'uncertain_questionable' : 'home_advantage'}`
  );
  const dossiers = games.map((game, i) => {
    const asOf = asOfFor(i);
    const market = asOf
      ? `SPR ${game.home} -2.5(-110) / ${game.away} +2.5(-110) | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none | as of ${asOf}`
      : `SPR ${game.home} -2.5(-110) / ${game.away} +2.5(-110) | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none`;
    return [
      `=== GAME DOSSIER: ${game.id} ===`,
      `Rows: ${game.rows[0]}:SPR ${game.home} -2.5(-110) | ${game.rows[1]}:SPR ${game.away} +2.5(-110)`,
      'Neutral site: false',
      'Site type: home',
      `Venue: Arena ${game.id}`,
      `Fundamentals: Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1 | Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable`,
      `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
      `Market: ${market}`,
      'Weather: indoor venue (weather not applicable)',
      'Gaps:',
    ].join('\n');
  });
  return [
    '=== COMPACT SLATE ===',
    ...headers,
    '',
    '=== MATCHUP & ENVIRONMENTAL INTEL ===',
    intel.join('\n\n'),
    '',
    '=== CRITICAL INJURIES & SCRATCHES ===',
    injuries.join('\n'),
    '',
    ...dossiers,
  ].join('\n');
}

function makeRequest(data: string): Record<string, any> {
  return {
    task: "Analyze today's 3-game slate and build the best 2-leg parlay using only the slate rows.",
    eventIds: ['nba-1', 'nba-2', 'nba-3'],
    data,
    scorecardMode: true,
    allowParlay: true,
    allowSameGame: false,
    domain: 'multi-sport',
    settings: { disableFallback: true, forceFullSwarm: true },
  };
}

function makeLockReport(picks: Array<{ row: string; reason?: string }>): any {
  return {
    tool: 'shadow-swarm',
    runId: 'run-freshness-lock',
    finalStatus: 'ok',
    finalManagerResult: {
      ui_title: 'Freshness lock card',
      summary: 'Freshness lock test.',
      picks: picks.map((pick) => ({ row: pick.row, reason: pick.reason || 'test leg' })),
      wageringPass: false,
      criticApproved: true,
      scorecards: [],
      components: [],
      metadata: { dataIgnored: [], missingData: [], nextChanges: [] },
    },
    seats: [],
    lessons: null,
  };
}

describe('shadow line freshness contract', () => {
  it('fresh board is unaffected and every row carries placed line, as-of, age, and source date', () => {
    const data = makeFreshnessData();
    const snapshot = adaptShadowSnapshot(makeRequest(data));
    const board = buildSnapshotBoardFreshness(snapshot);
    expect(board.rows.size).toBe(6);
    expect(board.staleRowIds).toEqual([]);
    expect(board.ageUnavailableRowIds).toEqual([]);
    expect(board.oldestLineAgeMinutes).toBe(0);
    expect(board.newestLineAgeMinutes).toBe(0);
    for (const rowId of board.rowIds) {
      const freshness = board.rows.get(rowId)!;
      expect(freshness.placedLine).toContain('SPR');
      expect(freshness.asOf).toBe('2026-12-19T17:00:00.000Z');
      expect(freshness.ageMinutes).toBe(0);
      expect(freshness.sourceDate).toBe('2026-12-19');
      expect(freshness.slateDate).toBe('2026-12-19');
      expect(freshness.ageStatus).toBe('fresh');
      expect(freshness.stale).toBe(false);
      expect(freshness.thresholdMinutes).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES);
    }
    const rowMap = new Map([
      ['R1', { rowId: 'R1', text: 'SPR Home A -2.5(-110)', eventId: 'nba-1' }],
    ]);
    const attached = buildBoardFreshness({
      headers: [],
      entries: [],
      rowMap,
    });
    expect(attached.rows.size).toBe(1);

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined).prompt;
    expect(prompt).toContain('Row Freshness');
    expect(prompt).toContain('R1:0m');
    expect(prompt).toContain('sourceDate=2026-12-19');
    expect(prompt).toContain('threshold 180m');
    expect(prompt).toContain('skip stale rows or sourceDate != slate date');

    const scorecard = {
      seat: 'a1',
      picks: [{ row: 'R1', note: 'fresh edge' }],
      parlay: { rows: ['R1', 'R3'], targetFit: 'in' },
      status: 'ok',
    };
    const filtered = filterScorecardForFreshness(scorecard, board.rows);
    expect(filtered.droppedRowIds).toEqual([]);
    expect(filtered.scorecard).toBe(scorecard);
    expect(filtered.scorecard.picks).toEqual(scorecard.picks);
    expect(filtered.scorecard.parlay).toEqual(scorecard.parlay);

    const lineCheck = buildCriticLineCheck({
      row: 'R1',
      label: 'SPR Home A -2.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      header: undefined,
      entry: {
        eventId: 'nba-1',
        matchup: 'Away A @ Home A',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: 'SPR Home A -2.5(-110) / Away A +2.5(-110) | as of 2026-12-19T17:00:00.000Z',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0,
      },
      freshness: board.rows.get('R1'),
    });
    expect(lineCheck.status).toBe('matched');
  });

  it('names age_unavailable when the line as-of cannot produce an age', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData({ omitAsOf: true })));
    const board = buildSnapshotBoardFreshness(snapshot);
    expect(board.ageUnavailableRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    for (const freshness of board.rows.values()) {
      expect(freshness.ageMinutes).toBeNull();
      expect(freshness.ageStatus).toBe('age_unavailable');
      expect(freshness.stale).toBe(false);
      expect(freshness.reason).toContain('age unavailable');
    }
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined).prompt;
    expect(prompt).toContain('age_unavailable');
    expect(prompt).toContain('age_unavailable = no age');
    expect(formatBoardFreshnessPrompt(board)).toContain('R1:age_unavailable');
  });

  it('uses one shared threshold for proposer skip and Critic stale-line agreement', () => {
    expect(CRITIC_THRESHOLD).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES);
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain(
      `${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES} minutes`
    );
    const atThreshold = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market: 'SPR Home A -2.5(-110) | as of 2026-12-19T14:00:00.000Z',
      header: { eventId: 'nba-1', commence: '2026-12-19T19:00:00.000Z' } as any,
      referenceTimeMs: Date.parse('2026-12-19T17:00:00.000Z'),
    });
    expect(atThreshold.ageMinutes).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES);
    expect(atThreshold.ageStatus).toBe('fresh');
    expect(atThreshold.stale).toBe(false);

    const staleAsOf = new Date(
      Date.parse('2026-12-19T17:00:00.000Z') - (SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1) * 60000
    ).toISOString();
    const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData({ staleAsOf })));
    const board = buildSnapshotBoardFreshness(snapshot);
    const staleFreshness = board.rows.get('R5')!;
    expect(staleFreshness.ageMinutes).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1);
    expect(staleFreshness.ageStatus).toBe('stale_age');
    expect(staleFreshness.stale).toBe(true);
    expect(staleFreshness.reason).toContain(`${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES}m`);
    expect(board.staleRowIds).toEqual(['R5', 'R6']);

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined).prompt;
    expect(prompt).toContain(`R5:${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1}m`);
    expect(prompt).toContain('stale_age');
    expect(prompt).toContain('STALE_DO_NOT_PROPOSE');

    const scorecard = {
      seat: 'a1',
      picks: [
        { row: 'R1', note: 'fresh edge' },
        { row: 'R5', note: 'stale edge' },
      ],
      parlay: { rows: ['R1', 'R5'], targetFit: 'in' },
      status: 'ok',
    };
    const filtered = filterScorecardForFreshness(scorecard, board.rows);
    expect(filtered.droppedRowIds).toEqual(['R5']);
    expect(filtered.scorecard.picks.map((pick: any) => pick.row)).toEqual(['R1']);
    expect(filtered.scorecard.parlay).toBeUndefined();

    const criticCheck = buildCriticLineCheck({
      row: 'R5',
      label: 'SPR Home C -2.5(-110)',
      marketKind: 'spread',
      side: 'Home C',
      entry: {
        eventId: 'nba-3',
        matchup: 'Away C @ Home C',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: 'SPR Home C -2.5(-110) | as of ' + staleAsOf,
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0,
      },
      freshness: staleFreshness,
    });
    expect(criticCheck.status).toBe('stale_line_date');
    expect(criticCheck.reason).toContain('stale_age');
    expect(criticCheck.reason).toContain(`${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES}m`);
    expect(criticCheck.reason).toContain('stale_line_date');
  });

  it('mixed dates produce named stale_date reasons and refuse a stale leg at lock', () => {
    const snapshot = adaptShadowSnapshot(
      makeRequest(makeFreshnessData({ staleAsOf: '2026-12-18T17:00:00.000Z' }))
    );
    const board = buildSnapshotBoardFreshness(snapshot);
    expect(board.staleRowIds).toEqual(['R5', 'R6']);
    const staleFreshness = board.rows.get('R5')!;
    expect(staleFreshness.ageStatus).toBe('stale_date');
    expect(staleFreshness.sourceDate).toBe('2026-12-18');
    expect(staleFreshness.slateDate).toBe('2026-12-19');
    expect(staleFreshness.ageMinutes).toBe(24 * 60);
    expect(staleFreshness.reason).toContain('snapshot source date 2026-12-18 is not the slate date 2026-12-19');

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined).prompt;
    expect(prompt).toContain('R5:1440m:stale_date:STALE_DO_NOT_PROPOSE');
    expect(prompt).toContain('sourceDate=2026-12-18');
    expect(prompt).toContain('asOf=2026-12-18T17:00:00.000Z');

    const criticCheck = buildCriticLineCheck({
      row: 'R5',
      label: 'SPR Home C -2.5(-110)',
      marketKind: 'spread',
      side: 'Home C',
      freshness: staleFreshness,
    });
    expect(criticCheck.status).toBe('stale_line_date');
    expect(criticCheck.reason).toContain('snapshot source date 2026-12-18 is not the slate date 2026-12-19');
    expect(criticCheck.reason).toContain('stale_date');

    const pick = buildLockedPick({
      report: makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]),
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.noPlayReason).toMatch(/stale_leg_line/);
    expect(pick.noPlayReason).toContain('R5');
    expect(pick.noPlayReason).toContain('age=1440m');
    expect(pick.noPlayReason).toContain('stale_date');

    const staleAgeSnapshot = adaptShadowSnapshot(
      makeRequest(
        makeFreshnessData({
          staleAsOf: new Date(
            Date.parse('2026-12-19T17:00:00.000Z') - (SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1) * 60000
          ).toISOString(),
        })
      )
    );
    const staleAgePick = buildLockedPick({
      report: makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]),
      snapshot: staleAgeSnapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(staleAgePick.status).toBe('no_play');
    expect(staleAgePick.noPlayReason).toMatch(/stale_leg_line/);
    expect(staleAgePick.noPlayReason).toContain('R5');
    expect(staleAgePick.noPlayReason).toContain(
      `age=${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1}m`
    );
    expect(staleAgePick.noPlayReason).toContain('stale_age');
  });
});
