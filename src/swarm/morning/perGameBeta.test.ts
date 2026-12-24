import { describe, it, expect, vi } from 'vitest';
import { runMorningSlate } from './index.ts';
import {
  MORNING_PER_GAME_BETA_ENV,
  isMorningPerGameBetaEnabled,
  type PerGameSeatRequest,
  type PerGameSeatResult
} from './perGameBeta.ts';

const espnEvent = (id: string) => ({
  id,
  date: '2026-12-23T18:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: `Home ${id}` } },
        { homeAway: 'away', team: { displayName: `Away ${id}` } }
      ],
      odds: [{ details: `HOME ${id} -3.0`, spread: -3.0, overUnder: 48.0 }]
    }
  ]
});

const BASE_ENV = {
  GEMINI_API_KEY: 'test-gemini-key',
  NVIDIA_API_KEY: 'test-nvidia-key',
  SUPABASE_URL: 'https://mock.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service-key'
};

interface FetchCapture {
  espnUrls: string[];
  writes: Array<{ url: string; body: any }>;
}

function mockMorningFetch(ids: string[]): { fetchFn: typeof fetch; capture: FetchCapture } {
  const capture: FetchCapture = { espnUrls: [], writes: [] };
  const fetchFn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = String(init?.method || 'GET').toUpperCase();
    if (u.includes('site.api.espn.com')) {
      capture.espnUrls.push(u);
      if (u.includes('/football/nfl/')) {
        return new Response(JSON.stringify({ events: ids.map(espnEvent) }), { status: 200 });
      }
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }
    if (method === 'POST') {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      capture.writes.push({ url: u, body });
      return new Response(null, { status: 201 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as any;
  return { fetchFn, capture };
}

function eventIdFromPrompt(prompt: string): string {
  return /\[PER-GAME DOSSIER event=([^\]\s]+)\]/.exec(prompt)?.[1] || '';
}

function successfulRunSeat(options: {
  failEventId?: string;
  requests?: PerGameSeatRequest[];
} = {}) {
  return vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
    options.requests?.push(req);
    const eventId = eventIdFromPrompt(req.prompt);
    if (req.seat === 'analyst' && options.failEventId === eventId) {
      const err: any = new Error('malformed provider payload for test failure');
      err.providerUsed = 'gemini/gemini-3.5-flash-lite';
      throw err;
    }
    if (req.seat === 'analyst') {
      const home = `Home ${eventId}`;
      const away = `Away ${eventId}`;
      return {
        raw: {
          likelyWinner: home,
          winProbHome: 0.6,
          winProbAway: 0.4,
          fairSpread: -3,
          fairTotal: 48,
          totalLean: 'none',
          arguments: [{ claim: 'form edge', advocate: 'quant', weight: 'medium' }],
          invalidationConditions: ['key scratch'],
          dataAsOf: '2026-12-23T12:00:00.000Z',
          homeTeam: home,
          awayTeam: away
        },
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        tokens: 100,
        durationMs: 12
      };
    }
    return {
      raw: { agreed: true, reason: 'analyst matches dossier' },
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      tokens: 40,
      durationMs: 8
    };
  });
}

describe('morning per-game beta', () => {
  it('is enabled by flag only for 1 or true', () => {
    expect(isMorningPerGameBetaEnabled({})).toBe(false);
    expect(isMorningPerGameBetaEnabled({ [MORNING_PER_GAME_BETA_ENV]: '0' })).toBe(false);
    expect(isMorningPerGameBetaEnabled({ [MORNING_PER_GAME_BETA_ENV]: '1' })).toBe(true);
    expect(isMorningPerGameBetaEnabled({ [MORNING_PER_GAME_BETA_ENV]: ' TRUE ' })).toBe(true);
  });

  it('sends only that game context to each fresh seat context', async () => {
    const { fetchFn } = mockMorningFetch(['nfl-g1', 'nfl-g2']);
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests }) }
    });

    expect(result.perGameBeta?.finished).toBe(2);
    expect(requests).toHaveLength(4);
    const analystG1 = requests.find((r) => r.seat === 'analyst' && eventIdFromPrompt(r.prompt) === 'nfl-g1')!;
    const analystG2 = requests.find((r) => r.seat === 'analyst' && eventIdFromPrompt(r.prompt) === 'nfl-g2')!;
    expect(analystG1.prompt).toContain('Home nfl-g1');
    expect(analystG1.prompt).toContain('Away nfl-g1');
    expect(analystG1.prompt).not.toContain('Home nfl-g2');
    expect(analystG1.prompt).not.toContain('Away nfl-g2');
    expect(analystG1.prompt).not.toContain('event=nfl-g2');
    expect(analystG2.prompt).toContain('Home nfl-g2');
    expect(analystG2.prompt).not.toContain('Home nfl-g1');
    // Each seat call gets a fresh context object, never the whole slate.
    expect(new Set(requests.map((r) => r.context)).size).toBe(requests.length);
    const criticG1 = requests.find((r) => r.seat === 'critic' && eventIdFromPrompt(r.prompt) === 'nfl-g1')!;
    expect(criticG1.prompt).toContain('Home nfl-g1');
    expect(criticG1.prompt).not.toContain('Home nfl-g2');
    expect(criticG1.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
  });

  it('records a failed game and continues with clean context for the next game', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests, failEventId: 'nfl-g2' }) }
    });

    expect(result.perGameBeta?.finished).toBe(2);
    expect(result.perGameBeta?.failed).toBe(1);
    expect(result.judged).toBe(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.eventId).toBe('nfl-g2');

    const failedWrite = capture.writes.find((w) => w.body?.event_id === 'nfl-g2');
    expect(failedWrite?.body?.status).toBe('judge_failed');
    expect(failedWrite?.body?.model_snapshot?.per_game_beta?.reason).toContain('malformed provider payload');
    expect(failedWrite?.body?.model_snapshot?.per_game_beta?.last_provider_answered).toBe('gemini/gemini-3.5-flash-lite');

    // g3 still runs, after g2's failure, with only g3 in its prompt.
    const analystG3 = requests.find((r) => r.seat === 'analyst' && eventIdFromPrompt(r.prompt) === 'nfl-g3')!;
    const criticG3 = requests.find((r) => r.seat === 'critic' && eventIdFromPrompt(r.prompt) === 'nfl-g3')!;
    expect(analystG3).toBeDefined();
    expect(criticG3).toBeDefined();
    expect(analystG3.prompt).toContain('Home nfl-g3');
    expect(analystG3.prompt).not.toContain('Home nfl-g2');
    expect(criticG3.prompt).not.toContain('nfl-g2');
  });

  it('summary counts add up and reports providers, tokens, duration, critic agreement', async () => {
    const { fetchFn } = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat({ failEventId: 'nfl-g2' }) }
    });
    const summary = result.perGameBeta!;
    expect(summary.gamesTotal).toBe(3);
    expect(summary.finished + summary.failed + summary.skipped).toBe(summary.gamesTotal);
    expect(summary.games).toHaveLength(3);
    expect(summary.providersAnswered.sort()).toEqual(['gemini', 'nvidia']);
    expect(summary.paidBoardPulls).toBe(1);
    expect(summary.status).toBe('ok');
    const finished = summary.games.find((g) => g.eventId === 'nfl-g1')!;
    expect(finished.status).toBe('finished');
    expect(finished.providerUsed).toContain('gemini/gemini-3.5-flash-lite');
    expect(finished.providerUsed).toContain('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(finished.tokens).toBe(140);
    expect(finished.durationMs).toBeGreaterThanOrEqual(0);
    expect(finished.criticAgreed).toBe(true);
  });

  it('morning body makes exactly one board pull regardless of game count', async () => {
    const one = mockMorningFetch(['nfl-g1']);
    await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn: one.fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat() }
    });
    const three = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn: three.fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat() }
    });
    expect(one.capture.espnUrls.length).toBe(7);
    expect(three.capture.espnUrls.length).toBe(7);
    expect(three.capture.espnUrls.length).toBe(one.capture.espnUrls.length);
    expect(new Set(three.capture.espnUrls).size).toBe(7);
    expect(result.perGameBeta?.paidBoardPulls).toBe(1);
  });

  it('stops and names the provider when a provider cap blocks the run', async () => {
    const { fetchFn } = mockMorningFetch(['nfl-g1', 'nfl-g2']);
    const runSeat = vi.fn().mockRejectedValue(Object.assign(new Error('provider_cap_blocked: gemini daily cap reached'), {
      blockedProvider: 'gemini',
      providerUsed: 'gemini/gemini-3.5-flash-lite'
    }));
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });
    expect(result.perGameBeta?.status).toBe('blocked');
    expect(result.perGameBeta?.blockedProvider).toBe('gemini');
    expect(result.perGameBeta?.failed).toBe(1);
    expect(result.perGameBeta?.skipped).toBe(1);
    expect(result.perGameBeta?.finished).toBe(0);
    expect(runSeat).toHaveBeenCalledTimes(1);
    expect(result.perGameBeta?.stopReason).toContain('daily cap reached');
    const skippedGame = result.skippedGames?.find((s) => s.eventId === 'nfl-g2');
    expect(skippedGame?.reason).toBe('run_budget_exceeded');
    expect(skippedGame?.stopReason).toContain('daily cap reached');
    const skippedReport = result.perGameBeta?.games.find((g) => g.eventId === 'nfl-g2');
    expect(skippedReport?.status).toBe('skipped');
    expect(skippedReport?.stopReason).toContain('daily cap reached');
  });

  it('keeps the default morning path and afternoon path unchanged when beta is off', async () => {
    const { fetchFn } = mockMorningFetch(['nfl-g1']);
    let captured: any = null;
    const executeWorkflowFn = vi.fn().mockImplementation(async (params: any) => {
      captured = params;
      return {
        workflowId: 'wf-default',
        finalAnalysis: {
          likelyWinner: 'Home nfl-g1',
          winProbHome: 0.6,
          winProbAway: 0.4,
          fairSpread: -3,
          fairTotal: 48,
          totalLean: 'none',
          arguments: [],
          dataAsOf: '2026-12-23T12:00:00.000Z'
        }
      };
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: {
        GEMINI_API_KEY: 'gemini-key',
        GROQ_API_KEY: 'groq-key',
        OPENROUTER_API_KEY: 'openrouter-key',
        COHERE_API_KEY: 'cohere-key'
      },
      fetchFn,
      executeWorkflowFn
    });
    expect(result.perGameBeta).toBeUndefined();
    expect(result.judged).toBe(1);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(1);
    expect(captured.settings.agents).toHaveLength(4);
    expect(captured.originApp).toBe('duelodds');
    expect(captured.settings.responseSchema).toBe('morning_judge');
  });
});
