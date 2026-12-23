import type { ClusterDigest, SpecialistPassResult } from '../communication.ts';
import {
    globalPayloadCache,
    globalSemanticCache,
    isSemanticCacheEnabled,
} from '../cache.ts';
import { globalTieredCache } from '../tieredCache.ts';
import { stableDataHash } from './semanticBaselineCache.ts';

/**
 * Builds the structured pass result from the digest counts. The client uses
 * this instead of matching pass prose.
 */
export function buildSpecialistPassResult(
    finalAnalysis: any,
    digests?: Record<string, ClusterDigest> | null
): SpecialistPassResult {
    const digestValues = digests ? Object.values(digests) : [];
    const specialistSeats = digestValues.reduce(
        (sum, digest) => sum + Number(digest?.specialistSeats || 0),
        0
    );
    const specialistPasses = digestValues.reduce(
        (sum, digest) => sum + Number(digest?.specialistPasses || 0),
        0
    );
    const specialistProposals = digestValues.reduce(
        (sum, digest) => sum + Number(digest?.specialistProposals || 0),
        0
    );
    const allSpecialistsPassed =
        specialistSeats > 0 &&
        specialistProposals === 0 &&
        specialistPasses === specialistSeats;
    const finalPicks = Array.isArray(finalAnalysis?.picks) ? finalAnalysis.picks.length : 0;
    const managerOverrideBlocked = allSpecialistsPassed && finalPicks > 0;
    const passReason: SpecialistPassResult['passReason'] = allSpecialistsPassed
        ? 'all_specialists_passed'
        : finalAnalysis?.wageringPass === true
            ? 'wagering_pass'
            : finalPicks > 0
                ? 'picks'
                : 'unknown';
    return {
        allSpecialistsPassed,
        managerOverrideBlocked,
        passReason,
        specialistSeats,
        specialistPasses,
        specialistProposals
    };
}

/**
 * Attaches only the structured pass result. Use this after final sanitization
 * so raw digest prose cannot re-enter the final analysis.
 */
export function attachStructuredPassResult(
    finalAnalysis: any,
    digests?: Record<string, ClusterDigest> | null
): any {
    if (!finalAnalysis || typeof finalAnalysis !== 'object' || Array.isArray(finalAnalysis)) {
        return finalAnalysis;
    }
    if (!digests || Object.keys(digests).length === 0) return finalAnalysis;
    const passResult = buildSpecialistPassResult(finalAnalysis, digests);
    const isBettingAnalysis =
        Array.isArray(finalAnalysis.picks) ||
        typeof finalAnalysis.wageringPass === 'boolean' ||
        typeof finalAnalysis.criticApproved === 'boolean';
    // Older cache entries have prose-only digests. Keep them on the client prose
    // fallback instead of writing an authoritative false pass result.
    if (isBettingAnalysis && passResult.specialistSeats > 0) {
        finalAnalysis.passResult = passResult;
    } else {
        delete finalAnalysis.passResult;
    }
    return finalAnalysis;
}

/**
 * Attaches the cluster digests and structured pass result to the analysis
 * object before it is cached. Mutates in place so the payload cache keeps the
 * same reference as the live result.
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
    return attachStructuredPassResult(finalAnalysis, digests);
}

export interface CacheCompletedAnalysisParams {
    /** TEN-05: every semantic cache entry is owned by one app. */
    appId?: string;
    /** Profile cache switch. Payload and tiered writes still happen. */
    semanticEnabled?: boolean;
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
 * Fail-closed outcomes with no critic answer must never be cached or reused:
 * a later cache hit would instantly replay an outage instead of retrying the critic.
 */
export function isFailedFinalAnalysis(analysis: any): boolean {
    if (!analysis || typeof analysis !== 'object' || Array.isArray(analysis)) return false;
    const outcome = String(analysis.finalOutcome || '').trim().toLowerCase();
    if (outcome === 'critic_unavailable' || outcome === 'analyst_unavailable') return true;
    if (analysis.criticUnavailable === true || analysis.analystUnavailable === true) return true;
    if (analysis.verdictBuiltWithoutCritic === true) return true;
    if (String(analysis.criticStatus || '').trim().toLowerCase() === 'unavailable') return true;
    const title = String(analysis.ui_title || '').toLowerCase();
    return /risk critic unavailable|critic unavailable|analyst failure/.test(title);
}

/**
 * Writes a completed analysis to the payload, semantic and tiered caches with
 * the specialist digests attached, so every cache hit can run the client gate.
 */
export function cacheCompletedAnalysis(params: CacheCompletedAnalysisParams): any {
    const analysis = attachInterimDigests(params.finalAnalysis, params.digests);
    if (!analysis) return analysis;
    if (isFailedFinalAnalysis(analysis)) return analysis;

    // The payload fingerprint already carries appId (see buildSwarmCacheKey).
    globalPayloadCache.set(params.cacheKey, analysis);
    const appId = String(params.appId || '').trim();
    if (isSemanticCacheEnabled() && params.semanticEnabled !== false) {
        if (!appId) {
            console.warn('[Cache] semantic write skipped: appId is required.');
        } else {
            globalSemanticCache.set(params.task, analysis, {
                appId,
                dataHash: stableDataHash(params.data),
                data: params.data,
                configVersion: params.agentConfigVersion,
            });
        }
    }
    if (params.tieredCacheEnabled) {
        // TEN-13: the tiered entry is owned by the same app as the payload key.
        globalTieredCache.set(params.cacheQuery, analysis, params.cacheQuery, { appId });
    }
    return analysis;
}
