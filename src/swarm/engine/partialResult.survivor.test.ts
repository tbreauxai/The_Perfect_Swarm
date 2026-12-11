import { describe, it, expect } from 'vitest';
import { buildPartialFinalAnalysis } from './partialResult.ts';

function bestWith(picks: any[]) {
  return {
    seatId: 'a2',
    role: 'Market Proposer',
    provider: 'groq',
    report: {
      scorecard: { seat: 'a2', picks },
      picks: [],
      summary: 'Market notes',
    },
  } as any;
}

const baseCritic = {
  isBettingRun: true as const,
  criticRan: true,
  criticPassed: false,
  criticApproved: false,
  vetoedLegs: [] as any[],
  vetoTexts: [] as string[],
  seatScorecards: [] as any[],
  allAnalystReports: [] as any[],
};

describe('manager-chain fallback', () => {
  it('keeps a scorecard-only proposed leg when a veto named another leg', () => {
    const out: any = buildPartialFinalAnalysis(bestWith([{ row: 'R17' }]), [], {
      ...baseCritic,
      vetoedLegs: [{ rowId: 'R99', reason: 'price too high' }],
      vetoTexts: ['R99 price is too high.'],
    });
    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R17');
    expect(out.pass).toBe(false);
    expect(out.wageringPass).toBe(false);
    expect(out.criticApproved).toBe(false);
    expect(out.downgradedToSingle).toBe(true);
    expect(out.summary).toContain('R17');
    expect(out.summary).not.toMatch(/vetoed all proposed/i);
  });

  it('does not ship a leg on a merit pass with no veto', () => {
    const out: any = buildPartialFinalAnalysis(bestWith([{ row: 'R17' }]), [], baseCritic);
    expect(out.picks).toHaveLength(0);
    expect(out.pass).toBe(true);
    expect(out.summary).toMatch(/did not approve/i);
    expect(out.summary).not.toMatch(/vetoed all proposed/i);
  });

  it('does not ship a leg when the critic did not run', () => {
    const out: any = buildPartialFinalAnalysis(bestWith([{ row: 'R17' }]), [], {
      ...baseCritic,
      criticRan: false,
      criticPassed: undefined,
      criticApproved: undefined,
      vetoTexts: ['uncited veto'],
    });
    expect(out.picks).toHaveLength(0);
    expect(out.pass).toBe(true);
  });

  it('fails closed with truthful text when there is no pick and no veto', () => {
    const out: any = buildPartialFinalAnalysis(bestWith([]), [], baseCritic);
    expect(out.picks).toHaveLength(0);
    expect(out.pass).toBe(true);
    expect(out.vetoedLegs).toBeUndefined();
    expect(out.summary).not.toMatch(/vetoed all proposed/i);
    expect(out.summary).toMatch(/did not approve/i);
  });
});
