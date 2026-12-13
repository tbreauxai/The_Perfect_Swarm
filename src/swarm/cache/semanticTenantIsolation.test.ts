import { beforeEach, describe, expect, it } from 'vitest';
import { SemanticBaselineCache, stableDataHash, sortKeysDeep } from './semanticBaselineCache.ts';

/**
 * P0-E/TEN-05: the semantic cache is keyed by app and input data. One app can
 * never receive another app's cached answer.
 */
describe('semantic cache tenant isolation', () => {
    let cache: SemanticBaselineCache;

    beforeEach(() => {
        cache = new SemanticBaselineCache();
    });

    it('misses across apps for the same task and data', () => {
        cache.set('summarize the closing line move', { answer: 'duelodds answer' }, {
            appId: 'duelodds',
            dataHash: stableDataHash('board-1')
        });
        expect(
            cache.findMatch('summarize the closing line move', {
                appId: 'ainvestor',
                dataHash: stableDataHash('board-1')
            }).hit
        ).toBe(false);
    });

    it('misses for different input data in the same app', () => {
        cache.set('summarize the closing line move', { answer: 'board one' }, {
            appId: 'duelodds',
            dataHash: stableDataHash('board-1')
        });
        expect(
            cache.findMatch('summarize the closing line move', {
                appId: 'duelodds',
                dataHash: stableDataHash('board-2')
            }).hit
        ).toBe(false);
    });

    it('hits for the same app, task and data', () => {
        cache.set('summarize the closing line move', { answer: 'board one' }, {
            appId: 'duelodds',
            dataHash: stableDataHash('board-1')
        });
        const hit = cache.findMatch('summarize the closing line move', {
            appId: 'duelodds',
            dataHash: stableDataHash('board-1')
        });
        expect(hit.hit).toBe(true);
        expect(hit.entry?.payload.answer).toBe('board one');
    });

    it('fails closed when the app or data hash is missing', () => {
        cache.set('task text', { answer: 'x' }, { dataHash: 'h' } as any);
        expect(cache.getStats().size).toBe(0);
        expect(cache.findMatch('task text', {} as any).hit).toBe(false);
    });

    it('hashes equal objects the same way whatever the key order', () => {
        const a = stableDataHash({ b: 1, a: { d: 2, c: 3 } });
        const b = stableDataHash({ a: { c: 3, d: 2 }, b: 1 });
        expect(a).toBe(b);
        expect(JSON.stringify(sortKeysDeep({ b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
    });
});
