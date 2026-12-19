import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  clearRunDebugRecords,
  getRunDebugRecord,
  recordRunDebugAgreement,
  recordRunDebugDrop,
  recordRunDebugEdit,
  recordRunDebugFailover,
  recordRunDebugManifest,
  recordRunDebugRunToolResults,
  recordRunDebugSeat
} from './runDebugRecord.ts';
import { isRunDebugPersistEnabled, persistRunDebugRecord } from './runDebugPersist.ts';
import { executeSwarmWorkflow } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { SwarmContext } from '../context.ts';

describe('runDebugPersist (S0 / S2)', () => {
  const origDebug = process.env.SWARM_RUN_DEBUG;
  const origPersist = process.env.SWARM_RUN_DEBUG_PERSIST;
  const origUrl = process.env.SUPABASE_URL;
  const origKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  beforeEach(() => {
    clearRunDebugRecords();
    delete process.env.SWARM_RUN_DEBUG;
    delete process.env.SWARM_RUN_DEBUG_PERSIST;
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-secret-test';
  });

  afterEach(() => {
    clearRunDebugRecords();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (origDebug === undefined) delete process.env.SWARM_RUN_DEBUG;
    else process.env.SWARM_RUN_DEBUG = origDebug;
    if (origPersist === undefined) delete process.env.SWARM_RUN_DEBUG_PERSIST;
    else process.env.SWARM_RUN_DEBUG_PERSIST = origPersist;
    if (origUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origUrl;
    if (origKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    else process.env.SUPABASE_SERVICE_ROLE_KEY = origKey;
  });

  it('flag off -> isRunDebugPersistEnabled is false and no fetch is sent', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    expect(isRunDebugPersistEnabled()).toBe(false);
    await persistRunDebugRecord('wf-off');

    process.env.SWARM_RUN_DEBUG = '1';
    expect(isRunDebugPersistEnabled()).toBe(false);
    await persistRunDebugRecord('wf-off');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('flag on -> upserts {workflow_id, created_at, payload} with scrubbed & capped seats and sends 7d TTL delete', async () => {
    process.env.SWARM_RUN_DEBUG = '1';
    process.env.SWARM_RUN_DEBUG_PERSIST = '1';
    expect(isRunDebugPersistEnabled()).toBe(true);

    recordRunDebugSeat('wf-persist-1', 'manager', {
      role: 'Manager Node',
      provider: 'groq',
      promptChars: 5100,
      limitChars: 5600,
      toolResultsSent: 'MKT: spread=-1.5 key=sk-secret1234567890abcdef ' + 'x'.repeat(250_000)
    });
    recordRunDebugDrop('wf-persist-1', 'manager', 'Cluster Digests');
    recordRunDebugEdit('wf-persist-1', 'manager', {
      check: 'sanitizeDivergentSeatAgreement',
      before: '3/3 agree',
      after: 'divergent',
      reason: 'stripped'
    });
    recordRunDebugFailover('wf-persist-1', 'manager', 'gemini', 24000);
    recordRunDebugManifest('wf-persist-1', {
      manifest_version: 'v2-seed',
      candidate_id: 'c1',
      game_id: 'g1',
      sport: 'americanfootball_nfl',
      market_type: 'moneyline',
      pricing: { selection: 'Buffalo Bills', book_odds: 106, fair_prob: 0.5 },
      flags: { is_dome: false, hours_to_kickoff: 4, has_active_injury_tags: false },
      available_tools: ['get_market_movement']
    } as any);
    recordRunDebugRunToolResults('wf-persist-1', [
      { tool: 'get_market_movement', success: true, summary: '[MARKET MOVEMENT] opened -3, now -3.5' }
    ]);

    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url: String(url), init });
      return new Response('', { status: 201 });
    }));

    await persistRunDebugRecord('wf-persist-1');

    expect(calls).toHaveLength(2);
    const [postCall, deleteCall] = calls;
    if (!postCall || !deleteCall) throw new Error('expected a POST and a DELETE call');
    expect(postCall.url).toBe('https://example.supabase.co/rest/v1/swarm_run_debug');
    expect(postCall.init.method).toBe('POST');
    const headers = postCall.init.headers as Record<string, string>;
    expect(headers.Prefer).toContain('resolution=merge-duplicates');

    const bodyStr = String(postCall.init.body);
    expect(bodyStr.length).toBeLessThanOrEqual(210_000);
    expect(bodyStr).not.toContain('sk-secret1234567890abcdef');
    expect(bodyStr).not.toContain('service-role-secret-test');

    const parsed = JSON.parse(bodyStr);
    expect(parsed.workflow_id).toBe('wf-persist-1');
    expect(typeof parsed.created_at).toBe('string');
    expect(parsed.payload.seats.manager.promptChars).toBe(5100);
    expect(parsed.payload.seats.manager.limitChars).toBe(5600);
    expect(parsed.payload.seats.manager.postFailoverProvider).toBe('gemini');
    expect(parsed.payload.seats.manager.postFailoverLimitChars).toBe(24000);
    expect(parsed.payload.seats.manager.droppedBlocks).toContain('Cluster Digests');
    expect(parsed.payload.seats.manager.edits).toHaveLength(1);
    expect(parsed.payload.seats.manager.toolResultsSent).toContain('[trimmed]');
    expect(parsed.payload.schemaVersion).toBe(2);
    expect(parsed.payload.manifest.candidate_id).toBe('c1');
    expect(parsed.payload.toolResults).toEqual([
      { tool: 'get_market_movement', success: true, summary: '[MARKET MOVEMENT] opened -3, now -3.5' }
    ]);

    expect(deleteCall.init.method).toBe('DELETE');
    expect(deleteCall.url).toMatch(/^https:\/\/example\.supabase\.co\/rest\/v1\/swarm_run_debug\?created_at=lt\./);
  });

  it('never throws when fetch fails', async () => {
    process.env.SWARM_RUN_DEBUG = '1';
    process.env.SWARM_RUN_DEBUG_PERSIST = '1';
    recordRunDebugSeat('wf-err', 'critic', { promptChars: 100, limitChars: 5600, provider: 'groq' });

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('network down');
    }));

    await expect(persistRunDebugRecord('wf-err')).resolves.toBeUndefined();
  });

  it('executeSwarmWorkflow calls persist once when enabled and never when disabled', async () => {
    ProviderRegistry.register({
      providerName: 'custom-mock',
      async call() {
        return JSON.stringify({ summary: 'ok', insights: ['ok'], ui_title: 'ok' });
      }
    } as any);

    const fetchSpy = vi.fn(async (_url: string, _init?: RequestInit) => new Response('', { status: 201 }));
    vi.stubGlobal('fetch', fetchSpy);

    const baseSettings = {
      appId: 'test-persist-hook',
      agents: [
        { id: 'manager', role: 'Manager Node', provider: 'custom-mock', apiKey: 'k', model: 'm' },
        { id: 'a1', role: 'Quant Analyst', provider: 'custom-mock', apiKey: 'k', model: 'm' }
      ]
    };

    const ctxOff = new SwarmContext();
    (ctxOff as any).id = 'wf-hook-off';
    await executeSwarmWorkflow({
      task: 'Hello',
      context: ctxOff,
      forceFullSwarm: true,
      bypassCache: true,
      settings: baseSettings as any
    });
    // L94: enabled Supabase runs also fetch live control-plane rows; persist must stay off.
    const debugCallsOff = fetchSpy.mock.calls.filter(c => String(c[0]).includes('/rest/v1/swarm_run_debug'));
    expect(debugCallsOff).toHaveLength(0);

    process.env.SWARM_RUN_DEBUG = '1';
    process.env.SWARM_RUN_DEBUG_PERSIST = '1';
    const ctxOn = new SwarmContext();
    (ctxOn as any).id = 'wf-hook-on';
    await executeSwarmWorkflow({
      task: 'Hello',
      context: ctxOn,
      forceFullSwarm: true,
      bypassCache: true,
      settings: baseSettings as any
    });

    await new Promise(r => setTimeout(r, 20));
    const postCalls = fetchSpy.mock.calls.filter(c => String(c[0]).includes('/rest/v1/swarm_run_debug') && (c[1] as any)?.method === 'POST');
    expect(postCalls).toHaveLength(1);
  });

  it('S4: records outputDigest (<=600 chars, scrubbed), critic/verifier verdict, agreementLevel, lifecycle manager seat, and warns status only with separate signals on non-ok', async () => {
    process.env.SWARM_RUN_DEBUG = '1';
    process.env.SWARM_RUN_DEBUG_PERSIST = '1';

    recordRunDebugAgreement('wf-s4', 'strong');
    recordRunDebugSeat('wf-s4', 'critic', {
      role: 'Risk Critic',
      provider: 'groq',
      promptChars: 2400,
      limitChars: 5600,
      outputDigest: 'secret=sk-abcdef1234567890abcdef ' + 'z'.repeat(800),
      verdict: { pass: false, flags: ['ungrounded_claim'] }
    });

    const rec = getRunDebugRecord('wf-s4');
    expect(rec?.agreementLevel).toBe('strong');
    expect(rec?.seats.critic?.outputDigest?.length).toBeLessThanOrEqual(600);
    expect(rec?.seats.critic?.outputDigest).not.toContain('sk-abcdef1234567890abcdef');
    expect(rec?.seats.critic?.verdict).toEqual({ pass: false, flags: ['ungrounded_claim'] });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const signals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit = {}) => {
      signals.push(init.signal);
      return new Response('sensitive-error-body-do-not-log', { status: 503 });
    }));

    await persistRunDebugRecord('wf-s4');

    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeDefined();
    expect(signals[1]).toBeDefined();
    expect(signals[0]).not.toBe(signals[1]);
    expect(warnSpy).toHaveBeenCalled();
    const warnText = warnSpy.mock.calls.map(c => c.join(' ')).join('\n');
    expect(warnText).toContain('503');
    expect(warnText).not.toContain('sensitive-error-body-do-not-log');

    ProviderRegistry.register({
      providerName: 'custom-mock-deep',
      async call() {
        return JSON.stringify({ pass: true, feedback: 'ok', summary: 'ok', insights: ['ok'], ui_title: 'ok', picks: [] });
      }
    } as any);

    const ctxDeep = new SwarmContext();
    (ctxDeep as any).id = 'wf-deep-s4';
    await executeSwarmWorkflow({
      task: 'Analyze slate',
      context: ctxDeep,
      forceFullSwarm: true,
      enableDeepAnalysis: true,
      bypassCache: true,
      settings: {
        appId: 'test-deep-s4',
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'custom-mock-deep', apiKey: 'k', model: 'm' },
          { id: 'a1', role: 'Quant Analyst', provider: 'custom-mock-deep', apiKey: 'k', model: 'm' },
          { id: 'critic', role: 'Risk Critic', provider: 'custom-mock-deep', apiKey: 'k', model: 'm' }
        ]
      } as any
    });

    const deepRec = getRunDebugRecord('wf-deep-s4');
    expect(deepRec?.agreementLevel).toBeDefined();
    expect(deepRec?.seats.manager).toBeDefined();
    expect(deepRec?.seats.manager?.promptChars).toBeGreaterThan(0);
    expect(deepRec?.seats.manager?.outputDigest).toBeDefined();
    expect(deepRec?.seats.verifier?.verdict?.pass).toBe(true);
  });
});
