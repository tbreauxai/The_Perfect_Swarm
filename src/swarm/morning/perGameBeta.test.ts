import { describe, it, expect, vi } from 'vitest';
import { runMorningSlate } from './index.ts';
import {
  MORNING_PER_GAME_BETA_ENV,
  buildPerGameAnalystPrompt,
  buildPerGameDossier,
  isMorningPerGameBetaEnabled,
  type PerGameContextRow,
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
          fairTotal: req.prompt.includes('SPORT: basketball_nba') ? 220 : 48,
          totalLean: 'none',
          arguments: [{ claim: 'form edge', advocate: 'quant', weight: 'medium' }],
          invalidationConditions: ['key scratch'],
          dataAsOf: '2026-12-23T12:00:00.000Z',
          homeTeam: home,
          awayTeam: away
        },
        provider: 'nvidia',
        model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        tokens: 100,
        durationMs: 12
      };
    }
    return {
      raw: { agreed: true, reason: 'analyst matches dossier' },
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      tokens: 40,
      durationMs: 8
    };
  });
}

function savedBoardResumeHarness() {
  const savedRow = (id: string, withOdds = true) => ({
    event_id: id,
    game_date: '2026-12-23',
    sport: 'basketball_nba',
    home_team: `Home ${id}`,
    away_team: `Away ${id}`,
    commence_time: '2026-12-23T18:00:00Z',
    sections: {
      game: { items: [{ event_id: id, home_team: `Home ${id}`, away_team: `Away ${id}`, sport: 'basketball_nba' }] },
      odds: {
        items: withOdds
          ? [
              { market: 'h2h', selection: 'home', american_price: -150, current_quote: { american_price: -150 } },
              { market: 'h2h', selection: 'away', american_price: 130, current_quote: { american_price: 130 } },
              { market: 'spreads', selection: 'home', line: -3, american_price: -110, current_quote: { line: -3, american_price: -110 } },
              { market: 'totals', selection: 'over', line: 220, american_price: -110, current_quote: { line: 220, american_price: -110 } }
            ]
          : []
      },
      weather: { items: [] }
    }
  });
  const boardRows = [
    savedRow('nba-g1'),
    savedRow('nba-g2'),
    savedRow('nba-g3'),
    savedRow('nba-g4'),
    savedRow('nba-g5', false)
  ];
  const judgmentRows = [
    { event_id: 'nba-g1', status: 'judged', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'finished' } } },
    { event_id: 'nba-g2', status: 'judge_failed', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'failed' } } },
    { event_id: 'nba-g3', status: 'judge_failed', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'not_run', stop_reason: 'daily cap reached' } } },
    { event_id: 'nba-g4', status: 'judged', judge_source: 'direct', model_snapshot: null }
  ];
  const espnUrls: string[] = [];
  const oddsUrls: string[] = [];
  const writes: Array<{ url: string; body: any }> = [];
  const fetchFn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = String(url);
    const method = String(init?.method || 'GET').toUpperCase();
    if (u.includes('site.api.espn.com')) {
      espnUrls.push(u);
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }
    if (/the-odds-api|odds-api|api\.the-odds/i.test(u)) {
      oddsUrls.push(u);
      return new Response(JSON.stringify([]), { status: 200 });
    }
    if (method === 'POST') {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
      writes.push({ url: u, body });
      return new Response(null, { status: 201 });
    }
    if (u.includes('game_board_v2?')) {
      return new Response(JSON.stringify(boardRows), { status: 200 });
    }
    if (u.includes('game_judgments?')) {
      return new Response(JSON.stringify(judgmentRows), { status: 200 });
    }
    return new Response(JSON.stringify([]), { status: 200 });
  }) as any;
  return { fetchFn, espnUrls, oddsUrls, writes };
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
    // Strong model judges; Gemini advises; the analyst seat has a non-empty fallback chain.
    expect(analystG1.provider).toBe('nvidia');
    expect(analystG1.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(analystG1.fallbackModels.length).toBeGreaterThan(0);
    expect(criticG1.provider).toBe('gemini');
    expect(criticG1.model).toBe('gemini-3.5-flash-lite');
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
    expect(summary.fallbackSummary?.analyst).toMatchObject({ attempts: 2, failovers: 0 });
    expect(summary.fallbackSummary?.critic).toMatchObject({ attempts: 2, failovers: 0 });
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

  it('a critic timeout keeps the valid analyst judgment and never writes judge_failed', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
    const baseRunSeat = successfulRunSeat();
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'critic' && eventIdFromPrompt(req.prompt) === 'nfl-g2') {
        const err: any = new Error('GPU timed out after 60000ms [TIMEOUT]');
        err.providerUsed = 'gemini/gemini-3.5-flash-lite';
        throw err;
      }
      return baseRunSeat(req);
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });

    expect(result.perGameBeta?.status).toBe('ok');
    expect(result.perGameBeta?.finished).toBe(3);
    expect(result.perGameBeta?.failed).toBe(0);
    expect(result.perGameBeta?.notRun).toBe(0);
    expect(result.errors).toEqual([]);
    expect(runSeat).toHaveBeenCalledTimes(6);
    const g3Analyst = runSeat.mock.calls.find(([req]) => req.seat === 'analyst' && eventIdFromPrompt(req.prompt) === 'nfl-g3');
    const g3Critic = runSeat.mock.calls.find(([req]) => req.seat === 'critic' && eventIdFromPrompt(req.prompt) === 'nfl-g3');
    expect(g3Analyst).toBeDefined();
    expect(g3Critic).toBeDefined();
    const g2Write = capture.writes.find((w) => w.body?.event_id === 'nfl-g2');
    expect(g2Write?.body?.status).not.toBe('judge_failed');
    expect(g2Write?.body?.model_snapshot?.per_game_beta?.status).toBe('finished');
    expect(g2Write?.body?.model_snapshot?.per_game_beta?.critic_agreed).toBeNull();
    expect(g2Write?.body?.model_snapshot?.per_game_beta?.critic_reason).toContain('timed out');
    expect(g2Write?.body?.model_snapshot?.morning_record?.critic_agreed).toBeNull();
    expect(g2Write?.body?.model_snapshot?.morning_record?.critic_reason).toContain('timed out');
    expect(capture.writes.some((w) => w.body?.event_id === 'nfl-g3')).toBe(true);
  });

  it('saves critic dissent and reason in morning_record and passes it to the afternoon line', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1']);
    const baseRunSeat = successfulRunSeat();
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'critic') {
        return { raw: { agreed: false, reason: 'line moved 2 points against home' }, provider: 'gemini', model: 'gemini-3.5-flash-lite', tokens: 20, durationMs: 5 };
      }
      return baseRunSeat(req);
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });
    expect(result.perGameBeta?.finished).toBe(1);
    const write = capture.writes.find((w) => w.body?.event_id === 'nfl-g1')?.body;
    expect(write?.model_snapshot?.per_game_beta?.critic_agreed).toBe(false);
    expect(write?.model_snapshot?.per_game_beta?.critic_reason).toBe('line moved 2 points against home');
    expect(write?.model_snapshot?.morning_record?.critic_agreed).toBe(false);
    expect(write?.model_snapshot?.morning_record?.critic_reason).toBe('line moved 2 points against home');
  });

  it('reads game_context_current into the dossier and morning_record injuries and ratings', async () => {
    const writes: Array<{ body: any }> = [];
    const contextRow = {
      event_id: 'nfl-g1',
      game_date: '2026-12-23',
      sport: 'americanfootball_nfl',
      status: 'ready',
      snapshot_id: 'snap-1',
      content_hash: 'a'.repeat(64),
      version: '1',
      schema_ver: 1,
      created_at: '2026-12-23T10:00:00Z',
      observed_at: '2026-12-23T10:00:00Z',
      decision_as_of: '2026-12-23T10:00:00Z',
      sections: {
        game: {
          status: 'ready',
          items: [{
            event_id: 'nfl-g1', sport: 'americanfootball_nfl', game_date: '2026-12-23',
            scheduled_start: '2026-12-23T18:00:00Z', home_team_id: 'h1', home_team: 'Home nfl-g1',
            away_team_id: 'a1', away_team: 'Away nfl-g1', neutral_site: false
          }]
        },
        venue: { status: 'empty', items: [] },
        form: { status: 'empty', items: [] },
        h2h: { status: 'empty', items: [] },
        injuries: {
          status: 'ready', observed_at: '2026-12-23T10:00:00Z', source: 'covers',
          items: [
            { team_id: 'h1', player_name: 'QB One', status: 'out', reason: 'ankle' },
            { team_id: 'a1', player_name: 'RB Two', status: 'questionable' }
          ]
        },
        weather: { status: 'empty', items: [] },
        odds: { status: 'empty', items: [] },
        ratings: { home: 12.4, away: 3.1 }
      },
      source_status: {
        game: { status: 'ok', observed_at: '2026-12-23T10:00:00Z', source_ref: 'espn' },
        venue: { status: 'empty', observed_at: null, source_ref: null },
        form: { status: 'empty', observed_at: null, source_ref: null },
        h2h: { status: 'empty', observed_at: null, source_ref: null },
        injuries: { status: 'ok', observed_at: '2026-12-23T10:00:00Z', source_ref: 'covers' },
        weather: { status: 'empty', observed_at: null, source_ref: null },
        odds: { status: 'empty', observed_at: null, source_ref: null }
      }
    };
    const fetchFn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = String(init?.method || 'GET').toUpperCase();
      if (u.includes('site.api.espn.com')) {
        if (u.includes('/football/nfl/')) return new Response(JSON.stringify({ events: [espnEvent('nfl-g1')] }), { status: 200 });
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      if (method === 'POST') {
        writes.push({ body: JSON.parse(String(init?.body)) });
        return new Response(null, { status: 201 });
      }
      if (u.includes('game_context_current?')) return new Response(JSON.stringify([contextRow]), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as any;
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests }) }
    });
    expect(result.perGameBeta?.finished).toBe(1);
    const analyst = requests.find((r) => r.seat === 'analyst')!;
    expect(analyst.prompt).toContain('CONTEXT SNAPSHOT (game_context_current)');
    expect(analyst.prompt).toContain('QB One (out: ankle)');
    expect(analyst.prompt).toContain('CONTEXT RATINGS: home=12.4 away=3.1');
    const write = writes.find((w) => w.body?.event_id === 'nfl-g1')?.body;
    expect(write?.model_snapshot?.morning_record?.keyNumbers?.injuries).toMatchObject({
      source: 'snapshot',
      home: ['QB One (out: ankle)'],
      away: ['RB Two (questionable)']
    });
    expect(write?.model_snapshot?.morning_record?.keyNumbers?.ratings).toMatchObject({
      source: 'raw_event',
      home: 12.4,
      away: 3.1
    });
  });

  it('writes judge_failed without retrying when a seat hard-fails', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1', 'nfl-g2']);
    const baseRunSeat = successfulRunSeat();
    let g2AnalystCalls = 0;
    let g2CriticCalls = 0;
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      const eventId = eventIdFromPrompt(req.prompt);
      if (eventId === 'nfl-g2' && req.seat === 'analyst') {
        g2AnalystCalls += 1;
        const err: any = new Error('[TIMEOUT] NVIDIA request timed out after 25000ms.');
        err.reason = 'timeout';
        err.providerUsed = 'nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b';
        throw err;
      }
      if (eventId === 'nfl-g2' && req.seat === 'critic') g2CriticCalls += 1;
      return baseRunSeat(req);
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });

    expect(g2AnalystCalls).toBe(1);
    expect(g2CriticCalls).toBe(0);
    expect(result.perGameBeta?.finished).toBe(1);
    expect(result.perGameBeta?.failed).toBe(1);
    const failedWrite = capture.writes.find((w) => w.body?.event_id === 'nfl-g2');
    expect(failedWrite?.body?.status).toBe('judge_failed');
    expect(failedWrite?.body?.model_snapshot?.per_game_beta?.status).toBe('failed');
    expect(failedWrite?.body?.model_snapshot?.per_game_beta?.reason).toContain('timed out');
    expect(result.perGameBeta?.games.find((g) => g.eventId === 'nfl-g1')?.status).toBe('finished');
  });

  it('stops on a provider-wide block and records every remaining priced game as not-run with the stop reason', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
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
    expect(result.perGameBeta?.skipped).toBe(2);
    expect(result.perGameBeta?.notRun).toBe(2);
    expect(result.perGameBeta?.finished).toBe(0);
    expect(runSeat).toHaveBeenCalledTimes(1);
    expect(result.perGameBeta?.stopReason).toContain('daily cap reached');
    for (const eventId of ['nfl-g2', 'nfl-g3']) {
      const skippedGame = result.skippedGames?.find((s) => s.eventId === eventId);
      expect(skippedGame?.reason).toBe('not_run');
      expect(skippedGame?.stopReason).toContain('daily cap reached');
      const skippedReport = result.perGameBeta?.games.find((g) => g.eventId === eventId);
      expect(skippedReport?.status).toBe('not_run');
      expect(skippedReport?.stopReason).toContain('daily cap reached');
      const notRunWrite = capture.writes.find((w) => w.body?.event_id === eventId);
      expect(notRunWrite?.body?.status).toBe('judge_failed');
      expect(notRunWrite?.body?.model_snapshot?.per_game_beta?.status).toBe('not_run');
      expect(notRunWrite?.body?.model_snapshot?.per_game_beta?.stop_reason).toContain('daily cap reached');
    }
  });

  it('does not stop the run on one game\'s plain 429 rate limit', async () => {
    const { fetchFn } = mockMorningFetch(['nfl-g1', 'nfl-g2', 'nfl-g3']);
    const baseRunSeat = successfulRunSeat();
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'analyst' && eventIdFromPrompt(req.prompt) === 'nfl-g2') {
        const err: any = new Error('[RATE_LIMIT_429] too many requests this minute');
        err.status = 429;
        err.providerUsed = 'gemini/gemini-3.5-flash-lite';
        throw err;
      }
      return baseRunSeat(req);
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });
    expect(result.perGameBeta?.status).toBe('ok');
    expect(result.perGameBeta?.finished).toBe(2);
    expect(result.perGameBeta?.failed).toBe(1);
    expect(result.perGameBeta?.notRun).toBe(0);
  });

  it('resume mode runs only not-run and failed games from the saved board with no new board pull', async () => {
    const savedRow = (id: string, withOdds = true) => ({
      event_id: id,
      game_date: '2026-12-23',
      sport: 'basketball_nba',
      home_team: `Home ${id}`,
      away_team: `Away ${id}`,
      commence_time: '2026-12-23T18:00:00Z',
      sections: {
        game: { items: [{ event_id: id, home_team: `Home ${id}`, away_team: `Away ${id}`, sport: 'basketball_nba' }] },
        odds: {
          items: withOdds
            ? [
                { market: 'h2h', selection: 'home', american_price: -150, current_quote: { american_price: -150 } },
                { market: 'h2h', selection: 'away', american_price: 130, current_quote: { american_price: 130 } },
                { market: 'spreads', selection: 'home', line: -3, american_price: -110, current_quote: { line: -3, american_price: -110 } },
                { market: 'totals', selection: 'over', line: 220, american_price: -110, current_quote: { line: 220, american_price: -110 } }
              ]
            : []
        },
        weather: { items: [] }
      }
    });
    const boardRows = [
      savedRow('nba-g1'),
      savedRow('nba-g2'),
      savedRow('nba-g3'),
      savedRow('nba-g4'),
      savedRow('nba-g5', false)
    ];
    const judgmentRows = [
      { event_id: 'nba-g1', status: 'judged', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'finished' } } },
      { event_id: 'nba-g2', status: 'judge_failed', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'failed' } } },
      { event_id: 'nba-g3', status: 'judge_failed', judge_source: 'swarm', model_snapshot: { per_game_beta: { status: 'not_run', stop_reason: 'daily cap reached' } } },
      { event_id: 'nba-g4', status: 'judged', judge_source: 'direct', model_snapshot: null }
    ];
    const espnUrls: string[] = [];
    const writes: Array<{ url: string; body: any }> = [];
    const fetchFn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      const u = String(url);
      const method = String(init?.method || 'GET').toUpperCase();
      if (u.includes('site.api.espn.com')) {
        espnUrls.push(u);
        return new Response(JSON.stringify({ events: [] }), { status: 200 });
      }
      if (method === 'POST') {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
        writes.push({ url: u, body });
        return new Response(null, { status: 201 });
      }
      if (u.includes('game_board_v2?')) {
        return new Response(JSON.stringify(boardRows), { status: 200 });
      }
      if (u.includes('game_judgments?')) {
        return new Response(JSON.stringify(judgmentRows), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as any;
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      resume: true,
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests }) }
    });

    expect(espnUrls).toHaveLength(0);
    expect(result.resume).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.perGameBeta?.resume).toBe(true);
    expect(result.perGameBeta?.paidBoardPulls).toBe(0);
    expect(result.perGameBeta?.finished).toBe(2);
    expect(result.perGameBeta?.gamesTotal).toBe(2);
    expect(result.perGameBeta?.games.map((g) => g.eventId).sort()).toEqual(['nba-g2', 'nba-g3']);
    const attempted = Array.from(new Set(requests.map((r) => eventIdFromPrompt(r.prompt)))).sort();
    expect(attempted).toEqual(['nba-g2', 'nba-g3']);
    expect(writes.some((w) => w.body?.event_id === 'nba-g1')).toBe(false);
    expect(writes.some((w) => w.body?.event_id === 'nba-g4')).toBe(false);
  });

  it('filtered resume with one eventId runs only that game, touches no other row, and pulls no board or odds', async () => {
    const { fetchFn, espnUrls, oddsUrls, writes } = savedBoardResumeHarness();
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      resume: true,
      eventIds: ['nba-g2'],
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests }) }
    });

    expect(espnUrls).toHaveLength(0);
    expect(oddsUrls).toHaveLength(0);
    expect(result.resume).toBe(true);
    expect(result.notRetried).toEqual([]);
    expect(result.perGameBeta?.notRetried).toEqual([]);
    expect(result.perGameBeta?.gamesTotal).toBe(1);
    expect(result.perGameBeta?.finished).toBe(1);
    expect(result.perGameBeta?.paidBoardPulls).toBe(0);
    expect(result.perGameBeta?.games.map((g) => g.eventId)).toEqual(['nba-g2']);
    expect(Array.from(new Set(requests.map((r) => eventIdFromPrompt(r.prompt))))).toEqual(['nba-g2']);
    expect(writes.map((w) => w.body?.event_id)).toEqual(['nba-g2']);
    expect(writes).toHaveLength(1);
    expect(result.skippedGames).toEqual([]);
  });

  it('filtered resume lists missing, finished, and unpriced eventIds as not_retried with reasons', async () => {
    const { fetchFn, espnUrls, oddsUrls, writes } = savedBoardResumeHarness();
    const requests: PerGameSeatRequest[] = [];
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: BASE_ENV,
      fetchFn,
      resume: true,
      eventIds: ['nba-g1', 'nba-g2', 'nba-missing', 'nba-g5'],
      perGameBetaDeps: { runSeat: successfulRunSeat({ requests }) }
    });

    const expectedNotRetried = [
      { eventId: 'nba-g1', reason: 'already_finished' },
      { eventId: 'nba-missing', reason: 'not_on_saved_board' },
      { eventId: 'nba-g5', reason: 'no_price' }
    ];
    expect(espnUrls).toHaveLength(0);
    expect(oddsUrls).toHaveLength(0);
    expect(result.notRetried).toEqual(expectedNotRetried);
    expect(result.perGameBeta?.notRetried).toEqual(expectedNotRetried);
    expect(result.skippedGames).toEqual([
      { eventId: 'nba-g1', reason: 'not_retried', detail: 'already_finished' },
      { eventId: 'nba-missing', reason: 'not_retried', detail: 'not_on_saved_board' },
      { eventId: 'nba-g5', reason: 'not_retried', detail: 'no_price' }
    ]);
    expect(result.perGameBeta?.games.map((g) => g.eventId)).toEqual(['nba-g2']);
    expect(Array.from(new Set(requests.map((r) => eventIdFromPrompt(r.prompt))))).toEqual(['nba-g2']);
    expect(writes.map((w) => w.body?.event_id)).toEqual(['nba-g2']);
    expect(result.complete).toBe(true);
  });

  it('dossier and analyst prompt state the home-minus-away sign and -spreadHome market margin', () => {
    const game = {
      eventId: 'nfl-401873140',
      sport: 'americanfootball_nfl',
      league: 'nfl',
      homeTeam: 'Philadelphia Eagles',
      awayTeam: 'Houston Texans',
      commenceTime: '2026-12-25T21:30:00Z',
      gameDate: '2026-12-25',
      weatherSnapshot: null,
      oddsSnapshot: { details: 'HOU -6.5', spread: 6.5, overUnder: 45, homeMoneyLine: 250, awayMoneyLine: -310 }
    };
    const pregame = { lineMovement: null, teamHistory: null, pickCorrectness: null, formattedBlock: '' };
    const dossier = buildPerGameDossier(game, pregame);
    expect(dossier).toContain('HOME: Philadelphia Eagles');
    expect(dossier).toContain('AWAY: Houston Texans');
    expect(dossier).toContain('home_spread=6.5');
    expect(dossier).toContain('market_margin=-6.5');
    const row: PerGameContextRow = { eventId: game.eventId, game, pregameContext: pregame, dossier };
    const prompt = buildPerGameAnalystPrompt(row, { v2: true, factors: false });
    expect(prompt).toContain('projMargin = home score minus away score');
    expect(prompt).toContain('market margin (home minus away) is -6.5');
    expect(prompt).toContain('fairSpread = -projMargin');
  });

  it('failed beta replacement leaves the existing judgment row untouched and still writes fair_spread/market_spread on success', async () => {
    const v2Raw = (m: number) => ({
      side: 'home',
      projMargin: m,
      projTotal: 48,
      totalLean: 'pass',
      confidence: 0.6,
      reasons: ['r']
    });
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'analyst') {
        return { raw: v2Raw(4.5), provider: 'gemini', model: 'gemini-3.5-flash-lite', tokens: 10, durationMs: 1 };
      }
      return { raw: { agreed: true, reason: 'ok' }, provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tokens: 5, durationMs: 1 };
    });
    const makeFetch = (existingRows: any[]) => {
      const writes: Array<{ body: any }> = [];
      const fetchFn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
        const u = String(url);
        const method = String(init?.method || 'GET').toUpperCase();
        if (u.includes('site.api.espn.com')) {
          if (u.includes('/football/nfl/')) {
            return new Response(JSON.stringify({
              events: [{
                id: 'nfl-g1',
                date: '2026-12-23T18:00:00Z',
                competitions: [{
                  competitors: [
                    { homeAway: 'home', team: { displayName: 'Home nfl-g1' } },
                    { homeAway: 'away', team: { displayName: 'Away nfl-g1' } }
                  ],
                  odds: [{ details: 'AWAY -6.5', spread: 6.5, overUnder: 48 }]
                }]
              }]
            }), { status: 200 });
          }
          return new Response(JSON.stringify({ events: [] }), { status: 200 });
        }
        if (method === 'POST') {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
          writes.push({ body });
          return new Response(null, { status: 201 });
        }
        if (u.includes('game_judgments?game_date=')) {
          return new Response(JSON.stringify(existingRows), { status: 200 });
        }
        return new Response(JSON.stringify([]), { status: 200 });
      }) as any;
      return { fetchFn, writes };
    };

    const rejected = makeFetch([{ event_id: 'nfl-g1', judge_source: 'direct', status: 'judged', schema_version: 1 }]);
    const rejectedResult = await runMorningSlate({
      dateInput: '2026-12-23',
      env: { ...BASE_ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn: rejected.fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });
    expect(rejectedResult.perGameBeta?.failed).toBe(1);
    expect(rejected.writes.filter((w) => w.body?.event_id === 'nfl-g1')).toEqual([]);

    const accepted = makeFetch([{ event_id: 'nfl-g1', judge_source: 'direct', status: 'judged', schema_version: 1 }]);
    const okSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'analyst') {
        return { raw: v2Raw(-4.5), provider: 'gemini', model: 'gemini-3.5-flash-lite', tokens: 10, durationMs: 1 };
      }
      return { raw: { agreed: true, reason: 'ok' }, provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tokens: 5, durationMs: 1 };
    });
    const okResult = await runMorningSlate({
      dateInput: '2026-12-23',
      env: { ...BASE_ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn: accepted.fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat: okSeat }
    });
    expect(okResult.perGameBeta?.finished).toBe(1);
    const write = accepted.writes.find((w) => w.body?.event_id === 'nfl-g1')?.body;
    expect(write?.proj_margin).toBe(-4.5);
    expect(write?.market_spread).toBe(6.5);
    expect(write?.fair_spread).toBe(4.5);
    expect(write?.side).toBe('home');
  });

  it('retries a v2 analyst total-cap rejection once and finishes when the retry passes', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1']);
    const bad = {
      side: 'home',
      projMargin: 4,
      projTotal: 75,
      totalLean: 'over',
      confidence: 0.6,
      reasons: ['off market total']
    };
    const good = { ...bad, projTotal: 48 };
    let analystCalls = 0;
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'analyst') {
        analystCalls += 1;
        return { raw: analystCalls === 1 ? bad : good, provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tokens: 10, durationMs: 1 };
      }
      return { raw: { agreed: true, reason: 'ok' }, provider: 'gemini', model: 'gemini-3.5-flash-lite', tokens: 5, durationMs: 1 };
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: { ...BASE_ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });

    expect(analystCalls).toBe(2);
    expect(result.perGameBeta?.finished).toBe(1);
    expect(result.perGameBeta?.failed).toBe(0);
    expect(result.errors).toEqual([]);
    const write = capture.writes.find((w) => w.body?.event_id === 'nfl-g1')?.body;
    expect(write?.status).toBe('judged');
    expect(write?.validation_flag).toBeNull();
    expect(write?.proj_total).toBe(48);
  });

  it('persists a second v2 analyst total-cap rejection as a validation rejection with the reason', async () => {
    const { fetchFn, capture } = mockMorningFetch(['nfl-g1']);
    const bad = {
      side: 'home',
      projMargin: 4,
      projTotal: 75,
      totalLean: 'over',
      confidence: 0.6,
      reasons: ['off market total']
    };
    let analystCalls = 0;
    let criticCalls = 0;
    const runSeat = vi.fn().mockImplementation(async (req: PerGameSeatRequest): Promise<PerGameSeatResult> => {
      if (req.seat === 'analyst') {
        analystCalls += 1;
        return { raw: bad, provider: 'nvidia', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tokens: 10, durationMs: 1 };
      }
      criticCalls += 1;
      return { raw: { agreed: true, reason: 'ok' }, provider: 'gemini', model: 'gemini-3.5-flash-lite', tokens: 5, durationMs: 1 };
    });
    const result = await runMorningSlate({
      dateInput: '2026-12-23',
      env: { ...BASE_ENV, JUDGMENT_SCHEMA_V2: 'true' },
      fetchFn,
      perGameBeta: true,
      perGameBetaDeps: { runSeat }
    });

    expect(analystCalls).toBe(2);
    expect(criticCalls).toBe(0);
    expect(result.perGameBeta?.finished).toBe(0);
    expect(result.perGameBeta?.failed).toBe(1);
    const write = capture.writes.find((w) => w.body?.event_id === 'nfl-g1')?.body;
    expect(write?.status).not.toBe('judge_failed');
    expect(write?.side).toBe('pass');
    expect(write?.validation_flag).toBe('validation_failed');
    expect(typeof write?.judged_at).toBe('string');
    expect(write?.judgment_error).toContain('total_vs_market');
    expect(write?.judgment_attempts).toBe(2);
    expect(write?.model_snapshot?.per_game_beta?.status).toBe('validation_failed');
    expect(write?.model_snapshot?.per_game_beta?.reason).toContain('total_vs_market');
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
