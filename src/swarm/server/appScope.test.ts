import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';

/**
 * PR 1.2: a token may only touch its own app namespace unless its allow-list
 * names another one. These tests go through the real HTTP routes.
 */
describe('app namespace scoping', () => {
    let app: any;

    beforeEach(() => {
        vi.stubEnv(
            'SWARM_APP_TOKENS',
            'app-a:token-a,app-b:token-b,dashboard:dash-token:app-b|'
        );
        app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'app-a' }),
            defaultSettings: { appId: 'app-a' }
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const get = (path: string, token?: string) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : {}
            })
        );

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

    it('still requires a token on api routes', async () => {
        const res = await get('/api/swarm/calibrate?appId=app-a');
        expect(res.status).toBe(401);
    });

    it('rejects a foreign namespace on the calibrate read', async () => {
        const res = await get('/api/swarm/calibrate?appId=app-b', 'token-a');
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app', appId: 'app-b' });
    });

    it('allows the caller own namespace and the default', async () => {
        const own = await get('/api/swarm/calibrate?appId=app-a', 'token-a');
        expect(own.status).not.toBe(403);

        const implicit = await get('/api/swarm/calibrate', 'token-a');
        expect(implicit.status).not.toBe(403);
    });

    it('honours an allow-listed namespace', async () => {
        const res = await get('/api/swarm/calibrate?appId=app-b', 'dash-token');
        expect(res.status).not.toBe(403);
    });

    it('rejects a foreign namespace on the analyze route', async () => {
        const res = await post('/api/swarm/analyze?appId=app-b', 'token-a', {
            task: 'scope check',
            data: 'scope check'
        });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app', appId: 'app-b' });
    });

    it('lets the caller own namespace through the analyze scope check', async () => {
        // No task/data: a 400 proves the request passed the scope guard.
        const res = await post('/api/swarm/analyze?appId=app-a', 'token-a', {});
        expect(res.status).toBe(400);
    });

    it('rejects a foreign namespace in a calibrate body', async () => {
        const res = await post('/api/swarm/calibrate', 'token-a', { appId: 'app-b' });
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app', appId: 'app-b' });
    });

    it('rejects a foreign namespace on the cortex diagnostics read', async () => {
        const res = await get('/api/swarm/cortex/diagnostics?appId=app-b', 'token-a');
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app', appId: 'app-b' });
    });

    it('keeps an ingest write inside the caller own namespace', async () => {
        const res = await post('/api/cortex/ingest', 'token-a', {
            appId: 'app-b',
            lessons: [{ lesson: 'scoped write' }]
        });
        // Writes are redirected to the caller's namespace rather than rejected.
        expect(res.status).not.toBe(403);
    });
});
