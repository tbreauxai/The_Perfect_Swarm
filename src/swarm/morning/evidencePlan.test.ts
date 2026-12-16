import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  createMorningClaimStore,
  resetMorningSingleFlight
} from './index.ts';
import { GAME_EVIDENCE_PLAN_ENV } from '../engine/evidencePlanner.ts';

const JUDGE_REPLY = {
  workflowId: 'wf-ag10',
  finalAnalysis: JSON.stringify({
    likelyWinner: 'Kansas City Chiefs',
    winProbHome: 0.6,
    winProbAway: 0.4,
    fairSpread: -3,
    fairTotal: 48,
    totalLean: 'none',
    arguments: []
  })
};

const espnEvent = {
  id: 'g1',
  date: '2026-10-15T18:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: 'Kansas City Chiefs' } },
        { homeAway: 'away', team: { displayName: 'Denver Broncos' } }
      ],
      odds: [{ details: 'KC -3.0', spread: -3, overUnder: 44.5 }]
    }
  ]
};

function slateFetch(): typeof fetch {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events: [espnEvent] }), { status: 200 });
    }
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
}

afterEach(() => {
  resetMorningSingleFlight();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('AG10 morning evidence plan wiring', () => {
  it('flag off leaves the workflow request and logs unchanged', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    const executeWorkflowFn = vi.fn(async (_params: any) => JUDGE_REPLY);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { GEMINI_API_KEY: 'test-key' },
      fetchFn: slateFetch(),
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(result.judged).toBe(1);
    const params = executeWorkflowFn.mock.calls[0]?.[0] as any;
    expect(params).not.toHaveProperty('evidencePlan');
    expect(logs.join('\n')).not.toContain('[EvidencePlan]');
  });

  it('flag on computes, logs and attaches the checklist without extra pulls', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    const executeWorkflowFn = vi.fn(async (_params: any) => ({
      ...JUDGE_REPLY,
      finalAnalysis: JSON.parse(JUDGE_REPLY.finalAnalysis)
    }));

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { GEMINI_API_KEY: 'test-key', [GAME_EVIDENCE_PLAN_ENV]: '1' },
      fetchFn: slateFetch(),
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(result.judged).toBe(1);
    const params = executeWorkflowFn.mock.calls[0]?.[0] as any;
    expect(params.evidencePlan).toBeDefined();
    expect(params.evidencePlan.eventId).toBe('nfl-g1');
    expect(params.evidencePlan.unsatisfiedItems.map((item: any) => item.id)).toContain('injury_status');
    expect(logs.join('\n')).toContain('[EvidencePlan] event=nfl-g1 evidence gaps');
    expect(logs.join('\n')).toContain('injury_status');
  });
});
