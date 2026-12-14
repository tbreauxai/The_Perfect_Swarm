import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSwarmServer } from './app.ts';
import { MemoryCortex } from '../memory.ts';

/** Admin-only read of the persisted shadow proposals. */
describe('GET /api/swarm/learning/proposals', () => {
    let app: any;

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'admin:tok-admin,duelodds:tok-d');
        vi.stubEnv('SWARM_ADMIN_APPS', 'admin');
        vi.stubEnv('SWARM_AUTH_DISABLED', 'false');
        const cortex = new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true });
        app = createSwarmServer({ defaultCortex: cortex, defaultSettings: { appId: 'perfect-swarm' } });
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

    it('returns 401 without a token', async () => {
        const res = await get('/api/swarm/learning/proposals');
        expect(res.status).toBe(401);
    });

    it('returns 403 for a non-admin app', async () => {
        const res = await get('/api/swarm/learning/proposals', 'tok-d');
        expect(res.status).toBe(403);
        expect((await res.json()).reason).toBe('admin_required');
    });

    it('returns the proposal envelope for an admin app', async () => {
        const res = await get('/api/swarm/learning/proposals?limit=5', 'tok-admin');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({ count: 0, proposals: [] });
    });
});
