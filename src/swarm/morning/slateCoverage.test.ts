import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  createMorningClaimStore,
  morningClaimKey,
  resetMorningSingleFlight,
  readMorningRunLimits,
  hasPostedPrice,
  type SlateGame
} from './index.ts';

/**
 * L3 second half: a morning run must judge every slate game that has a price, and every game it does not judge
 * must come back with a reason. A run that judges 1 of 13 must not look like success.
 */

const JUDGE_REPLY = (home: string) => ({
  workflowId: 'wf-coverage',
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

const espnEvent = (id: string, withOdds = true) => ({
  id,
  date: '2026-10-15T18:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: `Home ${id}` } },
        { homeAway: 'away', team: { displayName: `Away ${id}` } }
      ],
      ...(withOdds ? { odds: [{ details: 'HOME -3.0', spread: -3, overUnder: 48 }] } : {})
    }
  ]
});

/** ESPN returns these NFL events; every other league board is empty. No Supabase keys, so nothing is persisted. */
function slateFetch(events: any[]): typeof fetch {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events }), { status: 200 });
    }
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
}

function enginesFor(events: any[]) {
  return vi.fn().mockImplementation(async (params: any) => {
    const home = String(params.task).match(/Home [^|@\n]+/)?.[0]?.trim() || 'Home';
    return JUDGE_REPLY(home);
  });
}

const ENV = { GEMINI_API_KEY: 'test-key' };

afterEach(() => {
  resetMorningSingleFlight();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('morning slate coverage and skip reasons', () => {
  it('judges every priced game on a 13-game slate', async () => {
    const events = Array.from({ length: 13 }, (_, i) => espnEvent(`g${i + 1}`));
    const executeWorkflowFn = enginesFor(events);
    const claims = createMorningClaimStore();

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn,
      claims
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(13);
    expect(result.slateGames).toBe(13);
    expect(result.pricedGames).toBe(13);
    expect(result.judged).toBe(13);
    expect(result.replaced).toBe(0);
    expect(result.skippedGames).toEqual([]);
    expect(result.capped).toBe(false);
    expect(result.complete).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('skips a game with no posted price and reports its reason', async () => {
    const events = [espnEvent('priced-1'), espnEvent('no-price-2', false), espnEvent('priced-3')];
    const executeWorkflowFn = enginesFor(events);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.slateGames).toBe(3);
    expect(result.pricedGames).toBe(2);
    expect(result.judged).toBe(2);
    expect(result.skippedGames).toEqual([{ eventId: 'nfl-no-price-2', reason: 'no_price' }]);
    // The unpriced game needs no work, so the run is still complete for the games it can judge.
    expect(result.complete).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('stops cleanly at the run cap and reports the rest as skipped, not judged', async () => {
    const events = Array.from({ length: 5 }, (_, i) => espnEvent(`g${i + 1}`));
    const executeWorkflowFn = enginesFor(events);
    const claims = createMorningClaimStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { ...ENV, MORNING_RUN_MAX_GAMES: '2' },
      fetchFn: slateFetch(events),
      executeWorkflowFn,
      claims
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    expect(result.judged).toBe(2);
    expect(result.capped).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.skippedGames).toEqual([
      { eventId: 'nfl-g3', reason: 'run_cap_reached' },
      { eventId: 'nfl-g4', reason: 'run_cap_reached' },
      { eventId: 'nfl-g5', reason: 'run_cap_reached' }
    ]);
    // A capped game is not claimed, so the next run can judge it instead of losing 20 minutes to the TTL.
    expect(claims.isClaimed(morningClaimKey('2026-10-15', 'nfl-g3'))).toBe(false);
    expect(claims.isClaimed(morningClaimKey('2026-10-15', 'nfl-g1'))).toBe(true);
    expect(warn.mock.calls.flat().join(' ')).toContain('run_cap_reached');
  });

  it('stops at the run budget and reports the rest as skipped', async () => {
    const events = Array.from({ length: 4 }, (_, i) => espnEvent(`g${i + 1}`));
    const executeWorkflowFn = enginesFor(events);
    let ticks = 0;
    const now = () => Date.now() + ++ticks * 100;

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { ...ENV, MORNING_RUN_BUDGET_MS: '1' },
      fetchFn: slateFetch(events),
      executeWorkflowFn,
      now
    });

    expect(executeWorkflowFn).not.toHaveBeenCalled();
    expect(result.judged).toBe(0);
    expect(result.capped).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.skippedGames).toHaveLength(4);
    expect(result.skippedGames?.every((s) => s.reason === 'run_budget_exceeded')).toBe(true);
  });

  it('counts the reason for every game a judge failure leaves unjudged', async () => {
    const events = [espnEvent('g1'), espnEvent('g2')];
    const executeWorkflowFn = vi
      .fn()
      .mockResolvedValueOnce(JUDGE_REPLY('Home g1'))
      .mockRejectedValueOnce(new Error('Swarm provider 429 rate limit'));

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn
    });

    expect(result.judged).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.skippedGames).toEqual([{ eventId: 'nfl-g2', reason: 'judge_error' }]);
    expect(result.complete).toBe(false);
    expect(result.ok).toBe(false);
  });

  it('aborts in-flight calls at the run deadline and returns timed_out status', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const events = [espnEvent('g1'), espnEvent('g2')];
      const fetchSignals: Array<AbortSignal | undefined> = [];
      const baseFetch = slateFetch(events) as any;
      const fetchFn = vi.fn((url: any, init?: RequestInit) => {
        fetchSignals.push(init?.signal ?? undefined);
        return baseFetch(url);
      }) as unknown as typeof fetch;
      let workflowSignal: AbortSignal | undefined;
      let workflowAborted = false;
      let workflowStarted = false;
      const executeWorkflowFn: any = vi.fn((params: any) => {
        workflowSignal = params.signal;
        workflowStarted = true;
        params.signal.addEventListener('abort', () => {
          workflowAborted = true;
        }, { once: true });
        return new Promise(() => {});
      });

      const runPromise = runMorningSlate({
        dateInput: '2026-10-15',
        env: ENV,
        fetchFn,
        executeWorkflowFn,
        runDeadlineMs: 5000
      });
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20 && !workflowStarted; i++) await Promise.resolve();
      expect(workflowStarted).toBe(true);
      expect(workflowSignal).toBeInstanceOf(AbortSignal);
      expect(workflowSignal?.aborted).toBe(false);
      expect(fetchSignals.length).toBeGreaterThan(0);
      expect(fetchSignals.every((sig) => sig === workflowSignal)).toBe(true);

      vi.advanceTimersByTime(5000);
      const result = await runPromise;

      expect(workflowAborted).toBe(true);
      expect(workflowSignal?.aborted).toBe(true);
      expect(result.ok).toBe(false);
      expect(result.complete).toBe(false);
      expect(result.status).toBe('timed_out');
      expect(result.timedOut).toBe(true);
      expect(result.timedOutStep).toBe('judge_workflow:nfl-g1');
      expect(result.judged).toBe(0);
      expect(result.skippedGames).toEqual([
        { eventId: 'nfl-g1', reason: 'run_deadline_exceeded' },
        { eventId: 'nfl-g2', reason: 'run_deadline_exceeded' }
      ]);
      expect(errorSpy.mock.calls.flat().join(' ')).toContain('judge_workflow:nfl-g1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('normal morning run completes, passes the signal, and clears the deadline timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const events = [espnEvent('g1')];
      const fetchSignals: Array<AbortSignal | undefined> = [];
      const baseFetch = slateFetch(events) as any;
      const fetchFn = vi.fn((url: any, init?: RequestInit) => {
        fetchSignals.push(init?.signal ?? undefined);
        return baseFetch(url);
      }) as unknown as typeof fetch;
      let workflowSignal: AbortSignal | undefined;
      const executeWorkflowFn: any = vi.fn(async (params: any) => {
        workflowSignal = params.signal;
        return JUDGE_REPLY('Home g1');
      });

      const runPromise = runMorningSlate({
        dateInput: '2026-10-15',
        env: ENV,
        fetchFn,
        executeWorkflowFn,
        runDeadlineMs: 5000
      });
      await vi.advanceTimersByTimeAsync(0);
      const result = await runPromise;

      expect(result.ok).toBe(true);
      expect(result.judged).toBe(1);
      expect(result.status).toBeUndefined();
      expect(result.timedOut).toBeUndefined();
      expect(workflowSignal).toBeInstanceOf(AbortSignal);
      expect(workflowSignal?.aborted).toBe(false);
      expect(fetchSignals.every((sig) => sig === workflowSignal)).toBe(true);

      vi.advanceTimersByTime(10000);
      expect(workflowSignal?.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forces enableDeepAnalysis false on every morning game and logs an incoming true override once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events = [espnEvent('g1'), espnEvent('g2')];
    const executeWorkflowFn = enginesFor(events);

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: ENV,
      fetchFn: slateFetch(events),
      executeWorkflowFn,
      enableDeepAnalysis: true,
      settings: { enableDeepAnalysis: true },
      context: { enableDeepAnalysis: true, settings: { enableDeepAnalysis: true } }
    });

    expect(result.ok).toBe(true);
    expect(result.judged).toBe(2);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(2);
    for (const call of executeWorkflowFn.mock.calls) {
      expect(call[0].enableDeepAnalysis).toBe(false);
      expect(call[0].settings.enableDeepAnalysis).toBe(false);
    }
    const overrideLogs = warn.mock.calls.filter((c) => String(c[0]).includes('enableDeepAnalysis=true'));
    expect(overrideLogs).toHaveLength(1);
  });

  it('keeps a morning v2 pass result, does not re-run it, and logs the pass', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const events = [espnEvent('g1')];
    const executeWorkflowFn = vi.fn().mockResolvedValue({
      workflowId: 'wf-pass',
      finalAnalysis: JSON.stringify({
        side: 'pass',
        projMargin: 3,
        projTotal: 48,
        totalLean: 'pass',
        confidence: 0.5,
        reasons: ['Close game']
      })
    });

    const result = await runMorningSlate({
      dateInput: '2026-10-15',
      env: { ...ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn: slateFetch(events),
      executeWorkflowFn
    });

    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(result.judged).toBe(1);
    expect(result.errors).toEqual([]);
    expect(log.mock.calls.some((c) => String(c[0]).includes('[MorningJudge] pass'))).toBe(true);
    expect(log.mock.calls.some((c) => String(c[0]).includes('nfl-g1'))).toBe(true);
  });

  it('reads the run limits from env and falls back to the defaults', () => {
    expect(readMorningRunLimits({})).toEqual({ maxGames: 40, budgetMs: 25 * 60 * 1000 });
    expect(readMorningRunLimits({ MORNING_RUN_MAX_GAMES: '7', MORNING_RUN_BUDGET_MS: '90000' })).toEqual({
      maxGames: 7,
      budgetMs: 90000
    });
    expect(readMorningRunLimits({ MORNING_RUN_MAX_GAMES: '0', MORNING_RUN_BUDGET_MS: 'nope' })).toEqual({
      maxGames: 40,
      budgetMs: 25 * 60 * 1000
    });
  });

  it('treats a board with a spread, total or money line as priced', () => {
    const base: SlateGame = {
      eventId: 'nfl-x',
      sport: 'americanfootball_nfl',
      league: 'nfl',
      homeTeam: 'Home',
      awayTeam: 'Away',
      commenceTime: '2026-10-15T18:00:00Z',
      gameDate: '2026-10-15',
      weatherSnapshot: null,
      oddsSnapshot: null
    };
    expect(hasPostedPrice(base)).toBe(false);
    expect(hasPostedPrice({ ...base, oddsSnapshot: { provider: 'ESPN' } })).toBe(false);
    expect(hasPostedPrice({ ...base, oddsSnapshot: { overUnder: 48 } })).toBe(true);
    expect(hasPostedPrice({ ...base, oddsSnapshot: { homeMoneyLine: -130 } })).toBe(true);
  });
});
