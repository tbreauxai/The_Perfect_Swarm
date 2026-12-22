import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildNoPlayPick,
  lockDailyPick,
  pickPathFor,
  type ShadowLockedPick,
  type ShadowPickLeg,
} from './daily.ts';
import { runDailyComparison } from './comparison.ts';
import { auditDailyPick } from './audit.ts';

const DATE = '2026-12-17';
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'shadow-comparison-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function shadowLeg(partial: Partial<ShadowPickLeg> & Pick<ShadowPickLeg, 'rowId' | 'optionText'>): ShadowPickLeg {
  return {
    eventId: null,
    sport: 'basketball_nba',
    matchup: null,
    market: null,
    selection: null,
    line: null,
    oddsAmerican: -110,
    oddsDecimal: 1.909,
    pickReason: null,
    ...partial,
  };
}

function lockedPick(date = DATE): ShadowLockedPick {
  return {
    tool: 'shadow-swarm-daily-pick',
    pickId: `${date}:snap-shadow`,
    date,
    snapshotId: 'snap-shadow',
    runId: 'run-shadow',
    lockedAt: `${date}T17:00:00.000Z`,
    finalStatus: 'ok',
    status: 'locked',
    reasoning: 'Shadow liked CHA spread + BUF spread + COL spread.',
    stake: { units: 1, source: 'manager' },
    confidence: 0.62,
    confidenceSource: 'manager',
    winProbability: 0.71,
    winProbabilitySource: 'manager.winProbability',
    probabilityCalibration: {
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      calibrationVersion: 'tps-logit-bias-v1',
      sampleSize: 0,
      status: 'calibration_unavailable',
      reason: 'calibration_state_missing',
    },
    legs: [
      shadowLeg({
        rowId: 'R1',
        eventId: 'nba-1',
        matchup: 'LA Clippers @ Charlotte Hornets',
        optionText: 'SPR CHA -2.5(-110)',
        market: 'SPR',
        selection: 'CHA',
        line: -2.5,
        oddsAmerican: -110,
        pickReason: 'Home form edge',
      }),
      shadowLeg({
        rowId: 'R4',
        eventId: 'nfl-1',
        matchup: 'Kansas City Chiefs @ Buffalo Bills',
        optionText: 'SPR BUF -1.5(-110)',
        market: 'SPR',
        selection: 'BUF',
        line: -1.5,
        oddsAmerican: -110,
        pickReason: 'Line value',
      }),
      shadowLeg({
        rowId: 'R7',
        eventId: 'nhl-1',
        matchup: 'New York Rangers @ Colorado Avalanche',
        optionText: 'SPR COL -1.5(-110)',
        market: 'SPR',
        selection: 'COL',
        line: -1.5,
        oddsAmerican: -110,
        pickReason: 'Roster health edge',
      }),
    ],
    parlay: { legCount: 3, decimalOdds: 6.958, americanOdds: 596 },
    lessonCitations: [],
    lessonsApplied: [],
    lessonsHash: null,
    lessonsVersion: null,
    managerReported: {
      dataIgnored: ['referee assignments'],
      missingData: ['weather forecast'],
      nextChanges: [],
    },
  };
}

async function writePick(dir: string, pick: ShadowLockedPick): Promise<string> {
  const pickPath = pickPathFor(dir, pick.date);
  await mkdir(path.dirname(pickPath), { recursive: true });
  await writeFile(pickPath, `${JSON.stringify(pick, null, 2)}\n`, 'utf8');
  return pickPath;
}

function jsonResponse(rows: unknown[]): Response {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

const ACTUAL_BET = {
  id: 'bet-actual-1',
  dateAdded: '2026-12-17T18:30:00.000Z',
  aiModel: 'Swarm v2 Aggregator',
  status: 'pending',
  market: 'parlay',
  eventId: 'evt-swarm-parlay',
  odds: 540,
  stake: 1,
  aiReasoning: 'Actual swarm took CHA spread plus Over 220.5.',
  legs: [
    {
      side: 'CHA -2.5 (-110)',
      market: 'spreads',
      line: -2.5,
      eventId: 'nba-1',
      matchup: 'LA Clippers @ Charlotte Hornets',
    },
    {
      side: 'Over 220.5 (-110)',
      market: 'total',
      line: 220.5,
      eventId: 'nba-1',
      matchup: 'LA Clippers @ Charlotte Hornets',
    },
  ],
};

describe('post-lock comparison', () => {
  it('compares by explicit bet id and never modifies the locked pick', async () => {
    const dir = await makeTempDir();
    const pickPath = await writePick(dir, lockedPick());
    const before = await readFile(pickPath, 'utf8');
    let fetchCalls = 0;
    const fetchFn = (async (input: any) => {
      fetchCalls += 1;
      const url = String(input);
      if (url.includes('/rest/v1/bets?id=eq.bet-actual-1')) return jsonResponse([ACTUAL_BET]);
      if (url.includes('/rest/v1/ai_recommendations?id=eq.')) return jsonResponse([]);
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const { comparison, comparisonPath } = await runDailyComparison({
      runsDir: dir,
      date: DATE,
      betId: 'bet-actual-1',
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn,
      now: new Date('2026-12-17T19:00:00.000Z'),
    });

    expect(fetchCalls).toBe(1);
    expect(comparison.status).toBe('compared');
    expect(comparison.actualSwarmRan).toBe(true);
    expect(comparison.actualSwarm?.sourceTable).toBe('bets');
    expect(comparison.actualSwarm?.oddsAmerican).toBe(540);
    expect(comparison.legComparison.sameCount).toBe(1);
    expect(comparison.legComparison.sameLegs[0]?.shadowRowId).toBe('R1');
    expect(comparison.legComparison.shadowOnlyCount).toBe(2);
    expect(comparison.legComparison.actualOnlyCount).toBe(1);
    expect(comparison.legComparison.actualOnly[0]?.label).toContain('Over 220.5');
    expect(comparison.shadowPick.parlayAmericanOdds).toBe(596);
    expect(comparison.shadowPick.winProbability).toBe(0.71);
    expect(comparison.shadowPick.winProbabilitySource).toBe('manager.winProbability');
    expect(comparison.shadowPick.probabilityCalibration?.status).toBe('calibration_unavailable');
    expect(comparison.confidenceComparison.actual).toBeNull();
    expect(comparison.dataUsedMissed.shadow.missingData).toContain('weather forecast');
    expect(comparison.logicDifferenceTrace.join(' ')).toContain('Observation only');
    expect(comparison.logicDifferenceTrace.join(' ')).toContain('actual-only');
    expect(comparisonPath).toBe(path.join(path.dirname(pickPath), 'comparison.json'));

    const written = JSON.parse(await readFile(comparisonPath, 'utf8'));
    expect(written.tool).toBe('shadow-swarm-daily-comparison');
    expect(written.shadowPick.winProbability).toBe(0.71);
    expect(written.shadowPick.probabilityCalibration.reason).toBe('calibration_state_missing');
    expect(written.comparisonObservation).toContain('no rule change');
    expect(await readFile(pickPath, 'utf8')).toBe(before);
  });

  it('auto-finds the latest same-day swarm parlay and ignores other days and non-swarm rows', async () => {
    const dir = await makeTempDir();
    await writePick(dir, lockedPick());
    const bets = [
      { ...ACTUAL_BET, id: 'other-day', dateAdded: '2026-12-16T18:00:00.000Z', aiReasoning: 'old day' },
      { ...ACTUAL_BET, id: 'non-swarm', dateAdded: '2026-12-17T20:00:00.000Z', aiModel: 'User Model', aiReasoning: 'not swarm' },
      { ...ACTUAL_BET, id: 'swarm-older', dateAdded: '2026-12-17T17:00:00.000Z', aiReasoning: 'older swarm' },
      { ...ACTUAL_BET, id: 'swarm-latest', dateAdded: '2026-12-17T21:00:00.000Z', aiReasoning: 'latest swarm' },
    ];
    const recs = [
      {
        id: 'rec-1',
        dateAdded: '2026-12-17T22:00:00.000Z',
        aiModel: 'User Recs',
        recommendations: [
          {
            id: 'rec-item-non-swarm',
            market: 'parlay',
            odds: 700,
            legs: [{ side: 'BUF -1.5' }, { side: 'COL -1.5' }],
          },
        ],
      },
    ];
    const fetchFn = (async (input: any) => {
      const url = String(input);
      if (url.includes('/rest/v1/bets?')) return jsonResponse(bets);
      if (url.includes('/rest/v1/ai_recommendations?')) return jsonResponse(recs);
      return jsonResponse([]);
    }) as typeof fetch;

    const { comparison } = await runDailyComparison({
      runsDir: dir,
      date: DATE,
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn,
    });

    expect(comparison.status).toBe('compared');
    expect(comparison.lookup.mode).toBe('auto');
    expect(comparison.actualSwarm?.sourceTable).toBe('bets');
    expect(comparison.actualSwarm?.sourceRecordId).toBe('swarm-latest');
    expect(comparison.actualSwarm?.reasoning).toBe('latest swarm');
    expect(comparison.lookup.duplicatesConsidered).toBe(1);
  });

  it('records a clear skip when the actual swarm did not run', async () => {
    const dir = await makeTempDir();
    const pickPath = await writePick(dir, lockedPick());
    let called = 0;
    const fetchFn = (async () => {
      called += 1;
      return jsonResponse([]);
    }) as typeof fetch;

    const { comparison, comparisonPath } = await runDailyComparison({
      runsDir: dir,
      date: DATE,
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn,
    });

    expect(called).toBe(2);
    expect(comparison.status).toBe('skipped_no_actual_swarm_bet');
    expect(comparison.actualSwarmRan).toBe(false);
    expect(comparison.actualSwarm).toBeNull();
    expect(comparison.skipReason).toContain('No same-day');
    expect(comparison.logicDifferenceTrace.join(' ')).toContain('Shadow pick was locked before this lookup');
    const written = JSON.parse(await readFile(comparisonPath, 'utf8'));
    expect(written.status).toBe('skipped_no_actual_swarm_bet');
    expect(path.dirname(comparisonPath)).toBe(path.dirname(pickPath));
  });

  it('requires an existing locked pick before any Supabase lookup (no pre-lock comparison)', async () => {
    const dir = await makeTempDir();
    let called = 0;
    const fetchFn = (async () => {
      called += 1;
      return jsonResponse([]);
    }) as typeof fetch;
    await expect(
      runDailyComparison({
        runsDir: dir,
        date: DATE,
        supabaseUrl: 'https://example.supabase.co',
        serviceRoleKey: 'service-key',
        fetchFn,
      })
    ).rejects.toThrow();
    expect(called).toBe(0);
  });

  it('skips comparison for a no-play pick and writes the artifact', async () => {
    const dir = await makeTempDir();
    const noPlay = buildNoPlayPick({
      date: DATE,
      reason: 'fresh swarm trigger failed: timeout',
      now: new Date('2026-12-17T17:00:00.000Z'),
    });
    expect(noPlay.status).toBe('no_play');
    expect(noPlay.legs).toEqual([]);
    expect(noPlay.stake.units).toBe(0);
    await writePick(dir, noPlay);
    let called = 0;
    const fetchFn = (async () => {
      called += 1;
      return jsonResponse([]);
    }) as typeof fetch;

    const { comparison } = await runDailyComparison({
      runsDir: dir,
      date: DATE,
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn,
    });

    expect(called).toBe(0);
    expect(comparison.status).toBe('skipped_shadow_no_play');
    expect(comparison.skipReason).toContain('fresh swarm trigger failed');
    expect(comparison.actualSwarm).toBeNull();
  });

  it('records lookup errors without failing, and no-play mode locks a clear record', async () => {
    const dir = await makeTempDir();
    await writePick(dir, lockedPick());
    const fetchFn = (async () =>
      new Response('boom', { status: 500 })) as unknown as typeof fetch;
    const { comparison } = await runDailyComparison({
      runsDir: dir,
      date: DATE,
      supabaseUrl: 'https://example.supabase.co',
      serviceRoleKey: 'service-key',
      fetchFn,
    });
    expect(comparison.status).toBe('skipped_lookup_error');
    expect(comparison.skipReason).toContain('HTTP 500');

    const dir2 = await makeTempDir();
    const pick = buildNoPlayPick({
      date: DATE,
      reason: 'no fresh snapshot with events after trigger',
      now: new Date('2026-12-17T17:00:00.000Z'),
    });
    const locked = await lockDailyPick({ runsDir: dir2, date: DATE, pick });
    const saved = JSON.parse(await readFile(locked.pickPath, 'utf8'));
    expect(saved.status).toBe('no_play');
    expect(saved.noPlayReason).toBe('no fresh snapshot with events after trigger');
    await expect(lockDailyPick({ runsDir: dir2, date: DATE, pick })).rejects.toThrow();
  });

  it('audit records comparison as an observation only and never rewrites rules from it', async () => {
    const dir = await makeTempDir();
    const pick = lockedPick();
    const pickPath = await writePick(dir, pick);
    await writeFile(
      path.join(dir, DATE, 'comparison.json'),
      `${JSON.stringify(
        {
          tool: 'shadow-swarm-daily-comparison',
          schemaVersion: 1,
          status: 'compared',
          actualSwarm: { found: true },
          legComparison: { sameCount: 1, shadowOnlyCount: 2, actualOnlyCount: 1 },
          comparisonObservation:
            'Comparison (observation only; no rule change): same legs 1, shadow-only 2, actual-only 1.',
        },
        null,
        2
      )}\n`,
      'utf8'
    );
    const grade = {
      tool: 'shadow-swarm-grade',
      pickId: pick.pickId,
      date: DATE,
      snapshotId: pick.snapshotId,
      gradedAt: '2026-12-17T23:00:00.000Z',
      firstGradedAt: '2026-12-17T23:00:00.000Z',
      attempts: 1,
      parlayResult: 'pending',
      legs: pick.legs.map((leg) => ({
        rowId: leg.rowId,
        eventId: leg.eventId,
        sport: leg.sport,
        matchup: leg.matchup,
        optionText: leg.optionText,
        market: leg.market,
        selection: leg.selection,
        line: leg.line,
        oddsAmerican: leg.oddsAmerican,
        result: 'pending',
        basis: 'pending',
        reason: 'event_not_completed',
        closingOddsAmerican: null,
        clvProbability: null,
        clvPercent: null,
      })),
      pendingLegs: pick.legs.map((leg) => leg.rowId),
      pendingEventIds: pick.legs.map((leg) => leg.eventId).filter(Boolean),
      retryPending: false,
    };
    await writeFile(path.join(dir, DATE, 'grade.json'), `${JSON.stringify(grade)}\n`, 'utf8');
    const lessonsPath = path.join(dir, 'lessons.md');
    const lessonsRaw = [
      '# Shadow Analyst Lessons',
      '',
      '## Rules',
      '',
      '### RULE-001: Fade stale totals',
      '- status: validated',
      '- rule: Fade stale totals when line moved 1+ point against the model.',
      '- games: 2',
      '- wins: 1',
      '- losses: 1',
      '- pushes: 0',
      '- applied: 2026-12-15, 2026-12-16',
      '',
      '## Observations',
      '',
      '- [2026-12-16] [OBS-001] Existing observation.',
      '',
      '## Daily Pick Log',
      '',
      '## Daily Audit Log',
    ].join('\n');
    await writeFile(lessonsPath, lessonsRaw, 'utf8');

    const { audit } = await auditDailyPick({
      pickPath,
      lessonsPath,
      now: new Date('2026-12-18T03:00:00.000Z'),
    });

    expect(audit.comparison?.status).toBe('compared');
    expect(audit.comparison?.sameLegs).toBe(1);
    expect(audit.comparison?.rulesChangedByComparison).toBe(false);
    expect(audit.lessonsUpdate.ruleUpdates).toEqual([]);
    const after = await readFile(lessonsPath, 'utf8');
    expect(after).toContain('Comparison (observation only; no rule change): same legs 1');
    expect(after).toContain('- games: 2');
    expect(after).toContain('Fade stale totals when line moved 1+ point against the model.');
    expect(after).toContain('OBS-AUDIT-2026-12-17');
  });
});
