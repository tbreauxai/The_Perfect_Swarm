import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAnalystReadiness } from '../engine/agentResolution.ts';
import { globalRunLimiter } from './runLimits.ts';
import { createSwarmServer } from './app.ts';
import { MemoryCortex } from '../memory.ts';

afterEach(() => {
    globalRunLimiter.reset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

function dueloddsApp() {
    vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
    vi.stubEnv('SWARM_DEFAULT_APP_ID', 'duelodds');
    return createSwarmServer({
        defaultCortex: new MemoryCortex({ defaultAppId: 'duelodds', isolatedStore: true })
    });
}

describe('analyst readiness', () => {
    it('names an unconfigured app', () => {
        expect(checkAnalystReadiness({ agents: [] } as any)).toEqual({
            ok: false,
            reason: 'analyst_not_configured',
            message:
                'No Analyst agents are configured for this app. Add at least one Analyst agent with a provider and model before starting a run.',
            missing: []
        });
    });

    it('names the analyst and provider whose key is missing', () => {
        vi.stubEnv('OPENROUTER_API_KEY', '');
        const result = checkAnalystReadiness({
            agents: [{ id: 'a1', role: 'Market Analyst', provider: 'openrouter', model: 'openai/gpt-oss-120b' }]
        } as any);
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.reason).toBe('analyst_key_missing');
        expect(result.missing).toEqual([{ role: 'Market Analyst', provider: 'openrouter' }]);
        expect(result.message).toContain('Market Analyst (openrouter)');
    });

    it('accepts a mock analyst and a provider whose key is present', () => {
        expect(checkAnalystReadiness({ agents: [{ id: 'a1', role: 'Analyst', provider: 'simulated' }] } as any)).toEqual({
            ok: true
        });
        vi.stubEnv('GEMINI_API_KEY', 'gm-readiness-test');
        expect(checkAnalystReadiness({ agents: [{ id: 'a1', role: 'Analyst', provider: 'gemini' }] } as any)).toEqual({
            ok: true
        });
    });
});

describe('run routes refuse an unready app', () => {
    it('answers 400 analyst_not_configured and takes no run slot', async () => {
        const app = dueloddsApp();
        const res = await app.request('/api/swarm/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ task: 'config probe', data: 'x' })
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.reason).toBe('analyst_not_configured');
        expect(body.missingAnalysts).toEqual([]);
        expect(globalRunLimiter.activeCount('duelodds')).toBe(0);
    });

    it('answers 400 analyst_key_missing with the analyst name and takes no run slot', async () => {
        vi.stubEnv('OPENROUTER_API_KEY', '');
        const app = dueloddsApp();
        const res = await app.request('/api/swarm/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                task: 'config probe',
                data: 'x',
                agents: [{ id: 'a1', role: 'Market Analyst', provider: 'openrouter', model: 'openai/gpt-oss-120b' }]
            })
        });
        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.reason).toBe('analyst_key_missing');
        expect(body.missingAnalysts).toEqual([{ role: 'Market Analyst', provider: 'openrouter' }]);
        expect(body.error).toContain('Market Analyst (openrouter)');
        expect(globalRunLimiter.activeCount('duelodds')).toBe(0);
    });

    it('refuses the stream route the same way', async () => {
        const app = dueloddsApp();
        const res = await app.request('/api/swarm/stream?task=config%20probe&data=x');
        expect(res.status).toBe(400);
        expect((await res.json()).reason).toBe('analyst_not_configured');
        expect(globalRunLimiter.activeCount('duelodds')).toBe(0);
    });
});
