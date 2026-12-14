import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { getMatchupFundamentalsTool } from './matchupFundamentals.ts';
import { callSupabaseRpc } from './rpcClient.ts';

/**
 * L5: a failed team-trend fetch must be a named missing input with one log line that
 * names the endpoint, the status and the reason. It must never look like an empty
 * "no games" result, because a judgment then silently loses its MLB / NCAAF form input.
 */

const ENV = {
  SUPABASE_URL: 'https://mock.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon-key'
};

const RPC_URL = 'https://mock.supabase.co/rest/v1/rpc/get_matchup_fundamentals_v1';

function rpcReturning(body: unknown, status = 200): typeof fetch {
  return vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as any;
}

async function run(fetchFn: typeof fetch) {
  return (getMatchupFundamentalsTool as any).execute(
    { game_id: 'mlb-401234567', window: 'L5' },
    { fetchFn, env: ENV }
  );
}

let warn: ReturnType<typeof vi.spyOn>;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

const onlyTeamTrendsLines = () =>
  [...warn.mock.calls, ...log.mock.calls]
    .flat()
    .map(String)
    .filter((line) => line.includes('[TeamTrends]'));

describe('team trends: a failed fetch reports a named missing input', () => {
  it('names the endpoint, status and reason on a 403 and logs exactly one line', async () => {
    const fetchFn = rpcReturning({ message: 'You are not subscribed to this API.' }, 403);

    const res = await run(fetchFn);

    expect(res.success).toBe(false);
    expect(res.error).toBe('rpc_failed_403');
    expect(res.empty).toBeUndefined();
    expect(res.missingInput).toMatchObject({
      source: 'team_trends',
      endpoint: RPC_URL,
      status: 403
    });
    expect(res.missingInput.reason).toContain('not subscribed');

    const lines = onlyTeamTrendsLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(RPC_URL);
    expect(lines[0]).toContain('status=403');
    expect(lines[0]).toContain('not subscribed');
  });

  it('names a 429 rate limit as the reason, not an empty result', async () => {
    const res = await run(rpcReturning({ error: 'Rate limit exceeded: 10 requests per minute' }, 429));

    expect(res.success).toBe(false);
    expect(res.error).toBe('rpc_failed_429');
    expect(res.missingInput.status).toBe(429);
    expect(res.missingInput.reason).toContain('Rate limit exceeded');
    expect(res.summary).not.toContain('no canonical game');
    expect(onlyTeamTrendsLines()).toHaveLength(1);
  });

  it('treats a provider error carried in a 200 body as a missing input', async () => {
    const res = await run(
      rpcReturning({
        source: 'empty',
        status: 'no_rows',
        errors: { plan: 'You are not subscribed to this API (baseball).' }
      })
    );

    expect(res.success).toBe(false);
    expect(res.error).toBe('team_trends_unavailable');
    expect(res.missingInput.reason).toContain('not subscribed to this API (baseball)');
    expect(res.summary).toContain('Error fetching matchup fundamentals');
    expect(res.summary).toContain('team trends unavailable');
    expect(res.summary).not.toContain('no canonical game');
    expect(onlyTeamTrendsLines()).toHaveLength(1);
  });

  it('surfaces a snapshot form section marked missing with its reason', async () => {
    const res = await run(
      rpcReturning({
        source: 'snapshot',
        form: { status: 'missing', reason: 'team_games: provider 403 for american-football' }
      })
    );

    expect(res.success).toBe(false);
    expect(res.missingInput.reason).toContain('provider 403');
    expect(onlyTeamTrendsLines()).toHaveLength(1);
  });

  it('keeps a real team_games payload as data, with no missing input', async () => {
    const res = await run(
      rpcReturning({
        source: 'team_games',
        home: { team: 'KC', wins: 7, losses: 3, net_margin: 6.1, recent_results: ['W', 'W', 'L'] },
        away: { team: 'BUF', wins: 5, losses: 5, net_margin: -1.2, recent_results: ['L', 'W', 'W'] }
      })
    );

    expect(res.success).toBe(true);
    expect(res.missingInput).toBeUndefined();
    expect(res.empty).toBeUndefined();
    expect(res.summary).toContain('[MATCHUP FUNDAMENTALS: mlb-401234567 (L5)]');
    expect(res.summary).toContain('W-L 7-3');
    expect(res.summary).toContain('W-L 5-5');
    expect(onlyTeamTrendsLines()).toHaveLength(0);
  });

  it('keeps the pinned empty-result message for a canonical id with no rows', async () => {
    const res = await (getMatchupFundamentalsTool as any).execute(
      { game_id: '0123456789abcdef0123456789abcdef' },
      { fetchFn: rpcReturning({ source: 'empty', status: 'no_rows' }), env: ENV }
    );

    expect(res.success).toBe(true);
    expect(res.empty).toBe(true);
    expect(res.missingInput).toBeUndefined();
    expect(onlyTeamTrendsLines()).toHaveLength(0);
  });
});

describe('callSupabaseRpc failure report', () => {
  it('returns the endpoint, status and reason', async () => {
    const res = await callSupabaseRpc(
      'get_matchup_fundamentals_v1',
      { p_game_id: 'mlb-401234567' },
      { fetchFn: rpcReturning('upstream 403', 403) as any, env: ENV }
    );

    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected failure');
    expect(res.endpoint).toBe(RPC_URL);
    expect(res.status).toBe(403);
    expect(res.reason).toBe('upstream 403');
  });

  it('reports a network failure with status 0 and the reason', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('getaddrinfo ENOTFOUND');
    }) as any;

    const res = await callSupabaseRpc('get_matchup_fundamentals_v1', {}, { fetchFn, env: ENV });

    expect(res.ok).toBe(false);
    if (res.ok) throw new Error('expected failure');
    expect(res.error).toBe('rpc_network_error');
    expect(res.status).toBe(0);
    expect(res.endpoint).toBe(RPC_URL);
    expect(res.reason).toContain('ENOTFOUND');
  });
});
