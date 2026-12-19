import { describe, expect, it } from 'vitest';
import {
  americanToDecimal,
  decimalToAmerican,
  impliedProbability,
  type ShadowLockedPick,
  type ShadowPickLeg,
} from './daily.ts';
import { clvPct } from './gradingMath.ts';
import { gradeLockedPick, type ShadowOutcomeLeg } from './grade.ts';

/**
 * Regression note (structural audit item 4, 2026-12-19)
 *
 * These parity tests pin the shadow analyst grading math to the DuelOdds app math:
 *   - TPS scripts/shadow-swarm/grade.ts computeClv and scripts/shadow-swarm/daily.ts
 *     odds conversions (now scripts/shadow-swarm/gradingMath.ts)
 *   - DuelOdds src/math/clv.ts clvPct and src/math/odds.ts americanToDecimal/impliedProb/devigTwoWay
 *
 * The reference functions below are a pinned copy of DuelOdds at commit
 * 31a6d9e0a3b0bdc0609d57d7e138e9670652ff99 (DEVIG_METHOD = 'shin'), because TPS CI
 * does not check out the DuelOdds repo. If DuelOdds changes its odds or CLV math,
 * update this reference copy and the shadow implementation together, then re-run
 * `npx vitest run scripts/shadow-swarm/clvParity.test.ts`.
 *
 * Real mismatches exposed and fixed by this suite:
 *   1. Shadow CLV was raw implied-probability points (`closingImplied - pickImplied`,
 *      unit: probability points) instead of the DuelOdds stake-return percent
 *      `(closingDevigProb * placedDecimal - 1) * 100` with the Shin two-way close.
 *   2. Shadow CLV needed only one closing price; DuelOdds clvPct needs both sides of
 *      the close and returns null without them. Shadow now returns null without a
 *      two-way close (`closingOddsOther` / event `closingOddsOther`).
 *   3. Push and void legs carry no CLV sample in DuelOdds (clvMean classifyClvRow
 *      returns `push_or_void`); shadow now emits null CLV for push/void legs and
 *      accepts `void` (plus `voided`/`canceled`/`cancelled`) as a leg result.
 *   4. Shadow americanToDecimal rounded to 4 decimal places and impliedProbability
 *      used a different formula; both now match DuelOdds odds.ts exactly.
 *   5. A missing stake crashed gradeLockedPick; shadow now emits stakeUnits 0 and
 *      CLV stays stake-independent like DuelOdds clvPct.
 */

// ---- Pinned DuelOdds reference copy (src/math/odds.ts, src/math/clv.ts) ----

const refFinite = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n);

function refAmericanToDecimal(american: number | null | undefined): number | null {
  if (!refFinite(american) || american === 0 || Math.abs(american) < 100) return null;
  return american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
}

function refImpliedProb(american: number | null | undefined): number | null {
  const d = refAmericanToDecimal(american);
  return d === null ? null : 1 / d;
}

function refShinTwoWay(a: number, b: number): [number, number] | null {
  const B = a + b;
  if (!refFinite(B) || B <= 1) return null;
  const D = a - b;
  const raw = ((B - 1) * (D * D - B)) / (B * (D * D - 1));
  if (!refFinite(raw)) return null;
  const z = Math.min(0.5, Math.max(0, raw));
  const p = (q: number) =>
    (Math.sqrt(z * z + (4 * (1 - z) * q * q) / B) - z) / (2 * (1 - z));
  const pa = p(a);
  const pb = p(b);
  const s = pa + pb;
  if (!refFinite(pa) || !refFinite(pb) || !refFinite(s) || s <= 0) return null;
  return [pa / s, pb / s];
}

function refDevigTwoWayShin(americanA: number, americanB: number): [number, number] | null {
  const a = refImpliedProb(americanA);
  const b = refImpliedProb(americanB);
  if (a === null || b === null) return null;
  const B = a + b;
  if (!refFinite(B) || B <= 0) return null;
  const s = refShinTwoWay(a, b);
  if (s && (B <= 1 || (s[0] < a && s[1] < b))) return s;
  return [a / B, b / B];
}

function refClvPct(
  placedAmerican: number | null | undefined,
  closeAmericanPick: number | null | undefined,
  closeAmericanOther: number | null | undefined,
  probDelta = 0,
): number | null {
  if (
    placedAmerican == null ||
    closeAmericanPick == null ||
    closeAmericanOther == null
  )
    return null;
  const d = refAmericanToDecimal(Number(placedAmerican));
  const p = refDevigTwoWayShin(Number(closeAmericanPick), Number(closeAmericanOther));
  if (d === null || p === null) return null;
  const adjustedProb = Math.min(0.98, Math.max(0.02, p[0] + probDelta));
  const v = (adjustedProb * d - 1) * 100;
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/** DuelOdds clvMean classifyClvRow: push, pass and void rows carry no CLV sample. */
function refClvSampleVerdict(leg: { result?: string; voided?: boolean }): string {
  const result = String(leg.result ?? '').toLowerCase();
  if (result === 'push' || result === 'void' || result === 'pass' || leg.voided === true) {
    return 'push_or_void';
  }
  return 'counted';
}

function refDecimalToAmerican(decimal: number | null | undefined): number | null {
  if (typeof decimal !== 'number' || !Number.isFinite(decimal) || decimal <= 1) return null;
  if (decimal >= 2) return Math.round((decimal - 1) * 100);
  return -Math.round(100 / (decimal - 1));
}

// ---- Shadow fixtures ----

function shadowLeg(
  rowId: string,
  oddsAmerican: number,
  overrides: Partial<ShadowPickLeg> = {},
): ShadowPickLeg {
  return {
    rowId,
    eventId: `evt-${rowId}`,
    sport: 'basketball_nba',
    matchup: 'Away Team @ Home Team',
    optionText: `ML ${rowId}(${oddsAmerican})`,
    market: 'ML',
    selection: `Team ${rowId}`,
    line: null,
    oddsAmerican,
    oddsDecimal: americanToDecimal(oddsAmerican),
    pickReason: null,
    ...overrides,
  };
}

function shadowPick(
  legs: ShadowPickLeg[] = [shadowLeg('R1', -110), shadowLeg('R4', 150), shadowLeg('R7', -250)],
  stake: ShadowLockedPick['stake'] = { units: 1.5, source: 'manager' },
): ShadowLockedPick {
  return {
    tool: 'shadow-swarm-daily-pick',
    pickId: '2026-12-18:snap-parity',
    date: '2026-12-18',
    snapshotId: 'snap-parity',
    runId: 'run-parity',
    lockedAt: '2026-12-18T12:00:00.000Z',
    finalStatus: 'ok',
    status: 'locked',
    reasoning: 'Parity fixture.',
    stake,
    confidence: 0.62,
    confidenceSource: 'manager',
    legs,
    parlay: { legCount: legs.length, decimalOdds: 6.958, americanOdds: 596 },
    lessonCitations: [],
    lessonsApplied: [],
    lessonsHash: null,
    lessonsVersion: null,
    managerReported: { dataIgnored: [], missingData: [], nextChanges: [] },
  };
}

describe('shadow CLV and odds parity with DuelOdds (structural audit item 4)', () => {
  it('implied probability and American/decimal conversion match DuelOdds for valid and invalid odds', () => {
    const odds: Array<number | null | undefined> = [
      -110, -100, 100, 110, 150, -150, -250, 250, 1000, -1000, -110.5,
      99, -99, 50, -50, 0, NaN, Infinity, -Infinity, null, undefined,
    ];
    for (const value of odds) {
      expect(americanToDecimal(value), `decimal ${value}`).toBe(refAmericanToDecimal(value));
      expect(impliedProbability(value), `implied ${value}`).toBe(refImpliedProb(value));
    }
    // Invalid American odds (missing, zero, |odds| < 100) keep both null.
    for (const invalid of [undefined, null, 0, 99, -99, 50, -50, NaN, Infinity]) {
      expect(americanToDecimal(invalid)).toBeNull();
      expect(impliedProbability(invalid)).toBeNull();
    }
    // Boundary prices: +100 / -100 are decimal 2.0, implied 0.5.
    expect(americanToDecimal(100)).toBe(2);
    expect(americanToDecimal(-100)).toBe(2);
    expect(impliedProbability(100)).toBe(0.5);
    expect(impliedProbability(-100)).toBe(0.5);

    const decimals: Array<number | null | undefined> = [
      2, 2.5, 3, 1.9090909090909092, 1.7692307692307692, 1.5, 1.1,
      1, 0.5, 0, NaN, Infinity, null, undefined,
    ];
    for (const decimal of decimals) {
      expect(decimalToAmerican(decimal), `american ${decimal}`).toBe(
        refDecimalToAmerican(decimal),
      );
    }
  });

  it('clvPct matches DuelOdds clvPct across positive/negative odds, uneven closes, and invalid prices', () => {
    const cases: Array<
      [number | null | undefined, number | null | undefined, number | null | undefined]
    > = [
      [110, -110, -110],
      [-110, -110, -110],
      [-130, -150, 130],
      [-110, -130, 110],
      [-110, -105, -115],
      [150, 120, -140],
      [100, 100, 100],
      [-150, -130, 110],
      [250, -200, 170],
      [-110, -110, -110.5],
      // Invalid/missing prices and odds magnitude under 100.
      [50, -110, -110],
      [-110, 99, -110],
      [-110, -110, 99],
      [0, -110, -110],
      [null, -110, -110],
      [-110, undefined, -110],
      [-110, -110, null],
      [NaN, -110, -110],
      [Infinity, -110, -110],
    ];
    for (const [placed, closePick, closeOther] of cases) {
      expect(
        clvPct(placed, closePick, closeOther),
        `clvPct ${placed}/${closePick}/${closeOther}`,
      ).toBe(refClvPct(placed, closePick, closeOther));
    }
    // DuelOdds golden vectors (src/math/__tests__/clv.test.ts).
    expect(clvPct(110, -110, -110)).toBe(5);
    expect(clvPct(-110, -110, -110)).toBe(-4.55);
    expect(clvPct(-130, -150, 130)).toBe(3.08);
    // Missing or impossible close prices have no CLV on either side.
    expect(clvPct(-110, 50, -110)).toBeNull();
    expect(clvPct(50, -110, -110)).toBeNull();
  });

  it('gradeLockedPick CLV equals DuelOdds clvPct for win and loss legs with two-way closes', () => {
    const pick = shadowPick();
    const outcomes = {
      legs: {
        R1: { result: 'win', closingOdds: -130, closingOddsOther: 110 },
        R4: { result: 'loss', closingOdds: 120, closingOddsOther: -140 },
        R7: { result: 'win', closingOdds: -200, closingOddsOther: 170 },
      },
    };
    const grade = gradeLockedPick({ pick, outcomes });
    expect(grade.parlayResult).toBe('loss');
    expect(grade.legs.map((leg) => leg.result)).toEqual(['win', 'loss', 'win']);

    const expected: Array<[string, number, number, number]> = [
      ['R1', -110, -130, 110],
      ['R4', 150, 120, -140],
      ['R7', -250, -200, 170],
    ];
    for (const [rowId, placed, closePick, closeOther] of expected) {
      const leg = grade.legs.find((entry) => entry.rowId === rowId)!;
      const wantPct = refClvPct(placed, closePick, closeOther);
      expect(leg.closingOddsAmerican).toBe(closePick);
      expect(leg.clvPercent, `${rowId} clvPercent`).toBe(wantPct);
      expect(leg.clvProbability, `${rowId} clvProbability`).toBe(
        wantPct === null ? null : Math.round((wantPct / 100) * 10000) / 10000,
      );
      expect(impliedProbability(placed)).toBe(refImpliedProb(placed));
      expect(impliedProbability(closePick)).toBe(refImpliedProb(closePick));
      expect(impliedProbability(closeOther)).toBe(refImpliedProb(closeOther));
    }
    // Event-level two-way close maps are accepted the same way.
    const eventGrade = gradeLockedPick({
      pick: shadowPick([shadowLeg('R1', -110)]),
      outcomes: {
        events: {
          'evt-R1': {
            completed: true,
            homeTeam: 'Home Team',
            awayTeam: 'Away Team',
            homeScore: 110,
            awayScore: 100,
            closingOdds: { R1: -130 },
            closingOddsOther: { R1: 110 },
          },
        },
        legs: { R1: { result: 'win' } },
      },
    });
    expect(eventGrade.legs[0]!.clvPercent).toBe(refClvPct(-110, -130, 110));
  });

  it('push and void legs carry no CLV sample and settle like DuelOdds', () => {
    const pick = shadowPick();
    const grade = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'win', closingOdds: -130, closingOddsOther: 110 } satisfies ShadowOutcomeLeg,
          R4: { result: 'push', closingOdds: 120, closingOddsOther: -140 },
          R7: { result: 'void', closingOdds: -200, closingOddsOther: 170 },
        },
      },
    });
    expect(grade.legs.map((leg) => leg.result)).toEqual(['win', 'push', 'void']);
    expect(grade.parlayResult).toBe('win');
    expect(grade.parlay).toMatchObject({
      wins: 1,
      losses: 0,
      pushes: 1,
      voids: 1,
      pending: 0,
      decidedLegs: 3,
    });
    expect(grade.legs[0]!.clvPercent).toBe(refClvPct(-110, -130, 110));
    expect(grade.legs[1]).toMatchObject({ clvProbability: null, clvPercent: null });
    expect(grade.legs[2]).toMatchObject({ clvProbability: null, clvPercent: null });
    expect(refClvSampleVerdict({ result: 'push' })).toBe('push_or_void');
    expect(refClvSampleVerdict({ result: 'void' })).toBe('push_or_void');

    // All push/void is a push parlay with no CLV samples.
    const allPushVoid = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          R1: { result: 'push' },
          R4: { result: 'voided' },
          R7: { result: 'push' },
        },
      },
    });
    expect(allPushVoid.legs.map((leg) => leg.result)).toEqual(['push', 'void', 'push']);
    expect(allPushVoid.parlayResult).toBe('push');
    expect(allPushVoid.legs.every((leg) => leg.clvProbability === null && leg.clvPercent === null)).toBe(true);
  });

  it('missing or zero stakes do not change CLV and grade reports finite stake units', () => {
    const outcomes = {
      legs: {
        R1: { result: 'win', closingOdds: -130, closingOddsOther: 110 },
        R4: { result: 'win', closingOdds: 120, closingOddsOther: -140 },
        R7: { result: 'win', closingOdds: -200, closingOddsOther: 170 },
      },
    };
    const baseline = gradeLockedPick({ pick: shadowPick(), outcomes });
    const zeroStake = gradeLockedPick({
      pick: shadowPick(undefined, { units: 0, source: 'default' }),
      outcomes,
    });
    const missingStakePick = { ...shadowPick(), stake: undefined } as unknown as ShadowLockedPick;
    const missingStake = gradeLockedPick({ pick: missingStakePick, outcomes });

    for (const grade of [baseline, zeroStake, missingStake]) {
      expect(grade.stakeUnits).toBeTypeOf('number');
      expect(Number.isFinite(grade.stakeUnits)).toBe(true);
    }
    expect(baseline.stakeUnits).toBe(1.5);
    expect(zeroStake.stakeUnits).toBe(0);
    expect(missingStake.stakeUnits).toBe(0);
    expect(zeroStake.legs.map((leg) => leg.clvPercent)).toEqual(
      baseline.legs.map((leg) => leg.clvPercent),
    );
    expect(missingStake.legs.map((leg) => leg.clvPercent)).toEqual(
      baseline.legs.map((leg) => leg.clvPercent),
    );
  });

  it('one-sided close and odds magnitude under 100 give no CLV on both implementations', () => {
    const pick = shadowPick([
      shadowLeg('R1', -110),
      shadowLeg('R4', -110),
      shadowLeg('R7', 50),
    ]);
    const grade = gradeLockedPick({
      pick,
      outcomes: {
        legs: {
          // One-sided close only: no other-side price.
          R1: { result: 'win', closingOdds: -105 },
          // Impossible close odds below 100 in magnitude.
          R4: { result: 'win', closingOdds: 50, closingOddsOther: -110 },
          // Valid close, but the placed price itself is impossible American odds.
          R7: { result: 'win', closingOdds: -110, closingOddsOther: -110 },
        },
      },
    });
    expect(grade.legs.map((leg) => leg.clvPercent)).toEqual([null, null, null]);
    expect(grade.legs.map((leg) => leg.clvProbability)).toEqual([null, null, null]);
    expect(refClvPct(-110, -105, undefined)).toBeNull();
    expect(refClvPct(-110, 50, -110)).toBeNull();
    expect(refClvPct(50, -110, -110)).toBeNull();
    expect(impliedProbability(50)).toBeNull();
    expect(impliedProbability(-105)).toBe(refImpliedProb(-105));
  });
});
