import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';
import { tryAcquireMorningLock, releaseMorningLock } from '../../swarm/morning/index.ts';

/**
 * P0-D/TEN-03: only the DuelOdds tenant may start the morning slate, and the
 * check runs before the global lock is taken.
 */
describe('morning pipeline scope', () => {
    let app: any;

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'ainvestor:tok-a,duelodds:tok-d');
        app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true }),
            defaultSettings: { appId: 'perfect-swarm' }
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        releaseMorningLock();
    });

    it('rejects a foreign app before the lock', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/swarm/morning', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-a' },
                body: JSON.stringify({})
            })
        );
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_app' });
        // The lock is still free, so no work started for the foreign caller.
        expect(tryAcquireMorningLock()).toBe(true);
        releaseMorningLock();
    });

    it('rejects an unauthenticated morning call', async () => {
        const res = await app.fetch(
            new Request('http://localhost/api/swarm/morning', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
            })
        );
        expect(res.status).toBe(401);
    });
});
