import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  getMatchupFundamentalsTool,
  getInjuryAndRosterDeltaTool,
  getPlayerPropSplitsTool,
  getEnvironmentAndWeatherTool,
  getMarketMovementTool,
  getHistoricalLessonsTool,
  dueloddsRpcTools,
  callSupabaseRpc,
  resolveSupabaseRpcConfig,
  resolveSupabaseServiceConfig
} from './dueloddsRpcTools.ts';
import { globalToolRegistry } from './registry.ts';

// Rough token estimator (~4 chars per token)
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const mockEnv = {
  SUPABASE_URL: 'https://mock.supabase.co',
  SUPABASE_ANON_KEY: 'mock-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service-role-key'
};

describe('DuelOdds Database RPC Tools', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('Credentials & Config Resolution', () => {
    it('resolves config with publishable or anon key', () => {
      const cfg = resolveSupabaseRpcConfig(mockEnv);
      expect(cfg).toEqual({
        supabaseUrl: 'https://mock.supabase.co',
        key: 'mock-anon-key'
      });
    });

    it('returns null if SUPABASE_URL or key is missing', () => {
      expect(resolveSupabaseRpcConfig({})).toBeNull();
      expect(resolveSupabaseRpcConfig({ SUPABASE_URL: 'https://foo.com' })).toBeNull();
      expect(resolveSupabaseRpcConfig({ SUPABASE_ANON_KEY: 'key' })).toBeNull();
    });

    it('rejects service-role key only environments with null', () => {
      expect(
        resolveSupabaseRpcConfig({
          SUPABASE_URL: 'https://mock.supabase.co',
          SUPABASE_SERVICE_ROLE_KEY: 'secret-service-role'
        })
      ).toBeNull();
    });

    it('rejects key containing service_role', () => {
      expect(
        resolveSupabaseRpcConfig({
          SUPABASE_URL: 'https://mock.supabase.co',
          SUPABASE_PUBLISHABLE_KEY: 'test-service_role-leak'
        })
      ).toBeNull();
    });

    it('resolves the service-role config for trusted server reads', () => {
      expect(resolveSupabaseServiceConfig(mockEnv)).toEqual({
        supabaseUrl: 'https://mock.supabase.co',
        key: 'mock-service-role-key'
      });
      expect(
        resolveSupabaseServiceConfig({
          SUPABASE_URL: 'https://mock.supabase.co',
          SUPABASE_ANON_KEY: 'mock-anon-key'
        })
      ).toBeNull();
    });

    it('handles missing credentials gracefully on tool execution', async () => {
      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'g-1' },
        { env: {} }
      );
      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_not_configured');
      expect(res.summary).toContain('Error');
    });
  });

  describe('Tool 1: get_matchup_fundamentals', () => {
    it('validates game_id input parameter', async () => {
      const res1 = await (getMatchupFundamentalsTool as any).execute({});
      expect(res1.success).toBe(false);
      expect(res1.error).toBe('invalid_game_id');

      const res2 = await (getMatchupFundamentalsTool as any).execute({ game_id: '   ' });
      expect(res2.success).toBe(false);
      expect(res2.error).toBe('invalid_game_id');
    });

    it('rejects option citation IDs matching ^R\\d+$ with unresolved_game_id before RPC', async () => {
      const mockFetch = vi.fn();
      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'R169' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(res.success).toBe(false);
      expect(res.error).toBe('unresolved_game_id');
    });

    it('returns unresolved_game_id when empty result returned for non-canonical ID', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ status: 'no_rows', source: 'empty' }), { status: 200 })
      );
      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'arbitrary-non-canonical-id' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );
      expect(res.success).toBe(false);
      expect(res.error).toBe('unresolved_game_id');
    });

    it('validates window parameter', async () => {
      const res = await (getMatchupFundamentalsTool as any).execute({
        game_id: 'g-1',
        window: 'L20' // Invalid
      });
      expect(res.success).toBe(false);
      expect(res.error).toBe('invalid_window');
    });

    it('returns empty:true and labeled summary when canonical or hex ID yields empty RPC result', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ status: 'no_rows', source: 'empty' }), { status: 200 })
      );
      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: '0123456789abcdef0123456789abcdef' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );
      expect(res.success).toBe(true);
      expect(res.empty).toBe(true);
      expect(res.summary).toContain('no canonical game for 0123456789abcdef0123456789abcdef');
    });

    it('successfully calls get_matchup_fundamentals_v1 and formats dense summary <= 250 tokens', async () => {
      const mockFetch = vi.fn(async (url: string, init: any) => {
        expect(url).toContain('/rest/v1/rpc/get_matchup_fundamentals_v1');
        const body = JSON.parse(init.body);
        expect(body.p_game_id).toBe('game-kc-buf-2026');
        expect(body.p_window).toBe('L5');
        return new Response(
          JSON.stringify({
            home: {
              team: 'KC',
              games_played: 5,
              wins: 4,
              losses: 1,
              points_for_avg: 27.4,
              points_against_avg: 19.2,
              net_margin: 8.2,
              recent_results: ['W', 'W', 'W', 'L', 'W']
            },
            away: {
              team: 'BUF',
              games_played: 5,
              wins: 3,
              losses: 2,
              points_for_avg: 28.1,
              points_against_avg: 24.5,
              net_margin: 3.6,
              recent_results: ['L', 'W', 'W', 'L', 'W']
            },
            h2h: [
              {
                game_date: '2025-11-17',
                team_abbr: 'KC',
                opponent_abbr: 'BUF',
                team_score: 21,
                opponent_score: 30,
                result: 'L'
              }
            ]
          }),
          { status: 200 }
        );
      });

      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'game-kc-buf-2026', window: 'L5' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[MATCHUP FUNDAMENTALS: game-kc-buf-2026 (L5)]');
      expect(res.summary).toContain('Home (KC): W-L 4-1 | PF/PA 27.4 / 19.2 | Net Margin 8.2 | Recent W,W,W,L,W');
      expect(res.summary).toContain('Away (BUF): W-L 3-2 | PF/PA 28.1 / 24.5 | Net Margin 3.6 | Recent L,W,W,L,W');
      expect(res.summary).toContain('H2H: 2025-11-17: KC vs BUF 21-30 (L)');
      expect(res.summary).not.toContain('Pace:');
      expect(res.summary).not.toContain('ATS Splits:');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('snapshot branch: preserves Rest: and Goalies: lines for nhl-401892843', async () => {
      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            source: 'snapshot',
            sport: 'icehockey_nhl',
            home_team_abbr: 'BOS',
            away_team_abbr: 'TOR',
            home_team_id: '1',
            away_team_id: '2',
            rest_summary: 'BOS on 2 days rest, TOR back-to-back',
            goalie_summary: 'BOS: Ullmark starting; TOR: Woll starting',
            form: {
              items: [
                { team: 'BOS', result: 'W', game_date: '2026-01-10' },
                { team: 'BOS', result: 'L', game_date: '2026-01-08' },
                { team: 'TOR', result: 'W', game_date: '2026-01-10' },
                { team: 'TOR', result: 'W', game_date: '2026-01-08' }
              ]
            },
            h2h: []
          }),
          { status: 200 }
        );
      });

      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'nhl-401892843', window: 'L5' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[MATCHUP FUNDAMENTALS: nhl-401892843 (L5) | source: snapshot]');
      expect(res.summary).toContain('Rest: BOS on 2 days rest, TOR back-to-back');
      expect(res.summary).toContain('Goalies: BOS: Ullmark starting; TOR: Woll starting');
    });

    it('standard branch: preserves Rest: and Goalies: lines for nhl-401892843', async () => {
      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            source: 'standard',
            sport: 'icehockey_nhl',
            home: {
              team: 'BOS',
              wins: 4,
              losses: 1,
              points_for_avg: 3.2,
              points_against_avg: 2.8,
              net_margin: 0.4,
              recent_results: ['W', 'W', 'L', 'W', 'W'],
              last5_results: ['W', 'W', 'L', 'W', 'W'],
              last5_wins: 4,
              last5_losses: 1
            },
            away: {
              team: 'TOR',
              wins: 3,
              losses: 2,
              points_for_avg: 3.0,
              points_against_avg: 3.1,
              net_margin: -0.1,
              recent_results: ['W', 'W', 'W', 'L', 'W'],
              last5_results: ['W', 'W', 'W', 'L', 'W'],
              last5_wins: 4,
              last5_losses: 1
            },
            rest_summary: 'BOS on 2 days rest, TOR back-to-back',
            goalie_summary: 'BOS: Ullmark starting; TOR: Woll starting',
            h2h: []
          }),
          { status: 200 }
        );
      });

      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'nhl-401892843', window: 'L5' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[MATCHUP FUNDAMENTALS: nhl-401892843 (L5)]');
      expect(res.summary).toContain('Rest: BOS on 2 days rest, TOR back-to-back');
      expect(res.summary).toContain('Goalies: BOS: Ullmark starting; TOR: Woll starting');
    });

    it('snapshot branch: avoids duplicate Rest: prefix when already present', async () => {
      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            source: 'snapshot',
            sport: 'icehockey_nhl',
            home_team_abbr: 'BOS',
            away_team_abbr: 'TOR',
            home_team_id: '1',
            away_team_id: '2',
            rest_summary: 'Rest: BOS on 2 days rest',
            goalie_summary: 'Goalies: BOS: Ullmark starting',
            form: {
              items: [
                { team: 'BOS', result: 'W', game_date: '2026-01-10' },
                { team: 'TOR', result: 'W', game_date: '2026-01-10' }
              ]
            },
            h2h: []
          }),
          { status: 200 }
        );
      });

      const res = await (getMatchupFundamentalsTool as any).execute(
        { game_id: 'nhl-401892843', window: 'L5' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('Rest: BOS on 2 days rest');
      expect(res.summary).toContain('Goalies: BOS: Ullmark starting');
      expect(res.summary.match(/Rest:/g)?.length).toBe(1);
      expect(res.summary.match(/Goalies:/g)?.length).toBe(1);
    });
  });

  describe('Tool 2: get_injury_and_roster_delta', () => {
    it('validates game_id parameter', async () => {
      const res = await (getInjuryAndRosterDeltaTool as any).execute({});
      expect(res.success).toBe(false);
      expect(res.error).toBe('invalid_game_id');
    });

    it('calls get_injury_and_roster_delta_v1 and formats active/out statuses and expected minute shifts <= 250 tokens', async () => {
      const mockFetch = vi.fn(async (url: string, init: any) => {
        expect(url).toContain('/rest/v1/rpc/get_injury_and_roster_delta_v1');
        const body = JSON.parse(init.body);
        expect(body.p_game_id).toBe('game-kc-buf-2026');
        expect(body.p_position_group).toBe('WR');
        return new Response(
          JSON.stringify([
            { team_abbr: 'KC', player_name: 'Rashee Rice', position: 'WR', status: 'OUT', minute_shift: -32.5 },
            { team_abbr: 'KC', player_name: 'Xavier Worthy', position: 'WR', status: 'QUESTIONABLE', minute_shift: 8.0 }
          ]),
          { status: 200 }
        );
      });

      const res = await (getInjuryAndRosterDeltaTool as any).execute(
        { game_id: 'game-kc-buf-2026', position_group: 'WR' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[INJURY & ROSTER DELTA: game-kc-buf-2026 | WR]');
      expect(res.summary).toContain('Rashee Rice (WR): OUT (shift: -32.5)');
      expect(res.summary).toContain('Xavier Worthy (WR): QUESTIONABLE (shift: +8)');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });
  });

  describe('Tool 3: get_player_prop_splits', () => {
    it('validates player_id and stat_category parameters', async () => {
      const res1 = await (getPlayerPropSplitsTool as any).execute({ stat_category: 'pass_yds' });
      expect(res1.success).toBe(false);
      expect(res1.error).toBe('invalid_player_id');

      const res2 = await (getPlayerPropSplitsTool as any).execute({ player_id: 'p-1' });
      expect(res2.success).toBe(false);
      expect(res2.error).toBe('invalid_stat_category');

      const res3 = await (getPlayerPropSplitsTool as any).execute({
        player_id: 'p-1',
        stat_category: 'pass_yds',
        last_n: -5
      });
      expect(res3.success).toBe(false);
      expect(res3.error).toBe('invalid_last_n');
    });

    it('calls get_player_prop_splits_v2 without opponent_abbr and formats hit rate, median, variance, and logs <= 250 tokens', async () => {
      const mockFetch = vi.fn(async (url: string, init: any) => {
        expect(url).toContain('/rest/v1/rpc/get_player_prop_splits_v2');
        const body = JSON.parse(init.body);
        expect(body.p_player_id).toBe('p-mahomes-15');
        expect(body.p_stat_category).toBe('pass_yds');
        expect(body.p_last_n).toBe(10);
        expect(body.p_line).toBe(265.5);
        expect(body.p_opponent_abbr).toBeNull();
        return new Response(
          JSON.stringify({
            sample_size: 10,
            mean: 280.2,
            median: 278.0,
            iqr: 35.0,
            hit_rate_pct: 70.0,
            home_hit_rate_pct: 75.0,
            away_hit_rate_pct: 66.7,
            recent_logs: [
              { date: '2026-11-01', val: 292, min: 38, home: true },
              { date: '2026-10-25', val: 245, min: 36, home: false },
              { date: '2026-10-18', val: 310, min: 40, home: true },
              { date: '2026-10-11', val: 275, min: 35, home: false },
              { date: '2026-10-04', val: 280, min: 37, home: true }
            ]
          }),
          { status: 200 }
        );
      });

      const res = await (getPlayerPropSplitsTool as any).execute(
        { player_id: 'p-mahomes-15', stat_category: 'pass_yds', last_n: 10, line: 265.5 },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[PLAYER PROP SPLITS: p-mahomes-15 | pass_yds]');
      expect(res.summary).toContain('Sample: 10 | Mean: 280.2 | Median: 278 | IQR: 35');
      expect(res.summary).toContain('Hit Rate: 70% (Home: 75% | Away: 66.7%) Over 265.5');
      expect(res.summary).toContain('Recent: [292, 245, 310, 275, 280]');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('calls v2 with opponent context and reports dispersion and splits', async () => {
      const mockFetch = vi.fn(async (url: string, init: any) => {
        expect(url).toContain('/rest/v1/rpc/get_player_prop_splits_v2');
        const body = JSON.parse(init.body);
        expect(body.p_player_id).toBe('p1');
        expect(body.p_stat_category).toBe('points');
        expect(body.p_line).toBe(25);
        expect(body.p_opponent_abbr).toBe('BBB');
        return new Response(
          JSON.stringify({
            sample_size: 4,
            mean: 35,
            median: 35,
            iqr: 20,
            variance: 166.67,
            overdispersion: 4.762,
            without_out_starters_mean: 40,
            without_out_starters_games: 2,
            opponent_abbr: 'BBB',
            opponent_defense_allowed_mean: 15,
            opponent_defense_sample: 6,
            hit_rate_pct: 75,
            home_hit_rate_pct: 75,
            away_hit_rate_pct: 75,
            recent_logs: [
              { date: '2026-11-07', val: 50, min: 34, home: false },
              { date: '2026-11-05', val: 40, min: 33, home: true },
              { date: '2026-11-03', val: 30, min: 31, home: false },
              { date: '2026-11-01', val: 20, min: 30, home: true }
            ]
          }),
          { status: 200 }
        );
      });

      const res = await (getPlayerPropSplitsTool as any).execute(
        { player_id: 'p1', stat_category: 'points', line: 25, opponent_abbr: 'bbb' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.data.overdispersion).toBe(4.762);
      expect(res.summary).toContain('Shape: Var 166.67 | s²/μ 4.762 (overdispersed)');
      expect(res.summary).toContain('Out-starters 40 (2)');
      expect(res.summary).toContain('BBB def 15 (6)');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('returns empty-valid result when sample_size is 0', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            sample_size: 0,
            mean: null,
            median: null,
            iqr: null,
            hit_rate_pct: null,
            home_hit_rate_pct: null,
            away_hit_rate_pct: null,
            recent_logs: []
          }),
          { status: 200 }
        )
      );

      const res = await (getPlayerPropSplitsTool as any).execute(
        { player_id: 'p-mahomes-15', stat_category: 'pass_yds' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.empty).toBe(true);
      expect(res.summary).toBe(
        '[PLAYER PROP SPLITS: p-mahomes-15 | pass_yds] No game logs available (sample 0); no splits.'
      );
    });
  });

  describe('Tool 4: get_environment_and_weather', () => {
    it('validates game_id parameter', async () => {
      const res = await (getEnvironmentAndWeatherTool as any).execute({});
      expect(res.success).toBe(false);
      expect(res.error).toBe('invalid_game_id');
    });

    it('short-circuits immediately when is_dome: true is passed without calling RPC', async () => {
      const mockFetch = vi.fn();
      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'game-dome-1', is_dome: true },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(mockFetch).not.toHaveBeenCalled();
      expect(res.success).toBe(true);
      expect(res.is_dome).toBe(true);
      expect(res.short_circuited).toBe(true);
      expect(res.summary).toContain('Indoor / Dome (climate-controlled). Weather factors not applicable.');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('short-circuits when RPC returns is_dome: true', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ is_dome: true, venue_name: 'Allegiant Stadium' }), { status: 200 })
      );

      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'game-vegas-1' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(res.success).toBe(true);
      expect(res.is_dome).toBe(true);
      expect(res.summary).toContain('Indoor / Dome (climate-controlled)');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('formats outdoor weather when is_dome is false <= 250 tokens', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            is_dome: false,
            condition: 'Snow',
            temp_f: 28,
            temp_c: -2,
            wind_mph: 16,
            wind_dir: 'NW',
            precip_prob: 0.65
          }),
          { status: 200 }
        )
      );

      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'game-lambeau-1' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.is_dome).toBe(false);
      expect(res.summary).toContain('[ENVIRONMENT & WEATHER: game-lambeau-1]');
      expect(res.summary).toContain('Conditions: Snow | Temp: 28°F (-2°C)');
      expect(res.summary).toContain('Wind: 16 mph NW | Precip: 65%');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });
    it('rejects option citation IDs matching ^R\\d+$ with unresolved_game_id before RPC', async () => {
      const mockFetch = vi.fn();
      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'R169' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(res.success).toBe(false);
      expect(res.error).toBe('unresolved_game_id');
    });

    it('parses nested weather object and missing fields as N/A without 0% or Clear fallbacks', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            weather: {
              temp_f: 55
              // condition, temp_c, wind_mph, precip_prob omitted
            }
          }),
          { status: 200 }
        )
      );

      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'nfl-401547632' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.is_dome).toBe(false);
      expect(res.summary).toContain('Conditions: N/A | Temp: 55°F (13°C)');
      expect(res.summary).toContain('Wind: N/A | Precip: N/A');
      expect(res.summary).not.toContain('Clear');
      expect(res.summary).not.toContain('0%');
    });

    it('treats indoor: true and status: dome_short_circuit as dome', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ status: 'dome_short_circuit' }), { status: 200 })
      );

      const res = await (getEnvironmentAndWeatherTool as any).execute(
        { game_id: 'nfl-401547632' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.is_dome).toBe(true);
      expect(res.summary).toContain('Indoor / Dome (climate-controlled)');
    });
  });

  describe('Tool 5: get_market_movement', () => {
    it('validates game_id and market_type parameters', async () => {
      const res1 = await (getMarketMovementTool as any).execute({ market_type: 'spread' });
      expect(res1.success).toBe(false);
      expect(res1.error).toBe('invalid_game_id');

      const res2 = await (getMarketMovementTool as any).execute({ game_id: 'g-1' });
      expect(res2.success).toBe(false);
      expect(res2.error).toBe('invalid_market_type');
    });

    it('calls get_market_movement_v1 and formats open vs current, steam, divergence <= 250 tokens', async () => {
      const mockFetch = vi.fn(async (url: string, init: any) => {
        expect(url).toContain('/rest/v1/rpc/get_market_movement_v1');
        const body = JSON.parse(init.body);
        expect(body.p_game_id).toBe('game-kc-buf-2026');
        expect(body.p_market_type).toBe('spread');
        return new Response(
          JSON.stringify({
            snapshots_tracked: 8,
            opening: {
              spread: -2.5,
              price: -110
            },
            latest: {
              spread: -3.5,
              price: -115
            },
            line_delta: -1.0,
            steam_direction: 'home_steam',
            steam_magnitude: 1.0,
            cross_book_divergence: 'DraftKings -3.5 vs FanDuel -3.0'
          }),
          { status: 200 }
        );
      });

      const res = await (getMarketMovementTool as any).execute(
        { game_id: 'game-kc-buf-2026', market_type: 'spread' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toContain('[MARKET MOVEMENT: game-kc-buf-2026 | spread]');
      expect(res.summary).toContain('Open: home HOME -2.5 / away AWAY +2.5 (-110) -> Current: home HOME -3.5 / away AWAY +3.5 (-115) | Delta: -1');
      expect(res.summary).toContain('Steam: home_steam (1 pts) | Divergence: DraftKings -3.5 vs FanDuel -3.0');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('returns empty-valid result when snapshots_tracked is 0', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            snapshots_tracked: 0,
            opening: null,
            latest: null,
            line_delta: null
          }),
          { status: 200 }
        )
      );

      const res = await (getMarketMovementTool as any).execute(
        { game_id: 'game-kc-buf-2026', market_type: 'spread' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.empty).toBe(true);
      expect(res.summary).toContain('no FanDuel snapshots');
    });

    it('distinguishes 1 snapshot with "1 snapshot, no history" without emitting flat delta or steam', async () => {
      const mockFetch = vi.fn(async () =>
        new Response(
          JSON.stringify({
            snapshots_tracked: 1,
            opening: { spread: -3.5, price: -110 },
            latest: { spread: -3.5, price: -110 }
          }),
          { status: 200 }
        )
      );

      const res = await (getMarketMovementTool as any).execute(
        { game_id: 'game-12345', market_type: 'spread' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.summary).toMatch(/1 snapshot/);
      expect(res.summary).toContain('no history');
      expect(res.summary).not.toContain('Delta: 0');
      expect(res.summary).not.toContain('Steam: neutral');
    });
  });

  describe('Tool 6: get_historical_lessons', () => {
    it('validates sport and market_type parameters', async () => {
      const res1 = await (getHistoricalLessonsTool as any).execute({ market_type: 'spread' });
      expect(res1.success).toBe(false);
      expect(res1.error).toBe('invalid_sport');

      const res2 = await (getHistoricalLessonsTool as any).execute({ sport: 'americanfootball_nfl' });
      expect(res2.success).toBe(false);
      expect(res2.error).toBe('invalid_market_type');

      const res3 = await (getHistoricalLessonsTool as any).execute({
        sport: 'americanfootball_nfl',
        market_type: 'spread',
        tags: 'dome' as any
      });
      expect(res3.success).toBe(false);
      expect(res3.error).toBe('invalid_tags');
    });

    it('reads reasoning lessons through the server service key and uses content when lesson is null', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;
      const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
        capturedUrl = url;
        capturedInit = init;
        return new Response(
          JSON.stringify([
            {
              id: 'lesson-supa-1',
              rule_type: 'reasoning_lesson',
              sport: 'basketball_nba',
              market_type: null,
              content: 'NBA b2b teams on 3-in-4 nights hit under 61% when total > 230.',
              lesson: null,
              tags: null
            }
          ]),
          { status: 200 }
        );
      });

      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      const parsed = new URL(capturedUrl);
      expect(parsed.searchParams.get('rule_type')).toBe('eq.reasoning_lesson');
      expect(parsed.searchParams.get('sport')).toBe('in.(basketball_nba,BATCH)');
      expect(parsed.searchParams.get('or')).toBe('(market_type.eq.total,market_type.is.null,market_type.eq.batch)');
      expect(parsed.searchParams.get('order')).toBe('date.desc');
      expect(parsed.searchParams.get('limit')).toBe('20');
      expect((capturedInit?.headers as Record<string, string>).apikey).toBe('mock-service-role-key');
      expect(res.success).toBe(true);
      expect(res.source).toBe('supabase');
      expect(res.count).toBe(1);
      expect(res.lessons[0].lesson).toContain('NBA b2b teams');
      expect(res.summary).toContain('NBA b2b teams on 3-in-4 nights hit under');
      expect(estimateTokens(res.summary)).toBeLessThanOrEqual(250);
    });

    it('prefers requested tags but still returns untagged lessons', async () => {
      const mockFetch = vi.fn(async (url: string) => {
        const parsed = new URL(url);
        expect(parsed.searchParams.get('tags')).toBeNull();
        if (parsed.searchParams.get('rule_type') === 'eq.routing_rule') {
          return new Response('[]', { status: 200 });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'plain',
              rule_type: 'reasoning_lesson',
              sport: 'americanfootball_nfl',
              market_type: 'spread',
              content: 'Plain lesson',
              lesson: null,
              tags: null
            },
            {
              id: 'tagged',
              rule_type: 'reasoning_lesson',
              sport: 'americanfootball_nfl',
              market_type: 'spread',
              content: 'Dome lesson',
              lesson: null,
              tags: ['dome']
            }
          ]),
          { status: 200 }
        );
      });

      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'americanfootball_nfl', market_type: 'spread', tags: ['dome'] },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.source).toBe('supabase');
      expect(res.count).toBe(2);
      expect(res.lessons[0].id).toBe('tagged');
      expect(res.lessons[1].id).toBe('plain');
      expect(res.summary).toContain('Dome lesson');
    });

    it('returns untagged lessons when no row has the requested tags', async () => {
      const mockFetch = vi.fn(async (url: string) => {
        const parsed = new URL(url);
        if (parsed.searchParams.get('rule_type') === 'eq.routing_rule') {
          return new Response('[]', { status: 200 });
        }
        return new Response(
          JSON.stringify([
            {
              id: 'plain',
              rule_type: 'reasoning_lesson',
              sport: 'basketball_nba',
              market_type: null,
              content: 'Plain lesson',
              lesson: null,
              tags: null
            }
          ]),
          { status: 200 }
        );
      });

      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total', tags: ['dome'] },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.source).toBe('supabase');
      expect(res.count).toBe(1);
      expect(res.summary).toContain('Plain lesson');
    });

    it('returns routing rules before reasoning lessons', async () => {
      const mockFetch = vi.fn(async (url: string) => {
        const parsed = new URL(url);
        if (parsed.searchParams.get('rule_type') === 'eq.routing_rule') {
          return new Response(
            JSON.stringify([
              {
                id: 'routing-1',
                rule_type: 'routing_rule',
                sport: 'basketball_nba',
                market_type: 'spread',
                content: '[ROUTING RULE] Always check injury delta',
                lesson: null,
                tags: null
              }
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              id: 'reason-1',
              rule_type: 'reasoning_lesson',
              sport: 'basketball_nba',
              market_type: null,
              content: 'Reasoning lesson',
              lesson: null,
              tags: null
            }
          ]),
          { status: 200 }
        );
      });

      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'spread' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.source).toBe('supabase');
      expect(res.count).toBe(2);
      expect(res.lessons[0].id).toBe('routing-1');
      expect(res.lessons[0].rule_type).toBe('routing_rule');
      expect(res.lessons[1].id).toBe('reason-1');
    });

    it('strips stale R# row ids from recalled lesson text and summary while keeping the lesson context', async () => {
      const mockFetch = vi.fn(async (url: string) => {
        const parsed = new URL(url);
        if (parsed.searchParams.get('rule_type') === 'eq.routing_rule') {
          return new Response(
            JSON.stringify([
              {
                id: 'routing-stale',
                rule_type: 'routing_rule',
                sport: 'basketball_nba',
                market_type: 'spread',
                content: null,
                lesson: null,
                rule: 'R53: Fade public road favorites in late games.',
                tags: null
              }
            ]),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify([
            {
              id: 'reason-stale',
              rule_type: 'reasoning_lesson',
              sport: 'basketball_nba',
              market_type: null,
              content: 'R75: Back-to-backs hit under 61% when the total is over 230; keep the R75 example as a prior slate case.',
              lesson: 'R75: Back-to-backs hit under 61% when the total is over 230; keep the R75 example as a prior slate case.',
              rule: 'R53 rule text that must also be cleaned.',
              tags: null
            }
          ]),
          { status: 200 }
        );
      });

      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'spread' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(true);
      expect(res.count).toBe(2);
      const routing = res.lessons.find((l: any) => l.id === 'routing-stale');
      const reason = res.lessons.find((l: any) => l.id === 'reason-stale');
      expect(routing.rule).toContain('Fade public road favorites');
      expect(routing.content).toContain('Fade public road favorites');
      expect(reason.content).toContain('Back-to-backs hit under 61%');
      expect(reason.content).toContain('prior slate case');
      expect(reason.lesson).toContain('Back-to-backs hit under 61%');
      expect(reason.rule).toContain('rule text that must also be cleaned');
      expect(res.summary).toContain('Fade public road favorites');
      expect(res.summary).toContain('Back-to-backs hit under 61%');
      expect(JSON.stringify(res)).not.toMatch(/\bR(?:53|75)\b/);
    });

    it('returns a clear error without the server service key', async () => {
      const mockFetch = vi.fn();
      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        {
          fetchFn: mockFetch as any,
          env: { SUPABASE_URL: mockEnv.SUPABASE_URL, SUPABASE_ANON_KEY: mockEnv.SUPABASE_ANON_KEY }
        }
      );

      expect(mockFetch).not.toHaveBeenCalled();
      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_not_configured');
      expect(res.summary).toContain('service credentials are missing');
      expect(res.summary).toContain('SUPABASE_SERVICE_ROLE_KEY');
    });

    it('returns a clear error when the Supabase read fails', async () => {
      const mockFetch = vi.fn(async () => new Response('upstream down', { status: 503 }));
      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_read_failed');
      expect(res.message).toContain('503');
      expect(res.summary).toContain('503');
    });

    it('returns a clear error when the Supabase request throws', async () => {
      const mockFetch = vi.fn(async () => {
        throw new Error('network down');
      });
      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_read_failed');
      expect(res.message).toContain('network down');
      expect(res.summary).toContain('network down');
    });

    it('returns a clear error when the Supabase response is not valid JSON', async () => {
      const mockFetch = vi.fn(async () => new Response('not json', { status: 200 }));
      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_read_failed');
      expect(res.message).toContain('invalid JSON');
    });

    it('returns a clear error when the Supabase response has the wrong shape', async () => {
      const mockFetch = vi.fn(async () => new Response(JSON.stringify({ error: 'unexpected' }), { status: 200 }));
      const res = await (getHistoricalLessonsTool as any).execute(
        { sport: 'basketball_nba', market_type: 'total' },
        { fetchFn: mockFetch as any, env: mockEnv }
      );

      expect(res.success).toBe(false);
      expect(res.error).toBe('supabase_read_failed');
      expect(res.message).toContain('unexpected response shape');
    });
  });

  describe('Registry Integration', () => {
    it('registers all DuelOdds database tools in globalToolRegistry', () => {
      for (const tool of dueloddsRpcTools) {
        expect(globalToolRegistry.has(tool.name)).toBe(true);
        expect(globalToolRegistry.get(tool.name)).toBeDefined();
      }
    });

    it('renders compact prompt schema including all 6 tools', () => {
      const schema = globalToolRegistry.renderPromptSchema();
      expect(schema).toContain('Tool: get_matchup_fundamentals');
      expect(schema).toContain('Tool: get_injury_and_roster_delta');
      expect(schema).toContain('Tool: get_player_prop_splits');
      expect(schema).toContain('Tool: get_environment_and_weather');
      expect(schema).toContain('Tool: get_market_movement');
      expect(schema).toContain('Tool: get_historical_lessons');
      expect(schema).toContain('Tool: get_game_context');
    });
  });
});
