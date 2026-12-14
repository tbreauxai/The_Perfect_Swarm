import { describe, expect, it } from 'vitest';
import { reconcileFinalVerdictAndPicks } from './criticAudit.ts';

describe('reconcileFinalVerdictAndPicks per-leg outcomes', () => {
  const analysis = () => ({
    criticApproved: true,
    wageringPass: false,
    picks: [
      { row: 'R1', eventId: 'evt-1', side: 'Lakers', pickName: 'Lakers -3.5' },
      { row: 'R2', eventId: 'evt-2', side: 'Over 221', pickName: 'Over 221' },
    ],
  });

  it('stamps the settled outcome on the matching pick only', () => {
    const out: any = reconcileFinalVerdictAndPicks(analysis(), {
      legOutcomes: [
        { rowId: 'R1', outcome: 'loss' },
        { eventId: 'evt-2', pickName: 'Over 221', outcome: 'win' },
      ],
    });

    expect(out.picks[0].legOutcome).toBe('loss');
    expect(out.picks[1].legOutcome).toBe('win');
  });

  it('leaves picks untouched when no leg outcomes are supplied', () => {
    const out: any = reconcileFinalVerdictAndPicks(analysis());
    expect(out.picks[0].legOutcome).toBeUndefined();
    expect(out.picks[1].legOutcome).toBeUndefined();
  });

  it('ignores an unknown outcome value', () => {
    const out: any = reconcileFinalVerdictAndPicks(analysis(), {
      legOutcomes: [{ rowId: 'R1', outcome: 'pending' }],
    });
    expect(out.picks[0].legOutcome).toBeUndefined();
  });
});
