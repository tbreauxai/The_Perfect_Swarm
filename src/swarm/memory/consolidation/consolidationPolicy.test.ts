import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { CortexConsolidator } from './cortexConsolidator.ts';
import { InMemoryStorageAdapter } from '../storage/inMemoryStorage.ts';
import { executeMemoryConsolidation, isMemoryConsolidationV2Enabled } from '../consolidation.ts';
import { buildCanonicalLessonKey } from './consolidationPolicy.ts';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../../memory.ts';
import type { StoredMemoryPoint } from '../types.ts';

function makePoint(
    id: string,
    content: string,
    metadata: Record<string, any> = {},
    vector: number[] = [1, 0, 0]
): StoredMemoryPoint {
    return {
        id,
        denseVector: vector,
        sparseVector: { indices: [1], values: [0.5] },
        payload: {
            content,
            appId: 'duelodds',
            originApp: 'duelodds',
            domain: 'general',
            frequency: 1,
            qualityRating: 0.5,
            verified: false,
            timestamp: '2026-12-01T00:00:00.000Z',
            lastSeen: '2026-12-01T00:00:00.000Z',
            ...metadata
        }
    };
}

describe('memory consolidation v2 policy', () => {
    let storage: InMemoryStorageAdapter;
    let consolidator: CortexConsolidator;

    beforeEach(() => {
        storage = new InMemoryStorageAdapter({ isolatedStore: true });
        consolidator = new CortexConsolidator({ storage });
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it('keeps two different rules that share a 50-character prefix when the flag is on', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const sharedPrefix = 'When Health Balance is symmetric and both rotations are confirmed, ';
        const contentA = `${sharedPrefix}never claim a health edge without lineup confirmation.`;
        const contentB = `${sharedPrefix}prefer the under in close games.`;
        expect(contentA.slice(0, 50)).toBe(contentB.slice(0, 50));

        await storage.store(makePoint('prefix-a', contentA, { domain: 'basketball_nba' }), false);
        await storage.store(makePoint('prefix-b', contentB, { domain: 'basketball_nba' }), false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result.inspected).toBe(2);
        expect(result.pruned).toBe(0);
        expect(result.prunedIds).toEqual([]);
        expect(await storage.get('prefix-a')).not.toBeNull();
        expect(await storage.get('prefix-b')).not.toBeNull();
        expect(result.decisions).toEqual([]);
    });

    it('merges exact duplicates on the canonical key, keeps the better record, and merges usage and evidence', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const structured = {
            appId: 'duelodds',
            originApp: 'duelodds',
            rule: 'Never chase a total after a late goalie scratch',
            trigger: 'late goalie scratch',
            category: 'betting_lesson',
            domain: 'icehockey_nhl',
            sportKey: 'nhl',
            team: 'Edmonton Oilers',
            market: 'total'
        };
        const oldPoint = makePoint('dup-old', 'Unrelated content shape A', {
            ...structured,
            qualityRating: 0.7,
            timestamp: '2026-11-01T00:00:00.000Z',
            timesUsed: 2,
            evidenceRefs: ['evt-1']
        }, [1, 0, 0]);
        const newPoint = makePoint('dup-new', 'Unrelated content shape B', {
            ...structured,
            qualityRating: 0.9,
            timestamp: '2026-12-10T00:00:00.000Z',
            timesUsed: 3,
            evidenceRefs: ['evt-2', 'evt-1']
        }, [0, 1, 0]);

        expect(buildCanonicalLessonKey(oldPoint.payload)).toBe(buildCanonicalLessonKey(newPoint.payload));

        await storage.store(oldPoint, false);
        await storage.store(newPoint, false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result.prunedIds).toEqual(['dup-old']);
        expect(result.mergedIds).toEqual(['dup-old']);
        expect(await storage.get('dup-old')).toBeNull();
        const winner = await storage.get('dup-new');
        expect(winner).not.toBeNull();
        expect(winner!.payload.qualityRating).toBe(0.9);
        expect(winner!.payload.timesUsed).toBe(5);
        expect(winner!.payload.evidenceRefs).toEqual(['evt-2', 'evt-1']);
        expect(winner!.payload.mergedFromIds).toEqual(['dup-old']);
        expect((console.log as any).mock.calls.some((call: any[]) => String(call[0]).includes('action=merge') && String(call[0]).includes('id=dup-new'))).toBe(true);
        expect((console.log as any).mock.calls.some((call: any[]) => String(call[0]).includes('action=prune') && String(call[0]).includes('id=dup-old'))).toBe(true);
    });

    it('merges a semantic near-duplicate that differs only by a stopword', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const a = makePoint('near-a', 'Never chase totals after a late goalie scratch', {
            rule: 'Never chase totals after a late goalie scratch',
            domain: 'icehockey_nhl',
            qualityRating: 0.8,
            timestamp: '2026-12-02T00:00:00.000Z',
            timesUsed: 1,
            evidenceRefs: ['near-1']
        }, [1, 0, 0]);
        const b = makePoint('near-b', 'Never chase totals after late goalie scratch', {
            rule: 'Never chase totals after late goalie scratch',
            domain: 'icehockey_nhl',
            qualityRating: 0.8,
            timestamp: '2026-12-03T00:00:00.000Z',
            timesUsed: 2,
            evidenceRefs: ['near-2']
        }, [0, 1, 0]);

        expect(buildCanonicalLessonKey(a.payload)).not.toBe(buildCanonicalLessonKey(b.payload));
        await storage.store(a, false);
        await storage.store(b, false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result.prunedIds).toEqual(['near-a']);
        const winner = await storage.get('near-b');
        expect(winner).not.toBeNull();
        expect(winner!.payload.timesUsed).toBe(3);
        expect(winner!.payload.evidenceRefs).toEqual(['near-2', 'near-1']);
        expect(result.decisions?.some((d) => d.action === 'merge' && d.reason === 'semantic_near_duplicate')).toBe(true);
    });

    it('supersedes the contradictory rule with worse graded evidence instead of deleting it', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const shared = {
            trigger: 'Health Balance is symmetric',
            category: 'betting_lesson',
            domain: 'basketball_nba',
            sportKey: 'nba',
            market: 'total'
        };
        const winner = makePoint('rule-over', 'When Health Balance is symmetric, prefer the over', {
            ...shared,
            rule: 'When Health Balance is symmetric, prefer the over',
            recommendation: 'over',
            outcome: 'win',
            clv: 2.4,
            brierScore: 0.08,
            timesUsed: 12,
            wins: 9,
            losses: 3,
            qualityRating: 0.9
        }, [1, 0, 0]);
        const loser = makePoint('rule-under', 'When Health Balance is symmetric, prefer the under', {
            ...shared,
            rule: 'When Health Balance is symmetric, prefer the under',
            recommendation: 'under',
            outcome: 'loss',
            clv: -1.5,
            brierScore: 0.42,
            timesUsed: 10,
            wins: 3,
            losses: 7,
            qualityRating: 0.5
        }, [0, 1, 0]);

        await storage.store(winner, false);
        await storage.store(loser, false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result.prunedIds).toEqual([]);
        expect(result.supersededIds).toEqual(['rule-under']);
        expect(result.conflictIds).toEqual([]);
        const storedLoser = await storage.get('rule-under');
        expect(storedLoser).not.toBeNull();
        expect(storedLoser!.payload.status).toBe('superseded');
        expect(storedLoser!.payload.active).toBe(false);
        expect(storedLoser!.payload.supersededBy).toBe('rule-over');
        expect(storedLoser!.payload.supersededReason).toBe('contradictory_rule_better_graded_evidence');
        const storedWinner = await storage.get('rule-over');
        expect(storedWinner!.payload.status).toBeUndefined();
        expect((console.log as any).mock.calls.some((call: any[]) => String(call[0]).includes('action=supersede') && String(call[0]).includes('id=rule-under'))).toBe(true);
    });

    it('keeps both contradictory rules with a conflict note when graded evidence is missing, and retrieval surfaces it', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const cortex = new MemoryCortex({
            collectionName: 'test_consolidation_conflict',
            defaultAppId: 'duelodds',
            isolatedStore: true,
            embeddingProvider: new DeterministicLocalEmbeddingProvider()
        });
        const shared = {
            appId: 'duelodds',
            memoryType: 'judgment' as const,
            trigger: 'Health Balance is symmetric',
            category: 'betting_lesson',
            domain: 'basketball_nba',
            sportKey: 'nba',
            market: 'total'
        };
        await cortex.store(
            'When Health Balance is symmetric, prefer the over',
            { ...shared, rule: 'When Health Balance is symmetric, prefer the over', recommendation: 'over' },
            false
        );
        await cortex.store(
            'When Health Balance is symmetric, prefer the under',
            { ...shared, rule: 'When Health Balance is symmetric, prefer the under', recommendation: 'under' },
            false
        );

        const result = await cortex.consolidateMemories({ appId: 'duelodds' });

        expect(result.pruned).toBe(0);
        expect(result.supersededIds).toEqual([]);
        expect(result.conflictIds).toHaveLength(2);
        const stored = cortex.fallbackStore;
        expect(stored).toHaveLength(2);
        for (const point of stored) {
            expect(point.payload.status).toBeUndefined();
            expect(typeof point.payload.conflictNote).toBe('string');
            expect(point.payload.conflictNote).toContain('opposite recommendations');
            expect(Array.isArray(point.payload.conflictWith)).toBe(true);
            expect(point.payload.conflictWith).toHaveLength(1);
        }

        const hits = await cortex.retrieve('Health Balance symmetric total', { appId: 'duelodds', limit: 5 });
        expect(hits.length).toBe(2);
        expect(hits.every((hit: any) => typeof hit.conflictNote === 'string' && hit.conflictNote.includes('opposite recommendations'))).toBe(true);
    });

    it('keeps low-quality pruning off by default when the flag is on', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        await storage.store(makePoint('low-quality', 'Unverified low quality note', {
            qualityRating: 0.1,
            verified: false
        }), false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result.pruned).toBe(0);
        expect(await storage.get('low-quality')).not.toBeNull();
    });

    it('L52: preserves distinct rules sharing a 50-character prefix and prunes exact duplicates when the flag is off', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '');
        const sharedPrefix = 'When Health Balance is symmetric and both rotations are confirmed, ';
        await storage.store(makePoint('prefix-a', `${sharedPrefix}never claim a health edge without lineup confirmation.`, { domain: 'basketball_nba' }), false);
        await storage.store(makePoint('prefix-b', `${sharedPrefix}prefer the under in close games.`, { domain: 'basketball_nba' }), false);
        await storage.store(makePoint('exact-a', 'Exact duplicate rule', { domain: 'basketball_nba' }), false);
        await storage.store(makePoint('exact-b', '  exact   DUPLICATE rule  ', { domain: 'basketball_nba' }), false);

        const result = await consolidator.consolidate({ appId: 'duelodds' });

        expect(result).toEqual({
            inspected: 4,
            pruned: 1,
            retained: 3,
            prunedIds: ['exact-b']
        });
        expect(await storage.get('prefix-a')).not.toBeNull();
        expect(await storage.get('prefix-b')).not.toBeNull();
        expect(await storage.get('exact-a')).not.toBeNull();
        expect(await storage.get('exact-b')).toBeNull();
        expect((console.log as any).mock.calls).toHaveLength(0);
        expect(isMemoryConsolidationV2Enabled({ MEMORY_CONSOLIDATION_V2: ' TRUE ' } as any)).toBe(true);
        expect(isMemoryConsolidationV2Enabled({ MEMORY_CONSOLIDATION_V2: '0' } as any)).toBe(false);
    });

    it('L52: preserves shared-prefix memories in executeMemoryConsolidation legacy path', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '');
        const sharedPrefix = 'When Health Balance is symmetric and both rotations are confirmed, ';
        const fallbackStore = [
            makePoint('legacy-prefix-a', `${sharedPrefix}never claim a health edge without lineup confirmation.`, { domain: 'basketball_nba' }),
            makePoint('legacy-prefix-b', `${sharedPrefix}prefer the under in close games.`, { domain: 'basketball_nba' })
        ];
        const deleteVector = vi.fn();
        const savePersist = vi.fn(async () => {});

        const result = await executeMemoryConsolidation({
            fallbackStore,
            vectorIndex: { delete: deleteVector } as any,
            qdrant: null,
            isAvailable: false,
            collectionName: 'test_legacy_prefix_preservation',
            savePersistFileIfConfigured: savePersist
        }, { appId: 'duelodds' });

        expect(result).toEqual({ inspected: 2, pruned: 0, retained: 2, prunedIds: [] });
        expect(fallbackStore.map((pt) => pt.id).sort()).toEqual(['legacy-prefix-a', 'legacy-prefix-b']);
        expect(deleteVector).not.toHaveBeenCalled();
        expect(savePersist).not.toHaveBeenCalled();
    });

    it('uses the same canonical key and outcome in CortexConsolidator and executeMemoryConsolidation', async () => {
        vi.stubEnv('MEMORY_CONSOLIDATION_V2', '1');
        const shared = {
            appId: 'duelodds',
            originApp: 'duelodds',
            rule: 'Fade public totals after a late goalie scratch',
            trigger: 'late goalie scratch',
            category: 'betting_lesson',
            domain: 'icehockey_nhl',
            team: 'Boston Bruins',
            market: 'total'
        };
        const winner = makePoint('path-winner', 'Content A', {
            ...shared,
            qualityRating: 0.9,
            timestamp: '2026-12-10T00:00:00.000Z',
            timesUsed: 4,
            evidenceRefs: ['path-2']
        }, [1, 0, 0]);
        const loser = makePoint('path-loser', 'Content B', {
            ...shared,
            qualityRating: 0.7,
            timestamp: '2026-11-01T00:00:00.000Z',
            timesUsed: 2,
            evidenceRefs: ['path-1']
        }, [0, 1, 0]);
        const fallbackWinnerPoint = makePoint('path-winner', 'Content A', {
            ...shared,
            qualityRating: 0.9,
            timestamp: '2026-12-10T00:00:00.000Z',
            timesUsed: 4,
            evidenceRefs: ['path-2']
        }, [1, 0, 0]);
        const fallbackLoserPoint = makePoint('path-loser', 'Content B', {
            ...shared,
            qualityRating: 0.7,
            timestamp: '2026-11-01T00:00:00.000Z',
            timesUsed: 2,
            evidenceRefs: ['path-1']
        }, [0, 1, 0]);

        expect(buildCanonicalLessonKey(winner.payload)).toBe(buildCanonicalLessonKey(loser.payload));
        expect(buildCanonicalLessonKey(winner.payload)).not.toBe(
            buildCanonicalLessonKey({ ...winner.payload, team: 'New York Rangers' })
        );

        await storage.store(winner, false);
        await storage.store(loser, false);
        const consolidatorResult = await consolidator.consolidate({ appId: 'duelodds' });
        const storageWinner = await storage.get('path-winner');

        const fallbackStore = [fallbackWinnerPoint, fallbackLoserPoint];
        const deleteVector = vi.fn();
        const savePersist = vi.fn(async () => {});
        const legacyResult = await executeMemoryConsolidation({
            fallbackStore,
            vectorIndex: { delete: deleteVector } as any,
            qdrant: null,
            isAvailable: false,
            collectionName: 'test_consolidation_paths',
            savePersistFileIfConfigured: savePersist
        }, { appId: 'duelodds' });
        const fallbackWinner = fallbackStore.find((pt) => pt.id === 'path-winner');

        expect(consolidatorResult.prunedIds).toEqual(['path-loser']);
        expect(legacyResult.prunedIds).toEqual(['path-loser']);
        expect(consolidatorResult.mergedIds).toEqual(['path-loser']);
        expect(legacyResult.mergedIds).toEqual(['path-loser']);
        expect(storageWinner!.payload.timesUsed).toBe(6);
        expect(fallbackWinner!.payload.timesUsed).toBe(6);
        expect(storageWinner!.payload.evidenceRefs).toEqual(['path-2', 'path-1']);
        expect(fallbackWinner!.payload.evidenceRefs).toEqual(['path-2', 'path-1']);
        expect(deleteVector).toHaveBeenCalledWith('path-loser');
        expect(savePersist).toHaveBeenCalled();
    });
});
