import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../engine/index.ts', async (orig) => {
  const real: any = await orig();
  return { ...real, executeSwarmWorkflow: execMock };
});

import { registerModelsRoutes } from './routes/models.ts';
import { registerAnalyzeRoutes } from './routes/analyze.ts';
import { SwarmClient, createSwarmClient } from '../client.ts';
import { CONTRACT_VERSION, WIRE_CONTRACT_V1_DESCRIPTOR } from '../contract/wireContract.ts';

function makeTestApp() {
  const app = new Hono();
  const ctx: any = {
    defaultSettings: { appId: 'duelodds' },
    defaultAi: undefined,
    defaultCortex: undefined,
    swarmBodyLimit: async (_c: any, next: any) => next()
  };
  registerModelsRoutes(app, ctx);
  registerAnalyzeRoutes(app, ctx);
  return app;
}

describe('Capabilities & OpenAPI Discovery Endpoints', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_API_KEY', 'secret-gemini-should-not-leak');
    vi.stubEnv('GROQ_API_KEY', '');
    execMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('GET /api/swarm/capabilities returns full feature manifest, invariants, and boolean provider config without leaking keys', async () => {
    const app = makeTestApp();
    const res = await app.fetch(new Request('http://127.0.0.1:3000/api/swarm/capabilities'));
    expect(res.status).toBe(200);

    const bodyText = await res.text();
    expect(bodyText).not.toContain('secret-gemini-should-not-leak');

    const manifest = JSON.parse(bodyText);
    expect(manifest.contractVersion).toBe(CONTRACT_VERSION);
    expect(manifest.wireContract.version).toBe(WIRE_CONTRACT_V1_DESCRIPTOR.version);
    expect(manifest.features.structuredCallerScorecards).toBe(true);
    expect(manifest.features.multiPillarConsensus).toBe(true);
    expect(manifest.groundingInvariants.length).toBeGreaterThanOrEqual(5);
    expect(manifest.endpoints.some((e: any) => e.path === '/api/swarm/capabilities')).toBe(true);
    expect(manifest.endpoints.some((e: any) => e.path === '/api/swarm/openapi.json')).toBe(true);

    const geminiProv = manifest.activeProviders.find((p: any) => p.provider === 'gemini');
    const groqProv = manifest.activeProviders.find((p: any) => p.provider === 'groq');
    expect(geminiProv?.configured).toBe(true);
    expect(groqProv?.configured).toBe(false);
  });

  it('GET /api/swarm/openapi.json returns OpenAPI 3.1.0 schema with CallerScorecardPayload and safe server origin', async () => {
    const app = makeTestApp();
    const res = await app.fetch(new Request('https://swarm.example.com/api/swarm/openapi.json'));
    expect(res.status).toBe(200);

    const spec = await res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.servers[0].url).toBe('https://swarm.example.com');
    expect(spec.components.schemas.CallerScorecardPayload).toBeDefined();
    expect(spec.components.schemas.RetrievalContextEnvelope).toBeDefined();
    expect(spec.components.schemas.PillarConsensusCandidate).toBeDefined();
    expect(spec.paths['/api/swarm/analyze']?.post).toBeDefined();
    expect(spec.paths['/api/swarm/morning']?.post).toBeDefined();
  });

  it('POST /api/swarm/analyze rejects non-object callerScorecards (400) and forwards valid callerScorecards', async () => {
    const app = makeTestApp();

    const badRes = await app.fetch(
      new Request('http://127.0.0.1:3000/api/swarm/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task: 'Analyze slate',
          data: 'R1 Celtics -3.5',
          callerScorecards: ['not-an-object']
        })
      })
    );
    expect(badRes.status).toBe(400);
    const badJson = await badRes.json();
    expect(badJson.reason).toBe('invalid_caller_scorecards');

    execMock.mockResolvedValue({
      workflowId: 'wf-sc-1',
      finalAnalysis: { ui_title: 'Test', components: [], picks: [] },
      events: []
    });

    const callerScorecards = SwarmClient.buildCallerScorecard({
      confluenceEntries: [
        { rowId: 'R1', selection: 'Boston Celtics -3.5', tier: 'VERIFIED_ANCHOR' }
      ]
    });

    const goodRes = await app.fetch(
      new Request('http://127.0.0.1:3000/api/swarm/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          task: 'Analyze slate',
          data: 'R1 Celtics -3.5',
          agents: [{ id: 'a1', role: 'Analyst', provider: 'simulated', model: 'mock' }],
          callerScorecards
        })
      })
    );
    expect(goodRes.status).toBe(200);
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0]?.[0]?.callerScorecards).toEqual(callerScorecards);
  });
});

describe('SwarmClient SDK Extensions & Helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('builds structured CallerScorecardPayload and RetrievalContextEnvelope v1 cleanly', () => {
    const sc = SwarmClient.buildCallerScorecard({
      confluenceEntries: [{ rowId: 'R1', selection: 'Boston Celtics -3.5', tier: 'VERIFIED_ANCHOR' }]
    });
    expect(sc.version).toBe('1.0');
    expect(SwarmClient.formatCallerScorecard(sc)).toContain('[VERIFIED ANCHOR]');

    const env = SwarmClient.buildRetrievalEnvelope({
      purpose: 'parlay',
      groups: [{ sport: 'nba', date: '2026-12-05', eventIds: ['nba-1'] }],
      requiredContext: ['game', 'injuries']
    });
    expect(env.version).toBe(1);
    expect(env.groups).toHaveLength(1);
  });

  it('supports remote async jobs, polling, capabilities, OpenAPI, and feedback submission', async () => {
    const fetchMock = vi.fn(async (input: any, init?: any) => {
      const url = String(input);
      if (url.endsWith('/api/swarm/analyze') && init?.headers?.Prefer === 'respond-async') {
        return new Response(JSON.stringify({ workflowId: 'wf-async-99', status: 'pending' }), {
          status: 202,
          headers: { 'Content-Type': 'application/json', Location: '/api/swarm/analyze/status/wf-async-99' }
        });
      }
      if (url.endsWith('/api/swarm/analyze/status/wf-async-99')) {
        return new Response(
          JSON.stringify({ status: 'done', result: { workflowId: 'wf-async-99', finalAnalysis: { ok: true } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/swarm/capabilities')) {
        return new Response(JSON.stringify({ name: '@perfect-swarm/core', contractVersion: 1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (url.endsWith('/api/swarm/feedback')) {
        return new Response(JSON.stringify({ ok: true, outcome: 'win' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ error: 'unexpected url ' + url }), { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createSwarmClient({
      mode: 'remote',
      appId: 'duelodds',
      serverUrl: 'https://swarm.example.com',
      apiKey: 'test-app-token'
    });

    const caps = await client.getCapabilities();
    expect(caps.name).toBe('@perfect-swarm/core');

    const sub = await client.analyzeAsync({ task: 'Test', data: 'R1 Celtics' });
    expect(sub.workflowId).toBe('wf-async-99');
    expect(sub.location).toBe('/api/swarm/analyze/status/wf-async-99');

    const polled = await client.pollJob(sub.workflowId, { intervalMs: 50, timeoutMs: 2000 });
    expect(polled.status).toBe('done');
    expect(polled.result?.finalAnalysis?.ok).toBe(true);

    const fb = await client.submitFeedback({ workflowId: 'wf-async-99', outcome: 'win' });
    expect(fb.ok).toBe(true);

    // Embedded capabilities still work without remote fetch
    const embeddedClient = createSwarmClient({ mode: 'embedded', appId: 'local-app' });
    const embeddedCaps = await embeddedClient.getCapabilities();
    expect(embeddedCaps.features.structuredCallerScorecards).toBe(true);
  });
});
