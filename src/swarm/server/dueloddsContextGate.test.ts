import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { createSwarmServer } from '../server.ts';
import { MemoryCortex } from '../memory.ts';

/**
 * TEN-09: game context belongs to DuelOdds. A generic app with `analyze` must
 * get no context on any of the three fetch paths (store read on the normal
 * route, store read on slim-v1, on-demand Supabase fallback).
 */
describe('game-context capability gate', () => {
    let app: any;
    let fetchSpy: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'ainvestor:tok-a,duelodds:tok-d');
        vi.stubEnv('SWARM_ADMIN_APPS', 'perfect-swarm');
        vi.stubEnv('SUPABASE_URL', 'https://mock.supabase.co');
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 's');
        fetchSpy = vi.fn(async () => new Response('[]', { status: 200 }));
        vi.stubGlobal('fetch', fetchSpy);
        app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'ainvestor', isolatedStore: true }),
            defaultSettings: { appId: 'ainvestor' }
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    // Calibration hydration also reads Supabase, so assert on the game-context
    // endpoints only: the store RPC, the alias lookup and the event-scoped pull.
    const contextFetches = () =>
        fetchSpy.mock.calls
            .map(([input]) => String(input))
            .filter(
                (url) =>
                    url.includes('read_game_context_v1') ||
                    url.includes('canonical_game_aliases') ||
                    url.includes('event_id=in.(')
            );

    const postPath = (path: string, token: string, body: unknown) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${token}`
                },
                body: JSON.stringify(body)
            })
        );

    const post = (token: string, body: unknown) => postPath('/api/swarm/analyze', token, body);

    const slimBody = {
        payload: 'slim-v1',
        task: 'Judge nfl-1',
        date: '2026-11-06',
        eventIds: ['nfl-1'],
        sport: 'americanfootball_nfl'
    };

    it('denies the normal path before the store read', async () => {
        const res = await post('tok-a', {
            task: 'Analyze nfl-1',
            data: 'Raw odds only',
            eventIds: ['nfl-1'],
            date: '2026-11-06',
            sport: 'americanfootball_nfl'
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
            error: 'Game context disabled for this app',
            reason: 'forbidden_app',
            appId: 'ainvestor'
        });
        expect(contextFetches()).toEqual([]);
    });

    it('denies the stream normal path before the store read', async () => {
        const res = await postPath('/api/swarm/stream', 'tok-a', {
            task: 'Analyze nfl-1',
            data: 'Raw odds only',
            eventIds: ['nfl-1'],
            date: '2026-11-06',
            sport: 'americanfootball_nfl'
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
            error: 'Game context disabled for this app',
            reason: 'forbidden_app',
            appId: 'ainvestor'
        });
        expect(contextFetches()).toEqual([]);
    });

    it('denies the slim path before the store read', async () => {
        const res = await post('tok-a', {
            ...slimBody,
            retrievalContext: {
                version: 1,
                purpose: 'bet-chat',
                asOf: '2026-11-06T18:00:00.000Z',
                requiredContext: ['game'],
                groups: [{ sport: 'americanfootball_nfl', date: '2026-11-06', eventIds: ['nfl-1'] }]
            }
        });

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
            error: 'Game context disabled for this app',
            reason: 'forbidden_app',
            appId: 'ainvestor'
        });
        expect(contextFetches()).toEqual([]);
    });

    it('denies the slim on-demand fallback before the Supabase pull', async () => {
        const res = await post('tok-a', slimBody);

        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({
            error: 'Game context disabled for this app',
            reason: 'forbidden_app',
            appId: 'ainvestor'
        });
        expect(contextFetches()).toEqual([]);
    });

    it('lets DuelOdds reach the on-demand fallback, so the gate is capability-based', async () => {
        const res = await post('tok-d', slimBody);

        // Empty Supabase answer: the pull ran and failed closed.
        expect(res.status).toBe(422);
        expect((await res.json()).error).toBe('slim_pull_empty');
        expect(contextFetches().length).toBeGreaterThan(0);
    });
});
