import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { resetLearningRunsForTests } from './learningLoop.ts';
import { runGradedLessonLearning } from './gradedLessonLearning.ts';

function makeCortex(): MemoryCortex {
    MemoryCortex.clearFallbackStore('test_graded_lesson_learning');
    return new MemoryCortex({
        collectionName: 'test_graded_lesson_learning',
        defaultAppId: 'duelodds',
        isolatedStore: true,
        embeddingProvider: new DeterministicLocalEmbeddingProvider()
    });
}

async function seedTwo(cortex: MemoryCortex): Promise<void> {
    await cortex.upsertGradedLesson('lesson-a', {
        appId: 'duelodds',
        domain: 'nhl',
        reason: 'NHL totals drift after a late goalie change',
        outcome: 'loss',
        qualityRating: 0,
        gradedAt: '2026-12-14T00:00:00.000Z'
    });
    await cortex.upsertGradedLesson('lesson-b', {
        appId: 'duelodds',
        domain: 'nba',
        reason: 'NBA player props fade after a back-to-back',
        outcome: 'win',
        qualityRating: 1,
        gradedAt: '2026-12-14T01:00:00.000Z'
    });
}

async function seedTwoMarketLabeled(cortex: MemoryCortex): Promise<void> {
    await cortex.upsertGradedLesson('lesson-a', {
        appId: 'duelodds',
        domain: 'nhl',
        reason: 'NHL totals drift after a late goalie change',
        outcome: 'loss',
        closingLineValue: 1.5,
        qualityRating: 0,
        gradedAt: '2026-12-14T00:00:00.000Z'
    });
    await cortex.upsertGradedLesson('lesson-b', {
        appId: 'duelodds',
        domain: 'nba',
        reason: 'NBA player props fade after a back-to-back',
        outcome: 'win',
        closingLineValue: -1.5,
        qualityRating: 1,
        gradedAt: '2026-12-14T01:00:00.000Z'
    });
}

beforeEach(() => {
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
    vi.unstubAllEnvs();
    delete process.env.SWARM_LEARNING_PROMOTION;
});

afterEach(() => {
    vi.restoreAllMocks();
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
});

describe('graded lesson learning pass', () => {
    it('makes shadow proposals for unprocessed lessons and marks both processed', async () => {
        const cortex = makeCortex();
        await seedTwo(cortex);

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-1'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 2,
            proposalsMade: 2,
            lessonsProcessed: 2,
            lessonsFailed: 0,
            proposalCount: 2
        });
        expect(summary.latestProposal).toBeDefined();
        const lessons = cortex.fallbackStore.filter((pt) => pt.payload.memoryType === 'graded_lesson');
        expect(lessons).toHaveLength(2);
        expect(lessons.every((pt) => pt.payload.feedbackProcessed === true)).toBe(true);
        expect(globalFeedbackEngine.getPolicyOptimizer('duelodds').getShadowProposals()).toHaveLength(2);
    });

    it('processes an old-shaped lesson that has only a date', async () => {
        const cortex = makeCortex();
        await cortex.store('Old lesson: fade NHL totals after a late goalie change.', {
            appId: 'duelodds',
            memoryType: 'graded_lesson',
            lessonId: 'old-lesson',
            domain: 'nhl',
            outcome: 'win',
            verified: true
        });
        const point = cortex.fallbackStore.find((pt) => pt.payload.lessonId === 'old-lesson');
        const payload = point!.payload as Record<string, any>;
        delete payload.gradedAt;
        delete payload.feedbackProcessed;
        payload.date = '2026-11-01T00:00:00.000Z';

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-old'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 1,
            proposalsMade: 1,
            lessonsProcessed: 1,
            lessonsFailed: 0,
            proposalCount: 1
        });
        expect(point!.payload.feedbackProcessed).toBe(true);
        expect(globalFeedbackEngine.getPolicyOptimizer('duelodds').getShadowProposals()).toHaveLength(1);
    });

    it('marks old lessons by their point id even when lessonId is a legacy string', async () => {
        const cortex = makeCortex();
        for (const n of [1, 2, 3]) {
            await cortex.store(`Legacy lesson ${n}: fade NHL totals without goalie news.`, {
                appId: 'duelodds',
                memoryType: 'graded_lesson',
                lessonId: `lesson:failure_reflection:wf-1:abc${n}`,
                domain: 'nhl',
                outcome: 'loss',
                qualityRating: 0
            });
        }
        for (const point of cortex.fallbackStore) {
            const payload = point.payload as Record<string, any>;
            delete payload.gradedAt;
            delete payload.feedbackProcessed;
            payload.date = '2026-11-02T00:00:00.000Z';
        }

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-legacy'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 3,
            proposalsMade: 3,
            lessonsProcessed: 3,
            lessonsFailed: 0,
            proposalCount: 3
        });
        expect(cortex.fallbackStore.every((point) => point.payload.feedbackProcessed === true)).toBe(true);
    });

    it('keeps the run green when the proposal write fails', async () => {
        const cortex = makeCortex();
        await seedTwo(cortex);
        globalFeedbackEngine.getPolicyOptimizer('duelodds').setLearningStore({
            saveShadowProposal: async () => {
                throw new Error('write failed');
            }
        });

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-write-fails'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 2,
            proposalsMade: 2,
            lessonsProcessed: 2,
            lessonsFailed: 0
        });
        const lessons = cortex.fallbackStore.filter((pt) => pt.payload.memoryType === 'graded_lesson');
        expect(lessons.every((pt) => pt.payload.feedbackProcessed === true)).toBe(true);
    });

    it('leaves a lesson that throws unprocessed and still processes the other', async () => {
        const cortex = makeCortex();
        await seedTwo(cortex);
        const pointB = cortex.fallbackStore.find((pt) => pt.payload.lessonId === 'lesson-b')!;
        const original = cortex.markGradedLessonFeedbackProcessed.bind(cortex);
        vi.spyOn(cortex, 'markGradedLessonFeedbackProcessed').mockImplementation(async (id: string, appId?: string) => {
            if (String(id) === String(pointB.id)) throw new Error('mark failed');
            return original(id, appId);
        });

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-2'
        });

        expect(summary.lessonsSeen).toBe(2);
        expect(summary.proposalsMade).toBe(2);
        expect(summary.lessonsProcessed).toBe(1);
        expect(summary.lessonsFailed).toBe(1);
        const byId = new Map(cortex.fallbackStore.map((pt) => [pt.payload.lessonId, pt.payload]));
        expect(byId.get('lesson-a')?.feedbackProcessed).toBe(true);
        expect(byId.get('lesson-b')?.feedbackProcessed).toBe(false);
    });

    it('takes at most the per-run cap and leaves the rest pending', async () => {
        const cortex = makeCortex();
        await seedTwo(cortex);

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-3',
            limit: 1
        });

        expect(summary.lessonsSeen).toBe(1);
        expect(summary.lessonsProcessed).toBe(1);
        const pending = await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' });
        expect(pending).toHaveLength(1);
    });

    it('L74: failed calibration keeps lessons pending and records no proposals', async () => {
        const cortex = makeCortex();
        await seedTwoMarketLabeled(cortex);
        const optimizer = globalFeedbackEngine.getPolicyOptimizer('duelodds');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(optimizer, 'calibrateRewardWeights').mockImplementationOnce(() => {
            throw new Error('calibration failed');
        });

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-fail'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 2,
            marketLabeledSeen: 2,
            proposalsMade: 0,
            lessonsProcessed: 0,
            lessonsFailed: 2,
            proposalCount: 0
        });
        expect(warn).toHaveBeenCalledWith('[GradedLessonLearning] calibration failed:', 'calibration failed');
        const lessons = cortex.fallbackStore.filter((pt) => pt.payload.memoryType === 'graded_lesson');
        expect(lessons).toHaveLength(2);
        expect(lessons.every((pt) => pt.payload.feedbackProcessed !== true)).toBe(true);
        const pending = await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' });
        expect(pending.map((pt) => pt.lessonId).sort()).toEqual(['lesson-a', 'lesson-b']);
        expect(optimizer.getShadowProposals()).toHaveLength(0);
    });

    it('L74: retry after failed calibration processes lessons once and marks them consumed', async () => {
        const cortex = makeCortex();
        await seedTwoMarketLabeled(cortex);
        const optimizer = globalFeedbackEngine.getPolicyOptimizer('duelodds');
        const originalCalibrate = optimizer.calibrateRewardWeights.bind(optimizer);
        let attempts = 0;
        const calibrate = vi.spyOn(optimizer, 'calibrateRewardWeights').mockImplementation((observations, options) => {
            attempts += 1;
            if (attempts === 1) throw new Error('calibration failed');
            return originalCalibrate(observations, options);
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});

        const failed = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-fail'
        });
        expect(failed.lessonsProcessed).toBe(0);
        expect(failed.proposalsMade).toBe(0);
        expect(await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' })).toHaveLength(2);

        const retry = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-retry'
        });
        expect(calibrate).toHaveBeenCalledTimes(2);
        expect(retry).toMatchObject({
            lessonsSeen: 2,
            marketLabeledSeen: 2,
            proposalsMade: 2,
            lessonsProcessed: 2,
            lessonsFailed: 0,
            proposalCount: 2
        });
        const retryProposals = optimizer.getShadowProposals().filter((p) => p.workflowId === 'wf-cal-retry');
        expect(retryProposals).toHaveLength(2);
        expect(optimizer.getShadowProposals()).toHaveLength(2);
        const lessons = cortex.fallbackStore.filter((pt) => pt.payload.memoryType === 'graded_lesson');
        expect(lessons.every((pt) => pt.payload.feedbackProcessed === true)).toBe(true);
        expect(await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' })).toEqual([]);

        // A later pass sees nothing pending and does not double-apply proposals.
        const later = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-later'
        });
        expect(later).toMatchObject({ lessonsSeen: 0, proposalsMade: 0, lessonsProcessed: 0 });
        expect(optimizer.getShadowProposals()).toHaveLength(2);
    });

    it('L74: successful calibration marks lessons consumed once', async () => {
        const cortex = makeCortex();
        await seedTwoMarketLabeled(cortex);
        const optimizer = globalFeedbackEngine.getPolicyOptimizer('duelodds');
        const calibrate = vi.spyOn(optimizer, 'calibrateRewardWeights');

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-ok'
        });

        expect(calibrate).toHaveBeenCalledTimes(1);
        expect(summary).toMatchObject({
            lessonsSeen: 2,
            marketLabeledSeen: 2,
            proposalsMade: 2,
            lessonsProcessed: 2,
            lessonsFailed: 0,
            proposalCount: 2
        });
        const lessons = cortex.fallbackStore.filter((pt) => pt.payload.memoryType === 'graded_lesson');
        expect(lessons).toHaveLength(2);
        expect(lessons.every((pt) => pt.payload.feedbackProcessed === true)).toBe(true);
        expect(await cortex.listUnprocessedGradedLessons({ appId: 'duelodds' })).toEqual([]);
        expect(optimizer.getShadowProposals()).toHaveLength(2);

        const again = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-cal-ok-again'
        });
        expect(again.lessonsSeen).toBe(0);
        expect(again.proposalsMade).toBe(0);
        expect(optimizer.getShadowProposals()).toHaveLength(2);
    });

    it('applies nothing live when SWARM_LEARNING_PROMOTION is unset', async () => {
        delete process.env.SWARM_LEARNING_PROMOTION;
        const cortex = makeCortex();
        await seedTwo(cortex);

        const optimizer = globalFeedbackEngine.getPolicyOptimizer('duelodds');
        const beforePolicy = optimizer.getBestPolicy();
        const beforeWeights = optimizer.getWeights();

        const summary = await runGradedLessonLearning({
            cortex,
            appId: 'duelodds',
            workflowId: 'wf-learn-4'
        });

        expect(summary.proposalsMade).toBe(2);
        expect(optimizer.getBestPolicy()).toEqual(beforePolicy);
        expect(optimizer.getWeights()).toEqual(beforeWeights);
        expect(optimizer.getShadowProposals().length).toBeGreaterThanOrEqual(2);
    });
});
