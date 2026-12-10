import { afterEach, describe, expect, it } from 'vitest';
import { globalPayloadCache } from './cache.ts';
import { attachInterimDigests, resolveEarlyCacheHit } from './engine/cachingPipeline.ts';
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

describe('payload cache specialist digests', () => {
    afterEach(() => {
        globalPayloadCache.clear();
    });

    it('stores interimDigests on the cached analysis without replacing its reference', () => {
        const analysis = { analysis: 'Pass on this slate.', wageringPass: true, picks: [] };
        const cached = attachInterimDigests(analysis, digests);

        expect(cached).toBe(analysis);
        expect(cached.interimDigests).toEqual(digests);
        expect(cached.analysis).toBe('Pass on this slate.');
    });

    it('returns interimDigests on a payload cache hit', async () => {
        const cacheKey = 'cache-key-specialist-digests';
        globalPayloadCache.set(
            cacheKey,
            attachInterimDigests(
                { analysis: 'Pass on this slate.', wageringPass: true, picks: [] },
                digests,
            ),
        );

        const result = await resolveEarlyCacheHit({
            task: 'All specialist proposers must pass on this slate.',
            data: 'board',
            cacheKey,
            cacheQuery: 'cache-query',
            agentConfigVersion: 'v1',
            tieredCacheEnabled: false,
            forceFullSwarm: false,
            bypassCache: false,
            workflowStartTime: Date.now(),
            targetAppId: 'duelodds',
            context: new SwarmContext(),
            params: {
                task: 'All specialist proposers must pass on this slate.',
                data: 'board',
            } as any,
        });

        expect(result?.finalAnalysis?.interimDigests).toEqual(digests);
        expect(result?.finalAnalysis?.wageringPass).toBe(true);
    });
});
