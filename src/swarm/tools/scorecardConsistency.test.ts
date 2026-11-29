import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertScorecardVerdictConsistency,
  readScorecardConsistencyMode,
  reconcileFinalVerdictAndPicks
} from './criticAudit.ts';
import { runGoldenReplay } from '../../__repro__/goldenReplay.test.ts';

describe('S4b: assertScorecardVerdictConsistency (SWARM_SCORECARD_CONSISTENCY)', () => {
  const prevFlag = process.env.SWARM_SCORECARD_CONSISTENCY;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_SCORECARD_CONSISTENCY;
    } else {
      process.env.SWARM_SCORECARD_CONSISTENCY = prevFlag;
    }
  });

  it('readScorecardConsistencyMode defaults to off and accepts warn and 1', () => {
    delete process.env.SWARM_SCORECARD_CONSISTENCY;
    expect(readScorecardConsistencyMode()).toBe('off');
    expect(readScorecardConsistencyMode({ SWARM_SCORECARD_CONSISTENCY: 'warn' })).toBe('warn');
    expect(readScorecardConsistencyMode({ SWARM_SCORECARD_CONSISTENCY: '1' })).toBe('coerce');
  });

  it('coerces approve vs criticApproved:false when flag=1', () => {
    process.env.SWARM_SCORECARD_CONSISTENCY = '1';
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

  it('coerces veto vs wageringPass:false when flag=1', () => {
    process.env.SWARM_SCORECARD_CONSISTENCY = '1';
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

  it('coerces pass with picks when flag=1', () => {
    process.env.SWARM_SCORECARD_CONSISTENCY = '1';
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

  it('warn mode tags scorecard_verdict_conflict and logs without mutating scorecard verdict', () => {
    process.env.SWARM_SCORECARD_CONSISTENCY = 'warn';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const report: any = {
        criticApproved: false,
        wageringPass: true,
        picks: [],
        scorecards: [{ seat: 'Risk Critic', verdict: 'approve' }]
      };
      assertScorecardVerdictConsistency(report);
      expect(report.flags).toContain('scorecard_verdict_conflict');
      expect(report.scorecards[0].verdict).toBe('approve');
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('reconcileFinalVerdictAndPicks invokes assertScorecardVerdictConsistency at end and leaves goldens unchanged when off', async () => {
    delete process.env.SWARM_SCORECARD_CONSISTENCY;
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
    expect(report.scorecards[0].verdict).toBe('pass');

    const fixturePath = path.resolve(process.cwd(), 'src/__repro__/golden/wf-golden-parlay-001/fixture.json');
    const { result } = await runGoldenReplay(fixturePath);
    expect(result.finalAnalysis.verified).toBe(true);
    expect(result.finalAnalysis.picks).toHaveLength(2);
  });
});
