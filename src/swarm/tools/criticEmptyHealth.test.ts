import { describe, expect, it } from 'vitest';
import { getCriticEmptyHealthRule } from '../engine/constants.ts';
import {
  evaluateCriticEmptyHealthFlags,
  isHealthOnlyPickReason,
  isNonPositiveEvSlate,
  resolveFinalCriticApproved
} from './criticAudit.ts';

describe('S2: Critic empty/unavailable injury rules (always-on)', () => {
  it('(1) injects empty/unavailable injury rule unconditionally', () => {
    const rule = getCriticEmptyHealthRule();
    expect(rule).toMatch(/unavailable injury data is NOT healthy/i);
    expect(rule).toMatch(/do not auto-veto a leg solely for unavailable injury data/i);
  });

  it('(2) always flags any leg whose only reason is a health claim', () => {
    const healthOnlyPick = { row: 'R1', side: 'Team A -3.5', reason: 'Team A has a clean health advantage with fewer injuries.' };
    const groundedPick = { row: 'R2', side: 'Team B +3.5', reason: 'Backed by +1.5 pt steam and L5 net margin +6.2.' };
    expect(isHealthOnlyPickReason(healthOnlyPick)).toBe(true);
    expect(isHealthOnlyPickReason(groundedPick)).toBe(false);

    const report: any = { picks: [healthOnlyPick] };
    expect(evaluateCriticEmptyHealthFlags(report)).toContain('health_only_reason');
    expect(report.flags).toContain('health_only_reason');
  });

  it('(3) always flags any slate where every leg has evSource="none" or EV<=0', () => {
    const badSlate = [
      { row: 'R1', evSource: 'none', ev: 0.02 },
      { row: 'R2', evSource: 'model', ev: -0.01 }
    ];
    const goodSlate = [
      { row: 'R1', evSource: 'none', ev: 0.02 },
      { row: 'R2', evSource: 'model', ev: 0.04 }
    ];
    expect(isNonPositiveEvSlate(badSlate)).toBe(true);
    expect(isNonPositiveEvSlate(goodSlate)).toBe(false);

    const report: any = { picks: badSlate };
    expect(evaluateCriticEmptyHealthFlags(report)).toContain('non_positive_slate_ev');
    expect(report.flags).toContain('non_positive_slate_ev');
  });

  it('(4) whenever critic returns pass=false, criticApproved MUST be false', () => {
    const criticPassFalseReport: any = {
      pass: false,
      criticApproved: true,
      picks: [{ row: 'R1', side: 'Team A -3.5', reason: 'Steam edge.' }]
    };

    expect(resolveFinalCriticApproved(criticPassFalseReport, { criticVerdictApproved: true })).toBe(false);
    expect(resolveFinalCriticApproved({ picks: [] }, { criticPass: false, criticVerdictApproved: true })).toBe(false);
  });
});
