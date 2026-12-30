import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  resetMorningSingleFlight,
  createMorningClaimStore,
  MORNING_JUDGE_VALIDATION_RETRY_MAX
} from './index.ts';
import { recordFailedGameJudgment } from './supabase.ts';

const espnEvent = (id: string) => ({
  id,
  date: '2026-10-15T18:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: `Home ${id}` } },
        { homeAway: 'away', team: { displayName: `Away ${id}` } }
      ],
      odds: [{ details: 'HOME -3.0', spread: -3, overUnder: 48 }]
    }
  ]
});

function slateFetch(events: any[]): typeof fetch {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events }), { status: 200 });
    }
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
}

const VALID_V1 = (home: string) => ({
  workflowId: 'wf-valid',
  finalAnalysis: JSON.stringify({
    likelyWinner: home,
    winProbHome: 0.6,
    winProbAway: 0.4,
    fairSpread: -3,
    fairTotal: 48,
    totalLean: 'none',
    arguments: []
  })
});

const INVALID_V1 = {
  workflowId: 'wf-invalid',
  finalAnalysis: JSON.stringify({ fairSpread: -3 })
};

const BAD_V2 = {
  workflowId: 'wf-bad-v2',
  finalAnalysis: JSON.stringify({
    side: 'home',
    projMargin: 4,
    projTotal: 75,
    totalLean: 'over',
    confidence: 0.6,
    reasons: ['off market']
  })
};

const GOOD_V2 = {
  workflowId: 'wf-good-v2',
  finalAnalysis: JSON.stringify({
    side: 'home',
    projMargin: 4,
    projTotal: 50,
    totalLean: 'over',
    confidence: 0.6,
    reasons: ['Home pass rush']
  })
};

const ENV = { GEMINI_API_KEY: 'test-key' };

afterEach(() => {
  resetMorningSingleFlight();
  vi.restoreAllMocks();
});

describe('AG1 morning judge validation retry', () => {
  it('uses a constant hard cap of one retry', () => {
    expect(MORNING_JUDGE_VALIDATION_RETRY_MAX).toBe(1);
  });

  it('retries once after a validation failure and judges when the retry passes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [espnEvent('g1')];
    const executeWorkflowFn = vi
      .fn()
      .mockResolvedValueOnce(INVALID_V1)
      .mockResolvedValueOnce(VALID_V1('Home g1'));

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    const retryTask = String(executeWorkflowFn.mock.calls[1]?.[0]?.task || '');
    expect(retryTask).toContain('RETRY AFTER VALIDATION FAILURE');
    expect(retryTask).toContain('missing winProbHome/fairSpread');
    expect(retryTask).toContain('Previous answer');
    expect(result.judged).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.skippedGames).toEqual([]);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('validation retry passed'))).toBe(true);
  });

  it('stops after one retry and keeps the v1 fallback when both attempts fail', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [espnEvent('g1')];
    const executeWorkflowFn = vi.fn().mockResolvedValue(INVALID_V1);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.judged).toBe(0);
    expect(result.ok).toBe(false);
    expect(result.skippedGames).toEqual([{ eventId: 'nfl-g1', reason: 'judge_output_invalid' }]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.error).toContain('after 2 attempts');
    expect(result.errors[0]?.error).toContain('missing winProbHome/fairSpread');
    const warnText = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('both attempts failed');
    expect(warnText).toContain('missing winProbHome/fairSpread');
    expect(warnText).toContain('attempt 1:');
    expect(warnText).toContain('attempt 2:');
  });

  it('v2 fails once then passes on the retry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [espnEvent('g1')];
    const executeWorkflowFn = vi
      .fn()
      .mockResolvedValueOnce(BAD_V2)
      .mockResolvedValueOnce(GOOD_V2);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { ...ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn: slateFetch(events),
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    const retryTask = String(executeWorkflowFn.mock.calls[1]?.[0]?.task || '');
    expect(retryTask).toContain('total_vs_market');
    expect(result.errors).toEqual([]);
    expect(result.judged).toBe(1);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('validation retry passed'))).toBe(true);
  });

  it('recordFailedGameJudgment always writes a non-null judgment_error and an attempt count', async () => {
    const writes: any[] = [];
    const fetchFn = vi.fn().mockImplementation(async (url: string, init?: any) => {
      if (String(url).includes('game_judgments') && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
      }
      return new Response(null, { status: 201 });
    }) as any;
    const cfg = { supabaseUrl: 'https://mock.supabase.co', supabaseServiceKey: 's' };
    const game: any = {
      eventId: 'g1',
      sport: 'americanfootball_nfl',
      league: 'nfl',
      homeTeam: 'Home g1',
      awayTeam: 'Away g1',
      commenceTime: '2026-10-15T18:00:00Z',
      gameDate: '2026-10-15',
      oddsSnapshot: null,
      weatherSnapshot: null
    };

    await recordFailedGameJudgment(cfg, game, { reason: 'x'.repeat(1500), stage: 'analyst', attempts: 2 }, fetchFn, undefined, true);
    await recordFailedGameJudgment(cfg, game, { stage: 'analyst' }, fetchFn, undefined, true);
    await recordFailedGameJudgment(cfg, game, { reason: 'analyst_invalid: total_vs_market: over cap', stage: 'analyst', attempts: 2 }, fetchFn, undefined, true);

    expect(writes).toHaveLength(3);
    expect(writes[0].status).toBe('judge_failed');
    expect(writes[0].judgment_error).toHaveLength(1000);
    expect(writes[0].judgment_attempts).toBe(2);
    expect(writes[1].judgment_error).toBeTruthy();
    expect(writes[1].judgment_error).not.toBeNull();
    expect(writes[1].judgment_attempts).toBe(1);
    expect(writes[2].validation_flag).toBe('validation_failed');
    expect(writes[2].judgment_error).toContain('total_vs_market');
  });

  it('v2 falls back to one rejected row after both attempts fail and logs both errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writes: { url: string; body: any }[] = [];
    const fetchFn = vi.fn().mockImplementation(async (url: string, init?: any) => {
      const u = String(url);
      if (u.includes('/sports/football/nfl/')) {
        return new Response(JSON.stringify({ events: [espnEvent('g1')] }), { status: 200 });
      }
      if (u.includes('apis/site/v2/sports/')) {
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      if (u.includes('supabase.co')) {
        if (init?.method && init.method !== 'GET') {
          let body: any = init.body;
          try { body = JSON.parse(String(init.body)); } catch { /* raw */ }
          writes.push({ url: u, body });
          return new Response(null, { status: 201 });
        }
        if (u.includes('game_judgments?game_date=') && u.includes('judge_source')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      }
      return new Response(null, { status: 201 });
    }) as any;
    const executeWorkflowFn = vi.fn().mockResolvedValue(BAD_V2);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: {
        ...ENV,
        JUDGMENT_SCHEMA_V2: 'true',
        SUPABASE_URL: 'https://mock.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 's'
      },
      fetchFn,
      executeWorkflowFn: executeWorkflowFn as any,
      claims: createMorningClaimStore()
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.judged).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.error).toContain('after 2 attempts');
    expect(result.errors[0]?.error).toContain('total_vs_market');
    const judgmentWrites = writes.filter((w) => w.url.includes('game_judgments')).map((w) => w.body);
    expect(judgmentWrites).toHaveLength(1);
    expect(judgmentWrites[0]).toMatchObject({ rejudge_count: 1, schema_version: 2, status: 'awaiting_lines' });
    expect(judgmentWrites[0]).not.toHaveProperty('side');
    const warnText = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnText).toContain('both attempts failed');
    expect(warnText).toContain('total_vs_market');
    expect(warnText).toContain('attempt 1:');
    expect(warnText).toContain('attempt 2:');
  });
});
