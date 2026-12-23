import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { globalPayloadCache, globalSemanticCache, buildSwarmCacheKey } from './cache.ts';
import { globalTieredCache } from './tieredCache.ts';
import { cacheCompletedAnalysis } from './cache/cachePayload.ts';
import { resolveEarlyCacheHit } from './engine/cachingPipeline.ts';
import { runLearningPipeline } from './engine/learningPipeline.ts';
import { SwarmContext } from './context.ts';
import { stableDataHash } from './cache/semanticBaselineCache.ts';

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
    appId: 'duelodds',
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
            appId: cacheParams.appId,
            dataHash: stableDataHash(cacheParams.data),
            data: cacheParams.data,
            threshold: 0.8,
        });
        expect(semantic.hit).toBe(true);
        expect((semantic.entry?.payload as any)?.interimDigests).toEqual(digests);

        const tiered = globalTieredCache.lookup(cacheParams.cacheQuery, { appId: cacheParams.appId });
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
            appId: cacheParams.appId,
            dataHash: stableDataHash(cacheParams.data),
            data: cacheParams.data,
            threshold: 0.8,
        });
        expect(semantic.hit).toBe(true);
        expect((semantic.entry?.payload as any)?.interimDigests).toEqual(digests);

        const tiered = globalTieredCache.lookup(cacheParams.cacheQuery, { appId: cacheParams.appId });
        expect(tiered.found).toBe(true);
        expect((tiered.value as any)?.interimDigests).toEqual(digests);
    });

    it('runLearningPipeline skips payload, semantic, tiered and snapshot writes when bypassCache is true', async () => {
        const cacheKey = 'bypass-cache-key';
        const cacheQuery = 'bypass-cache-query';
        const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };
        const l3Before = globalTieredCache.getMetrics().l3Entries;

        await runLearningPipeline({
            task: cacheParams.task,
            data: cacheParams.data,
            finalAnalysis: analysis,
            context: new SwarmContext(),
            params: { bypassCache: true } as any,
            settings: undefined,
            workflowStartTime: Date.now(),
            complexity: 'instant',
            workflowLifecycleResult: { success: true },
            analysts: [],
            managerAgent: { role: 'manager' } as any,
            targetAppId: 'duelodds',
            cacheKey,
            cacheQuery,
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

        expect(globalPayloadCache.get(cacheKey)).toBeNull();
        const semantic = globalSemanticCache.findMatch(cacheParams.task, {
            appId: cacheParams.appId,
            dataHash: stableDataHash(cacheParams.data),
            data: cacheParams.data,
            threshold: 0.8,
        });
        expect(semantic.hit).toBe(false);
        expect(globalTieredCache.lookup(cacheQuery, { appId: cacheParams.appId }).found).toBe(false);
        expect(globalTieredCache.getMetrics().l3Entries).toBe(l3Before);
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

    it('never caches a critic_unavailable verdict in payload, semantic or tiered cache', () => {
        const failed = {
            analysis: 'NO PLAY: Risk Critic unavailable.',
            ui_title: 'NO PLAY — Risk Critic Unavailable',
            picks: [],
            wageringPass: true,
            criticApproved: false,
            criticStatus: 'unavailable',
            criticUnavailable: true,
            finalOutcome: 'critic_unavailable',
            verdictBuiltWithoutCritic: true,
            reasons: ['openrouter/nvidia/nemotron-3.5-lightning:free: daily_cap_reached'],
        };
        cacheCompletedAnalysis({ ...cacheParams, finalAnalysis: { ...failed } });

        expect(globalPayloadCache.get(cacheParams.cacheKey)).toBeNull();
        expect(
            globalSemanticCache.findMatch(cacheParams.task, {
                appId: cacheParams.appId,
                dataHash: stableDataHash(cacheParams.data),
                data: cacheParams.data,
                threshold: 0.8,
            }).hit
        ).toBe(false);
        expect(globalTieredCache.lookup(cacheParams.cacheQuery, { appId: cacheParams.appId }).found).toBe(false);
    });

    it('rejects an already-cached critic_unavailable verdict on payload, semantic and tiered hits', async () => {
        const failed = {
            analysis: 'NO PLAY: Risk Critic unavailable.',
            uiTitle: 'NO PLAY — Risk Critic Unavailable',
            ui_title: 'NO PLAY — Risk Critic Unavailable',
            picks: [],
            wageringPass: true,
            criticApproved: false,
            criticStatus: 'unavailable',
            criticUnavailable: true,
            finalOutcome: 'critic_unavailable',
            verdictBuiltWithoutCritic: true,
            reasons: ['openrouter/nvidia/nemotron-3.5-lightning:free: daily_cap_reached'],
        };

        globalPayloadCache.set(cacheParams.cacheKey, failed);
        const payloadHit = await resolveEarlyCacheHit({ ...cacheHitParams, context: new SwarmContext() });
        expect(payloadHit).toBeNull();

        globalPayloadCache.clear();
        globalTieredCache.set(cacheParams.cacheQuery, failed, cacheParams.cacheQuery, { appId: cacheParams.appId });
        const tieredHit = await resolveEarlyCacheHit({
            ...cacheHitParams,
            tieredCacheEnabled: true,
            context: new SwarmContext(),
        });
        expect(tieredHit).toBeNull();

        globalTieredCache.clear();
        globalSemanticCache.set(cacheParams.task, failed, {
            appId: cacheParams.appId,
            dataHash: stableDataHash(cacheParams.data),
            data: cacheParams.data,
            configVersion: cacheParams.agentConfigVersion,
        });
        const semanticHit = await resolveEarlyCacheHit({ ...cacheHitParams, context: new SwarmContext() });
        expect(semanticHit).toBeNull();
    });

    it('keeps tiered and payload entries private to the app that wrote them', async () => {
        const task = 'Same question from two apps';
        const data = 'same board';
        const cacheQuery = `${task}\n${data}`;
        const dueloddsKey = buildSwarmCacheKey({ task, data, appId: 'duelodds', deepAnalysis: false });
        const ainvestorKey = buildSwarmCacheKey({ task, data, appId: 'ainvestor', deepAnalysis: false });
        expect(ainvestorKey.cacheKey).not.toBe(dueloddsKey.cacheKey);

        const analysis = { analysis: 'DuelOdds answer', wageringPass: true, picks: [] };
        cacheCompletedAnalysis({
            ...cacheParams,
            appId: 'duelodds',
            finalAnalysis: analysis,
            cacheKey: dueloddsKey.cacheKey,
            task,
            data,
            agentConfigVersion: dueloddsKey.agentConfigVersion,
            cacheQuery,
            tieredCacheEnabled: true,
        });

        expect(globalTieredCache.lookup(cacheQuery, { appId: 'duelodds' }).found).toBe(true);
        expect(globalTieredCache.lookup(cacheQuery, { appId: 'ainvestor' }).found).toBe(false);

        // L2 proximity search must not cross apps either.
        (globalTieredCache as any).l1Map.clear();
        expect(
            globalTieredCache.lookup(`${task} wording changed`, { appId: 'duelodds', similarityThreshold: 0.5 }).found
        ).toBe(true);
        expect(
            globalTieredCache.lookup(`${task} wording changed`, { appId: 'ainvestor', similarityThreshold: 0.5 }).found
        ).toBe(false);

        const foreign = await resolveEarlyCacheHit({
            ...cacheHitParams,
            task,
            data,
            cacheKey: ainvestorKey.cacheKey,
            cacheQuery,
            agentConfigVersion: ainvestorKey.agentConfigVersion,
            tieredCacheEnabled: true,
            targetAppId: 'ainvestor',
            workflowStartTime: Date.now(),
            context: new SwarmContext(),
            params: { task, data } as any,
        });
        expect(foreign).toBeNull();

        const own = await resolveEarlyCacheHit({
            ...cacheHitParams,
            task,
            data,
            cacheKey: dueloddsKey.cacheKey,
            cacheQuery,
            agentConfigVersion: dueloddsKey.agentConfigVersion,
            tieredCacheEnabled: true,
            targetAppId: 'duelodds',
            workflowStartTime: Date.now(),
            context: new SwarmContext(),
            params: { task, data } as any,
        });
        expect(own?.finalAnalysis).toBe(analysis);
    });

    describe('payload fingerprint and conversation history', () => {
        const prompt = "what's the best parlay to place today?";
        const board = 'FanDuel board 2026-12-10: R1 Kings ML +120 | R2 Suns ML +110';
        const nextDayBoard = 'FanDuel board 2026-12-11: R1 Celtics ML -105 | R2 Lakers ML +130';
        const withoutHistory = `USER PROMPT: ${prompt}`;
        const withHistory = `CONVERSATION HISTORY:\nUser: ${prompt}\nAssistant: No qualifying parlay today.\n\nUSER PROMPT: ${prompt}`;
        const keyInput = {
            appId: 'duelodds',
            deepAnalysis: false,
            complexity: 'simple',
            forceFullSwarm: false,
            agents: [{ id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-4-hydrogen' }],
        };

        it('changes the payload fingerprint when only the conversation history changes', () => {
            const plain = buildSwarmCacheKey({ ...keyInput, task: withoutHistory, data: board });
            const history = buildSwarmCacheKey({ ...keyInput, task: withHistory, data: board });

            expect(history.cacheKey).not.toBe(plain.cacheKey);
            expect(buildSwarmCacheKey({ ...keyInput, task: withoutHistory, data: board }).cacheKey).toBe(plain.cacheKey);
        });

        it('does not reuse yesterday\'s answer for the same daily prompt', () => {
            const today = buildSwarmCacheKey({ ...keyInput, task: withoutHistory, data: board });
            const tomorrow = buildSwarmCacheKey({ ...keyInput, task: withoutHistory, data: nextDayBoard });

            expect(tomorrow.cacheKey).not.toBe(today.cacheKey);
        });

        it('hits the payload cache for an identical request and not for the history or next-day variant', async () => {
            const task = withoutHistory;
            const { cacheKey, agentConfigVersion } = buildSwarmCacheKey({ ...keyInput, task, data: board });
            const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };

            cacheCompletedAnalysis({
                finalAnalysis: analysis,
                digests,
                cacheKey,
                task,
                data: board,
                agentConfigVersion,
                cacheQuery: task,
                tieredCacheEnabled: false,
            });

            const hit = await resolveEarlyCacheHit({
                ...cacheHitParams,
                task,
                data: board,
                cacheKey,
                cacheQuery: task,
                agentConfigVersion,
                workflowStartTime: Date.now(),
                context: new SwarmContext(),
                params: { task, data: board } as any,
            });

            expect(hit?.finalAnalysis).toBe(analysis);
            expect(hit?.finalAnalysis?.wageringPass).toBe(true);
            expect(hit?.events.some((event) => event.action === 'Cache Hit (Zero-Drift Execution)')).toBe(true);

            const historyKey = buildSwarmCacheKey({ ...keyInput, task: withHistory, data: board }).cacheKey;
            expect(historyKey).not.toBe(cacheKey);
            expect(globalPayloadCache.get(historyKey)).toBeNull();

            const tomorrowKey = buildSwarmCacheKey({ ...keyInput, task, data: nextDayBoard }).cacheKey;
            expect(tomorrowKey).not.toBe(cacheKey);
            expect(globalPayloadCache.get(tomorrowKey)).toBeNull();
        });
    });
});
