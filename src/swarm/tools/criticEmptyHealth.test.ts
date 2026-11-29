import { afterEach, describe, expect, it } from 'vitest';
import { getCriticEmptyHealthRule } from '../engine/constants.ts';
import {
  evaluateCriticEmptyHealthFlags,
  isHealthOnlyPickReason,
  isNonPositiveEvSlate,
  resolveFinalCriticApproved
} from './criticAudit.ts';

describe('S2: SWARM_CRITIC_EMPTY_HEALTH', () => {
  const prevFlag = process.env.SWARM_CRITIC_EMPTY_HEALTH;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_CRITIC_EMPTY_HEALTH;
    } else {
      process.env.SWARM_CRITIC_EMPTY_HEALTH = prevFlag;
    }
  });

  it('(1) injects empty/unavailable injury rule only when flag=1 and preserves empty string when off', () => {
    delete process.env.SWARM_CRITIC_EMPTY_HEALTH;
    expect(getCriticEmptyHealthRule()).toBe('');

    process.env.SWARM_CRITIC_EMPTY_HEALTH = '1';
    const rule = getCriticEmptyHealthRule();
    expect(rule).toMatch(/unavailable injury data is NOT healthy/i);
    expect(rule).toMatch(/do not auto-veto a leg solely for unavailable injury data/i);
  });

  it('(2) flags any leg whose only reason is a health claim when flag=1', () => {
    const healthOnlyPick = { row: 'R1', side: 'Team A -3.5', reason: 'Team A has a clean health advantage with fewer injuries.' };
    const groundedPick = { row: 'R2', side: 'Team B +3.5', reason: 'Backed by +1.5 pt steam and L5 net margin +6.2.' };
    expect(isHealthOnlyPickReason(healthOnlyPick)).toBe(true);
    expect(isHealthOnlyPickReason(groundedPick)).toBe(false);

    process.env.SWARM_CRITIC_EMPTY_HEALTH = '1';
    const report: any = { picks: [healthOnlyPick] };
    expect(evaluateCriticEmptyHealthFlags(report)).toContain('health_only_reason');
    expect(report.flags).toContain('health_only_reason');

    delete process.env.SWARM_CRITIC_EMPTY_HEALTH;
    const offReport: any = { picks: [healthOnlyPick] };
    expect(evaluateCriticEmptyHealthFlags(offReport)).toEqual([]);
    expect(offReport.flags).toBeUndefined();
  });

  it('(3) flags any slate where every leg has evSource="none" or EV<=0 when flag=1', () => {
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

    process.env.SWARM_CRITIC_EMPTY_HEALTH = '1';
    const report: any = { picks: badSlate };
    expect(evaluateCriticEmptyHealthFlags(report)).toContain('non_positive_slate_ev');
    expect(report.flags).toContain('non_positive_slate_ev');
  });

  it('(4) whenever critic returns pass=false, criticApproved MUST be false when flag=1 (while flag-off preserves prior lock behavior)', () => {
    const criticPassFalseReport: any = {
      pass: false,
      criticApproved: true,
      picks: [{ row: 'R1', side: 'Team A -3.5', reason: 'Steam edge.' }]
    };

    delete process.env.SWARM_CRITIC_EMPTY_HEALTH;
    expect(resolveFinalCriticApproved(criticPassFalseReport, { criticVerdictApproved: true })).toBe(true);

    process.env.SWARM_CRITIC_EMPTY_HEALTH = '1';
    expect(resolveFinalCriticApproved(criticPassFalseReport, { criticVerdictApproved: true })).toBe(false);
    expect(resolveFinalCriticApproved({ picks: [] }, { criticPass: false, criticVerdictApproved: true })).toBe(false);
  });
});
