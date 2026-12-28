import { describe, it, expect, vi } from 'vitest';
import { adaptShadowSnapshot } from './adapter.ts';
import {
  buildBoardFreshness,
  buildRowLineFreshness,
  buildSnapshotBoardFreshness,
  filterScorecardForFreshness,
  formatBoardFreshnessPrompt,
  parseLineIsoMs,
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
  SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE,
} from './lineFreshness.ts';
import {
  buildCriticLineCheck,
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES as CRITIC_THRESHOLD,
} from './criticLineSource.ts';
import { reviseCriticLineMovementVerdicts } from './contracts.ts';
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
      winProbability: 0.71,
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
    const boardNow = new Date('2026-12-19T17:00:00.000Z');
    const board = buildSnapshotBoardFreshness(snapshot, { now: boardNow });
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

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain('Row Freshness');
    expect(prompt).toContain('R1:0m');
    expect(prompt).toContain('sourceDate=2026-12-19');
    expect(prompt).toContain(`threshold ${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES}m`);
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

  it('rejects age_unavailable by name stale_line_age_unavailable when the line as-of cannot produce an age', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData({ omitAsOf: true })));
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date('2026-12-19T17:00:00.000Z') });
    expect(board.ageUnavailableRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    expect(board.staleRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    for (const freshness of board.rows.values()) {
      expect(freshness.ageMinutes).toBeNull();
      expect(freshness.ageStatus).toBe('age_unavailable');
      expect(freshness.stale).toBe(true);
      expect(freshness.reason).toContain('age unavailable');
      expect(freshness.reason).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);
    }
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain('age_unavailable');
    expect(prompt).toContain('age_unavailable = no age');
    expect(prompt).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);
    expect(formatBoardFreshnessPrompt(board)).toContain('R1:age_unavailable');
  });

  it('uses one shared threshold for proposer skip and Critic stale-line agreement', () => {
    expect(CRITIC_THRESHOLD).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES);
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('engineVeto');
    expect(SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('stale_leg_line');
    const atThreshold = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market: 'SPR Home A -2.5(-110) | as of 2026-12-19T11:00:00.000Z',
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
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date('2026-12-19T17:00:00.000Z') });
    const staleFreshness = board.rows.get('R5')!;
    expect(staleFreshness.ageMinutes).toBe(SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1);
    expect(staleFreshness.ageStatus).toBe('stale_age');
    expect(staleFreshness.stale).toBe(true);
    expect(staleFreshness.reason).toContain(`${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES}m`);
    expect(board.staleRowIds).toEqual(['R5', 'R6']);

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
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
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date('2026-12-19T17:00:00.000Z') });
    expect(board.staleRowIds).toEqual(['R5', 'R6']);
    const staleFreshness = board.rows.get('R5')!;
    expect(staleFreshness.ageStatus).toBe('stale_date');
    expect(staleFreshness.sourceDate).toBe('2026-12-18');
    expect(staleFreshness.slateDate).toBe('2026-12-19');
    expect(staleFreshness.ageMinutes).toBe(24 * 60);
    expect(staleFreshness.reason).toContain('snapshot source date 2026-12-18 is not the slate date 2026-12-19');

    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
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

  it('defaults the freshness reference to now when no reference time is passed', () => {
    const nowMs = Date.parse('2026-12-19T23:01:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(nowMs);
    try {
      const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData()));
      const board = buildSnapshotBoardFreshness(snapshot);
      expect(board.referenceTimeMs).toBe(nowMs);
      expect(board.referenceTime).toBe('2026-12-19T23:01:00.000Z');
      for (const freshness of board.rows.values()) {
        expect(freshness.ageMinutes).toBe(361);
        expect(freshness.ageStatus).toBe('stale_age');
        expect(freshness.stale).toBe(true);
      }
      const direct = buildRowLineFreshness({
        placedLine: 'SPR Home A -2.5(-110)',
        market: 'SPR Home A -2.5(-110) / Away A +2.5(-110) | as of 2026-12-19T17:00:00.000Z',
        header: { eventId: 'nba-1', commence: '2026-12-19T19:00:00.000Z' } as any,
      });
      expect(direct.ageMinutes).toBe(361);
      expect(direct.ageStatus).toBe('stale_age');
      expect(direct.stale).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('parses valid ISO-8601 offsets including -05:00 and +00:00', () => {
    expect(parseLineIsoMs('2026-12-19T12:00:00-05:00')).toBe(Date.parse('2026-12-19T17:00:00.000Z'));
    expect(parseLineIsoMs('2026-12-19T17:00:00+00:00')).toBe(Date.parse('2026-12-19T17:00:00.000Z'));
    const offsetAsOf = '2026-12-19T12:00:00-05:00';
    const data = makeFreshnessData().replaceAll('2026-12-19T17:00:00.000Z', offsetAsOf);
    const snapshot = adaptShadowSnapshot(makeRequest(data));
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date('2026-12-19T17:00:00.000Z') });
    for (const freshness of board.rows.values()) {
      expect(freshness.asOf).toBe(offsetAsOf);
      expect(freshness.ageMinutes).toBe(0);
      expect(freshness.ageStatus).toBe('fresh');
      expect(freshness.stale).toBe(false);
      expect(freshness.sourceDate).toBe('2026-12-19');
    }
    expect(board.movements.get('R1')?.current.asOf).toBe(offsetAsOf);
  });

  it('rejects age_unavailable by name stale_line_age_unavailable at proposal, critic, and lock', () => {
    const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData({ omitAsOf: true })));
    const board = buildSnapshotBoardFreshness(snapshot, { now: new Date('2026-12-19T17:00:00.000Z') });
    const freshness = board.rows.get('R1')!;
    expect(freshness.ageStatus).toBe('age_unavailable');
    expect(freshness.stale).toBe(true);
    expect(freshness.reason).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);

    const filtered = filterScorecardForFreshness(
      {
        seat: 'a1',
        picks: [{ row: 'R1', note: 'no age' }, { row: 'R3', note: 'no age' }],
        parlay: { rows: ['R1', 'R3'], targetFit: 'in' },
        status: 'ok',
      },
      board.rows
    );
    expect(filtered.droppedRowIds).toEqual(['R1', 'R3']);
    expect(filtered.scorecard.picks).toEqual([]);
    expect(filtered.scorecard.parlay).toBeUndefined();
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);

    const lineCheck = buildCriticLineCheck({
      row: 'R1',
      label: 'SPR Home A -2.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      header: { eventId: 'nba-1', commence: '2026-12-19T19:00:00.000Z' } as any,
      entry: {
        eventId: 'nba-1',
        matchup: 'Away A @ Home A',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: 'SPR Home A -2.5(-110) / Away A +2.5(-110)',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0,
      },
      freshness,
    });
    expect(lineCheck.status).toBe('stale_line_age_unavailable');
    expect(lineCheck.reason).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);
    const revised = reviseCriticLineMovementVerdicts({
      verdictCard: {
        seat: 'critic',
        verdicts: [{ row: 'R1', verdict: 'approve', note: 'looks fresh' }],
      },
      taskEntries: [
        {
          row: 'R1',
          market: 'spread',
          side: 'Home A',
          label: 'SPR Home A -2.5(-110)',
          analystReason: 'a1: edge',
          analystReasons: [{ seat: 'a1', reason: 'edge' }],
          lineCheck,
        },
      ],
    });
    expect(revised.scorecard.verdicts[0].verdict).toBe('veto');
    expect(revised.scorecard.verdicts[0].note).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);
    expect(revised.adjustments[0]).toMatchObject({
      row: 'R1',
      from: 'approve',
      to: 'veto',
      action: 'vetoed_stale_line',
      basis: 'stale_line_age_unavailable',
    });

    const pick = buildLockedPick({
      report: makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]),
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('stale_leg_line');
    expect(pick.noPlayReason).toContain(SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE);
  });

  it('rejects a board whose newest line is 6 hours old at lock even when the report reference is newer', () => {
    const lockNow = new Date('2026-12-19T23:00:00.000Z');
    const staleAsOf = new Date(
      lockNow.getTime() - (SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1) * 60 * 1000
    ).toISOString();
    const snapshot = adaptShadowSnapshot(
      makeRequest(makeFreshnessData().replaceAll('2026-12-19T17:00:00.000Z', staleAsOf))
    );
    const report = makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]);
    report.freshness = {
      thresholdMinutes: SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
      referenceTime: staleAsOf,
      rowsInBoard: 6,
      droppedForFreshness: 0,
      oldestLineAgeMinutes: 0,
      newestLineAgeMinutes: 0,
      oldestEligibleLineAgeMinutes: 0,
      newestEligibleLineAgeMinutes: 0,
      ageUnavailableRows: 0,
      steamCount: 0,
      steamUnavailableCount: 0,
      steamUnavailableReasons: [],
      missingOpeningLineCount: 0,
    };
    const pick = buildLockedPick({
      report,
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now: lockNow,
    });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.noPlayReason).toContain('stale_leg_line');
    expect(pick.noPlayReason).toContain(`age=${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1}m`);
    expect(pick.noPlayReason).toContain('stale_age');
  });

  it('forces veto for approve on stale_line_mismatch and stale_line_missing, and rejects both at lock', () => {
    const header = { eventId: 'nba-1', commence: '2026-12-19T19:00:00.000Z' } as any;
    const referenceTimeMs = Date.parse('2026-12-19T17:00:00.000Z');
    const baseEntry = {
      eventId: 'nba-1',
      matchup: 'Away A @ Home A',
      sport: 'basketball_nba',
      fundamentals: '',
      injuries: '',
      hasDirectionalSteam: false,
      outCountDiff: 0,
      netMarginGap: 0,
    };
    const missingFreshness = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market: 'SPR Home A -2.5(-110) / Away A +2.5(-110) | as of 2026-12-19T17:00:00.000Z',
      header,
      referenceTimeMs,
    });
    const missingCheck = buildCriticLineCheck({
      row: 'R1',
      label: 'SPR Home A -2.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      header,
      entry: { ...baseEntry, market: 'Unavailable' },
      freshness: missingFreshness,
    });
    expect(missingCheck.status).toBe('stale_line_missing');

    const mismatchMarket = 'SPR Home A -3.5(-110) / Away A +3.5(-110) | as of 2026-12-19T17:00:00.000Z';
    const mismatchFreshness = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market: mismatchMarket,
      header,
      referenceTimeMs,
    });
    const mismatchCheck = buildCriticLineCheck({
      row: 'R2',
      label: 'SPR Home A -2.5(-110)',
      marketKind: 'spread',
      side: 'Home A',
      header,
      entry: { ...baseEntry, market: mismatchMarket },
      freshness: mismatchFreshness,
    });
    expect(mismatchCheck.status).toBe('stale_line_mismatch');

    const taskEntries = [
      {
        row: 'R1',
        market: 'spread',
        side: 'Home A',
        label: 'SPR Home A -2.5(-110)',
        analystReason: 'a1: edge',
        analystReasons: [{ seat: 'a1', reason: 'edge' }],
        lineCheck: missingCheck,
      },
      {
        row: 'R2',
        market: 'spread',
        side: 'Home A',
        label: 'SPR Home A -2.5(-110)',
        analystReason: 'a1: edge',
        analystReasons: [{ seat: 'a1', reason: 'edge' }],
        lineCheck: mismatchCheck,
      },
    ];
    const revised = reviseCriticLineMovementVerdicts({
      verdictCard: {
        seat: 'critic',
        verdicts: [
          { row: 'R1', verdict: 'approve', note: 'looks fine' },
          { row: 'R2', verdict: 'approve', note: 'looks fine' },
        ],
      },
      taskEntries,
    });
    expect(revised.scorecard.verdicts.map((entry: any) => entry.verdict)).toEqual(['veto', 'veto']);
    expect(revised.scorecard.verdicts[0].note).toContain('stale_line_missing');
    expect(revised.scorecard.verdicts[1].note).toContain('stale_line_mismatch');
    expect(revised.adjustments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 'R1', action: 'vetoed_stale_line', basis: 'stale_line_missing' }),
        expect.objectContaining({ row: 'R2', action: 'vetoed_stale_line', basis: 'stale_line_mismatch' }),
      ])
    );

    const mismatchData = makeFreshnessData().replace(
      'SPR Home A -2.5(-110) / Away A +2.5(-110)',
      'SPR Home A -3.5(-110) / Away A +3.5(-110)'
    );
    const mismatchSnapshot = adaptShadowSnapshot(makeRequest(mismatchData));
    const mismatchPick = buildLockedPick({
      report: makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]),
      snapshot: mismatchSnapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(mismatchPick.status).toBe('no_play');
    expect(mismatchPick.noPlayReason).toContain('stale_line_mismatch');

    const missingSnapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData()));
    const missingReport = makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]);
    missingReport.seats = [
      {
        seat: 'critic',
        criticTask: [
          {
            row: 'R1',
            lineCheck: {
              status: 'stale_line_missing',
              movement: 'unknown',
              rowLine: 'SPR Home A -2.5(-110)',
              sourceLine: null,
              sourceAsOf: null,
              reason: 'no snapshot Market source; named stale_line_missing; do not cite movement',
            },
          },
        ],
      },
    ];
    const missingPick = buildLockedPick({
      report: missingReport,
      snapshot: missingSnapshot,
      date: '2026-12-19',
      lessons: null,
      now: new Date('2026-12-19T17:00:00.000Z'),
    });
    expect(missingPick.status).toBe('no_play');
    expect(missingPick.noPlayReason).toContain('stale_line_missing');
  });

  it('rejects one stale-age line at proposal, critic, and lock', () => {
    const now = new Date('2026-12-19T17:00:00.000Z');
    const staleAgeMinutes = SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1;
    const staleAsOf = new Date(now.getTime() - staleAgeMinutes * 60000).toISOString();
    const snapshot = adaptShadowSnapshot(makeRequest(makeFreshnessData({ staleAsOf })));
    const board = buildSnapshotBoardFreshness(snapshot, { now });
    const staleFreshness = board.rows.get('R5')!;
    expect(staleFreshness.ageMinutes).toBe(staleAgeMinutes);
    expect(staleFreshness.ageStatus).toBe('stale_age');
    expect(staleFreshness.stale).toBe(true);
    expect(board.staleRowIds).toContain('R5');

    // Proposal: stale row is dropped from picks and parlay; prompt marks it do-not-propose.
    const filtered = filterScorecardForFreshness(
      {
        seat: 'a1',
        picks: [
          { row: 'R5', note: 'stale leg' },
          { row: 'R1', note: 'fresh leg' },
          { row: 'R3', note: 'fresh leg 2' },
        ],
        parlay: { rows: ['R5', 'R1', 'R3'], targetFit: 'in' },
        status: 'ok',
      },
      board.rows
    );
    expect(filtered.droppedRowIds).toEqual(['R5']);
    expect(filtered.scorecard.picks.map((pick: any) => pick.row)).toEqual(['R1', 'R3']);
    expect(filtered.scorecard.parlay.rows).toEqual(['R1', 'R3']);
    expect(filtered.scorecard.status).toBe('ok');
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain(`R5:${staleAgeMinutes}m:stale_age:STALE_DO_NOT_PROPOSE`);

    // Critic: the line check names stale_line_date and an approve is forced to veto.
    const lineCheck = buildCriticLineCheck({
      row: 'R5',
      label: 'SPR Home C -2.5(-110)',
      marketKind: 'spread',
      side: 'Home C',
      header: { eventId: 'nba-3', commence: '2026-12-19T20:00:00.000Z' } as any,
      entry: {
        eventId: 'nba-3',
        matchup: 'Away C @ Home C',
        sport: 'basketball_nba',
        fundamentals: '',
        injuries: '',
        market: `SPR Home C -2.5(-110) / Away C +2.5(-110) | as of ${staleAsOf}`,
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0,
      },
      freshness: staleFreshness,
      referenceTimeMs: now.getTime(),
      slateDate: '2026-12-19',
    });
    expect(lineCheck.status).toBe('stale_line_date');
    expect(lineCheck.reason).toContain('stale_line_date');
    expect(lineCheck.reason).toContain('stale_age');
    const revised = reviseCriticLineMovementVerdicts({
      verdictCard: {
        seat: 'critic',
        verdicts: [{ row: 'R5', verdict: 'approve', note: 'looks fine' }],
      },
      taskEntries: [
        {
          row: 'R5',
          market: 'spread',
          side: 'Home C',
          label: 'SPR Home C -2.5(-110)',
          analystReason: 'a1: edge',
          analystReasons: [{ seat: 'a1', reason: 'edge' }],
          lineCheck,
        },
      ],
    });
    expect(revised.scorecard.verdicts[0].verdict).toBe('veto');
    expect(revised.scorecard.verdicts[0].note).toContain('stale_line_date');
    expect(revised.adjustments[0]).toMatchObject({
      row: 'R5',
      from: 'approve',
      to: 'veto',
      action: 'vetoed_stale_line',
      basis: 'stale_line_date',
    });

    // Lock: a pick on the stale row is refused with the named stale leg reason.
    const pick = buildLockedPick({
      report: makeLockReport([{ row: 'R1' }, { row: 'R3' }, { row: 'R5' }]),
      snapshot,
      date: '2026-12-19',
      lessons: null,
      now,
    });
    expect(pick.status).toBe('no_play');
    expect(pick.legs).toEqual([]);
    expect(pick.noPlayReason).toContain('stale_leg_line');
    expect(pick.noPlayReason).toContain('R5');
    expect(pick.noPlayReason).toContain(`age=${staleAgeMinutes}m`);
    expect(pick.noPlayReason).toContain('stale_age');
  });

  it('uses the America/Chicago slate date for evening-CT source and commence timestamps', () => {
    const passedSlateDate = '2026-12-28';
    // 2026-12-29T02:30Z is 8:30 PM CT on 2026-12-28 (9:30 PM CT game start at 03:30Z).
    const asOf = '2026-12-29T02:30:00.000Z';
    const commence = '2026-12-29T03:30:00.000Z';
    const header = {
      eventId: 'late-ct-1',
      sport: 'basketball_nba',
      away: 'Away A',
      home: 'Home A',
      commence,
      options: [],
    } as any;
    const market = `SPR Home A -2.5(-110) / Away A +2.5(-110) | Open: SPR Home A -2.5(-110) / Away A +2.5(-110) (as of 2026-12-29T02:00:00.000Z) -> Current: SPR Home A -2.5(-110) / Away A +2.5(-110) | as of ${asOf}`;
    const freshness = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market,
      header,
      slateDate: passedSlateDate,
      referenceTimeMs: Date.parse(asOf),
    });
    expect(freshness.sourceDate).toBe('2026-12-28');
    expect(freshness.slateDate).toBe('2026-12-28');
    expect(freshness.ageStatus).toBe('fresh');
    expect(freshness.stale).toBe(false);

    const headerOnlySlate = buildRowLineFreshness({
      placedLine: 'SPR Home A -2.5(-110)',
      market,
      header,
      referenceTimeMs: Date.parse(asOf),
    });
    expect(headerOnlySlate.sourceDate).toBe('2026-12-28');
    expect(headerOnlySlate.slateDate).toBe('2026-12-28');
    expect(headerOnlySlate.ageStatus).toBe('fresh');
  });

  it('judges a late game by the passed slate date and still rejects a truly wrong-date snapshot', () => {
    const passedSlateDate = '2026-12-28';
    const now = new Date('2026-12-28T17:00:00.000Z');
    const lateGameData = makeFreshnessData()
      .replaceAll('2026-12-19T17:00:00.000Z', '2026-12-28T17:00:00.000Z')
      .replaceAll('2026-12-19T19:00:00.000Z', '2026-12-29T00:30:00.000Z')
      .replaceAll('2026-12-19T19:30:00.000Z', '2026-12-29T00:30:00.000Z')
      .replaceAll('2026-12-19T20:00:00.000Z', '2026-12-29T00:30:00.000Z');
    const lateGameBoard = buildSnapshotBoardFreshness(
      adaptShadowSnapshot(makeRequest(lateGameData)),
      { now, slateDate: passedSlateDate }
    );
    expect(lateGameBoard.staleRowIds).toEqual([]);
    for (const freshness of lateGameBoard.rows.values()) {
      expect(freshness.slateDate).toBe(passedSlateDate);
      expect(freshness.sourceDate).toBe(passedSlateDate);
      expect(freshness.ageStatus).toBe('fresh');
      expect(freshness.stale).toBe(false);
    }

    const wrongDateData = lateGameData.replaceAll(
      '2026-12-28T17:00:00.000Z',
      '2026-12-27T17:00:00.000Z'
    );
    const wrongDateBoard = buildSnapshotBoardFreshness(
      adaptShadowSnapshot(makeRequest(wrongDateData)),
      { now, slateDate: passedSlateDate }
    );
    expect(wrongDateBoard.staleRowIds).toEqual(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
    for (const freshness of wrongDateBoard.rows.values()) {
      expect(freshness.sourceDate).toBe('2026-12-27');
      expect(freshness.slateDate).toBe(passedSlateDate);
      expect(freshness.ageStatus).toBe('stale_date');
      expect(freshness.stale).toBe(true);
      expect(freshness.reason).toContain(
        'snapshot source date 2026-12-27 is not the slate date 2026-12-28'
      );
    }
  });
});
