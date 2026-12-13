import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';
import { sanitizeClientSettings } from './routes/helpers.ts';

/**
 * P0-A: identity comes from the token, and server-only settings never reach the
 * engine. A temporary strip keeps an older client payload working.
 */
describe('tenant settings guard', () => {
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

    it('strips server-only path and collection settings instead of failing the request', () => {
        const clean = sanitizeClientSettings(
            {
                persistPath: '/tmp/pwn.json',
                qdrantCollectionName: 'other-collection',
                collectionName: 'x',
                collectionNameTemplate: 'y',
                isolatedStore: true,
                autoSave: true,
                geminiApiKey: 'client-key',
                appId: 'duelodds',
                domain: 'sports'
            },
            { geminiApiKey: 'server-key' },
            {}
        );
        expect(clean.persistPath).toBeUndefined();
        expect(clean.qdrantCollectionName).toBeUndefined();
        expect(clean.collectionName).toBeUndefined();
        expect(clean.collectionNameTemplate).toBeUndefined();
        expect(clean.isolatedStore).toBeUndefined();
        expect(clean.autoSave).toBeUndefined();
        // Provider keys are replaced by the server key, never trusted from a body.
        expect(clean.geminiApiKey).toBe('server-key');
        expect(clean.domain).toBe('sports');
    });

    it('rejects a caller-supplied cortex object', async () => {
        const res = await post('/api/swarm/analyze', 'tok-a', {
            task: 'x',
            data: 'y',
            cortex: { collectionName: 'pwn' }
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ reason: 'forbidden_setting' });
    });

    it('requires a caller token on protected routes', async () => {
        const res = await post('/api/swarm/analyze', undefined, { task: 'x', data: 'y' });
        expect(res.status).toBe(401);
    });

    it('fails closed when auth is configured but empty', async () => {
        vi.stubEnv('SWARM_APP_TOKENS', '');
        const empty = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true })
        });
        const res = await empty.fetch(
            new Request('http://localhost/api/swarm/analyze', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ task: 'x', data: 'y' })
            })
        );
        expect(res.status).toBe(503);
    });
});
