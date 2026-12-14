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

  it('never stamps a near-miss side like Over 221 onto Over 221.5', () => {
    const out: any = reconcileFinalVerdictAndPicks(
      { ...analysis(), picks: [{ row: 'R1', eventId: 'evt-1', side: 'Over 221.5' }] },
      { legOutcomes: [{ eventId: 'evt-1', pickName: 'Over 221', outcome: 'loss' }] },
    );
    expect(out.picks[0].legOutcome).toBeUndefined();
  });

  it('strips wager prose when the loss-twin gate passes the ticket', () => {
    const out: any = reconcileFinalVerdictAndPicks(
      {
        ...analysis(),
        summary: 'Place the Lakers parlay now.',
        picks: [{ row: 'R1', side: 'Lakers', alignedPillars: 1 }],
      },
      { lossTwins: 3, winTwins: 0 },
    );
    expect(out.picks).toHaveLength(0);
    expect(out.wageringPass).toBe(true);
    expect(String(out.summary ?? '')).not.toMatch(/place the lakers parlay/i);
  });

  it('passes a sub-3-pillar ticket when loss twins dominate', () => {
    const out: any = reconcileFinalVerdictAndPicks(
      { ...analysis(), picks: [{ row: 'R1', side: 'Lakers', alignedPillars: 2 }] },
      { lossTwins: 4, winTwins: 1 },
    );
    expect(out.picks).toHaveLength(0);
    expect(out.wageringPass).toBe(true);
    expect(out.lossTwinBlock).toMatchObject({ lossTwins: 4, winTwins: 1 });
  });

  it('keeps a 3-pillar ticket even when loss twins dominate', () => {
    const out: any = reconcileFinalVerdictAndPicks(
      { ...analysis(), picks: [{ row: 'R1', side: 'Lakers', alignedPillars: 3 }] },
      { lossTwins: 4, winTwins: 1 },
    );
    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].legOutcome).toBeUndefined();
  });

  it('keeps the ticket when win twins dominate', () => {
    const out: any = reconcileFinalVerdictAndPicks(
      { ...analysis(), picks: [{ row: 'R1', side: 'Lakers', alignedPillars: 1 }] },
      { lossTwins: 1, winTwins: 3 },
    );
    expect(out.picks).toHaveLength(1);
  });
});
