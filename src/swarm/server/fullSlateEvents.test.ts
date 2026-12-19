import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const { execMock } = vi.hoisted(() => ({ execMock: vi.fn() }));
vi.mock('../engine/index.ts', async (orig) => {
  const real: any = await orig();
  return { ...real, executeSwarmWorkflow: execMock };
});

import { createSwarmServer } from './app.ts';

function makeApp() {
  const base = createSwarmServer({ defaultSettings: { appId: 'duelodds' } });
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('callerAppId', 'duelodds');
    await next();
  });
  app.route('/', base);
  return app;
}

const SIMULATED_ANALYST = [{ id: 'a1', role: 'Quant Analyst', provider: 'simulated', model: 'mock' }];

function buildFullSlateBody(eventCount: number) {
  const eventIds = Array.from(
    { length: eventCount },
    (_, i) => `nba-401910${String(i + 1).padStart(3, '0')}`
  );
  const lines = ['=== COMPACT SLATE ==='];
  let row = 1;
  for (const id of eventIds) {
    lines.push(
      `event_id=${id} | sport=basketball_nba | Away @ Home | spread -2.5 | moneyline -150/+130 | total 220.5`
    );
    for (let j = 0; j < 6; j++) {
      lines.push(`R${row++}: market-${j + 1} Home -2.5(-110)`);
    }
  }
  return {
    task: 'Analyze the full board slate and propose scorecard picks',
    data: lines.join('\n'),
    eventIds,
    date: '2026-12-18',
    sport: 'basketball_nba',
    scorecardMode: true,
    allowParlay: true,
    agents: SIMULATED_ANALYST
  };
}

function postStream(app: Hono, body: unknown) {
  return app.fetch(
    new Request('http://localhost/api/swarm/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
  );
}

describe('full-slate eventIds cap on /api/swarm/stream', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('network blocked in test');
      })
    );
    execMock.mockReset();
    execMock.mockResolvedValue({ workflowId: 'wf-full-slate', finalAnswer: 'ok' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('accepts a 37-event / 222-row full-slate request and reaches the workflow', async () => {
    const body = buildFullSlateBody(37);
    expect(body.eventIds).toHaveLength(37);
    expect(body.data.match(/^R\d+:/gm)).toHaveLength(222);

    const res = await postStream(makeApp(), body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toContain('text/event-stream');
    const sse = await res.text();
    expect(sse).toContain('swarm_complete');

    expect(execMock).toHaveBeenCalledTimes(1);
    const params = execMock.mock.calls[0]?.[0];
    expect(params.eventIds).toHaveLength(37);
    expect(params.retrievalScope?.eventIds).toHaveLength(37);
    expect(params.scorecardMode).toBe(true);
  });

  it('keeps the old 20-event retrieval envelope boundary (20 accepted, 21 rejected)', async () => {
    const baseIds = Array.from({ length: 21 }, (_, i) => `nfl-${i + 1}`);
    const twentyBody = {
      task: 'Analyze 20 games',
      data: 'compact slate rows',
      date: '2026-12-18',
      sport: 'americanfootball_nfl',
      agents: SIMULATED_ANALYST,
      retrievalContext: {
        version: 1,
        groups: [{ sport: 'americanfootball_nfl', date: '2026-12-18', eventIds: baseIds.slice(0, 20) }]
      }
    };
    const accepted = await postStream(makeApp(), twentyBody);
    expect(accepted.status).toBe(200);
    await accepted.text();
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0]?.[0]?.eventIds).toHaveLength(20);

    execMock.mockReset();
    const rejected = await postStream(makeApp(), {
      ...twentyBody,
      retrievalContext: {
        version: 1,
        groups: [{ sport: 'americanfootball_nfl', date: '2026-12-18', eventIds: baseIds }]
      }
    });
    expect(rejected.status).toBe(400);
    const rejectedJson = await rejected.json();
    expect(rejectedJson.reason).toBe('event_ids_limit_exceeded');
    expect(rejectedJson.error).toContain('20');
    expect(execMock).not.toHaveBeenCalled();
  });

  it('rejects absurd full-slate payloads above MAX_SLATE_EVENTS before the workflow', async () => {
    const res = await postStream(makeApp(), buildFullSlateBody(65));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.reason).toBe('event_ids_limit_exceeded');
    expect(json.error).toContain('64');
    expect(execMock).not.toHaveBeenCalled();
  });
});
