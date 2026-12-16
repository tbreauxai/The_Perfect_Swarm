import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSwarmServer } from './app.ts';
import { MemoryCortex } from '../memory.ts';
import { observationsForApp } from '../feedback/probabilityCalibration.ts';

/**
 * POST /api/swarm/learning/grade-backfill
 * Grades one past date from real ESPN results; only completed games; a stored league-prefixed event id
 * matches the bare ESPN id on the board day before, on, or after the game_date; a row with no workflow
 * id is graded under the baseline label; idempotent.
 */
describe('POST /api/swarm/learning/grade-backfill', () => {
    let app: any;
    let patches: any[];
    let rows: any[];
    let boards: Map<string, any[]>;

    const DATE = '2026-12-13';
    const BOARDS = { previous: '20261212', same: '20261213', next: '20261214' };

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

    const judgmentRow = (eventId: string, workflowId: string | null) => ({
        event_id: eventId,
        status: 'judged',
        result: null,
        brier: null,
        workflow_id: workflowId,
        math_version: 'v2-math',
        win_prob_home_code: 0.7,
        sport: 'icehockey_nhl',
        home_team: 'Home Team',
        away_team: 'Away Team',
        likely_winner: 'Home Team'
    });

    const board = (league: string, day: string, events: any[]) => {
        boards.set(`${league}|${day}`, events);
    };

    function makeFetch() {
        return vi.fn(async (input: any, init?: any) => {
            const url = String(input);
            if (url.includes('site.api.espn.com')) {
                const match = url.match(/\/sports\/[^/]+\/([^/]+)\/scoreboard\?dates=(\d{8})/);
                const events = match ? boards.get(`${match[1]}|${match[2]}`) ?? [] : [];
                return new Response(JSON.stringify({ events }), { status: 200 });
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
        rows = [];
        boards = new Map();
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

    it('matches a league-prefixed id on the same board day and skips a completed event with no score', async () => {
        boards.set('nhl|20261213', [espnEvent('9001', true, 4, 2), espnEvent('9002', true, null, null)]);
        rows = [judgmentRow('nhl-9001', 'wf-backfill-nhl-9001'), judgmentRow('nhl-9002', 'wf-backfill-nhl-9002')];

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({
            date: DATE,
            judgmentsSeen: 2,
            graded: 1,
            baselineGraded: 0,
            skipped: 1,
            byOutcome: { win: 1, loss: 0, push: 0 },
            readOnly: false
        });
        expect(body.skippedReasons).toMatchObject({ not_final_in_espn: 1 });
        expect(patches).toHaveLength(1);
        expect(patches[0].eventId).toBe('nhl-9001');
        expect(patches[0].body.status).toBe('final');
        expect(patches[0].body.result).toMatchObject({ home_score: 4, away_score: 2, outcome: 'win' });
        expect(patches[0].body.brier).toBeCloseTo(0.09, 3);
    });

    it('matches a league-prefixed id on the previous board day', async () => {
        board('mens-college-basketball', BOARDS.previous, [espnEvent('401922235', true, 80, 70)]);
        rows = [judgmentRow('mens-college-basketball-401922235', 'wf-backfill-ncaab-401922235')];

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        const body = await res.json();
        expect(body).toMatchObject({ judgmentsSeen: 1, graded: 1, skipped: 0, byOutcome: { win: 1, loss: 0, push: 0 } });
        expect(patches).toHaveLength(1);
        expect(patches[0].eventId).toBe('mens-college-basketball-401922235');
        expect(patches[0].body.result).toMatchObject({ home_score: 80, away_score: 70 });
    });

    it('matches a league-prefixed id on the next board day', async () => {
        board('nhl', BOARDS.next, [espnEvent('9102', true, 1, 3)]);
        rows = [judgmentRow('nhl-9102', 'wf-backfill-nhl-9102')];

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        const body = await res.json();
        expect(body).toMatchObject({ graded: 1, byOutcome: { win: 0, loss: 1, push: 0 } });
        expect(patches[0].body.result).toMatchObject({ home_score: 1, away_score: 3, outcome: 'loss' });
    });

    it('skips an id present on no board day as no_espn_event', async () => {
        board('nhl', BOARDS.same, [espnEvent('9001', true, 4, 2)]);
        rows = [judgmentRow('nfl-9199', 'wf-backfill-nfl-9199')];

        const body = await (await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin')).json();
        expect(body).toMatchObject({ judgmentsSeen: 1, graded: 0, skipped: 1 });
        expect(body.skippedReasons).toMatchObject({ no_espn_event: 1 });
        expect(patches).toHaveLength(0);
    });

    it('skips a game ESPN has not finished as not_final_in_espn', async () => {
        board('nhl', BOARDS.same, [espnEvent('9103', false, null, null)]);
        rows = [judgmentRow('nhl-9103', 'wf-backfill-nhl-9103')];

        const body = await (await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin')).json();
        expect(body).toMatchObject({ graded: 0, skipped: 1 });
        expect(body.skippedReasons).toMatchObject({ not_final_in_espn: 1 });
        expect(patches).toHaveLength(0);
    });

    it('grades a row with no workflow id under the baseline label and leaves workflow_id NULL', async () => {
        board('nhl', BOARDS.same, [espnEvent('9301', true, 5, 2)]);
        rows = [judgmentRow('nhl-9301', null)];

        const body = await (await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin')).json();
        expect(body).toMatchObject({ judgmentsSeen: 1, graded: 1, baselineGraded: 1, skipped: 0 });
        expect(body.skippedReasons).not.toHaveProperty('missing_workflow_id');
        expect(patches).toHaveLength(1);
        expect(patches[0].eventId).toBe('nhl-9301');
        const baseline = observationsForApp('duelodds').filter((o: any) => o.workflowId === 'baseline:duelodds:nhl-9301');
        expect(baseline).toHaveLength(1);
        expect(baseline[0]).toMatchObject({ predictedProbability: 0.7, outcome: 1, appId: 'duelodds' });
        expect(rows[0].workflow_id).toBeNull();
    });

    it('a second call for the same date changes nothing', async () => {
        board('nhl', BOARDS.same, [espnEvent('9401', true, 3, 1)]);
        rows = [judgmentRow('nhl-9401', 'wf-backfill-nhl-9401'), judgmentRow('nhl-9402', 'wf-backfill-nhl-9402')];

        const first = await (await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin')).json();
        expect(first).toMatchObject({ judgmentsSeen: 2, graded: 1, skipped: 1 });
        expect(patches).toHaveLength(1);
        expect(observationsForApp('duelodds').filter((o: any) => o.workflowId === 'wf-backfill-nhl-9401')).toHaveLength(1);

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const second = await res.json();
        expect(second).toMatchObject({ judgmentsSeen: 2, graded: 0, skipped: 2, byOutcome: { win: 0, loss: 0, push: 0 } });
        expect(second.skippedReasons).toMatchObject({ already_graded: 1, no_espn_event: 1 });
        expect(patches).toHaveLength(1);
        expect(observationsForApp('duelodds').filter((o: any) => o.workflowId === 'wf-backfill-nhl-9401')).toHaveLength(1);
    });

    it('SWARM_FINAL_GRADE_READ_ONLY=1 records learning but does not patch game_judgments', async () => {
        vi.stubEnv('SWARM_FINAL_GRADE_READ_ONLY', '1');
        board('nhl', BOARDS.same, [espnEvent('9501', true, 2, 2)]);
        rows = [judgmentRow('nhl-9501', null)];

        const res = await post(`/api/swarm/learning/grade-backfill?date=${DATE}`, 'tok-admin');
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ graded: 1, baselineGraded: 1, readOnly: true });
        expect(patches).toHaveLength(0);
        expect(rows[0].status).toBe('judged');
    });
});
