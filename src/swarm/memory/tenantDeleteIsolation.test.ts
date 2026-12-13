import { describe, expect, it } from 'vitest';
import { MemoryCortex, DeterministicLocalEmbeddingProvider } from '../memory.ts';

/**
 * P0-C/TEN-02: delete is owned. A foreign app cannot remove another app's
 * lesson, even when it knows the lesson id.
 */
describe('tenant delete isolation', () => {
    const makeCortex = () =>
        new MemoryCortex({
            defaultAppId: 'shared-runtime',
            isolatedStore: true,
            embeddingProvider: new DeterministicLocalEmbeddingProvider()
        });

    it('refuses a foreign delete and allows the owner', async () => {
        const cortex = makeCortex();
        await cortex.ingestLessons([{ id: 'duelodds-lesson-1', rule: 'fade public money' }], 'duelodds');
        expect((cortex as any).inMemoryStorage.getRawStore()).toHaveLength(1);

        expect(await cortex.deleteOwned('duelodds-lesson-1', 'ainvestor')).toBe(false);
        expect((cortex as any).inMemoryStorage.getRawStore()).toHaveLength(1);

        expect(await cortex.deleteOwned('duelodds-lesson-1', 'duelodds')).toBe(true);
        expect((cortex as any).inMemoryStorage.getRawStore()).toHaveLength(0);
    });

    it('reports a missing lesson as not deleted', async () => {
        const cortex = makeCortex();
        expect(await cortex.deleteOwned('never-stored', 'duelodds')).toBe(false);
    });

    it('does not let one app delete a colliding lessonId of another app', async () => {
        const cortex = makeCortex();
        await cortex.ingestLessons([{ id: 'shared-1', rule: 'rule A' }], 'ainvestor');
        await cortex.ingestLessons([{ id: 'shared-1', rule: 'rule B' }], 'duelodds');

        expect(await cortex.deleteOwned('shared-1', 'ainvestor')).toBe(true);
        const remaining = (cortex as any).inMemoryStorage.getRawStore();
        expect(remaining).toHaveLength(1);
        expect(remaining[0].payload.originApp).toBe('duelodds');
    });
});
