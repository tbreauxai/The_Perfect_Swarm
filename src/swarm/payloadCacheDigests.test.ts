import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globalPayloadCache, globalSemanticCache } from './cache.ts';
import { globalTieredCache } from './tieredCache.ts';
import { cacheCompletedAnalysis } from './cache/cachePayload.ts';
import { resolveEarlyCacheHit } from './engine/cachingPipeline.ts';
import { runLearningPipeline } from './engine/learningPipeline.ts';
import { SwarmContext } from './context.ts';

const digests = {
    Quant: {
        cluster: 'Quant',
        summary: 'Complete pass with zero legs.',
        keyFindings: ['Zero playable legs'],
    },
    Market: {
        cluster: 'Market',
        summary: 'Complete pass with zero picks.',
        keyFindings: ['No market edge'],
    },
} as any;

const cacheParams = {
    finalAnalysis: { analysis: 'Pass on this slate.', wageringPass: true, picks: [] },
    digests,
    cacheKey: 'cache-key-specialist-digests',
    task: 'All specialist proposers must pass on this slate.',
    data: 'board',
    agentConfigVersion: 'v1',
    cacheQuery: 'cache-query',
    tieredCacheEnabled: true,
};

const cacheHitParams = {
    task: cacheParams.task,
    data: cacheParams.data,
    cacheKey: cacheParams.cacheKey,
    cacheQuery: cacheParams.cacheQuery,
    agentConfigVersion: cacheParams.agentConfigVersion,
    tieredCacheEnabled: false,
    forceFullSwarm: false,
    bypassCache: false,
    workflowStartTime: Date.now(),
    targetAppId: 'duelodds',
    context: new SwarmContext(),
    params: {
        task: cacheParams.task,
        data: cacheParams.data,
    } as any,
};

describe('payload cache specialist digests', () => {
    beforeEach(() => {
        globalPayloadCache.clear();
        globalSemanticCache.clear();
        globalTieredCache.clear();
        process.env.SEMANTIC_CACHE_ENABLED = 'true';
    });

    afterEach(() => {
        delete process.env.SEMANTIC_CACHE_ENABLED;
        globalPayloadCache.clear();
        globalSemanticCache.clear();
        globalTieredCache.clear();
    });

    it('writes interimDigests to payload, semantic and tiered caches', () => {
        const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };
        const cached = cacheCompletedAnalysis({ ...cacheParams, finalAnalysis: analysis });

        expect(cached).toBe(analysis);
        expect((globalPayloadCache.get(cacheParams.cacheKey) as any)?.interimDigests).toEqual(digests);

        const semantic = globalSemanticCache.findMatch(cacheParams.task, {
            data: cacheParams.data,
            threshold: 0.8,
        });
        expect(semantic.hit).toBe(true);
        expect((semantic.entry?.payload as any)?.interimDigests).toEqual(digests);

        const tiered = globalTieredCache.lookup(cacheParams.cacheQuery);
        expect(tiered.found).toBe(true);
        expect((tiered.value as any)?.interimDigests).toEqual(digests);
    });

    it('runLearningPipeline writes interimDigests to all caches', async () => {
        const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };

        await runLearningPipeline({
            task: cacheParams.task,
            data: cacheParams.data,
            finalAnalysis: analysis,
            context: new SwarmContext(),
            params: {} as any,
            settings: undefined,
            workflowStartTime: Date.now(),
            complexity: 'instant',
            workflowLifecycleResult: { success: true },
            analysts: [],
            managerAgent: { role: 'manager' } as any,
            targetAppId: 'duelodds',
            cacheKey: cacheParams.cacheKey,
            cacheQuery: cacheParams.cacheQuery,
            agentConfigVersion: cacheParams.agentConfigVersion,
            tieredCacheEnabled: true,
            profilingEnabled: false,
            coordinationEnabled: false,
            workflowTotalTokens: 0,
            workflowPromptTokensSaved: 0,
            workflowOriginalPromptTokens: 0,
            workflowCompressedPromptTokens: 0,
            workflowDeduplicatedCount: 0,
            latestClusterDigests: digests,
        });

        expect((globalPayloadCache.get(cacheParams.cacheKey) as any)?.interimDigests).toEqual(digests);

        const semantic = globalSemanticCache.findMatch(cacheParams.task, {
            data: cacheParams.data,
            threshold: 0.8,
        });
        expect(semantic.hit).toBe(true);
        expect((semantic.entry?.payload as any)?.interimDigests).toEqual(digests);

        const tiered = globalTieredCache.lookup(cacheParams.cacheQuery);
        expect(tiered.found).toBe(true);
        expect((tiered.value as any)?.interimDigests).toEqual(digests);
    });

    it('writes a structured passResult with the digests', () => {
        const structuredDigests = {
            'general-pod': {
                clusterId: 'general-pod',
                specialistCount: 3,
                specialistRoles: ['Quant Proposer', 'Market Proposer', 'Risk Critic'],
                keyFindings: [],
                anomalies: [],
                summary: 'Pass',
                originalTokensEstimate: 0,
                compressedTokensEstimate: 0,
                tokenReductionRatio: 0,
                specialistSeats: 3,
                specialistPasses: 3,
                specialistProposals: 0,
                allSpecialistsPassed: true
            }
        } as any;
        const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };

        const cached = cacheCompletedAnalysis({
            ...cacheParams,
            finalAnalysis: analysis,
            digests: structuredDigests
        });

        expect(cached.passResult).toEqual({
            allSpecialistsPassed: true,
            managerOverrideBlocked: false,
            passReason: 'all_specialists_passed',
            specialistSeats: 3,
            specialistPasses: 3,
            specialistProposals: 0
        });
    });

    it('does not write a passResult for prose-only legacy digests', () => {
        const cached = cacheCompletedAnalysis({
            ...cacheParams,
            finalAnalysis: { analysis: 'Pass on this slate.', wageringPass: true, picks: [] }
        });

        expect(cached.passResult).toBeUndefined();
    });

    it('does not call a clean pass a manager override', () => {
        const structuredDigests = {
            'general-pod': {
                clusterId: 'general-pod',
                specialistCount: 2,
                specialistRoles: ['Quant Proposer', 'Market Proposer'],
                keyFindings: [],
                anomalies: [],
                summary: 'Pass',
                originalTokensEstimate: 0,
                compressedTokensEstimate: 0,
                tokenReductionRatio: 0,
                specialistSeats: 2,
                specialistPasses: 2,
                specialistProposals: 0,
                allSpecialistsPassed: true
            }
        } as any;
        const analysis = { analysis: 'Pass on this slate.', wageringPass: false, picks: [] };

        const cached = cacheCompletedAnalysis({
            ...cacheParams,
            finalAnalysis: analysis,
            digests: structuredDigests
        });

        expect(cached.passResult.managerOverrideBlocked).toBe(false);
        expect(cached.passResult.passReason).toBe('all_specialists_passed');
    });

    it('keeps interimDigests in the cache for a pick-bearing analysis', () => {
        const analysis = {
            analysis: 'Manager override.',
            wageringPass: false,
            picks: [{ row: 'R1' }]
        };

        const cached = cacheCompletedAnalysis({
            ...cacheParams,
            finalAnalysis: analysis
        });

        expect(cached).toBe(analysis);
        expect((globalPayloadCache.get(cacheParams.cacheKey) as any)?.interimDigests).toEqual(digests);
    });

    it('marks a manager override when specialists pass but picks remain', () => {
        const structuredDigests = {
            'general-pod': {
                clusterId: 'general-pod',
                specialistCount: 3,
                specialistRoles: ['Quant Proposer', 'Market Proposer', 'Risk Critic'],
                keyFindings: [],
                anomalies: [],
                summary: 'Pass',
                originalTokensEstimate: 0,
                compressedTokensEstimate: 0,
                tokenReductionRatio: 0,
                specialistSeats: 3,
                specialistPasses: 3,
                specialistProposals: 0,
                allSpecialistsPassed: true
            }
        } as any;
        const analysis = {
            analysis: 'Manager override.',
            wageringPass: false,
            picks: [{ row: 'R1' }]
        };

        const cached = cacheCompletedAnalysis({
            ...cacheParams,
            finalAnalysis: analysis,
            digests: structuredDigests
        });

        expect(cached.passResult.managerOverrideBlocked).toBe(true);
        expect(cached.passResult.passReason).toBe('all_specialists_passed');
    });

    it('returns interimDigests on a payload cache hit', async () => {
        cacheCompletedAnalysis(cacheParams);

        const result = await resolveEarlyCacheHit(cacheHitParams);

        expect(result?.finalAnalysis?.interimDigests).toEqual(digests);
        expect(result?.finalAnalysis?.wageringPass).toBe(true);
    });

    it('returns interimDigests on a semantic cache hit', async () => {
        cacheCompletedAnalysis(cacheParams);
        globalPayloadCache.clear();

        const result = await resolveEarlyCacheHit(cacheHitParams);

        expect(result?.finalAnalysis?.interimDigests).toEqual(digests);
    });

    it('returns interimDigests on a tiered cache hit', async () => {
        cacheCompletedAnalysis(cacheParams);
        globalPayloadCache.clear();
        globalSemanticCache.clear();

        const result = await resolveEarlyCacheHit({
            ...cacheHitParams,
            tieredCacheEnabled: true,
        });

        expect(result?.finalAnalysis?.interimDigests).toEqual(digests);
    });
});
