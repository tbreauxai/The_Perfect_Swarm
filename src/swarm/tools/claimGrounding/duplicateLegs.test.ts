import { describe, expect, it } from 'vitest';
import { dedupePicksByDistinctEventId } from './duplicateLegs.ts';

const headers = [
  { eventId: 'evt-1', away: 'A', home: 'B' },
  { eventId: 'evt-2', away: 'C', home: 'D' },
] as any;

const moneyline = {
  row: 'R1',
  event_id: 'evt-1',
  market: 'h2h',
  pick: 'A ML',
  confidence: 0.9,
};
const spread = {
  row: 'R2',
  event_id: 'evt-1',
  market: 'spreads',
  pick: 'A -3.5',
  confidence: 0.8,
};
const otherGame = {
  row: 'R3',
  event_id: 'evt-2',
  market: 'h2h',
  pick: 'C ML',
  confidence: 0.7,
};

describe('dedupePicksByDistinctEventId', () => {
  it('keeps one leg per event when same-game is not allowed', () => {
    const kept = dedupePicksByDistinctEventId([moneyline, spread, otherGame], headers, '');
    expect(kept.map((pk: any) => pk.row)).toEqual(['R1', 'R3']);
  });

  it('keeps different market families of the same event when the SGP caller allows it', () => {
    const kept = dedupePicksByDistinctEventId([moneyline, spread, otherGame], headers, '', undefined, {
      allowSameGame: true,
    });
    expect(kept.map((pk: any) => pk.row)).toEqual(['R1', 'R2', 'R3']);
  });

  it('still drops two legs of the same event and market family', () => {
    const secondMoneyline = { ...moneyline, row: 'R9', pick: 'B ML' };
    const kept = dedupePicksByDistinctEventId([moneyline, secondMoneyline], headers, '', undefined, {
      allowSameGame: true,
    });
    expect(kept).toHaveLength(1);
    expect((kept[0] as any).row).toBe('R1');
  });

  it('keeps the pairing legs when both the SGP permission and the event set are present', () => {
    const kept = dedupePicksByDistinctEventId([moneyline, spread, otherGame], headers, '', undefined, {
      allowSameGame: true,
      sgpEventIds: ['evt-1'],
    });
    expect(kept.map((pk: any) => pk.row)).toEqual(['R1', 'R2', 'R3']);
  });

  it('does not let sgpEventIds alone permit same-game legs', () => {
    const kept = dedupePicksByDistinctEventId([moneyline, spread, otherGame], headers, '', undefined, {
      sgpEventIds: ['evt-1'],
    });
    expect(kept.map((pk: any) => pk.row)).toEqual(['R1', 'R3']);
  });
});
