import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';
import { recordRunDebugOwner, clearRunDebugRecords } from '../../swarm/engine/runDebugRecord.ts';

/**
 * P0-D/TEN-04: a debug trace belongs to the app that ran the workflow. A
 * foreign or unowned trace answers 404, the same as a missing one.
 */
describe('debug trace scope', () => {
    let app: any;

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'ainvestor:tok-a,duelodds:tok-d');
        vi.stubEnv('SWARM_RUN_DEBUG', '1');
        clearRunDebugRecords();
        recordRunDebugOwner('wf-owned-by-duelodds', 'duelodds');
        app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true })
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        clearRunDebugRecords();
    });

    const get = (path: string, token?: string) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                headers: token ? { Authorization: `Bearer ${token}` } : {}
            })
        );

    it('hides a foreign trace behind 404', async () => {
        const res = await get('/api/debug/runs/wf-owned-by-duelodds', 'tok-a');
        expect(res.status).toBe(404);
    });

    it('returns the owner its own trace', async () => {
        const res = await get('/api/debug/runs/wf-owned-by-duelodds', 'tok-d');
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ workflowId: 'wf-owned-by-duelodds', ownerAppId: 'duelodds' });
    });

    it('treats a trace with no owner as admin-only', async () => {
        recordRunDebugOwner('wf-unowned', undefined);
        const res = await get('/api/debug/runs/wf-unowned', 'tok-d');
        expect(res.status).toBe(404);
    });
});
