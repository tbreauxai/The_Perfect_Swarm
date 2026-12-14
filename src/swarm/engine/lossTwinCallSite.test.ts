import { describe, expect, it, vi } from 'vitest';
import { executeManagerSynthesis } from './synthesisPipeline.ts';
import { SwarmContext } from '../context.ts';

const SLATE_DATA = [
  'event_id=nfl-401873078 | sport=americanfootball_nfl | Away Team @ Home Team | options: R1 SPR Home Team -3.5(-110), R2 TOT Over 45.5(-110)',
].join('\n');

const MANAGER_PAYLOAD = {
  ui_title: 'Thin spot card',
  summary: 'Place this parlay.',
  analysis: 'Two legs on a thin spot.',
  criticApproved: true,
  wageringPass: false,
  picks: [
    { row: 'R1', event_id: 'nfl-401873078', side: 'Home Team -3.5', confidence: 0.7, alignedPillars: 1 },
    { row: 'R2', event_id: 'nfl-401873078', side: 'Over 45.5', confidence: 0.68, alignedPillars: 2 },
  ],
  scorecards: [{ seat: 'General Proposer', verdict: 'propose', scorecard: 'Proposed R1 and R2.' }],
};

function managerAgent() {
  return {
    id: 'manager',
    role: 'GodView Compiler',
    provider: 'nvidia',
    modelName: 'nemotron-3.5-lightning-30b-a3b',
    setSystemInstruction: vi.fn(),
    run: vi.fn(async () => JSON.stringify(MANAGER_PAYLOAD)),
  } as any;
}

async function synthesize(grounding: Record<string, unknown>) {
  return executeManagerSynthesis(
    managerAgent(),
    SLATE_DATA,
    new SwarmContext(),
    undefined,
    true,
    undefined,
    ['nfl-401873078'],
    { rawBoard: SLATE_DATA, criticVerdictApproved: true, ...grounding },
  );
}

describe('loss-twin gate call site (P9b)', () => {
  it('passes the cortex twin counts into the reconcile, so the gate is live', async () => {
    const result = await synthesize({ lossTwins: 3, winTwins: 0 });
    expect(result.picks).toEqual([]);
    expect(result.wageringPass).toBe(true);
    expect(result.lossTwinBlock).toMatchObject({ lossTwins: 3, winTwins: 0, blockedPicks: 2 });
  });

  it('keeps the picks when the twin counts are not supplied', async () => {
    const result = await synthesize({});
    expect(result.picks).toHaveLength(2);
    expect(result.lossTwinBlock).toBeUndefined();
  });

  it('keeps the picks when the win twins dominate', async () => {
    const result = await synthesize({ lossTwins: 1, winTwins: 4 });
    expect(result.picks).toHaveLength(2);
    expect(result.lossTwinBlock).toBeUndefined();
  });

  it('keeps the picks when one leg carries 3 or more pillars', async () => {
    const result = await synthesize({ lossTwins: 3, winTwins: 0 });
    expect(result.lossTwinBlock).toBeDefined();

    const strong = managerAgent();
    strong.run = vi.fn(async () =>
      JSON.stringify({
        ...MANAGER_PAYLOAD,
        picks: [
          { row: 'R1', event_id: 'nfl-401873078', side: 'Home Team -3.5', alignedPillars: 3 },
          { row: 'R2', event_id: 'nfl-401873078', side: 'Over 45.5', alignedPillars: 2 },
        ],
      }),
    );
    const kept = await executeManagerSynthesis(
      strong,
      SLATE_DATA,
      new SwarmContext(),
      undefined,
      true,
      undefined,
      ['nfl-401873078'],
      { rawBoard: SLATE_DATA, criticVerdictApproved: true, lossTwins: 3, winTwins: 0 },
    );
    expect(kept.picks).toHaveLength(2);
    expect(kept.lossTwinBlock).toBeUndefined();
  });
});
