import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import {
    CATALOG_CACHE_TTL_MS,
    DEFAULT_PROVIDER_MODELS,
    clearCatalogCache,
    getProviderCatalogSnapshot,
    refreshProviderCatalogIfStale
} from './modelsProvider.ts';
import { registerModelsRoutes } from './routes/models.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { QdrantLearningStore } from '../learning-persistence.ts';

function makeModelsApp() {
    const app = new Hono();
    const ctx: any = {
        defaultSettings: { appId: 'duelodds' },
        defaultAi: undefined,
        defaultCortex: undefined,
        swarmBodyLimit: async (_c: any, next: any) => next()
    };
    registerModelsRoutes(app, ctx);
    return app;
}

describe('provider catalogue cache (O16)', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        clearCatalogCache();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        clearCatalogCache();
    });

    it('serves cached reads without re-probing and refreshes after TTL expiry', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const t0 = Date.parse('2026-12-15T12:00:00Z');
        vi.setSystemTime(t0);

        let listCalls = 0;
        let probeCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: any) => {
            if (String(url).includes('/models')) listCalls++;
            return new Response(
                JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' }] }),
                { status: 200 }
            );
        }));
        vi.spyOn(ProviderRegistry, 'get').mockReturnValue({
            providerName: 'groq',
            call: vi.fn(async () => {
                probeCalls++;
                return 'ok';
            })
        } as any);

        const store = {
            loadCatalogState: vi.fn(async () => null),
            saveCatalogState: vi.fn(async () => {})
        };
        const env = { GROQ_API_KEY: 'gsk_test_key' };

        expect(await refreshProviderCatalogIfStale(env, store as unknown as QdrantLearningStore, t0)).toBe(true);
        const listCallsAfterFirst = listCalls;
        expect(listCallsAfterFirst).toBeGreaterThan(0);
        expect(probeCalls).toBeGreaterThan(0);
        const first = getProviderCatalogSnapshot('groq', env, { now: t0 });
        expect(first.status).toBe('fresh');
        expect(first.models.length).toBeGreaterThan(0);

        // Within TTL: cached read returns fresh snapshot and triggers no probe.
        expect(await refreshProviderCatalogIfStale(
            env,
            store as unknown as QdrantLearningStore,
            t0 + CATALOG_CACHE_TTL_MS - 1
        )).toBe(false);
        expect(listCalls).toBe(listCallsAfterFirst);
        expect(getProviderCatalogSnapshot('groq', env, { now: t0 + CATALOG_CACHE_TTL_MS - 1 }).status).toBe('fresh');

        // At expiry the snapshot is stale, and the next background tick refreshes it.
        const expiry = t0 + CATALOG_CACHE_TTL_MS;
        expect(getProviderCatalogSnapshot('groq', env, { now: expiry }).status).toBe('stale');
        vi.setSystemTime(expiry);
        expect(await refreshProviderCatalogIfStale(env, store as unknown as QdrantLearningStore, expiry)).toBe(true);
        expect(listCalls).toBeGreaterThan(listCallsAfterFirst);
        expect(getProviderCatalogSnapshot('groq', env, { now: expiry }).status).toBe('fresh');
    });

    it('cold request returns fallback catalogue with unchecked status without probing', async () => {
        vi.stubEnv('GROQ_API_KEY', 'gsk_test_key');
        const fetchSpy = vi.fn(() => {
            throw new Error('request path must not probe providers');
        });
        vi.stubGlobal('fetch', fetchSpy);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        const app = makeModelsApp();
        const res = await app.request('http://localhost/api/swarm/models?provider=groq');

        expect(res.status).toBe(200);
        expect(res.headers.get('X-Catalog-Status')).toBe('unchecked');
        const body = await res.json();
        expect(Array.isArray(body)).toBe(true);
        expect(body[0]).toMatchObject({
            id: DEFAULT_PROVIDER_MODELS.groq,
            catalogStatus: 'unchecked'
        });
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
    });

    it('request reads the warmed snapshot and does not re-probe', async () => {
        vi.stubEnv('GROQ_API_KEY', 'gsk_test_key');
        let listCalls = 0;
        vi.stubGlobal('fetch', vi.fn(async (url: any) => {
            if (String(url).includes('/models')) listCalls++;
            return new Response(
                JSON.stringify({ data: [{ id: 'openai/gpt-oss-120b', name: 'GPT OSS 120B' }] }),
                { status: 200 }
            );
        }));
        vi.spyOn(ProviderRegistry, 'get').mockReturnValue({
            providerName: 'groq',
            call: vi.fn(async () => 'ok')
        } as any);
        const store = {
            loadCatalogState: vi.fn(async () => null),
            saveCatalogState: vi.fn(async () => {})
        };
        const env = { GROQ_API_KEY: 'gsk_test_key' };
        await refreshProviderCatalogIfStale(env, store as unknown as QdrantLearningStore);
        const callsAfterWarm = listCalls;

        const app = makeModelsApp();
        const res = await app.request('http://localhost/api/swarm/models?provider=groq');

        expect(res.status).toBe(200);
        expect(res.headers.get('X-Catalog-Status')).toBe('fresh');
        const body = await res.json();
        expect(body[0].id).toBe('openai/gpt-oss-120b');
        expect(body[0].catalogStatus).toBe('fresh');
        expect(listCalls).toBe(callsAfterWarm);
    });

    it('keeps probe failures soft and logged', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => {
            throw new Error('provider offline');
        }));
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const store = {
            loadCatalogState: vi.fn(async () => null),
            saveCatalogState: vi.fn(async () => {})
        };

        await expect(
            refreshProviderCatalogIfStale({ GROQ_API_KEY: 'gsk_test_key' }, store as unknown as QdrantLearningStore)
        ).resolves.toBe(true);

        const snapshot = getProviderCatalogSnapshot('groq', { GROQ_API_KEY: 'gsk_test_key' });
        expect(snapshot.models.length).toBeGreaterThan(0);
        expect(snapshot.status).toBe('unchecked');
        expect(snapshot.error).toContain('provider offline');
        expect(warn).toHaveBeenCalled();
    });
});
