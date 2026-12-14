import { describe, expect, it } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';

/**
 * P0-B/TEN-01/TEN-16: a lesson's own appId is not authority, and two apps may
 * use the same lessonId without sharing one point.
 */
describe('tenant ingest isolation', () => {
    const makeCortex = (appId: string) =>
        new MemoryCortex({
            defaultAppId: appId,
            isolatedStore: true,
            embeddingProvider: new DeterministicLocalEmbeddingProvider()
        });

    it('stores a lesson under the trusted app, never the lesson appId', async () => {
        const cortex = makeCortex('ainvestor');
        const result = await cortex.ingestLessons(
            [{ id: 'lesson-override', rule: 'always hedge currency exposure', appId: 'duelodds' }],
            'ainvestor'
        );
        expect(result.ingested).toBe(1);
        const stored = (cortex as any).inMemoryStorage.getRawStore();
        expect(stored).toHaveLength(1);
        expect(stored[0].payload.originApp).toBe('ainvestor');
        expect(stored[0].payload.appId).toBe('ainvestor');
        expect(stored[0].payload.appId).toBe('ainvestor');
        expect(stored[0].payload.app_id).toBeUndefined();
    });

    it('keeps the same lessonId in two apps as two points', async () => {
        const cortex = makeCortex('shared-runtime');
        await cortex.ingestLessons([{ id: 'shared-1', rule: 'rule for app one' }], 'ainvestor');
        await cortex.ingestLessons([{ id: 'shared-1', rule: 'rule for app two' }], 'duelodds');
        const stored = (cortex as any).inMemoryStorage.getRawStore();
        expect(stored).toHaveLength(2);
        const ids = stored.map((p: any) => p.id);
        expect(new Set(ids).size).toBe(2);
        const owners = stored.map((p: any) => p.payload.originApp).sort();
        expect(owners).toEqual(['ainvestor', 'duelodds']);
    });

    it('refuses a shared write without allowShared', async () => {
        const cortex = makeCortex('ainvestor');
        await expect(
            cortex.ingestLessons([{ id: 'shared-2', rule: 'global rule' }], 'global')
        ).rejects.toThrow('shared_write_forbidden');
    });

    it('requires a trusted app id', async () => {
        const cortex = makeCortex('ainvestor');
        await expect(
            cortex.ingestLessons([{ id: 'no-app', rule: 'orphan' }], '' as any)
        ).rejects.toThrow('trustedAppId is required');
    });
});
