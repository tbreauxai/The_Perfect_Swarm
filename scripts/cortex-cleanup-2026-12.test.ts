import { describe, expect, it } from 'vitest';
import { buildCleanupPlan, parseArgs, DEFAULT_COLLECTION } from './cortex-cleanup-2026-12.ts';

const point = (id: string | number, payload: Record<string, any>) => ({ id, payload });

describe('cortex cleanup script', () => {
    it('defaults to a dry run and needs --apply to write', () => {
        const defaults = parseArgs([]);
        expect(defaults.apply).toBe(false);
        expect(defaults.collection).toBe(DEFAULT_COLLECTION);

        expect(parseArgs(['--apply']).apply).toBe(true);
        expect(parseArgs(['--apply', '--dry-run']).apply).toBe(false);
        expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument/);
    });

    it('plans field names, gradedAt, domains and duplicate merges without touching input', () => {
        const points = [
            point('a', {
                memory_type: 'graded_lesson',
                app_id: 'duelodds',
                content: 'NHL totals drift after a late goalie change',
                domain: 'nhl',
                date: '2026-12-01T10:00:00.000Z',
                frequency: 3
            }),
            point('b', {
                memoryType: 'graded_lesson',
                appId: 'duelodds',
                content: 'NHL totals drift after a late goalie change',
                domain: 'icehockey_nhl',
                gradedAt: '2026-12-02T10:00:00.000Z',
                frequency: 2
            }),
            point('c', {
                memoryType: 'graded_lesson',
                appId: 'other-app',
                content: 'NHL totals drift after a late goalie change',
                domain: 'nfl',
                gradedAt: '2026-12-03T10:00:00.000Z'
            }),
            point('d', { memoryType: 'fact', appId: 'duelodds', content: 'shared fact', domain: 'multi' })
        ];
        const before = JSON.stringify(points);

        const plan = buildCleanupPlan(points);

        expect(JSON.stringify(points)).toBe(before);
        expect(plan.scannedPoints).toBe(4);

        expect(plan.fieldNames.fixes).toHaveLength(1);
        expect(plan.fieldNames.fixes[0]?.id).toBe('a');
        expect(plan.fieldNames.fixes[0]?.payload).toEqual({
            memoryType: 'graded_lesson',
            memory_type: null,
            appId: 'duelodds',
            app_id: null
        });

        expect(plan.gradedAt.fixes).toEqual([{ id: 'a', gradedAt: '2026-12-01T10:00:00.000Z' }]);
        expect(plan.gradedAt.skipped).toBe(0);

        expect(plan.duplicates.groups).toHaveLength(1);
        const group = plan.duplicates.groups[0]!;
        expect(group.appId).toBe('duelodds');
        expect(group.keepId).toBe('a');
        expect(group.deleteIds).toEqual(['b']);
        expect(group.mergedFrequency).toBe(5);
        expect(plan.duplicates.pointsToDelete).toBe(1);

        expect(plan.domains.fixes).toEqual([
            { id: 'a', from: 'nhl', to: 'icehockey_nhl' },
            { id: 'c', from: 'nfl', to: 'americanfootball_nfl' },
            { id: 'd', from: 'multi', to: 'multi-sport' }
        ]);
    });

    it('skips graded lessons with no date and merges across legacy field names', () => {
        const plan = buildCleanupPlan([
            point('x', { memory_type: 'graded_lesson', app_id: 'app', content: 'same lesson' }),
            point('y', { memoryType: 'graded_lesson', appId: 'app', content: 'same lesson', gradedAt: '2026-12-05T00:00:00.000Z' })
        ]);

        expect(plan.gradedAt.fixes).toEqual([]);
        expect(plan.gradedAt.skipped).toBe(1);
        expect(plan.duplicates.groups).toHaveLength(1);
        expect(plan.duplicates.groups[0]?.mergedFrequency).toBe(2);
    });
});
