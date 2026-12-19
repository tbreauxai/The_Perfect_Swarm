import { describe, expect, it, vi } from 'vitest';
import { loadControlPlanePromptContext } from './controlPlaneReadPath.ts';

const baseEnv = {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-key'
};

function guardrailRow(overrides: Record<string, unknown> = {}) {
    return {
        id: '11111111-1111-4111-8111-111111111111',
        app_id: 'duelodds',
        domain: 'product_cohort_analytics',
        rule: 'Never back a taxed parlay leg.',
        trigger_condition: 'parlay legs > 1 and odds taxed',
        verification_check: 'leg count and price check',
        severity: 'high',
        confidence: 0.8,
        occurrences: 3,
        source_feedback_ids: ['fb-1'],
        status: 'live',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

function skillPackRow(overrides: Record<string, unknown> = {}) {
    return {
        skill_id: 'parlay-guard',
        version: '1.0.0',
        app_scope: ['duelodds'],
        domains: ['product_cohort_analytics'],
        triggers: [{ type: 'intent', value: 'parlay' }],
        allowed_tools: ['get_game_board'],
        delegation_roles: ['analyst'],
        verification_rules: [{ check: 'leg_count', max: 2 }],
        playbook_markdown: '# Playbook\nCap parlay legs at two unless caller allows more.',
        checksum: 'sha256:abc',
        status: 'live',
        created_at: '2026-12-16T00:00:00.000Z',
        updated_at: '2026-12-16T00:00:00.000Z',
        ...overrides
    };
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' }
    });
}

describe('controlPlaneReadPath', () => {
    it('applies only live matching guardrails and skill packs through ControlPlaneStore reads', async () => {
        const calls: Array<{ url: string; method: string }> = [];
        const fetchFn = vi.fn(async (input: any, init?: any) => {
            const url = String(input);
            calls.push({ url, method: String(init?.method || 'GET') });
            if (url.includes('/rest/v1/swarm_guardrails')) {
                return jsonResponse([
                    guardrailRow(),
                    guardrailRow({ id: '22222222-2222-4222-8222-222222222222', rule: 'Candidate rule', status: 'candidate' }),
                    guardrailRow({ id: '33333333-3333-4333-8333-333333333333', rule: 'Retired rule', status: 'retired' }),
                    guardrailRow({ id: '44444444-4444-4444-8444-444444444444', domain: 'finance', rule: 'Other domain rule' })
                ]);
            }
            if (url.includes('/rest/v1/swarm_skill_packs')) {
                return jsonResponse([
                    skillPackRow(),
                    skillPackRow({ skill_id: 'candidate-pack', status: 'candidate' }),
                    skillPackRow({ skill_id: 'other-domain-pack', domains: ['finance'] })
                ]);
            }
            return jsonResponse([]);
        });

        const context = await loadControlPlanePromptContext({
            appId: 'duelodds',
            domain: 'product_cohort_analytics',
            env: baseEnv,
            fetchFn: fetchFn as unknown as typeof fetch
        });

        expect(context.guardrails).toHaveLength(1);
        expect(context.guardrails[0]?.rule).toBe('Never back a taxed parlay leg.');
        expect(context.guardrails[0]?.severity).toBe('high');
        expect(context.skillPacks.map((pack) => pack.skill_id)).toEqual(['parlay-guard']);
        expect(context.promptBlock).toContain('Never back a taxed parlay leg.');
        expect(context.promptBlock).toContain('leg count and price check');
        expect(context.promptBlock).toContain('parlay-guard@1.0.0');
        expect(context.promptBlock).toContain('Cap parlay legs at two');
        expect(context.promptBlock).not.toContain('Candidate rule');
        expect(context.promptBlock).not.toContain('Retired rule');
        expect(context.promptBlock).not.toContain('Other domain rule');
        expect(context.promptBlock).not.toContain('candidate-pack');
        expect(context.promptBlock).not.toContain('other-domain-pack');

        expect(calls).toHaveLength(2);
        expect(calls.every((call) => call.method === 'GET')).toBe(true);
        expect(calls[0]?.url).toContain('/rest/v1/swarm_guardrails?select=*&app_id=eq.duelodds');
        expect(calls[1]?.url).toContain('/rest/v1/swarm_skill_packs?select=*');
        expect(calls[1]?.url).toContain('app_scope=cs.%5B%22duelodds%22%5D');
    });

    it('returns the safe empty default when both tables have no rows', async () => {
        const fetchFn = vi.fn(async () => jsonResponse([]));
        const context = await loadControlPlanePromptContext({
            appId: 'duelodds',
            domain: 'product_cohort_analytics',
            env: baseEnv,
            fetchFn: fetchFn as unknown as typeof fetch
        });

        expect(context).toEqual({
            guardrails: [],
            skillPacks: [],
            guardrailsBlock: '',
            skillPacksBlock: '',
            promptBlock: ''
        });
        expect(fetchFn).toHaveBeenCalledTimes(2);
    });

    it('returns the safe empty default when Supabase is not configured', async () => {
        const fetchFn = vi.fn(async () => jsonResponse([]));
        const context = await loadControlPlanePromptContext({
            appId: 'duelodds',
            domain: 'sports_analytics',
            env: {},
            fetchFn: fetchFn as unknown as typeof fetch
        });

        expect(context.promptBlock).toBe('');
        expect(fetchFn).not.toHaveBeenCalled();
    });

    it('fails closed to the empty default when the control-plane read fails', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const fetchFn = vi.fn(async () => new Response('boom', { status: 500 }));
        const context = await loadControlPlanePromptContext({
            appId: 'duelodds',
            domain: 'sports_analytics',
            env: baseEnv,
            fetchFn: fetchFn as unknown as typeof fetch
        });

        expect(context.promptBlock).toBe('');
        expect(context.guardrails).toEqual([]);
        expect(context.skillPacks).toEqual([]);
        warn.mockRestore();
    });
});
