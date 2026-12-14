import { describe, expect, it } from 'vitest';
import { planDeterministicLegRepair } from './legRepair.ts';

const picks = [
  { row: 'R1', event_id: 'evt-1' },
  { row: 'R2', event_id: 'evt-2' },
  { row: 'R3', event_id: 'evt-3' },
  { row: 'R4', event_id: 'evt-4' },
];
const rejectedTargets = [{ rowId: 'R2' }, { rowId: 'R3' }] as any;

describe('planDeterministicLegRepair with a minimum leg count', () => {
  it('swaps the cold-spot legs for allowed candidates to reach min legs', () => {
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets,
      minLegs: 3,
      swapCandidates: [{ row: 'R5', event_id: 'evt-5' }],
    });

    expect(plan.outcome).toBe('drop_to_parlay');
    expect(plan.survivingPicks.map((pk: any) => pk.row)).toEqual(['R1', 'R4', 'R5']);
    expect(plan.swappedPicks.map((pk: any) => pk.row)).toEqual(['R5']);
    expect(plan.minLegsShortfall).toBe(0);
  });

  it('keeps the pre-repair ticket instead of returning a shorter one', () => {
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets,
      minLegs: 3,
    });

    expect(plan.outcome).toBe('kept_pre_repair');
    expect(plan.survivingPicks.map((pk: any) => pk.row)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(plan.minLegsShortfall).toBe(1);
    expect(plan.downgradedToSingle).toBe(false);
  });

  it('does not swap in a candidate from an event already on the ticket', () => {
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets,
      minLegs: 3,
      swapCandidates: [{ row: 'R5', event_id: 'evt-1' }],
    });

    expect(plan.outcome).toBe('kept_pre_repair');
    expect(plan.swappedPicks).toEqual([]);
  });
});
