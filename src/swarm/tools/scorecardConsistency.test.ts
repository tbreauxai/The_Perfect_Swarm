import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertScorecardVerdictConsistency,
  reconcileFinalVerdictAndPicks
} from './criticAudit.ts';
import { runGoldenReplay } from '../../__repro__/goldenReplay.test.ts';

describe('S4b: assertScorecardVerdictConsistency (always-on)', () => {
  it('always coerces approve vs criticApproved:false', () => {
    const report: any = {
      criticApproved: false,
      wageringPass: true,
      picks: [],
      scorecards: [
        { seat: 'Risk Critic', verdict: 'approve' },
        { seat: 'GodView Compiler', verdict: 'approve' }
      ]
    };
    assertScorecardVerdictConsistency(report);
    expect(report.scorecards[0].verdict).toBe('veto');
    expect(report.scorecards[0].criticApproved).toBe(false);
    expect(report.scorecards[1].verdict).toBe('pass');
    expect(report.scorecards[1].wageringPass).toBe(true);
  });

  it('always coerces veto vs wageringPass:false', () => {
    const report: any = {
      criticApproved: true,
      wageringPass: false,
      picks: [{ row: 'R1', side: 'Team A -3.5' }],
      scorecards: [{ seat: 'Risk Critic', verdict: 'veto' }]
    };
    assertScorecardVerdictConsistency(report);
    expect(report.scorecards[0].verdict).toBe('approve');
    expect(report.scorecards[0].criticApproved).toBe(true);
    expect(report.scorecards[0].wageringPass).toBe(false);
  });

  it('always coerces pass with picks', () => {
    const report: any = {
      criticApproved: true,
      wageringPass: false,
      picks: [{ row: 'R1', side: 'Team A -3.5' }],
      scorecards: [{ seat: 'GodView Compiler', verdict: 'pass' }]
    };
    assertScorecardVerdictConsistency(report);
    expect(report.scorecards[0].verdict).toBe('approve');
    expect(report.scorecards[0].wageringPass).toBe(false);
  });

  it('reconcileFinalVerdictAndPicks coerces scorecards at end and keeps S0b golden green', async () => {
    const report: any = {
      criticApproved: true,
      wageringPass: false,
      picks: [{ row: 'R1', side: 'Team A -3.5' }],
      scorecards: [{ seat: 'GodView Compiler', verdict: 'pass' }]
    };
    reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      hadDeterministicVetoes: false
    });
    expect(report.scorecards[0].verdict).toBe('approve');

    const fixturePath = path.resolve(process.cwd(), 'src/__repro__/golden/wf-golden-parlay-001/fixture.json');
    const { result } = await runGoldenReplay(fixturePath);
    expect(result.finalAnalysis.verified).toBe(true);
    expect(result.finalAnalysis.picks).toHaveLength(2);
  });
});
