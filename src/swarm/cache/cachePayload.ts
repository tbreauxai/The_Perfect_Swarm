import type { ClusterDigest } from '../communication.ts';
import {
    globalPayloadCache,
    globalSemanticCache,
    isSemanticCacheEnabled,
} from '../cache.ts';
import { globalTieredCache } from '../tieredCache.ts';

/**
 * Attaches the cluster digests to the analysis object before it is cached.
 * Mutates in place so the payload cache keeps the same reference as the live
 * result.
 */
export function attachInterimDigests(
    finalAnalysis: any,
    digests?: Record<string, ClusterDigest> | null
): any {
    if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) {
        return finalAnalysis;
    }
    if (!digests || Object.keys(digests).length === 0) return finalAnalysis;
    finalAnalysis.interimDigests = digests;
    return finalAnalysis;
}

export interface CacheCompletedAnalysisParams {
    finalAnalysis: any;
    digests?: Record<string, ClusterDigest> | null;
    cacheKey: string;
    task: string;
    data?: string;
    agentConfigVersion: string;
    cacheQuery: string;
    tieredCacheEnabled: boolean;
}

/**
 * Writes a completed analysis to the payload, semantic and tiered caches with
 * the specialist digests attached, so every cache hit can run the client gate.
 */
export function cacheCompletedAnalysis(params: CacheCompletedAnalysisParams): any {
    const analysis = attachInterimDigests(params.finalAnalysis, params.digests);
    if (!analysis) return analysis;

    globalPayloadCache.set(params.cacheKey, analysis);
    if (isSemanticCacheEnabled()) {
        globalSemanticCache.set(params.task, analysis, {
            data: params.data,
            configVersion: params.agentConfigVersion,
        });
    }
    if (params.tieredCacheEnabled) {
        globalTieredCache.set(params.cacheQuery, analysis, params.cacheQuery);
    }
    return analysis;
}
