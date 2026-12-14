import { describe, expect, it } from 'vitest';
import { computePillarWeightedConsensus } from './consensusPipeline.ts';

const HEADERS = [
  {
    eventId: 'nfl-401873078',
    sport: 'americanfootball_nfl',
    away: 'Away Team',
    home: 'Home Team',
    options: [],
  },
] as any;

const ANALYSTS = [{ id: 'a1', role: 'General Proposer', provider: 'gemini', model: 'm1' }] as any;

const DOSSIER_ENTRY = {
  eventId: 'nfl-401873078',
  matchup: 'Away Team @ Home Team',
  sport: 'americanfootball_nfl',
  // Both offenses at 28 ppg against a posted 45.5: the pace pillar and the steam pillar lean over.
  fundamentals:
    'Home (HOM): 5-2 | PF/PA 28.0 / 27.0 | Net Margin: +4.0 | L5: 4-1\nAway (AWY): 4-3 | PF/PA 28.0 / 27.0 | Net Margin: +2.0 | L5: 3-2',
  injuries: 'None',
  market: 'Total Steam: TOWARD Over 45.5 | Total: 45.5',
  hasDirectionalSteam: false,
  outCountDiff: 0,
  netMarginGap: 0,
};

function candidatesFor(selections: string[], withDossier: boolean) {
  const reports = [[{ picks: selections.map((side, i) => ({ row: `R${i + 2}`, eventId: 'nfl-401873078', side })) }]];
  return computePillarWeightedConsensus({
    allAnalystReports: reports,
    analysts: ANALYSTS,
    headers: HEADERS,
    slateText: '',
    ...(withDossier ? { dossierEntries: [DOSSIER_ENTRY] as any } : {}),
  });
}

describe('total-side consensus weighting (P7)', () => {
  it('counts the dossier total pillars on an agreeing over pick', () => {
    const [over] = candidatesFor(['Over 45.5'], true);
    expect(over?.totalAlignedPillarCount).toBe(2);
    expect(over?.alignedPillarCount).toBeGreaterThanOrEqual(1);
    expect(over?.rationale).toContain('total_pillars=2');
  });

  it('scores an agreeing total pick above a neutral one', () => {
    const withDossier = candidatesFor(['Over 45.5'], true)[0]!;
    const withoutDossier = candidatesFor(['Over 45.5'], false)[0]!;
    expect(withDossier.weightedConsensusScore).toBeGreaterThan(withoutDossier.weightedConsensusScore);
    expect(withoutDossier.totalAlignedPillarCount).toBeUndefined();
  });

  it('penalizes a total pick that opposes the dossier total lean', () => {
    const [over, under] = candidatesFor(['Over 45.5', 'Under 45.5'], true);
    expect(under?.totalAlignedPillarCount).toBeUndefined();
    expect(over!.weightedConsensusScore).toBeGreaterThan(under!.weightedConsensusScore);
  });

  it('leaves side picks on the old side-pillar path', () => {
    const [home] = candidatesFor(['Home Team'], true);
    expect(home?.totalAlignedPillarCount).toBeUndefined();
  });
});
