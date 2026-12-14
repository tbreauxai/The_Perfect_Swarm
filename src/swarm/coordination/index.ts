export * from './types.ts';
export * from './learningRateManager.ts';
export * from './messageChannel.ts';
export * from './taskDecomposer.ts';
export * from './hypothesisLayer.ts';
export * from './shapedReward.ts';

import { AgentAdaptiveLearningRateManager } from './learningRateManager.ts';
import { HighBandwidthMessageChannel } from './messageChannel.ts';
import { HierarchicalTaskDecomposer } from './taskDecomposer.ts';
import { HypothesisValidationLayer } from './hypothesisLayer.ts';
import { ShapedRewardPolicy } from './shapedReward.ts';

export const globalLearningRateManager = AgentAdaptiveLearningRateManager.getInstance();
export const globalMessageChannel = new HighBandwidthMessageChannel();
export const globalTaskDecomposer = new HierarchicalTaskDecomposer();
export const globalHypothesisLayer = new HypothesisValidationLayer();
export const globalShapedRewardPolicy = new ShapedRewardPolicy();

/**
 * Hypotheses are scoped by app and workflow. Two apps, or two runs in one
 * process, never validate each other's claims. The default scope keeps
 * `globalHypothesisLayer` for callers that have no tenant yet.
 */
const DEFAULT_HYPOTHESIS_SCOPE = 'perfect-swarm::shared';
const MAX_HYPOTHESIS_SCOPES = 200;
const appHypothesisLayers = new Map<string, HypothesisValidationLayer>([
    [DEFAULT_HYPOTHESIS_SCOPE, globalHypothesisLayer]
]);

export function getHypothesisLayer(
    appId?: string | null,
    workflowId?: string | null
): HypothesisValidationLayer {
    const app = String(appId || '').trim() || 'perfect-swarm';
    const workflow = String(workflowId || '').trim() || 'shared';
    const key = `${app}::${workflow}`;
    const existing = appHypothesisLayers.get(key);
    if (existing) return existing;
    if (appHypothesisLayers.size >= MAX_HYPOTHESIS_SCOPES) {
        for (const stale of appHypothesisLayers.keys()) {
            if (stale !== DEFAULT_HYPOTHESIS_SCOPE) {
                appHypothesisLayers.delete(stale);
                break;
            }
        }
    }
    const created = new HypothesisValidationLayer();
    appHypothesisLayers.set(key, created);
    return created;
}

export function resetHypothesisLayersForTests(): void {
    appHypothesisLayers.clear();
    globalHypothesisLayer.clear();
    appHypothesisLayers.set(DEFAULT_HYPOTHESIS_SCOPE, globalHypothesisLayer);
}
