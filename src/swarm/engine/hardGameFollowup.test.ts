import { describe, it, expect, vi } from 'vitest';
import {
  detectHardGames,
  HARD_GAME_FOLLOWUP_MAX_CALLS
} from './hardGameFollowup.ts';
import { runSeatWithTools } from './seatToolLoop.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { SwarmTool } from '../tools/types.ts';
import { SwarmContext } from '../context.ts';

function createMockTool(name: string, summary: string): SwarmTool {
  return {
    name,
    description: `Mock tool ${name}`,
    parameters: {
      game_id: { type: 'string', description: 'Game ID', required: true },
      market_type: { type: 'string', description: 'Market type', required: false }
    },
    execute: vi.fn(async ({ game_id }: any) => ({
      success: true,
      summary: summary.replace('${game_id}', String(game_id))
    }))
  };
}

describe('F6 hard game detection', () => {
  it('marks only a game with incomplete core key facts as hard', () => {
    const result = detectHardGames({
      gameIds: ['hard-game', 'easy-game'],
      expectedTools: ['get_matchup_fundamentals', 'get_market_movement'],
      availableKeyFactTools: [
        'get_injury_and_roster_delta',
        'get_matchup_fundamentals',
        'get_market_movement'
      ],
      trace: [
        { tool: 'get_matchup_fundamentals', eventId: 'hard-game', status: 'data', summary: 'L5 form' },
        { tool: 'get_matchup_fundamentals', eventId: 'easy-game', status: 'data', summary: 'L5 form' },
        { tool: 'get_market_movement', eventId: 'easy-game', status: 'data', summary: 'Steam: home_steam | Divergence: none' }
      ]
    });

    expect(result.hardGameIds).toEqual(['hard-game']);
    expect(result.reasonsByGame['hard-game']).toContain('low_key_fact_coverage:1/2');
    expect(result.reasonsByGame['hard-game']).toContain('missing_key_fact:get_market_movement');
    expect(result.followUpToolsByGame['hard-game']).toEqual([
      'get_injury_and_roster_delta',
      'get_market_movement'
    ]);
    expect(result.followUpToolsByGame['easy-game']).toBeUndefined();
  });

  it('treats empty, error, and missing key-fact results as hard without retrying an empty tool', () => {
    const result = detectHardGames({
      gameIds: ['empty-game', 'error-game'],
      expectedTools: ['get_injury_and_roster_delta', 'get_market_movement'],
      availableKeyFactTools: [
        'get_injury_and_roster_delta',
        'get_matchup_fundamentals',
        'get_market_movement'
      ],
      trace: [
        { tool: 'get_injury_and_roster_delta', eventId: 'empty-game', status: 'empty', summary: 'no FanDuel snapshots tracked' },
        { tool: 'get_injury_and_roster_delta', eventId: 'error-game', status: 'error' }
      ]
    });

    expect(result.hardGameIds).toEqual(['empty-game', 'error-game']);
    expect(result.reasonsByGame['empty-game']).toContain('missing_key_fact:get_market_movement');
    expect(result.reasonsByGame['error-game']).toContain('missing_key_fact:get_market_movement');
    expect(result.followUpToolsByGame['empty-game']).toEqual([
      'get_matchup_fundamentals',
      'get_market_movement'
    ]);
    expect(result.followUpToolsByGame['error-game']).toEqual([
      'get_matchup_fundamentals',
      'get_market_movement'
    ]);
  });

  it('treats explicit multi-book divergence as a conflicting signal, not neutral or single-book data', () => {
    const conflict = detectHardGames({
      gameIds: ['conflict-game'],
      expectedTools: ['get_market_movement'],
      availableKeyFactTools: ['get_market_movement'],
      trace: [
        {
          tool: 'get_market_movement',
          eventId: 'conflict-game',
          status: 'data',
          summary: 'Steam: home_steam | Divergence: DraftKings -3.5 vs FanDuel -3.0'
        }
      ]
    });
    const neutral = detectHardGames({
      gameIds: ['neutral-game'],
      expectedTools: ['get_market_movement'],
      availableKeyFactTools: ['get_market_movement'],
      trace: [
        {
          tool: 'get_market_movement',
          eventId: 'neutral-game',
          status: 'data',
          summary: 'Steam: neutral | Divergence: single_book'
        }
      ]
    });

    expect(conflict.hardGameIds).toEqual(['conflict-game']);
    expect(conflict.reasonsByGame['conflict-game']).toContain(
      'conflicting_market_signal:get_market_movement'
    );
    expect(neutral.hardGameIds).toEqual([]);
  });

  it('keeps the extra-call cap constant at 2', () => {
    expect(HARD_GAME_FOLLOWUP_MAX_CALLS).toBe(2);
  });
});

describe('F6 one follow-up tool round on hard games', () => {
  it('uses exactly the computed follow-up tools without an LLM selection call and targets only the hard game', async () => {
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Fundamentals for ${game_id}');
    const market = createMockTool('get_market_movement', 'Steam: home_steam | Divergence: none for ${game_id}');
    const injury = createMockTool('get_injury_and_roster_delta', 'Injury report for ${game_id}');
    const registry = new ToolRegistry([fundamentals, market, injury]);
    const toolCalls: Array<{ prompt: string; config: any }> = [];
    const agent: any = {
      provider: 'openrouter',
      role: 'Test Analyst',
      modelName: 'test-model',
      run: vi.fn(async (prompt: string, _ctx: any, config: any) => {
        toolCalls.push({ prompt, config });
        if (config?.tools?.length) {
          return [
            '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-hard"}}]',
            '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-easy"}}]',
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-easy"}}]'
          ].join('');
        }
        return JSON.stringify({ summary: 'Final analysis', picks: [{ eventId: 'nfl-hard', side: 'home' }] });
      })
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'analyst',
      prompt: 'Analyze two games',
      gameIds: ['nfl-hard', 'nfl-easy'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(result.rounds).toBe(2);
    expect(toolCalls.some((call) => call.prompt.includes('HARD GAME FOLLOW-UP'))).toBe(false);
    expect(toolCalls[0]?.config?.tools?.length).toBeGreaterThan(0);
    expect(toolCalls[1]?.config?.tools).toBeUndefined();
    expect(toolCalls[1]?.prompt).toContain('Injury report for nfl-hard');
    expect(JSON.parse(result.report).picks).toEqual([{ eventId: 'nfl-hard', side: 'home' }]);

    const marketCalls = (market.execute as any).mock.calls.map(([params]: any[]) => params);
    const followUpMarketCalls = marketCalls.filter((params: any) => params.game_id === 'nfl-hard');
    expect(followUpMarketCalls).toEqual([{ game_id: 'nfl-hard', market_type: 'all' }]);
    expect(marketCalls).toHaveLength(2);
    expect(marketCalls.some((params: any) => params.game_id === 'nfl-easy' && params.market_type !== undefined)).toBe(false);
    expect(result.toolCallsExecuted.filter((tool) => tool === 'get_market_movement')).toHaveLength(2);
    const injuryCalls = (injury.execute as any).mock.calls.map(([params]: any[]) => params);
    expect(injuryCalls).toEqual([{ game_id: 'nfl-hard' }]);
    expect(result.toolCallsExecuted.filter((tool) => tool === 'get_injury_and_roster_delta')).toHaveLength(1);
    expect(result.toolEvidence).toContain('Injury report for nfl-hard');
  });

  it('caps deterministic follow-up calls at 2 when the computed map has more tools', async () => {
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Fundamentals for ${game_id}');
    const market = createMockTool('get_market_movement', 'Steam: home_steam | Divergence: none for ${game_id}');
    const injury = createMockTool('get_injury_and_roster_delta', 'Injury report for ${game_id}');
    const weather = createMockTool('get_environment_and_weather', 'Weather for ${game_id}');
    const registry = new ToolRegistry([injury, fundamentals, market, weather]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Test Analyst',
      modelName: 'test-model',
      run: vi.fn(async (_prompt: string, _ctx: any, config: any) => {
        if (config?.tools?.length) {
          return [
            '[TOOL_CALL:{"tool":"get_environment_and_weather","parameters":{"game_id":"nfl-hard"}}]',
            '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-easy"}}]',
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-easy"}}]'
          ].join('');
        }
        return JSON.stringify({ summary: 'Final analysis', picks: [{ eventId: 'nfl-hard', side: 'away' }] });
      })
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'analyst',
      prompt: 'Analyze two games',
      gameIds: ['nfl-hard', 'nfl-easy'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(result.rounds).toBe(2);
    const marketCalls = (market.execute as any).mock.calls.map(([params]: any[]) => params);
    const fundamentalsCalls = (fundamentals.execute as any).mock.calls.map(([params]: any[]) => params);
    const injuryCalls = (injury.execute as any).mock.calls.map(([params]: any[]) => params);
    expect(marketCalls.filter((params: any) => params.game_id === 'nfl-hard')).toEqual([]);
    expect(fundamentalsCalls.filter((params: any) => params.game_id === 'nfl-hard')).toEqual([{ game_id: 'nfl-hard' }]);
    expect(injuryCalls).toEqual([{ game_id: 'nfl-hard' }]);
    expect(result.toolCallsExecuted).toEqual([
      'get_environment_and_weather',
      'get_matchup_fundamentals',
      'get_market_movement',
      'get_injury_and_roster_delta',
      'get_matchup_fundamentals'
    ]);
    expect(JSON.parse(result.report).picks).toEqual([{ eventId: 'nfl-hard', side: 'away' }]);
  });

  it('spreads capped deterministic follow-up calls across hard games and keeps final picks', async () => {
    const fundamentals = createMockTool('get_matchup_fundamentals', 'No matchup fundamentals found.');
    const market = createMockTool('get_market_movement', 'Steam: neutral | Divergence: none for ${game_id}');
    const injury = createMockTool('get_injury_and_roster_delta', 'No injury report available.');
    const registry = new ToolRegistry([market, injury, fundamentals]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Test Analyst',
      modelName: 'test-model',
      run: vi.fn(async (_prompt: string, _ctx: any, config: any) => {
        if (config?.tools?.length) {
          return [
            '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-a"}}]',
            '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-b"}}]'
          ].join('');
        }
        return JSON.stringify({ summary: 'Final analysis', picks: [{ eventId: 'nfl-a', side: 'home' }] });
      })
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'analyst',
      prompt: 'Analyze two hard games',
      gameIds: ['nfl-a', 'nfl-b'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(result.rounds).toBe(2);
    const marketCalls = (market.execute as any).mock.calls.map(([params]: any[]) => params);
    expect(marketCalls).toEqual([
      { game_id: 'nfl-a', market_type: 'all' },
      { game_id: 'nfl-b', market_type: 'all' }
    ]);
    expect((injury.execute as any)).not.toHaveBeenCalled();
    expect(result.toolCallsExecuted).toEqual([
      'get_matchup_fundamentals',
      'get_matchup_fundamentals',
      'get_market_movement',
      'get_market_movement'
    ]);
    expect(JSON.parse(result.report).picks).toEqual([{ eventId: 'nfl-a', side: 'home' }]);
  });

  it('leaves a normal game on the current single tool round', async () => {
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Fundamentals for ${game_id}');
    const market = createMockTool('get_market_movement', 'Steam: home_steam | Divergence: none for ${game_id}');
    const registry = new ToolRegistry([fundamentals, market]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Test Analyst',
      modelName: 'test-model',
      run: vi
        .fn()
        .mockResolvedValueOnce(
          '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-normal"}}]' +
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-normal"}}]'
        )
        .mockResolvedValueOnce(JSON.stringify({ summary: 'Normal game analysis', picks: [] }))
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'analyst',
      prompt: 'Analyze one game',
      gameIds: ['nfl-normal'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(result.rounds).toBe(2);
    expect(agent.run.mock.calls.some((call: any[]) => String(call[0]).includes('HARD GAME FOLLOW-UP'))).toBe(false);
  });

  it('runs deterministic follow-up for a hard prefetch betting seat before its final verdict without an LLM selection call', async () => {
    const market = createMockTool('get_market_movement', 'no FanDuel snapshots tracked');
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Form for ${game_id}');
    const registry = new ToolRegistry([market, fundamentals]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Market Proposer',
      modelName: 'test-model',
      run: vi.fn(async (prompt: string, _ctx: any, config: any) => {
        expect(config?.tools).toBeUndefined();
        expect(prompt).toContain('Form for nfl-hard');
        expect(prompt).not.toContain('HARD GAME FOLLOW-UP');
        return JSON.stringify({ summary: 'Final market verdict', picks: [{ eventId: 'nfl-hard', side: 'home' }] });
      })
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-hard',
      gameIds: ['nfl-hard'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(1);
    expect(result.rounds).toBe(1);
    expect((fundamentals.execute as any)).toHaveBeenCalledTimes(1);
    expect((fundamentals.execute as any)).toHaveBeenCalledWith({ game_id: 'nfl-hard' }, expect.anything());
    expect(result.toolCallsExecuted).toEqual(['get_market_movement', 'get_matchup_fundamentals']);
    expect(result.toolEvidence).toContain('Form for nfl-hard');
    expect(JSON.parse(result.report).picks).toEqual([{ eventId: 'nfl-hard', side: 'home' }]);
  });

  it('does not add a follow-up round to morning judge runs', async () => {
    const market = createMockTool('get_market_movement', 'no FanDuel snapshots tracked');
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Form for ${game_id}');
    const registry = new ToolRegistry([market, fundamentals]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Market Proposer',
      modelName: 'test-model',
      run: vi.fn(async () => JSON.stringify({ summary: 'Morning verdict', picks: [] }))
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-hard',
      gameIds: ['nfl-hard'],
      registry,
      context: new SwarmContext(),
      runConfig: { responseSchema: 'morning_judge' }
    });

    expect(agent.run).toHaveBeenCalledTimes(1);
    expect(result.rounds).toBe(1);
    expect(fundamentals.execute).not.toHaveBeenCalled();
  });
});
