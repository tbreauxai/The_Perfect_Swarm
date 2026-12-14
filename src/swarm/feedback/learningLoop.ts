import { globalFeedbackEngine } from '../feedback.ts';
import { globalTieredCache } from '../tieredCache.ts';
import type { SwarmEngineSettings } from '../types.ts';
import { DEFAULT_TUNABLE_PARAMETERS, type TunableParameters } from './types.ts';
import type { PolicyOptimizer } from './policyOptimizer.ts';

/** Shadow is the default: proposals are measured, not applied to live runs. */
export const LEARNING_PROMOTION_ENV = 'SWARM_LEARNING_PROMOTION';

export interface LearningRunPolicy {
    appId: string;
    workflowId: string;
    parametersUsed: TunableParameters;
    proposedParameters: TunableParameters;
    promotionEnabled: boolean;
    shadow: boolean;
}

const pendingRuns = new Map<string, LearningRunPolicy>();

export function isLearningPromotionEnabled(
    env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): boolean {
    return String(env[LEARNING_PROMOTION_ENV] || '').trim().toLowerCase() === 'live';
}

/**
 * Decide the parameter set before the run. In live mode the proposal is used;
 * in shadow mode the current live policy is used and the proposal is recorded.
 */
export function beginLearningRun(
    appId: string,
    workflowId: string,
    options?: { env?: Record<string, string | undefined>; promote?: boolean }
): LearningRunPolicy {
    const optimizer = globalFeedbackEngine.getPolicyOptimizer(appId);
    const proposedParameters = optimizer.proposeNextParameters();
    const promotionEnabled = options?.promote ?? isLearningPromotionEnabled(options?.env);
    const parametersUsed = promotionEnabled ? proposedParameters : optimizer.getCurrentPolicy();

    if (promotionEnabled) {
        optimizer.setRunPolicy(parametersUsed);
    } else {
        optimizer.recordShadowProposal(workflowId, proposedParameters);
    }

    const run: LearningRunPolicy = {
        appId,
        workflowId,
        parametersUsed: { ...parametersUsed },
        proposedParameters: { ...proposedParameters },
        promotionEnabled,
        shadow: !promotionEnabled
    };
    if (workflowId) pendingRuns.set(workflowId, run);
    return run;
}

export function getPendingLearningRun(workflowId: string | undefined | null): LearningRunPolicy | undefined {
    if (!workflowId) return undefined;
    return pendingRuns.get(workflowId);
}

/** Apply the exact set chosen for the run to every consumer. */
export function applyTunableParameters(settings: SwarmEngineSettings, params: TunableParameters): void {
    settings.cacheSettings = {
        ...(settings.cacheSettings || {}),
        semanticThreshold: params.cacheSemanticThreshold
    };

    settings.tieredCacheSettings = {
        ...(settings.tieredCacheSettings || {}),
        l1MaxEntries: params.cacheL1MaxEntries
    };
    globalTieredCache.setL1MaxEntries(params.cacheL1MaxEntries);

    settings.compressionSettings = {
        ...(settings.compressionSettings || {}),
        targetReductionRatio: params.compressionTargetReductionRatio,
        similarityThreshold: params.compressionSimilarityThreshold
    };
    settings.optimizationSettings = {
        ...(settings.optimizationSettings || {}),
        compressionTargetReductionRatio: params.compressionTargetReductionRatio
    };

    settings.schedulingSettings = {
        ...(settings.schedulingSettings || {}),
        maxConcurrency: params.schedulerMaxConcurrency,
        agingThresholdMs: params.schedulerStarvationAgeMs
    };
    settings.maxSpeculativeConcurrency = params.schedulerMaxConcurrency;
    settings.clusterSettings = {
        ...(settings.clusterSettings || {}),
        schedulerMaxConcurrency: params.schedulerMaxConcurrency
    };

    settings.speculativeBatchThreshold = params.speculativeBatchThreshold;
}

export function resetLearningRunsForTests(): void {
    pendingRuns.clear();
}

export function buildLearningParameters(overrides?: Partial<TunableParameters>): TunableParameters {
    return { ...DEFAULT_TUNABLE_PARAMETERS, ...(overrides || {}) };
}

export function optimizerOf(appId: string): PolicyOptimizer {
    return globalFeedbackEngine.getPolicyOptimizer(appId);
}
