import { describe, it, expect, beforeEach } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';
import { normalizeDomain } from './tags.ts';

describe('cortex write hygiene', () => {
    let cortex: MemoryCortex;

    beforeEach(() => {
        MemoryCortex.clearFallbackStore('test_cortex_writes');
        cortex = new MemoryCortex({
            collectionName: 'test_cortex_writes',
            defaultAppId: 'duelodds',
            isolatedStore: true,
            embeddingProvider: new DeterministicLocalEmbeddingProvider()
        });
    });

    it('writes a graded lesson with gradedAt, canonical field names, and lists it as unprocessed', async () => {
        const stored = await cortex.upsertGradedLesson('lesson-1', {
            app_id: 'duelodds',
            memory_type: 'graded_lesson',
            reason: 'NHL totals drift after a late goalie change',
            domain: 'nhl',
            outcome: 'loss',
            qualityRating: 0,
            workflowId: 'wf-1',
            date: '2026-12-14T00:00:00.000Z'
        });

        expect(stored).toBe('lesson-1');
        const point = cortex.fallbackStore.find((pt) => pt.payload.lessonId === 'lesson-1');
        expect(point).toBeDefined();
        expect(point!.payload.gradedAt).toBe('2026-12-14T00:00:00.000Z');
        expect(point!.payload.feedbackProcessed).toBe(false);
        expect(point!.payload.memoryType).toBe('graded_lesson');
        expect(point!.payload.memory_type).toBeUndefined();
        expect(point!.payload.appId).toBe('duelodds');
        expect(point!.payload.app_id).toBeUndefined();
        expect(point!.payload.domain).toBe('icehockey_nhl');

        const pending = await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' });
        expect(pending.map((item) => item.lessonId)).toEqual(['lesson-1']);

        await expect(cortex.markGradedLessonFeedbackProcessed('lesson-1', 'duelodds')).resolves.toBe(true);
        expect(point!.payload.feedbackProcessed).toBe(true);
        await expect(cortex.listUnprocessedGradedLessons({ appId: 'duelodds' })).resolves.toEqual([]);
    });

    it('bumps frequency on the second write of the same lesson', async () => {
        const meta = {
            appId: 'duelodds',
            memoryType: 'graded_lesson' as const,
            lessonId: 'lesson-dup',
            domain: 'nhl'
        };
        const content = 'Fade public NHL totals when no goalie confirmation is posted.';

        const id1 = await cortex.store(content, meta);
        expect(id1).toBeDefined();
        const id2 = await cortex.store(content, meta);

        expect(id2).toBe(id1);
        const matches = cortex.fallbackStore.filter((pt) => pt.payload.lessonId === 'lesson-dup');
        expect(matches).toHaveLength(1);
        expect(matches[0]!.payload.frequency).toBe(2);

        // A lesson with no id uses a hash of its content as the stable key.
        const contentOnly = { appId: 'duelodds', memoryType: 'graded_lesson' as const, domain: 'nba' };
        const id3 = await cortex.store('Do not chase NBA player props after a back-to-back.', contentOnly);
        const id4 = await cortex.store('Do not chase NBA player props after a back-to-back.', contentOnly);
        expect(id4).toBe(id3);
        expect(cortex.fallbackStore.filter((pt) => pt.id === id3)).toHaveLength(1);
        expect(cortex.fallbackStore.find((pt) => pt.id === id3)!.payload.frequency).toBe(2);
    });

    it('stores one sports domain vocabulary', () => {
        expect(normalizeDomain('nhl')).toBe('icehockey_nhl');
        expect(normalizeDomain('icehockey_nhl')).toBe('icehockey_nhl');
        expect(normalizeDomain('nba')).toBe('basketball_nba');
        expect(normalizeDomain('basketball_nba')).toBe('basketball_nba');
        expect(normalizeDomain('nfl')).toBe('americanfootball_nfl');
        expect(normalizeDomain('americanfootball_nfl')).toBe('americanfootball_nfl');
        expect(normalizeDomain('mlb')).toBe('baseball_mlb');
        expect(normalizeDomain('multi')).toBe('multi-sport');
        expect(normalizeDomain('multi-sport')).toBe('multi-sport');
        expect(normalizeDomain('odds')).toBe('odds');
    });
});
