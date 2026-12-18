/**
 * Feed unprocessed graded lessons into the learning loop.
 *
 * Each lesson becomes a shadow reward-weight observation. A proposal is
 * recorded per lesson and the lesson is marked processed only after that
 * succeeds. The caller's run policy is never changed here: weights are
 * calibrated with `autoApply: false`, so `SWARM_LEARNING_PROMOTION` still
 * decides whether a run is live or shadow.
 */
import { globalFeedbackEngine } from '../feedback.ts';
import type { GradedOutcomeObservation } from './types.ts';
import { isMarketLabel, marketTargetFromLabel, normalizeRawOutcome } from './marketLabel.ts';

export const MAX_GRADED_LESSONS_PER_RUN = 50;

export interface GradedLessonEntry {
    id: string;
    lessonId?: string;
    appId: string;
    gradedAt?: string;
    /** Raw graded outcome, kept alongside the market label. */
    outcome?: string;
    marketLabel?: string | null;
    qualityRating?: number;
}

export interface GradedLessonSource {
    listUnprocessedGradedLessons(options?: { appId?: string; limit?: number }): Promise<GradedLessonEntry[]>;
    markGradedLessonFeedbackProcessed(lessonIdOrPointId: string, appId?: string): Promise<boolean>;
}

export interface GradedLessonLearningSummary {
    lessonsSeen: number;
    proposalsMade: number;
    lessonsProcessed: number;
    lessonsFailed: number;
    /** Shadow proposals the optimizer holds after the pass. */
    proposalCount: number;
    /** Parameters of the newest shadow proposal. */
    latestProposal?: Record<string, number>;
    /** Lessons that carried a valid market label. */
    marketLabeledSeen: number;
    /** Old outcome-only lessons; stored as-is, skipped by market-weighted calibration. */
    unlabeledSkipped: number;
}

const EMPTY_SUMMARY: GradedLessonLearningSummary = {
    lessonsSeen: 0,
    proposalsMade: 0,
    lessonsProcessed: 0,
    lessonsFailed: 0,
    proposalCount: 0,
    marketLabeledSeen: 0,
    unlabeledSkipped: 0
};

function outcomeTarget(outcome: string | undefined, qualityRating: number | undefined): GradedOutcomeObservation['outcome'] {
    const normalized = String(outcome || '').trim().toLowerCase();
    if (normalized === 'win' || normalized === 'won') return 'win';
    if (normalized === 'loss' || normalized === 'lost') return 'loss';
    if (normalized === 'push') return 'push';
    return typeof qualityRating === 'number' ? Math.max(0, Math.min(1, qualityRating)) : 'push';
}

function toObservation(lesson: GradedLessonEntry): GradedOutcomeObservation {
    const accuracyScore = typeof lesson.qualityRating === 'number'
        ? Math.max(0, Math.min(1, lesson.qualityRating))
        : undefined;
    const rawOutcome = normalizeRawOutcome(lesson.outcome);
    const marketLabel = isMarketLabel(lesson.marketLabel) ? lesson.marketLabel : null;
    const marketTarget = marketLabel ? marketTargetFromLabel(marketLabel) : null;
    return {
        metrics: {
            workflowId: lesson.lessonId || lesson.id,
            task: 'graded lesson',
            appId: lesson.appId,
            durationMs: 0,
            targetTier: 'instant',
            tokenSavings: 0,
            tokensConsumed: 0,
            ...(accuracyScore !== undefined ? { qualityScore: accuracyScore } : {}),
            ...(accuracyScore !== undefined ? { accuracyScore } : {}),
            errorCount: 0,
            anomalyCount: 0,
            timestamp: lesson.gradedAt ? (Date.parse(lesson.gradedAt) || Date.now()) : Date.now()
        },
        ...(rawOutcome ? { rawOutcome } : {}),
        marketLabel,
        outcome: marketTarget !== null ? marketTarget : outcomeTarget(lesson.outcome, lesson.qualityRating),
        // Legacy rows with no market label stay stored untouched and are skipped by weighting.
        weight: marketLabel ? 1 : 0
    };
}

export async function runGradedLessonLearning(input: {
    cortex?: GradedLessonSource | null;
    appId: string;
    workflowId?: string;
    limit?: number;
}): Promise<GradedLessonLearningSummary> {
    const cortex = input.cortex;
    const appId = String(input.appId || '').trim();
    if (!cortex || typeof cortex.listUnprocessedGradedLessons !== 'function' || !appId) {
        return { ...EMPTY_SUMMARY };
    }

    const limit = Math.max(1, Math.min(MAX_GRADED_LESSONS_PER_RUN, input.limit ?? MAX_GRADED_LESSONS_PER_RUN));
    let lessons: GradedLessonEntry[];
    try {
        lessons = await cortex.listUnprocessedGradedLessons({ appId, limit });
    } catch (err: any) {
        console.warn('[GradedLessonLearning] list failed:', err?.message || err);
        return { ...EMPTY_SUMMARY };
    }
    if (!Array.isArray(lessons) || lessons.length === 0) {
        return { ...EMPTY_SUMMARY };
    }

    const marketLabeledSeen = lessons.filter((lesson) => isMarketLabel(lesson.marketLabel)).length;
    const summary: GradedLessonLearningSummary = {
        ...EMPTY_SUMMARY,
        lessonsSeen: lessons.length,
        marketLabeledSeen,
        unlabeledSkipped: lessons.length - marketLabeledSeen
    };
    const optimizer = globalFeedbackEngine.getPolicyOptimizer(appId);

    // Shadow-only: measure the weights the lessons imply, never apply them here.
    // A failed calibration leaves every lesson pending and records no proposals,
    // so the next run retries calibration and consumption together once.
    let calibrationFailed = false;
    try {
        const observations = lessons.map(toObservation);
        if (summary.marketLabeledSeen >= 2) {
            optimizer.calibrateRewardWeights(observations, { autoApply: false, iterations: 200 });
        }
    } catch (err: any) {
        calibrationFailed = true;
        summary.lessonsFailed = lessons.length;
        console.warn('[GradedLessonLearning] calibration failed:', err?.message || err);
    }

    if (!calibrationFailed) {
        for (const lesson of lessons) {
            try {
                const proposed = optimizer.proposeNextParameters();
                optimizer.recordShadowProposal(
                    input.workflowId || `lesson:${lesson.lessonId || lesson.id}`,
                    proposed,
                    typeof lesson.qualityRating === 'number' ? lesson.qualityRating : undefined
                );
                summary.proposalsMade += 1;

                // Mark by the point id: a legacy `lessonId` may be a string such as
                // `lesson:failure_reflection:wf-1:abc`, which Qdrant rejects.
                const marked = await cortex.markGradedLessonFeedbackProcessed(lesson.id, appId);
                if (marked) {
                    summary.lessonsProcessed += 1;
                } else {
                    summary.lessonsFailed += 1;
                }
            } catch (err: any) {
                // One bad lesson stays unprocessed and is retried on the next run.
                summary.lessonsFailed += 1;
                console.warn(`[GradedLessonLearning] lesson ${lesson.lessonId || lesson.id} failed:`, err?.message || err);
            }
        }
    }

    const shadow = optimizer.getShadowProposals();
    summary.proposalCount = shadow.length;
    const latest = shadow[shadow.length - 1];
    if (latest) summary.latestProposal = { ...latest.parameters };

    return summary;
}
