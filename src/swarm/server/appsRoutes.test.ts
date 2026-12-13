import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSwarmServer } from './app.ts';

/**
 * P1: /api/swarm/apps reads and writes the saved profile.
 * Auth is off locally, so SWARM_DEFAULT_APP_ID names the tenant per request.
 */
const dir = mkdtempSync(join(tmpdir(), 'swarm-prof-routes-'));
const profileFile = join(dir, 'profiles.json');
const app = createSwarmServer({ defaultSettings: {} });

function asTenant(appId: string) {
    vi.stubEnv('SWARM_DEFAULT_APP_ID', appId);
}

function put(path: string, body: string) {
    return app.request(path, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body
    });
}

beforeAll(() => {
    vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
    vi.stubEnv('SWARM_DEFAULT_APP_ID', 'duelodds');
    vi.stubEnv('SWARM_ADMIN_APPS', 'duelodds');
    vi.stubEnv('SWARM_APP_PROFILES_PATH', profileFile);
});

afterEach(() => {
    asTenant('duelodds');
});

describe('per-app profile routes', () => {
    it('reports the profile store state on health', async () => {
        const res = await app.request('/api/health');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.profiles).toBe('ready');
    });

    it('lists profiles for an admin app', async () => {
        asTenant('duelodds');
        const res = await app.request('/api/swarm/apps');
        expect(res.status).toBe(200);
        const body = await res.json();
        const ids = body.apps.map((p: any) => p.appId);
        expect(ids).toContain('duelodds');
        expect(ids).toContain('ainvestor');
    });

    it('refuses the list for a non-admin app', async () => {
        asTenant('ainvestor');
        const res = await app.request('/api/swarm/apps');
        expect(res.status).toBe(403);
        expect((await res.json()).reason).toBe('admin_required');
    });

    it('reads its own profile', async () => {
        asTenant('ainvestor');
        const res = await app.request('/api/swarm/apps/self/profile');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.appId).toBe('ainvestor');
        expect(body.profile.tools.duelodds).toBe(false);
    });

    it('gives an unknown app a safe default', async () => {
        asTenant('duelodds');
        const res = await app.request('/api/swarm/apps/ghost-app/profile');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.profile.appId).toBe('ghost-app');
        expect(body.profile.tools.duelodds).toBe(false);
        expect(body.profile.capabilities.morning).toBe(false);
    });

    it('saves an owner edit and writes the file', async () => {
        asTenant('ainvestor');
        const res = await put('/api/swarm/apps/ainvestor/profile', JSON.stringify({ displayName: 'AInvestor P1' }));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.profile.displayName).toBe('AInvestor P1');

        const onDisk = JSON.parse(readFileSync(profileFile, 'utf8'));
        expect(onDisk.apps.ainvestor.displayName).toBe('AInvestor P1');
    });

    it('refuses a privileged edit from a non-admin app', async () => {
        asTenant('ainvestor');
        const res = await put(
            '/api/swarm/apps/ainvestor/profile',
            JSON.stringify({ tools: { duelodds: true } })
        );
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.reason).toBe('admin_required');
        expect(body.fields).toContain('tools');
    });

    it('lets an admin edit the privileged fields', async () => {
        asTenant('duelodds');
        const res = await put(
            '/api/swarm/apps/duelodds/profile',
            JSON.stringify({ limits: { maxConcurrentRuns: 3 } })
        );
        expect(res.status).toBe(200);
        expect((await res.json()).profile.limits.maxConcurrentRuns).toBe(3);
    });

    it('refuses a foreign profile write', async () => {
        asTenant('ainvestor');
        const res = await put('/api/swarm/apps/duelodds/profile', JSON.stringify({ displayName: 'x' }));
        expect(res.status).toBe(403);
        expect((await res.json()).reason).toBe('forbidden_app');
    });

    it('rejects malformed JSON', async () => {
        asTenant('duelodds');
        const res = await put('/api/swarm/apps/duelodds/profile', '{not json');
        expect(res.status).toBe(400);
        expect((await res.json()).reason).toBe('invalid_json');
    });

    it('rejects an unknown key and a wrong type', async () => {
        asTenant('duelodds');
        const unknown = await put('/api/swarm/apps/duelodds/profile', JSON.stringify({ nickname: 'x' }));
        expect(unknown.status).toBe(400);
        expect((await unknown.json()).reason).toBe('invalid_profile');

        const wrongType = await put(
            '/api/swarm/apps/duelodds/profile',
            JSON.stringify({ limits: { maxConcurrentRuns: 'many' } })
        );
        expect(wrongType.status).toBe(400);
    });

    it('rejects a secret-shaped field', async () => {
        asTenant('duelodds');
        const res = await put(
            '/api/swarm/apps/duelodds/profile',
            JSON.stringify({ agents: [{ role: 'a1', apiKey: 'leak' }] })
        );
        expect(res.status).toBe(400);
        expect((await res.json()).reason).toBe('invalid_profile');
    });

    it('rejects an appId that does not match the path, and accepts a matching one', async () => {
        asTenant('duelodds');
        const mismatch = await put(
            '/api/swarm/apps/duelodds/profile',
            JSON.stringify({ appId: 'ainvestor', displayName: 'x' })
        );
        expect(mismatch.status).toBe(400);
        expect((await mismatch.json()).reason).toBe('app_id_mismatch');

        const match = await put(
            '/api/swarm/apps/duelodds/profile',
            JSON.stringify({ appId: 'duelodds', displayName: 'DuelOdds P1' })
        );
        expect(match.status).toBe(200);
    });
});

afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
});
