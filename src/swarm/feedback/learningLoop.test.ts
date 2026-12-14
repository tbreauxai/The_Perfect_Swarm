import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { globalFeedbackEngine } from '../feedback.ts';
import { ContinuousFeedbackEngine } from './feedbackEngine.ts';
import {
    applyTunableParameters,
    beginLearningRun,
    resetLearningRunsForTests
} from './learningLoop.ts';
import { DEFAULT_TUNABLE_PARAMETERS } from './types.ts';
import { globalTieredCache } from '../tieredCache.ts';
import { FeedbackOutbox, MemoryFeedbackOutbox, type FeedbackOutboxPayload } from '../server/feedbackOutbox.ts';
import { analystLedger } from './analystLedger.ts';

const PARAMS = {
    ...DEFAULT_TUNABLE_PARAMETERS,
    cacheL1MaxEntries: 321,
    cacheSemanticThreshold: 0.91,
    compressionTargetReductionRatio: 0.51,
    compressionSimilarityThreshold: 0.81,
    schedulerMaxConcurrency: 7,
    schedulerStarvationAgeMs: 9000,
    speculativeBatchThreshold: 6,
    explorationFactor: 0.33
};

function feedback(appId: string, overrides: Record<string, any> = {}) {
    return {
        workflowId: `wf-${appId}-${Math.random()}`,
        task: 'learning loop test',
        appId,
        durationMs: 200,
        targetTier: 'instant' as const,
        tokenSavings: 500,
        tokensConsumed: 200,
        qualityScore: 0.95,
        accuracyScore: 1,
        errorCount: 0,
        anomalyCount: 0,
        ...overrides
    };
}

beforeEach(() => {
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
    analystLedger.clear();
    vi.unstubAllEnvs();
});

afterEach(() => {
    vi.restoreAllMocks();
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
});

describe('learning loop', () => {
    it('uses a pre-run proposal and accepts it on the next run', async () => {
        const appId = 'loop-live-app';
        const optimizer = globalFeedbackEngine.getPolicyOptimizer(appId);
        vi.spyOn(optimizer, 'proposeNextParameters').mockReturnValue({ ...PARAMS });

        const run = beginLearningRun(appId, 'wf-live-1', { promote: true });
        expect(run.parametersUsed).toEqual(PARAMS);
        expect(run.promotionEnabled).toBe(true);

        const result = await globalFeedbackEngine.processFeedback({
            ...feedback(appId),
            parametersUsed: run.parametersUsed,
            proposedParameters: run.proposedParameters,
            promotionEnabled: true
        });
        expect(result.policyUpdated).toBe(true);
        expect(optimizer.getBestPolicy()).toEqual(PARAMS);

        const nextRun = beginLearningRun(appId, 'wf-live-2', { promote: true });
        expect(nextRun.parametersUsed).toEqual(PARAMS);
    });

    it('applies all eight tunable fields to their consumer', () => {
        const settings: any = {};
        const setL1 = vi.spyOn(globalTieredCache, 'setL1MaxEntries');
        applyTunableParameters(settings, PARAMS);

        expect(setL1).toHaveBeenCalledWith(PARAMS.cacheL1MaxEntries);
        expect(settings.tieredCacheSettings.l1MaxEntries).toBe(PARAMS.cacheL1MaxEntries);
        expect(settings.cacheSettings.semanticThreshold).toBe(PARAMS.cacheSemanticThreshold);
        expect(settings.compressionSettings.targetReductionRatio).toBe(PARAMS.compressionTargetReductionRatio);
        expect(settings.compressionSettings.similarityThreshold).toBe(PARAMS.compressionSimilarityThreshold);
        expect(settings.schedulingSettings.maxConcurrency).toBe(PARAMS.schedulerMaxConcurrency);
        expect(settings.maxSpeculativeConcurrency).toBe(PARAMS.schedulerMaxConcurrency);
        expect(settings.schedulingSettings.agingThresholdMs).toBe(PARAMS.schedulerStarvationAgeMs);
        expect(settings.speculativeBatchThreshold).toBe(PARAMS.speculativeBatchThreshold);
        expect(settings.clusterSettings.schedulerMaxConcurrency).toBe(PARAMS.schedulerMaxConcurrency);
        expect(settings.optimizationSettings.compressionTargetReductionRatio).toBe(PARAMS.compressionTargetReductionRatio);

        const optimizer = globalFeedbackEngine.getPolicyOptimizer('fields-app');
        vi.spyOn(optimizer, 'proposeNextParameters').mockReturnValue({ ...PARAMS });
        beginLearningRun('fields-app', 'wf-fields', { promote: true });
        expect(optimizer.getCurrentPolicy().explorationFactor).toBe(PARAMS.explorationFactor);
    });

    it('sends a graded outcome to the target app only', async () => {
        const appA = globalFeedbackEngine.getPolicyOptimizer('loop-app-a');
        const appB = globalFeedbackEngine.getPolicyOptimizer('loop-app-b');
        const beforeA = appA.getBestPolicy();

        const usedB = { ...PARAMS, cacheL1MaxEntries: 777 };
        const result = await globalFeedbackEngine.processFeedback({
            ...feedback('loop-app-b'),
            parametersUsed: usedB,
            promotionEnabled: true
        });

        expect(result.policyUpdated).toBe(true);
        expect(appB.getBestPolicy().cacheL1MaxEntries).toBe(777);
        expect(appA.getBestPolicy()).toEqual(beforeA);
    });

    it('restores one optimizer snapshot per app after a restart', () => {
        const source = new ContinuousFeedbackEngine();
        const appA = source.getPolicyOptimizer('loop-restart-a');
        const appB = source.getPolicyOptimizer('loop-restart-b');
        appA.setPolicy({ ...PARAMS });
        appB.setPolicy({ ...PARAMS, cacheL1MaxEntries: 888 });
        appA.recordShadowProposal('wf-restart', PARAMS, 0.9);
        const snapshots = source.snapshotOptimizers();

        const restarted = new ContinuousFeedbackEngine();
        expect(restarted.restoreOptimizers(snapshots)).toBeGreaterThanOrEqual(2);
        expect(restarted.getPolicyOptimizer('loop-restart-a').getBestPolicy()).toEqual(PARAMS);
        expect(restarted.getPolicyOptimizer('loop-restart-b').getBestPolicy().cacheL1MaxEntries).toBe(888);
        expect(restarted.getPolicyOptimizer('loop-restart-a').getShadowProposals().length).toBe(1);
    });

    it('keeps the live policy in shadow mode and records the proposal', () => {
        const appId = 'loop-shadow-app';
        const optimizer = globalFeedbackEngine.getPolicyOptimizer(appId);
        optimizer.setPolicy({ ...DEFAULT_TUNABLE_PARAMETERS });
        vi.spyOn(optimizer, 'proposeNextParameters').mockReturnValue({ ...PARAMS });

        const run = beginLearningRun(appId, 'wf-shadow', { promote: false });
        expect(run.shadow).toBe(true);
        expect(run.parametersUsed).toEqual(DEFAULT_TUNABLE_PARAMETERS);
        expect(optimizer.getBestPolicy()).toEqual(DEFAULT_TUNABLE_PARAMETERS);
        expect(optimizer.getShadowProposals().at(-1)?.parameters).toEqual(PARAMS);
    });

    it('scores a push as a tie, not a loss', async () => {
        const result = await globalFeedbackEngine.processFeedback({
            ...feedback('loop-tie-app', { accuracyScore: 0.5, outcome: 'push' as const })
        });
        expect(result.reward.components.accuracyReward).toBeCloseTo(0.175, 3);

        analystLedger.recordOutcome('loop-tie-app', 'Quant Specialist', 'push');
        const row = analystLedger.getRecord('loop-tie-app', 'Quant Specialist');
        expect(row?.pushes).toBe(1);
        expect(row?.losses).toBe(0);
    });

    it('stores a failed write with next_retry_at and drains it', async () => {
        const backend = new MemoryFeedbackOutbox();
        const outbox = new FeedbackOutbox(backend);
        const payload: FeedbackOutboxPayload = {
            workflowId: 'wf-outbox',
            task: 'outbox test',
            appId: 'loop-outbox-app',
            outcome: 'loss',
            accuracyScore: 0,
            durationMs: 10,
            targetTier: 'instant'
        };

        const row = await outbox.enqueue(payload, new Date('2026-12-14T00:00:00Z'));
        expect(row.next_retry_at).toBe('2026-12-14T00:00:00.000Z');

        const failed = await outbox.drain(async () => {
            throw new Error('still failing');
        }, new Date('2026-12-14T00:00:01Z'));
        expect(failed.failed).toBe(1);
        expect(backend.rows[0]?.attempts).toBe(1);
        expect(Date.parse(backend.rows[0]!.next_retry_at)).toBeGreaterThan(Date.parse('2026-12-14T00:00:01Z'));

        let handled = 0;
        const drained = await outbox.drain(async () => {
            handled++;
        }, new Date('2026-12-14T01:00:00Z'));
        expect(drained.drained).toBe(1);
        expect(handled).toBe(1);
        expect(backend.rows.length).toBe(0);
    });
});
