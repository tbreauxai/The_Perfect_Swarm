import { describe, expect, it, vi } from 'vitest';
import { getInjuryAndRosterDeltaTool } from './swarm/tools/dueloddsRpcTools.ts';

describe('S0: injuryEmptyFakeClean repro — empty RPC source must not render as symmetric [unweighted_fallback]', () => {
  it('source: "empty" with 0 injuries always reports Health Balance: unavailable (not symmetric [unweighted_fallback])', async () => {
    const fetchFn: any = vi.fn(async () =>
      new Response(
        JSON.stringify({
          game_id: 'nba-401909999',
          source: 'empty',
          injuries: []
        }),
        { status: 200 }
      )
    );

    const res: any = await getInjuryAndRosterDeltaTool.execute(
      { game_id: 'nba-401909999' },
      {
        fetchFn,
        env: { SUPABASE_URL: 'https://mock.supabase.co', SUPABASE_ANON_KEY: 'mock-anon' },
        game: {
          event_id: 'nba-401909999',
          sport: 'basketball_nba',
          away_team: 'Miami Heat',
          home_team: 'Boston Celtics'
        }
      } as any
    );

    expect(res.success).toBe(true);
    expect(res.data?.health_balance).toBe('unavailable');
    expect(res.summary).toContain('Health Balance: unavailable');
    expect(res.summary).not.toContain('symmetric');
    expect(res.summary).toMatch(/do not treat as healthy|unavailable/i);
  });

  it('keeps genuine 0-0 non-empty source as symmetric', async () => {
    const genuineFetch: any = vi.fn(async () =>
      new Response(JSON.stringify({ game_id: 'nba-401909999', source: 'espn', injuries: [] }), { status: 200 })
    );
    const genuineRes: any = await getInjuryAndRosterDeltaTool.execute(
      { game_id: 'nba-401909999' },
      {
        fetchFn: genuineFetch,
        env: { SUPABASE_URL: 'https://mock.supabase.co', SUPABASE_ANON_KEY: 'mock-anon' },
        game: { event_id: 'nba-401909999', sport: 'basketball_nba', away_team: 'Miami Heat', home_team: 'Boston Celtics' }
      } as any
    );
    expect(genuineRes.data?.health_balance).toContain('symmetric');
  });
});
