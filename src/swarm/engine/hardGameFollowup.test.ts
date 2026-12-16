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
  it('runs one follow-up tool round, caps extra calls at 2, and targets only the hard game', async () => {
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
          const toolTurns = toolCalls.filter((c) => c.config?.tools?.length).length;
          if (toolTurns === 1) {
            return [
              '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-hard"}}]',
              '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-easy"}}]',
              '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-easy"}}]'
            ].join('');
          }
          return [
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-hard","market_type":"spread"}}]',
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-hard","market_type":"total"}}]',
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-hard","market_type":"ml"}}]',
            '[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-easy"}}]'
          ].join('');
        }
        return JSON.stringify({ summary: 'Final analysis', picks: [] });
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

    expect(agent.run).toHaveBeenCalledTimes(3);
    expect(result.rounds).toBe(3);
    expect(toolCalls[1]?.prompt).toContain('HARD GAME FOLLOW-UP');
    expect(toolCalls[1]?.prompt).toContain('nfl-hard');
    expect(toolCalls[1]?.config?.tools?.length).toBeGreaterThan(0);
    expect(toolCalls[2]?.config?.tools).toBeUndefined();

    const marketCalls = (market.execute as any).mock.calls.map(([params]: any[]) => params);
    const followUpMarketCalls = marketCalls.filter(
      (params: any) => params.game_id === 'nfl-hard' && params.market_type
    );
    expect(followUpMarketCalls).toEqual([
      { game_id: 'nfl-hard', market_type: 'spread' },
      { game_id: 'nfl-hard', market_type: 'total' }
    ]);
    expect(marketCalls.some((params: any) => params.game_id === 'nfl-easy' && params.market_type !== undefined)).toBe(false);
    expect(result.toolCallsExecuted.filter((tool) => tool === 'get_market_movement')).toHaveLength(3);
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

  it('gives a hard prefetch betting seat one follow-up round before its final verdict', async () => {
    const market = createMockTool('get_market_movement', 'no FanDuel snapshots tracked');
    const fundamentals = createMockTool('get_matchup_fundamentals', 'Form for ${game_id}');
    const registry = new ToolRegistry([market, fundamentals]);
    const agent: any = {
      provider: 'openrouter',
      role: 'Market Proposer',
      modelName: 'test-model',
      run: vi
        .fn()
        .mockImplementationOnce(async (_p: string, _ctx: any, config: any) => {
          expect(config?.tools?.length).toBeGreaterThan(0);
          return '[TOOL_CALL:{"tool":"get_matchup_fundamentals","parameters":{"game_id":"nfl-hard"}}]';
        })
        .mockResolvedValueOnce(JSON.stringify({ summary: 'Final market verdict', picks: [] }))
    };

    const result = await runSeatWithTools({
      agent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-hard',
      gameIds: ['nfl-hard'],
      registry,
      context: new SwarmContext()
    });

    expect(agent.run).toHaveBeenCalledTimes(2);
    expect(result.rounds).toBe(2);
    expect((fundamentals.execute as any)).toHaveBeenCalledTimes(1);
    expect(result.toolCallsExecuted).toEqual(['get_market_movement', 'get_matchup_fundamentals']);
    expect(result.toolEvidence).toContain('Form for nfl-hard');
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
