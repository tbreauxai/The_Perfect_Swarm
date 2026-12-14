import { describe, expect, it } from 'vitest';
import { evaluateQualitativePillars } from './unifiedDossier.ts';
import { getRoleToolNames } from './seatToolLoop.ts';

const entry = (extra: Record<string, unknown> = {}) =>
  ({
    eventId: 'americanfootball_nfl-test',
    matchup: 'Away Team @ Home Team',
    sport: 'americanfootball_nfl',
    fundamentals: '',
    injuries: '',
    market: '',
    hasDirectionalSteam: false,
    outCountDiff: 0,
    netMarginGap: 0,
    ...extra,
  }) as any;

describe('total-side dossier pillars (P7)', () => {
  it('returns no total lean when the dossier says nothing about the total', () => {
    const out = evaluateQualitativePillars(entry());
    expect(out.totalLeanSide).toBeNull();
    expect(out.totalAlignedPillarCount).toBe(0);
  });

  it('reads an explicit total steam direction', () => {
    const out = evaluateQualitativePillars(
      entry({ market: 'Total Steam: TOWARD Over 224.5 | Books: 6' }),
    );
    expect(out.totalLeanSide).toBe('over');
    expect(out.totalAlignedPillarCount).toBeGreaterThanOrEqual(1);
  });

  it('leans under when a cluster of players is out', () => {
    const out = evaluateQualitativePillars(
      entry({ injuries: 'Health Balance: Home missing 2 starters | Summary: out' , outCountDiff: 3 }),
    );
    expect(out.totalLeanSide).toBe('under');
    expect(out.totalAlignedPillarCount).toBeGreaterThanOrEqual(1);
  });

  it('caps the aligned count at 4', () => {
    const out = evaluateQualitativePillars(
      entry({ market: 'Total Steam: TOWARD Under 210', outCountDiff: 4 }),
    );
    expect(out.totalLeanSide).toBe('under');
    expect(out.totalAlignedPillarCount).toBeLessThanOrEqual(4);
  });
});

describe('proposer weather scope (P7)', () => {
  it('gives the general proposer and the critic the weather tool', () => {
    expect(getRoleToolNames('Analyst')).toContain('get_environment_and_weather');
    expect(getRoleToolNames('Risk Critic')).toContain('get_environment_and_weather');
  });

  it('keeps the tight-budget seats free of the extra schema', () => {
    expect(getRoleToolNames('Market & Steam Specialist')).not.toContain('get_environment_and_weather');
    expect(getRoleToolNames('Quant Specialist')).not.toContain('get_environment_and_weather');
  });
});
