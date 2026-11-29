import { afterEach, describe, expect, it, vi } from 'vitest';
import { getInjuryAndRosterDeltaTool } from './swarm/tools/dueloddsRpcTools.ts';

describe('S0: injuryEmptyFakeClean repro — empty RPC source must not render as symmetric [unweighted_fallback]', () => {
  const prevFlag = process.env.SWARM_INJURY_UNAVAILABLE;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_INJURY_UNAVAILABLE;
    } else {
      process.env.SWARM_INJURY_UNAVAILABLE = prevFlag;
    }
  });

  it('source: "empty" with 0 injuries must report Health Balance: unavailable (not symmetric [unweighted_fallback]) when SWARM_INJURY_UNAVAILABLE=1', async () => {
    process.env.SWARM_INJURY_UNAVAILABLE = '1';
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
});
