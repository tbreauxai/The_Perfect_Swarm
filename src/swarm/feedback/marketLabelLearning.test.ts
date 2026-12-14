import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { analystLedger } from './analystLedger.ts';
import { observationsForApp, recordProbabilityObservation } from './probabilityCalibration.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { resetLearningRunsForTests } from './learningLoop.ts';
import { runGradedLessonLearning as runLessonPass } from './gradedLessonLearning.ts';
import { deriveMarketLabel, readMarketLabel } from './marketLabel.ts';
import { isSafeRetrievedBaseline, isStoredPassLesson, isZeroBetPassRecord } from '../memory/memorySanitizer.ts';
import { runLearningPipeline } from '../engine/learningPipeline.ts';
import { SwarmContext } from '../context.ts';
import { DEFAULT_TUNABLE_PARAMETERS } from './types.ts';

function makeCortex(name: string, appId = 'duelodds'): MemoryCortex {
    MemoryCortex.clearFallbackStore(name);
    return new MemoryCortex({
        collectionName: name,
        defaultAppId: appId,
        isolatedStore: true,
        autoSave: false,
        embeddingProvider: new DeterministicLocalEmbeddingProvider()
    });
}

beforeEach(() => {
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
    analystLedger.clear();
    globalSpecialistProfiler.reset();
});

afterEach(() => {
    vi.restoreAllMocks();
    globalFeedbackEngine.reset();
    resetLearningRunsForTests();
    analystLedger.clear();
    globalSpecialistProfiler.reset();
});

describe('market-aware learning labels (S2)', () => {
    it('labels a win at a bad price and a loss at a good price differently from the opposite', () => {
        const winGood = deriveMarketLabel({ outcome: 'win', closingLineValue: 2.5 });
        const winBad = deriveMarketLabel({ outcome: 'win', closingLineValue: -2.5 });
        const lossGood = deriveMarketLabel({ outcome: 'loss', closingLineValue: 2.5 });
        const lossBad = deriveMarketLabel({ outcome: 'loss', closingLineValue: -2.5 });

        expect(winGood.marketLabel).toBe('win_good_price');
        expect(winBad.marketLabel).toBe('win_bad_price');
        expect(lossGood.marketLabel).toBe('loss_good_price');
        expect(lossBad.marketLabel).toBe('loss_bad_price');
        expect(new Set([winGood.marketLabel, winBad.marketLabel, lossGood.marketLabel, lossBad.marketLabel]).size).toBe(4);
        expect(winBad.marketTarget).toBeLessThan(winGood.marketTarget!);
        expect(lossGood.marketTarget).toBeGreaterThan(lossBad.marketTarget!);
        expect(winBad.marketTarget).toBe(0.7);
        expect(lossGood.marketTarget).toBe(0.3);
    });

    it('compares the outcome to pick-time odds and fair probability when no CLV is supplied', () => {
        const goodPrice = deriveMarketLabel({ outcome: 'win', bookOdds: -110, fairProb: 0.6 });
        const badPrice = deriveMarketLabel({ outcome: 'loss', bookOdds: -110, fairProb: 0.45 });
        const spreadNotPrice = deriveMarketLabel({ outcome: 'win', priceAtPick: '+3.5' });

        expect(goodPrice.marketLabel).toBe('win_good_price');
        expect(badPrice.marketLabel).toBe('loss_bad_price');
        expect(spreadNotPrice.marketLabel).toBeNull();
        expect(readMarketLabel({})).toBeNull();
        expect(readMarketLabel(null)).toBeNull();
    });

    it('keeps the raw win/loss outcome next to the market label on graded lessons', async () => {
        const cortex = makeCortex('test-market-label-graded', 'app-a');
        await cortex.upsertGradedLesson('lesson-win-bad', {
            appId: 'app-a',
            outcome: 'win',
            closingLineValue: -1.5,
            qualityRating: 1,
            gradedAt: '2026-12-14T00:00:00.000Z'
        });
        await cortex.upsertGradedLesson('lesson-loss-good', {
            appId: 'app-a',
            outcome: 'loss',
            closingLineValue: 1.5,
            qualityRating: 0,
            gradedAt: '2026-12-14T01:00:00.000Z'
        });

        const byLesson = new Map(cortex.fallbackStore.map((pt) => [pt.payload.lessonId, pt.payload as Record<string, any>]));
        expect(byLesson.get('lesson-win-bad')?.outcome).toBe('win');
        expect(byLesson.get('lesson-win-bad')?.marketLabel).toBe('win_bad_price');
        expect(byLesson.get('lesson-win-bad')?.rawOutcome).toBe('win');
        expect(byLesson.get('lesson-loss-good')?.outcome).toBe('loss');
        expect(byLesson.get('lesson-loss-good')?.marketLabel).toBe('loss_good_price');
    });

    it('keeps old rows untouched, returns a null market label and skips them in market weighting', async () => {
        const cortex = makeCortex('test-market-label-legacy', 'app-legacy');
        await cortex.store('Old lesson: fade NHL totals after a late goalie change.', {
            appId: 'app-legacy',
            memoryType: 'graded_lesson',
            lessonId: 'old-lesson',
            outcome: 'win',
            qualityRating: 1,
            verified: true
        });
        const point = cortex.fallbackStore.find((pt) => pt.payload.lessonId === 'old-lesson')!;
        delete (point.payload as Record<string, any>).gradedAt;
        (point.payload as Record<string, any>).date = '2026-11-01T00:00:00.000Z';

        const pending = await cortex.listUnprocessedGradedLessons({ appId: 'app-legacy' });
        expect(pending).toHaveLength(1);
        expect(pending[0]?.marketLabel).toBeNull();
        expect(pending[0]?.outcome).toBe('win');
        expect((point.payload as Record<string, any>).marketLabel).toBeUndefined();

        const optimizer = globalFeedbackEngine.getPolicyOptimizer('app-legacy');
        const calibrateSpy = vi.spyOn(optimizer, 'calibrateRewardWeights');
        const summary = await runLessonPass({
            cortex,
            appId: 'app-legacy',
            workflowId: 'wf-legacy-market-label'
        });

        expect(calibrateSpy).not.toHaveBeenCalled();
        expect(summary).toMatchObject({
            lessonsSeen: 1,
            marketLabeledSeen: 0,
            unlabeledSkipped: 1,
            proposalsMade: 1,
            lessonsProcessed: 1
        });
        expect((point.payload as Record<string, any>).feedbackProcessed).toBe(true);
    });

    it('calibrates with market labels and keeps one app from touching another app weights', async () => {
        const cortex = makeCortex('test-market-label-scope', 'duelodds');
        await cortex.upsertGradedLesson('a-1', {
            appId: 'app-a',
            outcome: 'win',
            closingLineValue: 2,
            qualityRating: 1,
            gradedAt: '2026-12-14T00:00:00.000Z'
        });
        await cortex.upsertGradedLesson('a-2', {
            appId: 'app-a',
            outcome: 'win',
            closingLineValue: -2,
            qualityRating: 1,
            gradedAt: '2026-12-14T01:00:00.000Z'
        });
        await cortex.upsertGradedLesson('a-3', {
            appId: 'app-a',
            outcome: 'loss',
            closingLineValue: 2,
            qualityRating: 0,
            gradedAt: '2026-12-14T02:00:00.000Z'
        });
        await cortex.upsertGradedLesson('b-1', {
            appId: 'app-b',
            outcome: 'win',
            closingLineValue: -2,
            qualityRating: 1,
            gradedAt: '2026-12-14T03:00:00.000Z'
        });

        const optimizerA = globalFeedbackEngine.getPolicyOptimizer('app-a');
        const optimizerB = globalFeedbackEngine.getPolicyOptimizer('app-b');
        const calibrateA = vi.spyOn(optimizerA, 'calibrateRewardWeights');
        const calibrateB = vi.spyOn(optimizerB, 'calibrateRewardWeights');
        const policyBBefore = optimizerB.getBestPolicy();
        const weightsBBefore = optimizerB.getWeights();

        const summary = await runLessonPass({
            cortex,
            appId: 'app-a',
            workflowId: 'wf-market-scope'
        });

        expect(summary).toMatchObject({
            lessonsSeen: 3,
            marketLabeledSeen: 3,
            unlabeledSkipped: 0,
            proposalsMade: 3,
            lessonsProcessed: 3
        });
        expect(calibrateA).toHaveBeenCalledTimes(1);
        expect(calibrateB).not.toHaveBeenCalled();
        expect(optimizerA.getShadowProposals()).toHaveLength(3);
        expect(optimizerB.getShadowProposals()).toHaveLength(0);
        expect(optimizerB.getBestPolicy()).toEqual(policyBBefore);
        expect(optimizerB.getWeights()).toEqual(weightsBBefore);

        const observations = calibrateA.mock.calls[0]?.[0] as any[];
        const byWorkflow = new Map(observations.map((obs) => [obs.metrics.workflowId, obs]));
        expect(byWorkflow.get('a-1')?.outcome).toBe(1.0);
        expect(byWorkflow.get('a-1')?.marketLabel).toBe('win_good_price');
        expect(byWorkflow.get('a-1')?.rawOutcome).toBe('win');
        expect(byWorkflow.get('a-2')?.outcome).toBe(0.7);
        expect(byWorkflow.get('a-2')?.marketLabel).toBe('win_bad_price');
        expect(byWorkflow.get('a-3')?.outcome).toBe(0.3);
        expect(byWorkflow.get('a-3')?.marketLabel).toBe('loss_good_price');
        expect(byWorkflow.has('b-1')).toBe(false);
    });

    it('stores a pass lesson with its pass reason and leaves bet counts and CLV figures unchanged', async () => {
        const appA = 'pass-app-a';
        const appB = 'pass-app-b';
        const cortex = makeCortex('test-market-label-pass', appA);
        analystLedger.recordOutcome(appA, 'Quant Proposer', 'win');
        globalSpecialistProfiler.recordAccuracy('Quant Proposer', 'win', appA);
        recordProbabilityObservation({
            workflowId: 'wf-existing-bet',
            appId: appA,
            predictedProbability: 0.6,
            outcome: 1,
            gradedAt: '2026-12-13T00:00:00.000Z'
        });

        const ledgerBefore = JSON.stringify(analystLedger.getMetrics(appA));
        const profileBefore = JSON.stringify(globalSpecialistProfiler.getProfile('Quant Proposer', appA));
        const calibrationBefore = observationsForApp(appA).map((row) => row.workflowId);
        const diagBefore = await cortex.getDiagnostics(appA);

        const learned: any[] = [];
        const ctx = new SwarmContext();
        (ctx as any).id = 'wf-pass-market-label';
        await runLearningPipeline({
            task: 'Evaluate board',
            data: 'board',
            finalAnalysis: {
                ui_title: 'Pregame Analysis: Strategic Pass',
                summary: 'No edge on this slate.',
                picks: [],
                wageringPass: true,
                pass: true,
                passResult: {
                    allSpecialistsPassed: true,
                    managerOverrideBlocked: false,
                    passReason: 'all_specialists_passed',
                    specialistSeats: 2,
                    specialistPasses: 2,
                    specialistProposals: 0
                }
            },
            context: ctx,
            params: {
                task: 'Evaluate board',
                userPrompt: 'Evaluate board',
                bypassCache: true,
                onMemoryLearned: (m: any) => learned.push(m)
            } as any,
            settings: {
                appId: appA,
                feedbackSettings: { enabled: false }
            } as any,
            workflowStartTime: Date.now() - 100,
            complexity: 'complex',
            workflowLifecycleResult: {
                success: true,
                computedRating: 0.95,
                criticFeedback: 'Clean strategic pass.'
            },
            analysts: [],
            managerAgent: { id: 'mgr', role: 'Manager', provider: 'gemini', modelName: 'g1' } as any,
            memoryCortex: cortex,
            targetAppId: appA,
            cacheKey: 'k-pass-market',
            cacheQuery: 'q-pass-market',
            agentConfigVersion: 'v1',
            tieredCacheEnabled: false,
            profilingEnabled: false,
            coordinationEnabled: false,
            workflowTotalTokens: 100,
            workflowPromptTokensSaved: 0,
            workflowOriginalPromptTokens: 100,
            workflowCompressedPromptTokens: 100,
            workflowDeduplicatedCount: 0
        });

        expect(learned).toHaveLength(1);
        const stored = cortex.fallbackStore.find((pt) => pt.payload.recordKind === 'pass_lesson');
        expect(stored).toBeDefined();
        const payload = stored!.payload as Record<string, any>;
        expect(payload.appId).toBe(appA);
        expect(payload.passReason).toBe('all_specialists_passed');
        expect(payload.passText).toBe('No edge on this slate.');
        expect(payload.outcome).toBe('pass');
        expect(payload.isWageringPass).toBe(true);
        expect(String(payload.content)).toContain('PASS');
        expect(String(payload.content)).toContain('No edge on this slate.');
        expect(isZeroBetPassRecord(payload)).toBe(true);
        expect(isStoredPassLesson(payload)).toBe(true);
        expect(isSafeRetrievedBaseline(payload)).toBe(true);

        expect(JSON.stringify(analystLedger.getMetrics(appA))).toBe(ledgerBefore);
        expect(JSON.stringify(globalSpecialistProfiler.getProfile('Quant Proposer', appA))).toBe(profileBefore);
        expect(observationsForApp(appA).map((row) => row.workflowId)).toEqual(calibrationBefore);
        const diagAfter = await cortex.getDiagnostics(appA);
        expect(diagAfter.gradedCount).toBe(diagBefore.gradedCount);
        expect(diagAfter.gradedWins).toBe(diagBefore.gradedWins);
        expect(diagAfter.gradedLosses).toBe(diagBefore.gradedLosses);
        expect(diagAfter.gradedPushes).toBe(diagBefore.gradedPushes);
        expect(diagAfter.headlineAccuracy).toBe(diagBefore.headlineAccuracy);

        // Another app's capability profile and ledger are untouched by app A's pass lesson.
        expect(globalSpecialistProfiler.getProfile('Quant Proposer', appB)).toBeUndefined();
        expect(globalSpecialistProfiler.getCapabilityScore('Quant Proposer', undefined, { appId: appB })).toBe(0.85);
        expect(analystLedger.getRecord(appB, 'Quant Proposer')).toBeUndefined();
        expect(await cortex.listUnprocessedGradedLessons({ appId: appA })).toEqual([]);
    });

    it('gradeMemoryByWorkflowId keeps the raw outcome and adds a market label from pick-time price data', async () => {
        const cortex = makeCortex('test-market-label-grade', 'grade-app');
        await cortex.store('Prompt: Chiefs -3\nResult: Chiefs -3 win', {
            workflowId: 'wf-market-grade-1',
            originApp: 'grade-app',
            appId: 'grade-app',
            memoryType: 'judgment',
            bookOdds: -110,
            fairProb: 0.6
        });
        await cortex.gradeMemoryByWorkflowId({
            workflowId: 'wf-market-grade-1',
            originApp: 'grade-app',
            outcome: 'win',
            closingLineValue: -1.2
        });
        const graded = cortex.fallbackStore.find((pt) => pt.payload.workflowId === 'wf-market-grade-1')!;
        expect((graded.payload as any).outcome).toBe('win');
        expect((graded.payload as any).rawOutcome).toBe('win');
        expect((graded.payload as any).marketLabel).toBe('win_bad_price');

        await cortex.store('Prompt: Hawks +5\nResult: Hawks +5 loss', {
            workflowId: 'wf-market-grade-2',
            originApp: 'grade-app',
            appId: 'grade-app',
            memoryType: 'judgment'
        });
        const noPriceRes = await cortex.gradeMemoryByWorkflowId({
            workflowId: 'wf-market-grade-2',
            originApp: 'grade-app',
            outcome: 'loss'
        });
        const noPrice = cortex.fallbackStore.find((pt) => pt.payload.workflowId === 'wf-market-grade-2')!;
        expect((noPrice.payload as any).outcome).toBe('loss');
        expect((noPrice.payload as any).marketLabel).toBeNull();
        expect(noPriceRes.marketLabel).toBeNull();
    });
});
