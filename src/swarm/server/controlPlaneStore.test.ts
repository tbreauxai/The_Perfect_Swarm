import { describe, expect, it } from 'vitest';
import {
    ControlPlaneStore,
    ControlPlaneStoreError,
    createControlPlaneStore,
    type GuardrailUpsertInput,
    type SwarmEvalRunRow,
    type SwarmGuardrailRow,
    type SwarmLearningPromotionRow,
    type SwarmSkillPackRow
} from './controlPlaneStore.ts';

const baseEnv = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key'
};

const GUARDRAIL_ID = '11111111-1111-1111-1111-111111111111';
const EVAL_RUN_A_ID = '22222222-2222-4222-8222-222222222222';
const EVAL_RUN_B_ID = '33333333-3333-4333-8333-333333333333';
const EVAL_RUN_C_ID = '44444444-4444-4444-8444-444444444444';

function guardrailRow(overrides: Partial<SwarmGuardrailRow> = {}): SwarmGuardrailRow {
    return {
        id: GUARDRAIL_ID,
        app_id: 'duelodds',
        domain: 'sports_analytics',
        rule: 'Never back a taxed parlay leg.',
        trigger_condition: 'parlay legs > 1 and odds taxed',
        verification_check: 'leg count and price check',
        severity: 'warning',
        confidence: 0.7,
        occurrences: 3,
        source_feedback_ids: ['fb-1'],
        status: 'candidate',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

function skillPackRow(overrides: Partial<SwarmSkillPackRow> = {}): SwarmSkillPackRow {
    return {
        skill_id: 'parlay-guard',
        version: '1.0.0',
        app_scope: ['duelodds'],
        domains: ['sports_analytics'],
        triggers: [{ type: 'intent', value: 'parlay' }],
        allowed_tools: ['get_game_board'],
        delegation_roles: ['analyst'],
        verification_rules: [{ check: 'leg_count', max: 2 }],
        playbook_markdown: '# Playbook',
        checksum: 'sha256:abc',
        status: 'candidate',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

function promotionRow(overrides: Partial<SwarmLearningPromotionRow> = {}): SwarmLearningPromotionRow {
    return {
        candidate_id: 'cand-1',
        app_id: 'duelodds',
        kind: 'policy',
        candidate_payload: { threshold: 0.6 },
        eval_run_id: EVAL_RUN_A_ID,
        eval_pass_rate: 0.8,
        baseline_pass_rate: 0.7,
        status: 'shadow',
        previous_live_snapshot: null,
        actor: 'operator',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

function evalRunRow(overrides: Partial<SwarmEvalRunRow> = {}): SwarmEvalRunRow {
    return {
        id: EVAL_RUN_A_ID,
        app_id: 'duelodds',
        suite_version: 'v1',
        candidate_id: 'cand-1',
        total: 5,
        passed: 4,
        pass_rate: 0.8,
        metrics: { delta: 0.12 },
        results: [{ caseId: 'c1', pass: true }],
        created_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

interface RecordedCall {
    url: string;
    method: string;
    body: unknown;
    headers: Record<string, string>;
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

function makeFetch(handler: (call: RecordedCall) => Response | Promise<Response>) {
    const calls: RecordedCall[] = [];
    const fetchFn = (async (input: any, init?: any) => {
        const call: RecordedCall = {
            url: String(input),
            method: String(init?.method || 'GET'),
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
            headers: (init?.headers || {}) as Record<string, string>
        };
        calls.push(call);
        return handler(call);
    }) as unknown as typeof fetch;
    return { calls, fetchFn };
}

describe('ControlPlaneStore', () => {
    it('reuses existing Supabase env config and fails closed without it', async () => {
        const { calls, fetchFn } = makeFetch(() => jsonResponse([guardrailRow()]));

        const unconfigured = new ControlPlaneStore({ env: {}, fetchFn });
        expect(unconfigured.isConfigured()).toBe(false);
        await expect(unconfigured.listGuardrails('duelodds')).rejects.toMatchObject({
            code: 'control_plane_store_unavailable'
        });
        expect(calls).toHaveLength(0);

        const store = createControlPlaneStore({ env: baseEnv, fetchFn });
        expect(store.isConfigured()).toBe(true);
        const rows = await store.listGuardrails('duelodds');
        expect(rows).toHaveLength(1);
        expect(calls[0]?.url).toBe(
            'https://example.supabase.co/rest/v1/swarm_guardrails?select=*&app_id=eq.duelodds&order=created_at.desc&limit=200'
        );
        expect(calls[0]?.headers.apikey).toBe('service-role-key');
        expect(calls[0]?.headers.Authorization).toBe('Bearer service-role-key');
    });

    it('caches per app, filters guardrails in memory, and returns isolated copies', async () => {
        const { calls, fetchFn } = makeFetch(() =>
            jsonResponse([
                guardrailRow(),
                guardrailRow({ id: 'id-2', domain: 'financial_timeseries', status: 'live' })
            ])
        );
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn });

        const first = await store.listGuardrails('duelodds');
        expect(first).toHaveLength(2);
        first[0]!.rule = 'mutated';
        const live = await store.listGuardrails('duelodds', {
            domain: 'financial_timeseries',
            status: 'live'
        });
        expect(calls).toHaveLength(1);
        expect(live.map((row) => row.id)).toEqual(['id-2']);

        const fresh = await store.listGuardrails('duelodds', { fresh: true });
        expect(calls).toHaveLength(2);
        expect(fresh[0]?.rule).toBe('Never back a taxed parlay leg.');
    });

    it('bounds cache entries, expires entries by TTL, and caps rows per app', async () => {
        let clock = 1_000;
        const { calls, fetchFn } = makeFetch((call) => {
            const match = call.url.match(/app_id=eq\.([^&]+)/);
            const appId = match?.[1] ? decodeURIComponent(match[1]) : 'unknown';
            return jsonResponse(
                Array.from({ length: 30 }, (_, index) => guardrailRow({ id: `${appId}-${index}`, app_id: appId }))
            );
        });
        const store = new ControlPlaneStore({
            env: baseEnv,
            fetchFn,
            cacheTtlMs: 1_000,
            maxCachedApps: 2,
            maxRowsPerApp: 25,
            now: () => clock
        });

        const first = await store.listGuardrails('app-a');
        expect(first).toHaveLength(25);
        expect(calls[0]?.url).toContain('limit=25');
        await store.listGuardrails('app-a');
        expect(calls).toHaveLength(1);

        await store.listGuardrails('app-b');
        await store.listGuardrails('app-c');
        expect(calls).toHaveLength(3);

        // app-a was evicted by app-c, so it loads again.
        await store.listGuardrails('app-a');
        expect(calls).toHaveLength(4);

        clock += 1_001;
        await store.listGuardrails('app-a');
        expect(calls).toHaveLength(5);
    });

    it('upserts and patches guardrails with cache invalidation', async () => {
        let mode: 'normal' | 'empty' = 'normal';
        const { calls, fetchFn } = makeFetch((call) => {
            if (call.method === 'POST') {
                return jsonResponse([guardrailRow({ status: 'candidate' })], 201);
            }
            if (call.method === 'PATCH') {
                if (mode === 'empty') return jsonResponse([]);
                return jsonResponse([guardrailRow({ status: 'live' })]);
            }
            return jsonResponse([guardrailRow()]);
        });
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn, now: () => 5_000 });

        await store.listGuardrails('duelodds');
        expect(calls).toHaveLength(1);

        const created = await store.upsertGuardrail({
            app_id: 'duelodds',
            domain: 'sports_analytics',
            rule: 'Rule',
            trigger_condition: 'cond',
            verification_check: 'check',
            source_feedback_ids: ['fb-1']
        });
        expect(created.status).toBe('candidate');
        const post = calls[1]!;
        expect(post.method).toBe('POST');
        expect(post.url).toBe('https://example.supabase.co/rest/v1/swarm_guardrails');
        expect(post.headers.Prefer).toBe('return=representation');
        expect(post.body).not.toHaveProperty('id');
        expect(post.body).toMatchObject({
            app_id: 'duelodds',
            source_feedback_ids: ['fb-1'],
            updated_at: '1970-01-01T00:00:05.000Z'
        });

        // The upsert cleared the app cache, so the next list hits the network.
        await store.listGuardrails('duelodds');
        expect(calls).toHaveLength(3);

        const updated = await store.updateGuardrail('duelodds', GUARDRAIL_ID, { status: 'live' });
        expect(updated.status).toBe('live');
        const patch = calls[3]!;
        expect(patch.method).toBe('PATCH');
        expect(patch.url).toContain(`/rest/v1/swarm_guardrails?id=eq.${GUARDRAIL_ID}&app_id=eq.duelodds`);
        expect(patch.body).toMatchObject({
            status: 'live',
            updated_at: '1970-01-01T00:00:05.000Z'
        });

        mode = 'empty';
        await expect(store.updateGuardrail('duelodds', 'missing', { status: 'retired' })).rejects.toMatchObject({
            code: 'control_plane_store_not_found'
        });
    });

    it('scopes guardrail and promotion upserts by app_id so rows cannot move apps', async () => {
        const { calls, fetchFn } = makeFetch((call) => {
            if (call.method === 'PATCH') {
                if (call.url.includes('swarm_guardrails') && call.url.includes('app_id=eq.duelodds')) {
                    return jsonResponse([guardrailRow({ status: 'live' })]);
                }
                if (call.url.includes('swarm_learning_promotions')) return jsonResponse([]);
                return jsonResponse([]);
            }
            if (call.method === 'POST' && call.url.includes('swarm_guardrails')) {
                return new Response('duplicate key value violates unique constraint', { status: 409 });
            }
            if (call.method === 'POST' && call.url.includes('swarm_learning_promotions')) {
                return jsonResponse([promotionRow()], 201);
            }
            return jsonResponse([]);
        });
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn });

        const guardrail = await store.upsertGuardrail({
            id: GUARDRAIL_ID,
            app_id: 'duelodds',
            domain: 'sports_analytics',
            rule: 'Rule',
            trigger_condition: 'cond',
            verification_check: 'check',
            status: 'live'
        });
        expect(guardrail.status).toBe('live');
        expect(calls[0]?.method).toBe('PATCH');
        expect(calls[0]?.url).toContain(`/rest/v1/swarm_guardrails?id=eq.${GUARDRAIL_ID}&app_id=eq.duelodds`);
        expect(calls).toHaveLength(1);

        await expect(
            store.upsertGuardrail({
                id: GUARDRAIL_ID,
                app_id: 'other-app',
                domain: 'sports_analytics',
                rule: 'Rule',
                trigger_condition: 'cond',
                verification_check: 'check'
            })
        ).rejects.toMatchObject({ code: 'control_plane_store_http_error', status: 409 });
        expect(calls[1]?.method).toBe('PATCH');
        expect(calls[1]?.url).toContain(`id=eq.${GUARDRAIL_ID}&app_id=eq.other-app`);
        expect(calls[2]?.method).toBe('POST');
        expect(calls[2]?.url).toBe('https://example.supabase.co/rest/v1/swarm_guardrails');
        expect(calls[2]?.body).toMatchObject({ id: GUARDRAIL_ID, app_id: 'other-app' });

        const promotion = await store.upsertPromotion({
            candidate_id: 'cand-1',
            app_id: 'duelodds',
            kind: 'policy',
            candidate_payload: { threshold: 0.6 },
            eval_run_id: EVAL_RUN_A_ID
        });
        expect(promotion.status).toBe('shadow');
        const promoPatch = calls[3]!;
        expect(promoPatch.method).toBe('PATCH');
        expect(promoPatch.url).toContain(
            '/rest/v1/swarm_learning_promotions?candidate_id=eq.cand-1&app_id=eq.duelodds'
        );
        const promoPost = calls[4]!;
        expect(promoPost.method).toBe('POST');
        expect(promoPost.url).toBe('https://example.supabase.co/rest/v1/swarm_learning_promotions');
        expect(promoPost.headers.Prefer).toBe('return=representation');
        expect(promoPost.body).toMatchObject({
            candidate_id: 'cand-1',
            app_id: 'duelodds',
            kind: 'policy',
            eval_run_id: EVAL_RUN_A_ID
        });
    });

    it('stores skill packs with app-scoped reads, status updates, and cross-app invalidation', async () => {
        const duelPack = skillPackRow();
        const otherPack = skillPackRow({ skill_id: 'other', app_scope: ['ainvestor'], status: 'live' });
        const { calls, fetchFn } = makeFetch((call) => {
            if (call.method === 'POST') return jsonResponse([duelPack], 201);
            if (call.method === 'PATCH') return jsonResponse([skillPackRow({ status: 'live' })]);
            if (call.url.includes('skill_id=eq.parlay-guard')) return jsonResponse([duelPack]);
            const scope = new URL(call.url).searchParams.get('app_scope');
            if (scope === 'cs.["duelodds"]') return jsonResponse([duelPack]);
            if (scope === 'cs.["ainvestor"]') return jsonResponse([otherPack]);
            return jsonResponse([duelPack, otherPack]);
        });
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn });

        const forDuelodds = await store.listSkillPacks({ appId: 'duelodds' });
        expect(forDuelodds.map((pack) => pack.skill_id)).toEqual(['parlay-guard']);
        const firstUrl = new URL(calls[0]!.url);
        expect(firstUrl.pathname).toBe('/rest/v1/swarm_skill_packs');
        expect(firstUrl.searchParams.get('app_scope')).toBe('cs.["duelodds"]');
        expect(firstUrl.searchParams.get('order')).toBe('skill_id.asc,version.asc');
        expect(firstUrl.searchParams.get('limit')).toBe('200');

        const live = await store.listSkillPacks({ appId: 'duelodds', status: 'live' });
        expect(live).toHaveLength(0);
        expect(calls).toHaveLength(1);

        const forOther = await store.listSkillPacks({ appId: 'ainvestor' });
        expect(forOther.map((pack) => pack.skill_id)).toEqual(['other']);
        expect(calls).toHaveLength(2);

        const single = await store.getSkillPack('parlay-guard', '1.0.0');
        expect(single?.checksum).toBe('sha256:abc');
        expect(calls[2]?.url).toContain('skill_id=eq.parlay-guard&version=eq.1.0.0&limit=1');

        const saved = await store.upsertSkillPack({
            skill_id: 'parlay-guard',
            version: '1.0.0',
            app_scope: ['duelodds'],
            playbook_markdown: '# Playbook',
            checksum: 'sha256:abc'
        });
        expect(saved.skill_id).toBe('parlay-guard');
        const post = calls[3]!;
        expect(post.url).toContain('/rest/v1/swarm_skill_packs?on_conflict=skill_id,version');
        expect(post.headers.Prefer).toBe('resolution=merge-duplicates,return=representation');
        expect(post.body).toMatchObject({
            skill_id: 'parlay-guard',
            version: '1.0.0',
            checksum: 'sha256:abc'
        });

        // The write cleared cached skill packs for every app bucket.
        await store.listSkillPacks({ appId: 'duelodds' });
        await store.listSkillPacks({ appId: 'ainvestor' });
        expect(calls).toHaveLength(6);

        const promoted = await store.updateSkillPackStatus('parlay-guard', '1.0.0', 'live');
        expect(promoted.status).toBe('live');
        expect(calls[6]?.method).toBe('PATCH');
        expect(calls[6]?.url).toContain(
            '/rest/v1/swarm_skill_packs?skill_id=eq.parlay-guard&version=eq.1.0.0'
        );
        expect(calls[6]?.body).toMatchObject({ status: 'live' });

        await store.listSkillPacks({ appId: 'duelodds' });
        expect(calls).toHaveLength(8);
    });

    it('stores promotions and eval runs, updates promotion status, and filters by candidate', async () => {
        let promotionExists = false;
        const promo = promotionRow();
        const promoNullRates = promotionRow({
            candidate_id: 'cand-2',
            eval_run_id: null,
            eval_pass_rate: null,
            baseline_pass_rate: null
        });
        const runA = evalRunRow();
        const runB = evalRunRow({
            id: EVAL_RUN_B_ID,
            candidate_id: 'cand-2',
            passed: 5,
            pass_rate: 1,
            created_at: '2026-12-15T00:00:00.000Z'
        });
        const runC = evalRunRow({
            id: EVAL_RUN_C_ID,
            candidate_id: null,
            created_at: '2026-12-14T00:00:00.000Z'
        });
        const { calls, fetchFn } = makeFetch((call) => {
            if (call.url.includes('swarm_learning_promotions')) {
                if (call.method === 'PATCH') {
                    return jsonResponse(
                        promotionExists
                            ? [promotionRow({ status: 'promoted', eval_pass_rate: 0.8 })]
                            : []
                    );
                }
                if (call.method === 'POST') {
                    promotionExists = true;
                    return jsonResponse([promo], 201);
                }
                return jsonResponse([promo, promoNullRates]);
            }
            if (call.url.includes('swarm_eval_runs')) {
                if (call.method === 'POST') return jsonResponse([runA], 201);
                if (call.url.includes(`id=eq.${EVAL_RUN_A_ID}`)) return jsonResponse([runA]);
                return jsonResponse([runA, runB, runC]);
            }
            return jsonResponse([]);
        });
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn });

        const promotions = await store.listPromotions('duelodds', { status: 'shadow', kind: 'policy' });
        expect(promotions.map((row) => row.candidate_id)).toEqual(['cand-1', 'cand-2']);
        expect(promotions[1]?.eval_pass_rate).toBeNull();

        const savedPromo = await store.upsertPromotion({
            candidate_id: 'cand-1',
            app_id: 'duelodds',
            kind: 'policy',
            candidate_payload: { threshold: 0.6 },
            eval_run_id: EVAL_RUN_A_ID
        });
        expect(savedPromo.status).toBe('shadow');
        expect(calls[1]?.method).toBe('PATCH');
        expect(calls[1]?.url).toContain(
            '/rest/v1/swarm_learning_promotions?candidate_id=eq.cand-1&app_id=eq.duelodds'
        );
        expect(calls[2]?.method).toBe('POST');
        expect(calls[2]?.url).toBe('https://example.supabase.co/rest/v1/swarm_learning_promotions');
        expect(calls[2]?.body).toMatchObject({
            candidate_id: 'cand-1',
            kind: 'policy',
            eval_run_id: EVAL_RUN_A_ID
        });

        // Upsert invalidated the app's promotion cache.
        await store.listPromotions('duelodds');
        expect(calls).toHaveLength(4);

        const updated = await store.updatePromotion('duelodds', 'cand-1', {
            status: 'promoted',
            eval_pass_rate: 0.8
        });
        expect(updated.status).toBe('promoted');
        expect(calls[4]?.method).toBe('PATCH');
        expect(calls[4]?.url).toContain(
            '/rest/v1/swarm_learning_promotions?candidate_id=eq.cand-1&app_id=eq.duelodds'
        );
        expect(calls[4]?.body).toMatchObject({ status: 'promoted', eval_pass_rate: 0.8 });

        expect(await store.getPromotion('cand-1')).toMatchObject({ candidate_id: 'cand-1' });

        const runs = await store.listEvalRuns('duelodds', { candidateId: 'cand-2', limit: 5 });
        expect(runs.map((row) => row.id)).toEqual([EVAL_RUN_B_ID]);
        const allRuns = await store.listEvalRuns('duelodds');
        expect(allRuns).toHaveLength(3);
        expect(allRuns[2]?.candidate_id).toBeNull();

        const recorded = await store.recordEvalRun({
            app_id: 'duelodds',
            suite_version: 'v1',
            candidate_id: 'cand-1',
            total: 5,
            passed: 4,
            pass_rate: 0.8,
            metrics: { delta: 0.12 },
            results: [{ caseId: 'c1', pass: true }]
        });
        expect(recorded.id).toBe(EVAL_RUN_A_ID);
        const runPost = calls.find((call) => call.method === 'POST' && call.url.includes('swarm_eval_runs'));
        expect(runPost?.headers.Prefer).toBe('return=representation');
        expect(await store.getEvalRun(EVAL_RUN_A_ID)).toMatchObject({ id: EVAL_RUN_A_ID });
    });

    it('rejects invalid input before any network call', async () => {
        const { calls, fetchFn } = makeFetch(() => jsonResponse([]));
        const store = new ControlPlaneStore({ env: baseEnv, fetchFn });

        const invalidGuardrail = {
            app_id: '',
            domain: 'd',
            rule: 'r',
            trigger_condition: 't',
            verification_check: 'v'
        } as GuardrailUpsertInput;
        await expect(store.upsertGuardrail(invalidGuardrail)).rejects.toMatchObject({
            code: 'control_plane_store_validation'
        });
        await expect(
            store.upsertGuardrail({
                id: 'not-a-uuid',
                app_id: 'duelodds',
                domain: 'd',
                rule: 'r',
                trigger_condition: 't',
                verification_check: 'v'
            })
        ).rejects.toMatchObject({ code: 'control_plane_store_validation' });
        await expect(
            store.upsertPromotion({
                candidate_id: 'cand-1',
                app_id: 'duelodds',
                kind: 'policy',
                eval_run_id: 'not-a-uuid'
            })
        ).rejects.toMatchObject({ code: 'control_plane_store_validation' });
        await expect(
            store.recordEvalRun({
                app_id: 'duelodds',
                suite_version: 'v1',
                total: 2,
                passed: 3,
                pass_rate: 1.5
            })
        ).rejects.toMatchObject({ code: 'control_plane_store_validation' });
        await expect(store.updateGuardrail('duelodds', 'g-1', { status: 'bogus' as any })).rejects.toMatchObject({
            code: 'control_plane_store_validation'
        });
        await expect(store.updatePromotion('duelodds', 'cand-1', {})).rejects.toMatchObject({
            code: 'control_plane_store_validation'
        });
        expect(calls).toHaveLength(0);
    });

    it('maps request and payload failures to typed errors', async () => {
        const { fetchFn: failingFetch } = makeFetch(() => new Response('boom', { status: 500 }));
        const failing = new ControlPlaneStore({ env: baseEnv, fetchFn: failingFetch });
        await expect(failing.listGuardrails('duelodds')).rejects.toBeInstanceOf(ControlPlaneStoreError);
        await expect(failing.listGuardrails('duelodds')).rejects.toMatchObject({
            code: 'control_plane_store_http_error',
            status: 500
        });

        const { fetchFn: badFetch } = makeFetch(() => jsonResponse([{ id: 1 }]));
        const bad = new ControlPlaneStore({ env: baseEnv, fetchFn: badFetch });
        await expect(bad.listGuardrails('duelodds')).rejects.toMatchObject({
            code: 'control_plane_store_bad_payload'
        });

        const { fetchFn: offlineFetch } = makeFetch(() => {
            throw new Error('network down');
        });
        const offline = new ControlPlaneStore({ env: baseEnv, fetchFn: offlineFetch });
        await expect(offline.listPromotions('duelodds')).rejects.toMatchObject({
            code: 'control_plane_store_unreachable'
        });

        const { fetchFn: emptyFetch } = makeFetch(() => jsonResponse([]));
        const empty = new ControlPlaneStore({ env: baseEnv, fetchFn: emptyFetch });
        expect(await empty.getSkillPack('missing', '1')).toBeNull();
        expect(await empty.getPromotion('missing')).toBeNull();
        expect(await empty.getEvalRun('missing')).toBeNull();
    });
});
