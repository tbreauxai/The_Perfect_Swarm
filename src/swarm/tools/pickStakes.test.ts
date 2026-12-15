import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  deriveStakeFromConfidence,
  normalizeFinalPickStakes,
  normalizePickConfidence,
  normalizePickStake,
  parseStakeValue
} from './pickStakes.ts';
import { reconcileFinalVerdictAndPicks } from './criticAudit.ts';
import { guardAnalystResponse } from '../parser/analystGuards.ts';

describe('final pick stake normalization', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps a model-provided stake on a pick', () => {
    const pick: Record<string, any> = { row: 'R1', side: 'Denver Nuggets -3.5', confidence: 0.74, stake: 2 };
    normalizePickStake(pick);
    expect(pick.stake).toBe(2);
    expect(pick.recommendedStake).toBe(2);
  });

  it('parses string and alias stakes, caps absurd values, and rejects zero/negative/invalid', () => {
    expect(parseStakeValue(2)).toBe(2);
    expect(parseStakeValue('1.5u')).toBe(1.5);
    expect(parseStakeValue('$25')).toBe(25);
    expect(parseStakeValue(0)).toBeNull();
    expect(parseStakeValue(-1)).toBeNull();
    expect(parseStakeValue('n/a')).toBeNull();

    const unitsPick: Record<string, any> = { side: 'Away ML', units: '3u' };
    normalizePickStake(unitsPick);
    expect(unitsPick.stake).toBe(3);
    expect(unitsPick.recommendedStake).toBe(3);

    const hugePick: Record<string, any> = { side: 'Away ML', recommendedStake: 5000 };
    normalizePickStake(hugePick);
    expect(hugePick.stake).toBe(1000);
    expect(hugePick.recommendedStake).toBe(1000);
  });

  it('derives a positive stake from confidence when the pick has no stake', () => {
    const pick: Record<string, any> = { row: 'R1', side: 'Denver Nuggets -3.5', confidence: 0.74 };
    normalizePickStake(pick);
    expect(pick.stake).toBeGreaterThan(1);
    expect(pick.stake).toBeLessThanOrEqual(3);
    expect(pick.recommendedStake).toBe(pick.stake);
  });

  it('handles 0..100 confidence percentages the same as 0..1 fractions', () => {
    expect(normalizePickConfidence(74)).toBeCloseTo(0.74);
    expect(normalizePickConfidence(0.74)).toBeCloseTo(0.74);
    expect(normalizePickConfidence('74%')).toBeCloseTo(0.74);
    expect(normalizePickConfidence(0)).toBeNull();
    expect(normalizePickConfidence(150)).toBeNull();

    const pctPick: Record<string, any> = { row: 'R1', side: 'Home -3.5', confidence: 74 };
    const fracPick: Record<string, any> = { row: 'R1', side: 'Home -3.5', confidence: 0.74 };
    normalizePickStake(pctPick);
    normalizePickStake(fracPick);
    expect(pctPick.stake).toBe(fracPick.stake);
    expect(deriveStakeFromConfidence(0.5)).toBe(1);
    expect(deriveStakeFromConfidence(null)).toBe(1);
  });

  it('repairs a zero or invalid stake on a valid pick', () => {
    const zeroPick: Record<string, any> = { row: 'R1', side: 'Home -3.5', confidence: 0.8, stake: 0, recommendedStake: 0 };
    normalizePickStake(zeroPick);
    expect(zeroPick.stake).toBeGreaterThan(0);
    expect(zeroPick.recommendedStake).toBe(zeroPick.stake);

    const invalidPick: Record<string, any> = { row: 'R2', side: 'Away ML', stake: 'none' };
    normalizePickStake(invalidPick);
    expect(invalidPick.stake).toBe(1);
  });

  it('leaves pass/veto placeholders without a stake', () => {
    const passPick: Record<string, any> = { row: 'R1', side: 'Home -3.5', decision: 'pass', confidence: 0.8 };
    normalizePickStake(passPick);
    expect(passPick.stake).toBeUndefined();
    expect(passPick.recommendedStake).toBeUndefined();

    const vetoPick: Record<string, any> = { row: 'R2', side: 'Away ML', verdict: 'veto' };
    normalizePickStake(vetoPick);
    expect(vetoPick.stake).toBeUndefined();
  });

  it('normalizes a parlay pick and every nested leg, preserving provided leg stakes', () => {
    const parlay: Record<string, any> = {
      market: 'parlay',
      confidence: 0.7,
      legs: [
        { row: 'R1', side: 'Denver Nuggets -3.5', confidence: 0.74 },
        { row: 'R3', side: 'Dallas Stars ML', confidence: 0.72, stake: 1.5 },
        { row: 'R5', side: 'Over 7.5', confidence: 0.68 }
      ]
    };
    normalizePickStake(parlay);
    expect(parlay.stake).toBeGreaterThan(0);
    expect(parlay.recommendedStake).toBe(parlay.stake);
    expect(parlay.legs).toHaveLength(3);
    expect(parlay.legs.every((leg: any) => leg.stake > 0 && leg.recommendedStake === leg.stake)).toBe(true);
    expect(parlay.legs[1].stake).toBe(1.5);
  });

  it('gives every pick in a valid 3-leg parlay a stake when the model returns no stake', () => {
    const analysis: Record<string, any> = {
      picks: [
        { row: 'R1', side: 'Siena Saints -3.5', confidence: 74 },
        { row: 'R2', side: 'North Alabama Lions ML', confidence: 0.72 },
        { row: 'R3', side: 'Stony Brook Seawolves +7.5' }
      ],
      wageringPass: false,
      criticApproved: true
    };
    normalizeFinalPickStakes(analysis);
    expect(analysis.picks).toHaveLength(3);
    for (const pick of analysis.picks) {
      expect(typeof pick.stake).toBe('number');
      expect(pick.stake).toBeGreaterThan(0);
      expect(pick.recommendedStake).toBe(pick.stake);
    }
  });

  it('does not invent stakes for a pass result with no picks', () => {
    const pass: Record<string, any> = { picks: [], wageringPass: true, criticApproved: true };
    normalizeFinalPickStakes(pass);
    expect(pass.picks).toEqual([]);
    expect(pass.stake).toBeUndefined();
  });

  it('reconcileFinalVerdictAndPicks attaches stakes to surviving picks with and without a provided stake', () => {
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [
          { row: 'R1', eventId: 'nba-1', side: 'Home -3.5', market: 'spread', line: -3.5, confidence: 74 },
          { row: 'R2', eventId: 'nba-2', side: 'Away ML', market: 'moneyline', line: null, stake: 2 },
          { row: 'R3', eventId: 'nhl-3', side: 'Home ML', market: 'moneyline', line: null }
        ],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.picks).toHaveLength(3);
    expect(out.picks[0].stake).toBeGreaterThan(0);
    expect(out.picks[1].stake).toBe(2);
    expect(out.picks[2].stake).toBe(1);
    expect(out.picks.every((p: any) => p.recommendedStake === p.stake)).toBe(true);
  });

  it('analyst guard keeps S2d stake stripping, and final reconciliation still sizes the surviving pick', () => {
    const guarded: any = guardAnalystResponse(
      JSON.stringify({
        picks: [
          { row: 'R1', side: 'Denver Nuggets -3.5', stake: 2, odds: -110, confidence: 74 },
          { row: 'R2', side: 'Dallas Stars ML', confidence: 72 }
        ],
        summary: 'Two legs.'
      }),
      'Quant'
    );
    expect(guarded.flags).toContain('seat_emitted_pricing');
    expect(guarded.picks[0].odds).toBeUndefined();
    expect(guarded.picks[0].stake).toBeUndefined();

    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [
          { row: guarded.picks[0].row, side: guarded.picks[0].side, confidence: guarded.picks[0].confidence },
          { row: guarded.picks[1].row, side: guarded.picks[1].side, confidence: guarded.picks[1].confidence }
        ],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.picks[0].stake).toBeGreaterThan(0);
    expect(out.picks[1].stake).toBeGreaterThan(0);
  });
});
