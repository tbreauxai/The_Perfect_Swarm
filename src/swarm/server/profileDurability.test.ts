import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSwarmServer } from './app.ts';
import {
    AppProfileStore,
    ProfileStore,
    ProfileStoreUnavailableError,
    SupabaseProfileStore,
    createProfileBackend
} from './appProfileStore.ts';
import { createSafeDefaultProfile } from '../appProfiles.ts';

const dirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'swarm-profile-durability-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

const healthyCortex = { isAvailable: true } as any;
const degradedCortex = { isAvailable: false } as any;

describe('durable profile store', () => {
    it('restores the previous record when a file write fails', () => {
        const file = join(tempDir(), 'profiles.json');
        const seeded = new AppProfileStore({ filePath: file, env: {} });
        seeded.update('ainvestor', { displayName: 'Saved Before' });
        const before = readFileSync(file, 'utf8');

        const failing = new AppProfileStore({
            filePath: file,
            env: {},
            writeText: () => {
                throw new Error('disk full');
            }
        });
        expect(failing.get('ainvestor').displayName).toBe('Saved Before');
        expect(() => failing.update('ainvestor', { displayName: 'Lost' })).toThrow(ProfileStoreUnavailableError);
        expect(failing.get('ainvestor').displayName).toBe('Saved Before');
        // The durable record is untouched, not just the cache.
        expect(readFileSync(file, 'utf8')).toBe(before);
    });

    it('restores the previous Supabase record when a save fails', async () => {
        const saved = { ...createSafeDefaultProfile('ainvestor'), displayName: 'Saved In DB' };
        const fetchFn = async (_url: any, init?: any) => {
            if (init?.method === 'POST') return new Response('write failed', { status: 500 });
            return new Response(JSON.stringify([{ app_id: 'ainvestor', profile: saved }]), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        };
        const store = new SupabaseProfileStore({
            url: 'https://example.supabase.co',
            serviceKey: 'service-role',
            fetchFn: fetchFn as any
        });
        await store.initialize();
        expect(store.get('ainvestor')?.displayName).toBe('Saved In DB');

        await expect(store.update('ainvestor', { displayName: 'Lost' }))
            .rejects.toBeInstanceOf(ProfileStoreUnavailableError);
        expect(store.get('ainvestor')?.displayName).toBe('Saved In DB');
    });

    it('commits a Supabase save only after the 2xx reply', async () => {
        const calls: Array<{ url: string; init: any }> = [];
        const fetchFn = async (url: any, init?: any) => {
            calls.push({ url: String(url), init });
            if (init?.method === 'POST') return new Response('', { status: 201 });
            return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
        };
        const store = new SupabaseProfileStore({
            url: 'https://example.supabase.co',
            serviceKey: 'service-role',
            fetchFn: fetchFn as any
        });
        await store.initialize();
        const profile = await store.update('ainvestor', { displayName: 'New' });

        expect(profile.displayName).toBe('New');
        expect(store.get('ainvestor')?.displayName).toBe('New');
        const post = calls.find((call) => call.init?.method === 'POST');
        expect(post?.url).toContain('/rest/v1/swarm_app_profiles?on_conflict=app_id');
    });

    it('uses apikey only for new sb_secret_ keys and both headers for legacy JWT keys', async () => {
        const calls: Array<{ method: string; headers: Record<string, string> }> = [];
        const fetchFn = async (_url: any, init?: any) => {
            calls.push({ method: init?.method || 'GET', headers: { ...(init?.headers || {}) } });
            return new Response(JSON.stringify([]), {
                status: 200,
                headers: { 'Content-Type': 'application/json' }
            });
        };

        const opaqueStore = new SupabaseProfileStore({
            url: 'https://example.supabase.co',
            serviceKey: 'sb_secret_test_key',
            fetchFn: fetchFn as any
        });
        await opaqueStore.initialize();
        expect(await opaqueStore.readiness()).toEqual({ ok: true });
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
            expect(call.headers.apikey).toBe('sb_secret_test_key');
            expect(call.headers.Authorization).toBeUndefined();
        }

        calls.length = 0;
        const legacyKey = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.c2lnbmF0dXJl';
        const legacyStore = new SupabaseProfileStore({
            url: 'https://example.supabase.co',
            serviceKey: legacyKey,
            fetchFn: fetchFn as any
        });
        await legacyStore.initialize();
        expect(await legacyStore.readiness()).toEqual({ ok: true });
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) {
            expect(call.headers.apikey).toBe(legacyKey);
            expect(call.headers.Authorization).toBe(`Bearer ${legacyKey}`);
        }
    });

    it('picks the configured backend', () => {
        expect(createProfileBackend({ SWARM_PROFILE_STORE: 'memory' }).kind).toBe('memory');
        expect(createProfileBackend({ SWARM_APP_PROFILES_PATH: join(tempDir(), 'p.json') }).kind).toBe('file');
        expect(
            createProfileBackend({
                SWARM_PROFILE_STORE: 'supabase',
                SUPABASE_URL: 'https://example.supabase.co',
                SUPABASE_SERVICE_ROLE_KEY: 'service-role'
            }).kind
        ).toBe('supabase');
        // A Supabase request without credentials falls back to the file store.
        expect(createProfileBackend({ SWARM_PROFILE_STORE: 'supabase' }).kind).toBe('memory');
    });
});

describe('/api/ready', () => {
    it('returns 503 while the profile store is degraded', async () => {
        const app = createSwarmServer({
            defaultCortex: healthyCortex,
            profileStore: new ProfileStore(new AppProfileStore({ filePath: '', env: {} }))
        });
        const res = await app.request('/api/ready');
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.status).toBe('degraded');
        expect(body.profiles).toBe('degraded');
        expect(body.profileReason).toBe('no_persistent_profile_path');
        expect(body.cortex).toBe('ready');

        // The keep-awake health route stays 200 but reports the same profile state.
        const health = await app.request('/api/health');
        expect(health.status).toBe(200);
        const healthBody = await health.json();
        expect(healthBody.profiles).toBe('degraded');
    });

    it('keeps /api/health and /api/ready profiles aligned when Supabase returns 401', async () => {
        const fetchFn = async () =>
            new Response(JSON.stringify({ message: 'Invalid API key' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' }
            });
        const app = createSwarmServer({
            defaultCortex: healthyCortex,
            profileStore: new ProfileStore(
                new SupabaseProfileStore({
                    url: 'https://example.supabase.co',
                    serviceKey: 'sb_secret_test_key',
                    fetchFn: fetchFn as any
                })
            )
        });

        const health = await app.request('/api/health');
        expect(health.status).toBe(200);
        expect((await health.json()).profiles).toBe('degraded');

        const ready = await app.request('/api/ready');
        expect(ready.status).toBe(503);
        const readyBody = await ready.json();
        expect(readyBody.profiles).toBe('degraded');
        expect(readyBody.profileReason).toBe('profile_store_http_401');
    });

    it('returns 503 while the cortex is unusable', async () => {
        const app = createSwarmServer({
            defaultCortex: degradedCortex,
            profileStore: new ProfileStore(new AppProfileStore({ filePath: join(tempDir(), 'p.json'), env: {} }))
        });
        const res = await app.request('/api/ready');
        expect(res.status).toBe(503);
        const body = await res.json();
        expect(body.cortex).toBe('degraded');
        expect(body.cortexReason).toBe('cortex_unavailable');
    });

    it('returns 200 when the store and cortex are usable', async () => {
        const app = createSwarmServer({
            defaultCortex: healthyCortex,
            profileStore: new ProfileStore(new AppProfileStore({ filePath: join(tempDir(), 'p.json'), env: {} }))
        });
        const res = await app.request('/api/ready');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toEqual({ status: 'ready', profiles: 'ready', cortex: 'ready' });

        const health = await app.request('/api/health');
        expect(health.status).toBe(200);
        expect((await health.json()).profiles).toBe('ready');
    });
});
