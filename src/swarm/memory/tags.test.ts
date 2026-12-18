import { describe, it, expect, vi } from 'vitest';
import {
    normalizeDomain,
    normalizeMemoryType,
    extractEntityIds,
    normalizeMemoryPayload,
    computeBlendWeight,
    rankAndFilterCandidates,
    MIN_DENSE_SIMILARITY_SCORE,
    resolveMinDenseSimilarityScore
} from './tags.ts';
import { matchesScopedMemoryFilter } from './storage/types.ts';

describe('Memory Tag Utilities', () => {
    it('normalizes domains with fallback to general', () => {
        expect(normalizeDomain('ODDS')).toBe('odds');
        expect(normalizeDomain('injury')).toBe('injury');
        expect(normalizeDomain('Lineup')).toBe('lineup');
        expect(normalizeDomain('fantasy')).toBe('fantasy');
        expect(normalizeDomain('general')).toBe('general');
        expect(normalizeDomain(undefined)).toBe('general');
        expect(normalizeDomain('unknown-domain')).toBe('unknown-domain');
        expect(normalizeDomain(undefined, 'Find betting odds for game')).toBe('odds');
    });

    it('normalizes memoryType into fact or judgment', () => {
        expect(normalizeMemoryType('fact')).toBe('fact');
        expect(normalizeMemoryType('judgment')).toBe('judgment');
        expect(normalizeMemoryType(undefined, { verified: true })).toBe('fact');
        expect(normalizeMemoryType(undefined, { graded: true })).toBe('fact');
        expect(normalizeMemoryType(undefined, { qualityRating: 0.9 })).toBe('fact');
        expect(normalizeMemoryType(undefined, { fastPath: true })).toBe('judgment');
        expect(normalizeMemoryType(undefined, {})).toBe('judgment');
    });

    it('extracts entityIds from explicit arrays and text', () => {
        expect(extractEntityIds('Check team-a vs team-b')).toEqual(['team-a', 'team-b']);
        expect(extractEntityIds('Game info for player-123')).toEqual(['player-123']);
        expect(extractEntityIds(undefined, ['Team-A', 'player-X'])).toEqual(['team-a', 'player-x']);
        expect(extractEntityIds('No entities here')).toEqual([]);
    });

    it('normalizes legacy payloads with missing tags to requirement 4 specs', () => {
        const legacyPoint = {
            appId: 'legacy-app',
            content: 'Old memory note'
        };
        const normalized = normalizeMemoryPayload(legacyPoint);
        expect(normalized.originApp).toBe('legacy-app');
        expect(normalized.appId).toBe('legacy-app');
        expect(normalized.domain).toBe('general');
        expect(normalized.memoryType).toBe('judgment');
        expect(normalized.entityIds).toEqual([]);
    });

    it('computes blend weights according to requirement 2', () => {
        // Same originApp and same domain -> weight 1.0
        const sameAppPoint = normalizeMemoryPayload({ originApp: 'duelodds', domain: 'odds', memoryType: 'judgment' });
        expect(computeBlendWeight(sameAppPoint, 'duelodds', 'odds', [])).toBe(1.0);

        // Different originApp, same domain, shared entityId -> weight 0.45
        const crossAppPoint = normalizeMemoryPayload({ originApp: 'duelodds', domain: 'odds', memoryType: 'fact', entityIds: ['team-a'] });
        expect(computeBlendWeight(crossAppPoint, 'fantasy', 'odds', ['team-a'])).toBe(0.45);

        // Different originApp, same domain, NO shared entityId -> weight 0
        expect(computeBlendWeight(crossAppPoint, 'fantasy', 'odds', ['team-b'])).toBe(0);

        // Different domain -> weight 0
        expect(computeBlendWeight(crossAppPoint, 'fantasy', 'fantasy', ['team-a'])).toBe(0);

        // includeShared=false -> weight 0 for different originApp even with shared entity
        expect(computeBlendWeight(crossAppPoint, 'fantasy', 'odds', ['team-a'], false)).toBe(0);
    });

    it('ranks facts over judgments at same weight and respects weighted vector score', () => {
        const candidates = [
            {
                id: 'c1',
                payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'judgment', content: 'Judgment 1' },
                vectorScore: 0.95
            },
            {
                id: 'c2',
                payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Fact 1' },
                vectorScore: 0.85
            }
        ];

        // Same app ('duelodds'), same domain ('odds') -> both have weight 1.0
        // c2 (fact, score 0.85) outranks c1 (judgment, score 0.95) because fact outranks judgment at same weight
        const ranked = rankAndFilterCandidates(candidates, { appId: 'duelodds', domain: 'odds' }, 'query');
        expect(ranked).toHaveLength(2);
        expect(ranked[0].content).toBe('Fact 1');
        expect(ranked[1].content).toBe('Judgment 1');
        expect(ranked[0].retrievalWeight).toBe(1.0);
    });
    it('decays stale judgments exponentially with age while keeping facts stable', () => {
        const now = 1700000000000;
        const sixtyDaysMs = 60 * 24 * 60 * 60 * 1000;

        const candidates = [
            {
                id: 'fresh-judgment',
                payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'judgment', content: 'Fresh Judgment', timestamp: new Date(now).toISOString() },
                vectorScore: 0.80
            },
            {
                id: 'stale-judgment-60d',
                payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'judgment', content: 'Stale Judgment', timestamp: new Date(now - sixtyDaysMs).toISOString() },
                vectorScore: 0.95 // higher initial vector score, but decays: 0.95 * 0.5^(60/30) = 0.95 * 0.25 = 0.2375
            },
            {
                id: 'stale-fact-60d',
                payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Stale Fact', timestamp: new Date(now - sixtyDaysMs).toISOString() },
                vectorScore: 0.85 // fact retains 1.0 recency factor
            }
        ];

        const ranked = rankAndFilterCandidates(
            candidates,
            { appId: 'duelodds', domain: 'odds', referenceTime: now, halfLifeDays: 30 },
            'odds'
        );

        // Stale fact retains recency 1.0 (outranks judgments at same weight)
        expect(ranked[0].content).toBe('Stale Fact');
        expect(ranked[0].recencyFactor).toBe(1.0);

        // Fresh judgment (score 0.80 * 1.0 = 0.80) outranks 60-day stale judgment (0.95 * 0.25 = 0.2375)
        expect(ranked[1].content).toBe('Fresh Judgment');
        expect(ranked[1].recencyFactor).toBeCloseTo(1.0, 2);

        expect(ranked[2].content).toBe('Stale Judgment');
        expect(ranked[2].recencyFactor).toBeCloseTo(0.25, 2);
    });

    it('keeps reusable graded lessons when reqEntities does not overlap historical entityIds, while dropping event-locked snapshots', () => {
        const scope = {
            appId: 'duelodds',
            domain: 'odds',
            entityIds: ['nba-bos', 'nba-nyk'],
            eventIds: ['nba-20261205-bos-nyk']
        };

        expect(
            matchesScopedMemoryFilter(
                {
                    appId: 'duelodds',
                    domain: 'odds',
                    memoryType: 'graded_lesson',
                    entityIds: ['nhl-dal']
                },
                scope
            )
        ).toBe(true);

        expect(
            matchesScopedMemoryFilter(
                {
                    appId: 'duelodds',
                    domain: 'odds',
                    memoryType: 'reflexion_rule',
                    entityIds: ['ncaab-duke']
                },
                scope
            )
        ).toBe(true);

        expect(
            matchesScopedMemoryFilter(
                {
                    appId: 'duelodds',
                    domain: 'odds',
                    memoryType: 'game_snapshot',
                    isSnapshot: true,
                    entityIds: ['nhl-dal']
                },
                scope
            )
        ).toBe(false);
    });

    it('treats sports-betting as a generic lesson sport so single-sport queries keep those lessons', () => {
        expect(
            matchesScopedMemoryFilter(
                { appId: 'duelodds', domain: 'odds', sport: 'sports-betting', memoryType: 'graded_lesson' },
                { appId: 'duelodds', domain: 'odds', sport: 'nba' }
            )
        ).toBe(true);
        expect(
            matchesScopedMemoryFilter(
                { appId: 'duelodds', domain: 'odds', sport: 'mlb', memoryType: 'graded_lesson' },
                { appId: 'duelodds', domain: 'odds', sport: 'nba' }
            )
        ).toBe(false);
    });

    it('L72 drops candidates below the dense similarity floor, keeps strong hits, and logs counts', () => {
        const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
        try {
            const ranked = rankAndFilterCandidates(
                [
                    {
                        id: 'weak',
                        payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Weak unrelated lesson' },
                        vectorScore: 0.12
                    },
                    {
                        id: 'strong',
                        payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Strong relevant lesson' },
                        vectorScore: 0.91
                    }
                ],
                { appId: 'duelodds', domain: 'odds' },
                'query'
            );

            expect(ranked).toHaveLength(1);
            expect(ranked[0].content).toBe('Strong relevant lesson');
            expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('retrieved=2'));
            expect(debugSpy).toHaveBeenCalledWith(expect.stringContaining('dropped=1'));
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('L72 returns an empty ranking cleanly and keeps hybrid RRF hits', () => {
        expect(rankAndFilterCandidates([], { appId: 'duelodds' }, 'query')).toEqual([]);

        const hybridRanked = rankAndFilterCandidates(
            [
                {
                    id: 'hybrid-hit',
                    payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Hybrid RRF lesson' },
                    vectorScore: 0.016,
                    retrievalMode: 'hybrid'
                }
            ],
            { appId: 'duelodds', domain: 'odds' },
            'query'
        );
        expect(hybridRanked).toHaveLength(1);
        expect(hybridRanked[0].content).toBe('Hybrid RRF lesson');
    });

    it('L72 makes the dense similarity floor configurable via environment', () => {
        const oldFloor = process.env.CORTEX_MIN_SIMILARITY_SCORE;
        process.env.CORTEX_MIN_SIMILARITY_SCORE = '0.90';
        try {
            expect(resolveMinDenseSimilarityScore()).toBe(0.90);
            expect(resolveMinDenseSimilarityScore(0.5)).toBe(0.5);
            expect(resolveMinDenseSimilarityScore(undefined, { CORTEX_MIN_SIMILARITY_SCORE: 'invalid' })).toBe(
                MIN_DENSE_SIMILARITY_SCORE
            );
            const ranked = rankAndFilterCandidates(
                [
                    {
                        id: 'below-env-floor',
                        payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Below env floor' },
                        vectorScore: 0.85
                    },
                    {
                        id: 'above-env-floor',
                        payload: { originApp: 'duelodds', domain: 'odds', memoryType: 'fact', content: 'Above env floor' },
                        vectorScore: 0.95
                    }
                ],
                { appId: 'duelodds', domain: 'odds' },
                'query'
            );
            expect(ranked).toHaveLength(1);
            expect(ranked[0].content).toBe('Above env floor');
        } finally {
            if (oldFloor === undefined) delete process.env.CORTEX_MIN_SIMILARITY_SCORE;
            else process.env.CORTEX_MIN_SIMILARITY_SCORE = oldFloor;
        }
    });
});