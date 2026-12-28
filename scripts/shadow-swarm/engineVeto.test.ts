import { describe, expect, it, afterEach, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildLockedPick, lockDailyPick } from './daily.ts';
import { runDailyComparison } from './comparison.ts';
import { ENGINE_LINE_STALE_MINUTES } from './engineVeto.ts';
import { buildSnapshotBoardFreshness } from './lineFreshness.ts';
import { SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME } from './lineMovement.ts';
import { buildProposerSeatPrompt } from './prompts.ts';

const DATE = '2026-12-26';
const AS_OF = '2026-12-26T14:00:00.000Z';
const NOW = new Date('2026-12-26T15:00:00.000Z');
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function rowMath(overrides: Record<string, Record<string, unknown>> = {}) {
  const base: Record<string, Record<string, unknown>> = {
    R1: {
      market: 'SPR',
      side: 'home',
      p_final: 0.56,
      ev_percentage: 2.4,
      price_american: -110,
      model_spread_a: 0,
    },
    R2: {
      market: 'ML',
      side: 'home',
      p_final: 0.61,
      ev_percentage: 4.2,
      price_american: -150,
    },
    R3: {
      market: 'SPR',
      side: 'home',
      p_final: 0.57,
      ev_percentage: 2.1,
      price_american: -110,
    },
  };
  return {
    rows: Object.fromEntries(
      Object.entries(base).map(([rowId, row]) => [rowId, { ...row, ...(overrides[rowId] || {}) }])
    ),
  };
}

function makeData(options: {
  asOf?: string;
  steam?: string;
  markets?: Record<string, string>;
} = {}): string {
  const asOf = options.asOf || AS_OF;
  const steam = options.steam || 'Steam: neutral (0 pts)';
  const games = [
    { id: 'nba-1', away: 'Away One', home: 'Home One', commence: '2026-12-26T19:00:00.000Z', row: 'R1', label: 'SPR Home One -2.5(-110)', market: `SPR Home One -2.5(-110) / Away One +2.5(-110) | Line history: 1 snapshot | ${steam} | Divergence: none | as of ${asOf}` },
    { id: 'nfl-1', away: 'Away Two', home: 'Home Two', commence: '2026-12-26T19:00:00.000Z', row: 'R2', label: 'ML Home Two(-150)', market: `ML Home Two(-150) / Away Two(+130) | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none | as of ${asOf}` },
    { id: 'nhl-1', away: 'Away Three', home: 'Home Three', commence: '2026-12-26T19:00:00.000Z', row: 'R3', label: 'SPR Home Three -1.5(-110)', market: `SPR Home Three -1.5(-110) / Away Three +1.5(-110) | Line history: 1 snapshot | Steam: neutral (0 pts) | Divergence: none | as of ${asOf}` },
  ];
  const headers = games.map(
    (game) =>
      `event_id=${game.id} | sport=basketball_nba | ${game.away} @ ${game.home} | commence=${game.commence} | rows=${game.row}:${game.label}`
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
    (game) =>
      `[${game.id}] ${game.away} @ ${game.home}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | ` +
      `Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`
  );
  const dossiers = games.map((game) => [
    `=== GAME DOSSIER: ${game.id} ===`,
    `Rows: ${game.row}:${game.label}`,
    'Neutral site: false',
    'Site type: home',
    `Venue: Arena ${game.id}`,
    `Fundamentals: Home (${game.home}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1 | Away (${game.away}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable`,
    `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
    `Market: ${options.markets?.[game.id] ?? game.market}`,
    'Weather: indoor venue (weather not applicable)',
    'Gaps:',
  ].join('\n'));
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

function makeSnapshot(options: {
  asOf?: string;
  steam?: string;
  markets?: Record<string, string>;
  rowMath?: ReturnType<typeof rowMath>;
} = {}) {
  return adaptShadowSnapshot({
    snapshot_id: 'snap-engine-veto',
    row_math: options.rowMath || rowMath(),
    request_body: {
      task: "Analyze today's 3-game slate and build the best 3-leg parlay using only the slate rows.",
      eventIds: ['nba-1', 'nfl-1', 'nhl-1'],
      data: makeData({ asOf: options.asOf, steam: options.steam, markets: options.markets }),
      scorecardMode: true,
      allowParlay: true,
      allowSameGame: false,
      domain: 'multi-sport',
      settings: { disableFallback: true, forceFullSwarm: true },
    },
  });
}

function makeLockReport(
  picks: Array<{ row: string; reason?: string; isSteamMove?: boolean; steamDirection?: string }>
): any {
  return {
    tool: 'shadow-swarm',
    runId: 'run-engine-veto',
    finalStatus: 'ok',
    finalManagerResult: {
      ui_title: 'Engine veto lock card',
      summary: 'Engine veto test.',
      picks: picks.map((pick) => ({
        row: pick.row,
        reason: pick.reason || 'test leg',
        ...(pick.isSteamMove !== undefined ? { isSteamMove: pick.isSteamMove } : {}),
        ...(pick.steamDirection ? { steamDirection: pick.steamDirection } : {}),
      })),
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

function lockPick(snapshot: ReturnType<typeof makeSnapshot>, now = NOW) {
  return buildLockedPick({
    report: makeLockReport([{ row: 'R1' }, { row: 'R2' }, { row: 'R3' }]),
    snapshot,
    date: DATE,
    lessons: null,
    now,
  });
}

describe('shadow pick engine veto rules', () => {
  it('uses the engine 6-hour freshness window instead of the old 180-minute shadow rule', () => {
    // 4 hours old: the old shadow rule rejected it; the engine accepts it.
    const fourHoursOld = new Date(NOW.getTime() - 4 * 60 * 60 * 1000).toISOString();
    const accepted = lockPick(makeSnapshot({ asOf: fourHoursOld }));
    expect(accepted.status).toBe('locked');
    expect(accepted.legs).toHaveLength(3);

    // Past 6 hours: the engine rejects it.
    const staleAsOf = new Date(
      NOW.getTime() - (ENGINE_LINE_STALE_MINUTES + 60) * 60 * 1000
    ).toISOString();
    const rejected = lockPick(makeSnapshot({ asOf: staleAsOf }));
    expect(rejected.status).toBe('no_play');
    expect(rejected.noPlayReason).toContain('stale_leg_line: R1');
    expect(rejected.noPlayReason).toContain('age=420m');
  });

  it('rejects a leg the old shadow rule accepted when fresh computed steam is against the picked side', () => {
    const snapshot = makeSnapshot({
      markets: {
        'nba-1':
          'SPR Home One -2.5(-110) / Away One +2.5(-110) | Open: SPR Home One -4.5(-110) / Away One +4.5(-110) (as of 2026-12-26T13:50:00.000Z) -> Current: SPR Home One -2.5(-110) / Away One +2.5(-110) | Steam: TOWARD away Away One | AGAINST home Home One | as of 2026-12-26T14:00:00.000Z',
      },
    });
    const pick = lockPick(snapshot);
    expect(pick.status).toBe('no_play');
    expect(pick.noPlayReason).toContain('contra_steam_leg: R1');

    // The shortlist drops the vetoed row from the pickable slate; full board context and freshness keep it.
    const board = buildSnapshotBoardFreshness(snapshot, { now: NOW, slateDate: DATE });
    expect(board.movements.get('R1')).toMatchObject({
      steam: true,
      steamAgainstLeg: true,
      steamUnavailableReason: null,
    });
    const prompt = buildProposerSeatPrompt(snapshot, 'a1', 'Quant Proposer', undefined, undefined, board).prompt;
    expect(prompt).toContain('Engine veto precomputed');
    const pickable = prompt.slice(prompt.indexOf('Game Slate:'), prompt.indexOf('Snapshot Context:'));
    expect(pickable).not.toContain('R1 SPR Home One');
    expect(pickable).toContain('R2 ML Home Two(-150)');
    expect(prompt).toContain('Rows: R1:SPR Home One -2.5(-110)');
    expect(prompt).toContain('rows: R1:');
    expect(prompt).toContain('contra_steam_leg: R1');
  });

  it('does not veto on stale or undated dossier steam text or manager steam flags alone', () => {
    const staleOpening = makeSnapshot({
      markets: {
        'nba-1':
          'SPR Home One -2.5(-110) / Away One +2.5(-110) | Open: SPR Home One -4.5(-110) / Away One +4.5(-110) (as of 2026-12-25T10:00:00.000Z) -> Current: SPR Home One -2.5(-110) / Away One +2.5(-110) | Steam: TOWARD away Away One | AGAINST home Home One | as of 2026-12-26T14:00:00.000Z',
      },
    });
    const stalePick = lockPick(staleOpening);
    expect(stalePick.status).toBe('locked');
    expect(stalePick.noPlayReason ?? '').not.toContain('contra_steam_leg');
    const staleBoard = buildSnapshotBoardFreshness(staleOpening, { now: NOW, slateDate: DATE });
    expect(staleBoard.movements.get('R1')?.steam).toBe(false);
    expect(staleBoard.movements.get('R1')?.steamUnavailableReason).toBe(
      SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME
    );
    expect(staleBoard.engineVetoByRow?.get('R1')?.failure).toBeNull();

    const undated = makeSnapshot({
      markets: {
        'nba-1':
          'SPR Home One -2.5(-110) / Away One +2.5(-110) | Steam: TOWARD away Away One | AGAINST home Home One | as of 2026-12-26T14:00:00.000Z',
      },
    });
    const undatedPick = lockPick(undated);
    expect(undatedPick.status).toBe('locked');
    expect(undatedPick.noPlayReason ?? '').not.toContain('contra_steam_leg');

    const managerFlagPick = buildLockedPick({
      report: makeLockReport([
        { row: 'R1', isSteamMove: true, steamDirection: 'against_pick' },
        { row: 'R2' },
        { row: 'R3' },
      ]),
      snapshot: undated,
      date: DATE,
      lessons: null,
      now: NOW,
    });
    expect(managerFlagPick.status).toBe('locked');
    expect(managerFlagPick.noPlayReason ?? '').not.toContain('contra_steam_leg');
  });

  it('rejects low moneyline pFinal and low edge, and applies the dynamic edge hurdle', () => {
    const lowPFinal = lockPick(makeSnapshot({ rowMath: rowMath({ R2: { p_final: 0.45 } }) }));
    expect(lowPFinal.status).toBe('no_play');
    expect(lowPFinal.noPlayReason).toContain('p_final_below_min: R2 pFinal=0.45');

    const lowEdge = lockPick(makeSnapshot({ rowMath: rowMath({ R1: { ev_percentage: 0.5 } }) }));
    expect(lowEdge.status).toBe('no_play');
    expect(lowEdge.noPlayReason).toContain('edge_below_min: R1');

    // 2.0% edge clears the spread base gate (1.5%) but not the dynamic hurdle with an unconfirmed lineup (1.5 + 0.75).
    const dynamicHurdle = lockPick(
      makeSnapshot({ rowMath: rowMath({ R1: { ev_percentage: 2.0, lineup_status: 'unconfirmed' } }) })
    );
    expect(dynamicHurdle.status).toBe('no_play');
    expect(dynamicHurdle.noPlayReason).toContain('edge_below_min: R1');

    const passing = lockPick(makeSnapshot());
    expect(passing.status).toBe('locked');
    expect(passing.legs.every((leg) => !leg.skippedChecks)).toBe(true);
  });

  it('missing pFinal skips only that check and marks the leg', () => {
    const missingPFinal = lockPick(makeSnapshot({ rowMath: rowMath({ R1: { p_final: null } }) }));
    expect(missingPFinal.status).toBe('locked');
    expect(missingPFinal.legs[0]!.skippedChecks).toEqual(['pFinal']);
    expect(missingPFinal.legs[1]!.skippedChecks).toBeUndefined();

    const lowEdgeStillChecked = lockPick(
      makeSnapshot({ rowMath: rowMath({ R1: { p_final: null, ev_percentage: 0.5 } }) })
    );
    expect(lowEdgeStillChecked.status).toBe('no_play');
    expect(lowEdgeStillChecked.noPlayReason).toContain('edge_below_min: R1');
  });

  it('computes EV from p_final + price when ev_percentage is missing, and hard-fails negative computed EV', () => {
    const computedPass = lockPick(
      makeSnapshot({ rowMath: rowMath({ R2: { ev_percentage: null, p_final: 0.64 } }) })
    );
    expect(computedPass.status).toBe('locked');
    expect(computedPass.legs[1]!.skippedChecks).toBeUndefined();

    const computedFail = lockPick(
      makeSnapshot({ rowMath: rowMath({ R2: { ev_percentage: null, p_final: 0.61 } }) })
    );
    expect(computedFail.status).toBe('no_play');
    expect(computedFail.noPlayReason).toContain('edge_below_min: R2');

    const computedNegative = lockPick(
      makeSnapshot({ rowMath: rowMath({ R1: { ev_percentage: null, p_final: 0.4 } }) })
    );
    expect(computedNegative.status).toBe('no_play');
    expect(computedNegative.noPlayReason).toContain('edge_below_min: R1');

    const lowPFinalStillChecked = lockPick(
      makeSnapshot({ rowMath: rowMath({ R2: { ev_percentage: null, p_final: 0.45 } }) })
    );
    expect(lowPFinalStillChecked.status).toBe('no_play');
    expect(lowPFinalStillChecked.noPlayReason).toContain('p_final_below_min: R2 pFinal=0.45');
  });

  it('missing edge inputs still skip only that check and mark the leg', () => {
    const missingBoth = lockPick(
      makeSnapshot({ rowMath: rowMath({ R2: { p_final: null, ev_percentage: null } }) })
    );
    expect(missingBoth.status).toBe('locked');
    expect(missingBoth.legs[1]!.skippedChecks).toEqual(['pFinal', 'edge']);
    expect(missingBoth.legs[0]!.skippedChecks).toBeUndefined();
  });

  it('hard-fails edge_withheld model_disagrees_market instead of skipping edge', () => {
    const withheldWithMissingInputs = lockPick(
      makeSnapshot({
        rowMath: rowMath({
          R2: { edge_withheld: 'model_disagrees_market', p_final: null, ev_percentage: null },
        }),
      })
    );
    expect(withheldWithMissingInputs.status).toBe('no_play');
    expect(withheldWithMissingInputs.noPlayReason).toContain('edge_below_min: R2');
    expect(withheldWithMissingInputs.legs).toEqual([]);

    const withheldWithPositiveEv = lockPick(
      makeSnapshot({
        rowMath: rowMath({
          R2: { edge_withheld: 'model_disagrees_market', p_final: 0.61, ev_percentage: 4.2 },
        }),
      })
    );
    expect(withheldWithPositiveEv.status).toBe('no_play');
    expect(withheldWithPositiveEv.noPlayReason).toContain('edge_below_min: R2');
  });

  it('keeps skippedChecks in comparison output and keeps the pick locked before comparison', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'shadow-engine-veto-'));
    tempDirs.push(dir);
    const runsDir = path.join(dir, 'shadow-runs');
    const fetchFn = vi.fn(async () => {
      throw new Error('comparison must not call Supabase before the pick is locked');
    }) as unknown as typeof fetch;

    await expect(
      runDailyComparison({ runsDir, date: DATE, fetchFn, supabaseUrl: '', serviceRoleKey: '' })
    ).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();

    const snapshot = makeSnapshot({
      rowMath: rowMath({ R1: { p_final: null }, R2: { p_final: null, ev_percentage: null } }),
    });
    const pick = lockPick(snapshot);
    expect(pick.status).toBe('locked');
    const { pickPath } = await lockDailyPick({ runsDir, date: DATE, pick });
    const pickBefore = await readFile(pickPath, 'utf8');

    const { comparison } = await runDailyComparison({
      runsDir,
      date: DATE,
      fetchFn,
      supabaseUrl: '',
      serviceRoleKey: '',
    });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(comparison.lockedPickUnmodified).toBe(true);
    expect(comparison.shadowPick.legs[0]!.skippedChecks).toEqual(['pFinal']);
    expect(comparison.shadowPick.legs[1]!.skippedChecks).toEqual(['pFinal', 'edge']);
    expect(comparison.legComparison.shadowOnly[0]!.skippedChecks).toEqual(['pFinal']);
    expect(comparison.legComparison.shadowOnly[1]!.skippedChecks).toEqual(['pFinal', 'edge']);
    expect(await readFile(pickPath, 'utf8')).toBe(pickBefore);
  });
});
