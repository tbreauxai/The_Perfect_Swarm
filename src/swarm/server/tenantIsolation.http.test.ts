import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';

/**
 * P0-H: cross-tenant HTTP contract. No live ESPN, Supabase, Qdrant or LLM call:
 * the cortex is isolated and only route-level behaviour is asserted.
 */
describe('cross-tenant HTTP isolation', () => {
    let app: any;
    let cortex: MemoryCortex;

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'ainvestor:tok-a,duelodds:tok-d');
        vi.stubEnv('SWARM_ADMIN_APPS', 'perfect-swarm');
        cortex = new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true });
        app = createSwarmServer({ defaultCortex: cortex, defaultSettings: { appId: 'perfect-swarm' } });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const post = (path: string, token: string | undefined, body: unknown) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { Authorization: `Bearer ${token}` } : {})
                },
                body: JSON.stringify(body)
            })
        );

    const get = (path: string, token?: string) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : {}
            })
        );

    it('rejects a foreign ingest target with 403', async () => {
        const res = await post('/api/swarm/cortex/ingest', 'tok-a', {
            appId: 'duelodds',
            lessons: [{ id: 'probe-1', rule: 'probe' }]
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app' });
    });

    it('ignores a lesson appId and stores under the caller', async () => {
        const res = await post('/api/swarm/cortex/ingest', 'tok-a', {
            lessons: [{ id: 'probe-2', rule: 'probe rule', appId: 'duelodds' }]
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.appId).toBe('ainvestor');
        const stored = (cortex as any).inMemoryStorage.getRawStore();
        expect(stored).toHaveLength(1);
        expect(stored[0].payload.originApp).toBe('ainvestor');
    });

    it('rejects a global write from a non-admin app', async () => {
        const res = await post('/api/swarm/cortex/ingest', 'tok-a', {
            appId: 'global',
            lessons: [{ id: 'probe-3', rule: 'global rule' }]
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'shared_write_forbidden' });
    });

    it('answers 404 for a foreign lesson delete and 200 for the owner', async () => {
        await post('/api/swarm/cortex/ingest', 'tok-d', {
            lessons: [{ id: 'duelodds-lesson-9', rule: 'owned rule' }]
        });

        const foreign = await post('/api/swarm/feedback', 'tok-a', { deleteLessonId: 'duelodds-lesson-9' });
        expect(foreign.status).toBe(404);

        const own = await post('/api/swarm/feedback', 'tok-d', { deleteLessonId: 'duelodds-lesson-9' });
        expect(own.status).toBe(200);
    });

    it('scopes metrics to the caller', async () => {
        const res = await get('/api/swarm/metrics', 'tok-a');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.appId).toBe('ainvestor');
        expect(body.analystAccuracy).toEqual({});
        expect(body.specialistProfiles).toEqual({});
    });

    it('rejects explicit calibration observations from a non-admin', async () => {
        const res = await post('/api/swarm/calibrate', 'tok-a', {
            observations: [{ reward: 1 }]
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'admin_required' });
    });

    it('omits DuelOdds tools from a generic app capabilities manifest', async () => {
        const res = await get('/api/swarm/capabilities', 'tok-a');
        expect(res.status).toBe(200);
        const body = await res.json();
        const names = body.toolCatalog.map((t: any) => t.name);
        expect(names).not.toContain('get_game_context');
        expect(names).not.toContain('duelodds_supabase_lookup');
        expect(names).toContain('calculator');
    });

    it('shows DuelOdds tools to the DuelOdds app', async () => {
        const res = await get('/api/swarm/capabilities', 'tok-d');
        const body = await res.json();
        const names = body.toolCatalog.map((t: any) => t.name);
        expect(names).toContain('get_game_context');
    });

    it('rejects a foreign diagnostics read', async () => {
        const res = await get('/api/swarm/cortex/diagnostics?appId=duelodds', 'tok-a');
        expect(res.status).toBe(403);
    });

    it('keeps async job polling owner-scoped', async () => {
        const res = await get('/api/swarm/analyze/status/wf-does-not-exist', 'tok-a');
        expect(res.status).toBe(404);
    });

    it('answers 401 without a token and 503 with auth configured but empty', async () => {
        expect((await get('/api/swarm/metrics')).status).toBe(401);
        vi.stubEnv('SWARM_APP_TOKENS', '');
        const empty = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true })
        });
        const res = await empty.fetch(new Request('http://localhost/api/swarm/metrics'));
        expect(res.status).toBe(503);
    });
});
