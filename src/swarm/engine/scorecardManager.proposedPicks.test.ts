import { describe, it, expect } from 'vitest';
import { collectScorecardProposedPicks } from './scorecardManager.ts';

describe('collectScorecardProposedPicks', () => {
  it('turns parlay rows into proposed legs when picks is empty', () => {
    const out = collectScorecardProposedPicks([
      { seat: 'a1', picks: [], parlay: { rows: ['R82', 'R53'], targetFit: 'in' }, edge: 4.5 }
    ]);
    expect(out.map((p: any) => p.row)).toEqual(['R82', 'R53']);
  });

  it('keeps pick objects with their price and edge fields', () => {
    const out = collectScorecardProposedPicks([
      { seat: 'a2', picks: [{ row: 'R11', edge: '+3.2%' }] }
    ]);
    expect(out[0].row).toBe('R11');
    expect(out[0].edge).toBe('+3.2%');
  });

  it('dedupes a row cited by picks and parlay, and skips unstructured seats', () => {
    const out = collectScorecardProposedPicks([
      { seat: 'a1', picks: [{ row: 'R20' }], parlay: { rows: ['R20'] } },
      { seat: 'critic', unstructured: true, text: 'veto' }
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].row).toBe('R20');
  });
});
