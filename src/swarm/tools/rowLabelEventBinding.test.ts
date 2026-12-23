import { describe, expect, it } from 'vitest';
import {
    buildRowLabelSnapshotMap,
    resolveManagerRowLabelPicks,
} from './rowLabelEventBinding.ts';

const SNAPSHOT = JSON.stringify({
    rows: [
        {
            event_id: 'mens-college-basketball-401910118',
            home: 'Duke Blue Devils',
            away: 'Marquette Golden Eagles',
            market: 'ML',
            side: 'Marquette Golden Eagles',
        },
        {
            event_id: 'mens-college-basketball-401910121',
            home: 'Dayton Flyers',
            away: 'Louisville Cardinals',
            market: 'ML',
            side: 'Dayton Flyers',
        },
    ],
});

describe('ROW_n manager pick label binding', () => {
    it('maps ROW_2 to its snapshot eventId', () => {
        const map = buildRowLabelSnapshotMap(SNAPSHOT);
        expect(map.get('ROW_2')?.eventId).toBe('mens-college-basketball-401910121');

        const result = resolveManagerRowLabelPicks(
            [{ row: 'ROW_2', side: 'Dayton Flyers', market: 'moneyline' }],
            SNAPSHOT,
        );
        expect(result.resolved).toBe(1);
        expect(result.dropped).toHaveLength(0);
        expect(result.picks[0]).toMatchObject({
            row: 'ROW_2',
            side: 'Dayton Flyers',
            eventId: 'mens-college-basketball-401910121',
            event_id: 'mens-college-basketball-401910121',
        });
    });

    it('drops a ROW_n that does not exist in the snapshot with a logged reason', () => {
        const result = resolveManagerRowLabelPicks(
            [{ row: 'ROW_9', side: 'Marquette Golden Eagles', market: 'moneyline' }],
            SNAPSHOT,
        );
        expect(result.resolved).toBe(0);
        expect(result.picks).toHaveLength(0);
        expect(result.dropped).toEqual([
            expect.objectContaining({ row: 'ROW_9', reason: 'row_not_in_snapshot' }),
        ]);
    });

    it('drops a mismatched team even when the ROW_n exists', () => {
        const result = resolveManagerRowLabelPicks(
            [{ row: 'ROW_2', side: 'Marquette Golden Eagles', market: 'moneyline' }],
            SNAPSHOT,
        );
        expect(result.resolved).toBe(0);
        expect(result.picks).toHaveLength(0);
        expect(result.dropped).toEqual([
            expect.objectContaining({ row: 'ROW_2', reason: 'team_mismatch' }),
        ]);
    });

    it('drops when an existing eventId conflicts with the snapshot row', () => {
        const result = resolveManagerRowLabelPicks(
            [{
                row: 'ROW_2',
                side: 'Dayton Flyers',
                eventId: 'mens-college-basketball-999',
            }],
            SNAPSHOT,
        );
        expect(result.picks).toHaveLength(0);
        expect(result.dropped[0]).toMatchObject({ reason: 'eventId_mismatch' });
    });

    it('leaves real row ids (R#) untouched', () => {
        const pick = { row: 'R5', side: 'Dayton Flyers', eventId: 'nba-1' };
        const result = resolveManagerRowLabelPicks([pick], SNAPSHOT);
        expect(result.resolved).toBe(0);
        expect(result.picks).toEqual([pick]);
    });
});
