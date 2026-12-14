import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSwarmServer } from './app.ts';
import { MemoryCortex } from '../memory.ts';
import { observationsForApp } from '../feedback/probabilityCalibration.ts';

/**
 * POST /api/swarm/learning/grade-backfill
 * Grades one past date from real ESPN results; only completed games; idempotent.
 */
describe('POST /api/swarm/learning/grade-backfill', () => {
    let app: any;
    let patches: any[];
    let rows: any[];

    const DATE = '2026-12-13';

    const espnEvent = (id: string, completed: boolean, home?: number | null, away?: number | null) => ({
        id,
        date: '2026-12-13T01:00:00Z',
        status: { type: { completed, name: completed ? 'STATUS_FINAL' : 'STATUS_SCHEDULED' } },
        competitions: [
            {
                competitors: [
                    { homeAway: 'home', team: { displayName: 'Home Team' }, score: home },
                    { homeAway: 'away', team: { displayName: 'Away Team' }, score: away }
                ]
            }
        ]
    });

    const judgmentRow = (eventId: string, workflowId: string) => ({
        event_id: eventId,
        status: 'judged',
        result: null,
        brier: null,
        workflow_id: workflowId,
        math_version: 'v2-math',
        win_prob_home_code: 0.7
    });

    function makeFetch() {
        return vi.fn(async (input: any, init?: any) => {
            const url = String(input);
            if (url.includes('site.api.espn.com')) {
                if (url.includes('/nhl/')) {
                    return new Response(
                        JSON.stringify({
                            events: [
                                espnEvent('9001', true, 4, 2),
                                // Completed, but ESPN returned no score: never grade it.
                                espnEvent('9002', true, null, null)
                            ]
                        }),
                        { status: 200 }
                    );
                }
                return new Response(JSON.stringify({ events: [] }), { status: 200 });
            }
            if (url.includes('/rest/v1/game_judgments')) {
                const method = String(init?.method || 'GET').toUpperCase();
                if (method === 'PATCH') {
                    const body = JSON.parse(String(init?.body || '{}'));
                    const eventId = decodeURIComponent(url.match(/event_id=eq\.([^&]+)/)?.[1] ?? '');
                    patches.push({ eventId, body });
                    rows = rows.map((row) =>
                        row.event_id === eventId
                            ? { ...row, status: body.status, result: body.result, brier: body.brier }
                            : row
                    );
                    return new Response(null, { status: 204 });
                }
                const onlyUnfinal = url.includes('status=neq.final');
                return new Response(JSON.stringify(onlyUnfinal ? rows.filter((r) => r.status !== 'final') : rows), {
                    status: 200
                });
            }
            return new Response('[]', { status: 200 });
        });
    }

    beforeEach(() => {
        vi.stubEnv('SWARM_APP_TOKENS', 'admin:tok-admin,duelodds:tok-d');
        vi.stubEnv('SWARM_ADMIN_APPS', 'admin');
        vi.stubEnv('SWARM_AUTH_DISABLED', 'false');
        vi.stubEnv('SUPABASE_URL', 'https://mock.supabase.co');
        vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
        vi.stubEnv('JUDGMENT_SCHEMA_V2', '1');
        patches = [];
        rows = [
            judgmentRow('nhl-9001', 'wf-backfill-nhl-9001'),
            judgmentRow('nhl-9002', 'wf-backfill-nhl-9002'),
            judgmentRow('nfl-9003', 'wf-backfill-nfl-9003')
        ];
        vi.stubGlobal('fetch', makeFetch());
        const cortex = new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true });
        app = createSwarmServer({ defaultCortex: cortex, defaultSettings: { appId: 'perfect-swarm' } });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const post = (path: string, token?: string) =>
        app.fetch(
            new Request(`http://localhost${path}`, {
                method: 'POST',
                headers: token ? { Authorization: `Bearer ${token}` } : {}
            })
        );

    it('returns 401 without a token', async () => {
        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`);
        expect(res.status).toBe(401);
    });

    it('returns 403 for a non-admin app', async () => {
        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-d');
        expect(res.status).toBe(403);
        expect((await res.json()).reason).toBe('admin_required');
    });

    it('returns 400 for a malformed date', async () => {
        const res = await post('/api/swarm/learning/grade-backfill?date=2026-13-40', 'tok-admin');
        expect(res.status).toBe(400);
        expect((await res.json()).reason).toBe('invalid_date');
    });

    it('grades only games ESPN reports as completed, and skips a missing score', async () => {
        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({
            date: DATE,
            judgmentsSeen: 3,
            graded: 1,
            skipped: 2,
            byOutcome: { win: 1, loss: 0, push: 0 },
            readOnly: false
        });
        expect(body.skippedReasons).toMatchObject({ not_final_in_espn: 1, no_espn_event: 1 });
        // Only the completed game is patched, with the real ESPN score.
        expect(patches).toHaveLength(1);
        expect(patches[0].eventId).toBe('nhl-9001');
        expect(patches[0].body.status).toBe('final');
        expect(patches[0].body.result).toMatchObject({ home_score: 4, away_score: 2, outcome: 'win' });
        expect(patches[0].body.brier).toBeCloseTo(0.09, 3);
    });

    it('a second call for the same date changes nothing', async () => {
        const first = await (await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin')).json();
        expect(first.graded).toBe(1);
        const before = observationsForApp('duelodds').filter(
            (o: any) => o.workflowId === 'wf-backfill-nhl-9001'
        ).length;
        expect(before).toBe(1);

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const second = await res.json();
        expect(second).toMatchObject({ judgmentsSeen: 3, graded: 0, skipped: 3, byOutcome: { win: 0, loss: 0, push: 0 } });
        expect(second.skippedReasons).toMatchObject({ already_graded: 1, not_final_in_espn: 1, no_espn_event: 1 });
        expect(patches).toHaveLength(1);
        const after = observationsForApp('duelodds').filter(
            (o: any) => o.workflowId === 'wf-backfill-nhl-9001'
        ).length;
        expect(after).toBe(1);
    });

    it('SWARM_FINAL_GRADE_READ_ONLY=1 records learning but does not patch game_judgments', async () => {
        vi.stubEnv('SWARM_FINAL_GRADE_READ_ONLY', '1');
        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ graded: 1, readOnly: true });
        expect(patches).toHaveLength(0);
    });
});
