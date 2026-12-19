import { describe, expect, it } from 'vitest';
import { americanOddsToImpliedPct } from '../math/probabilityMath.ts';
import { extractImpliedShiftPpFromParen } from '../tools/claimGrounding/steamParsing.ts';
import { evaluateQualitativePillars } from './unifiedDossier.ts';

const entry = (market: string) => ({
  eventId: 'nba-test-1',
  matchup: 'Away Team @ Home Team',
  sport: 'basketball_nba',
  fundamentals: '',
  injuries: '',
  market,
  hasDirectionalSteam: true,
  outCountDiff: 0,
  netMarginGap: 0
}) as any;

describe('americanOddsToImpliedPct consolidation (L29)', () => {
  it('computes implied probability for valid American odds including +100 and -100', () => {
    expect(americanOddsToImpliedPct(-110)).toBeCloseTo((110 / 210) * 100, 6);
    expect(americanOddsToImpliedPct(150)).toBeCloseTo(40, 6);
    expect(americanOddsToImpliedPct(-100)).toBe(50);
    expect(americanOddsToImpliedPct(100)).toBe(50);
  });

  it('rejects zero, non-finite, and impossible American odds below 100 magnitude', () => {
    expect(americanOddsToImpliedPct(0)).toBeUndefined();
    expect(americanOddsToImpliedPct(-50)).toBeUndefined();
    expect(americanOddsToImpliedPct(50)).toBeUndefined();
    expect(americanOddsToImpliedPct(99)).toBeUndefined();
    expect(americanOddsToImpliedPct(-99)).toBeUndefined();
    expect(americanOddsToImpliedPct(Number.NaN)).toBeUndefined();
    expect(americanOddsToImpliedPct(Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it('steam parsing rejects impossible odds and accepts valid odds moves', () => {
    expect(extractImpliedShiftPpFromParen('(+50 -> +120)')).toBeUndefined();
    expect(extractImpliedShiftPpFromParen('(-110 -> -140)')).toBe(6);
    expect(extractImpliedShiftPpFromParen('(+100 -> +120)')).toBe(4.5);
    expect(extractImpliedShiftPpFromParen('(+3.6pp implied)')).toBe(3.6);
  });

  it('dossier contra-steam ignores impossible American odds', () => {
    const out = evaluateQualitativePillars(
      entry('Steam: TOWARD home Home Team ML (+50 -> +120) | AGAINST away Away Team ML (+50 -> +120)')
    );
    expect(out.contraSteamRiskSide).toBeUndefined();
    expect(out.contraSteamTag).toBeUndefined();
  });

  it('dossier contra-steam still fires for a valid sharp move', () => {
    const out = evaluateQualitativePillars(
      entry('Steam: TOWARD home Home Team ML (-110 -> -140) | AGAINST away Away Team ML (+100 -> +120)')
    );
    expect(out.contraSteamRiskSide).toBe('away');
    expect(out.contraSteamTag).toContain('contra_steam_risk');
  });
});
