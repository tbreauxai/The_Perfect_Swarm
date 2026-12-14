import { describe, expect, it } from 'vitest';
import {
  buildGameScopedPropPrefetchCalls,
  planHeaderAndPropBudget,
} from './prefetchBudget.ts';

const HEADER_TOOLS = ['get_injury_and_roster_delta', 'get_matchup_fundamentals'];

describe('planHeaderAndPropBudget', () => {
  it('gives game headers their own slice and fetches the two deep-dive games first', () => {
    const plan = planHeaderAndPropBudget({
      targetGames: ['g1', 'g2', 'g3'],
      deepDiveGames: ['g2', 'g1'],
      headerTools: HEADER_TOOLS,
      maxCalls: 8,
    });

    expect(plan.orderedGames.slice(0, 2)).toEqual(['g2', 'g1']);
    expect(plan.headerCalls.slice(0, 4)).toEqual([
      { gameId: 'g2', tool: HEADER_TOOLS[0] },
      { gameId: 'g2', tool: HEADER_TOOLS[1] },
      { gameId: 'g1', tool: HEADER_TOOLS[0] },
      { gameId: 'g1', tool: HEADER_TOOLS[1] },
    ]);
    expect(plan.headerSlice).toBe(6);
    expect(plan.propBudget).toBe(2);
    expect(plan.headerCalls.length + plan.propBudget).toBe(8);
  });

  it('never raises the run budget, even when headers cannot all fit', () => {
    const plan = planHeaderAndPropBudget({
      targetGames: ['g1', 'g2'],
      headerTools: HEADER_TOOLS,
      maxCalls: 3,
    });

    expect(plan.headerCalls.length).toBeLessThanOrEqual(3);
    expect(plan.headerCalls.length + plan.propBudget).toBe(3);
    expect(plan.propBudget).toBe(0);
    expect(plan.headerCalls.map((c) => c.gameId)).toEqual(['g1', 'g1', 'g2']);
  });

  it('spends the deep-dive headers before a third game gets any', () => {
    const plan = planHeaderAndPropBudget({
      targetGames: ['g1', 'g2', 'g3'],
      headerTools: HEADER_TOOLS,
      maxCalls: 12,
    });

    expect(plan.headerSlice).toBe(6);
    expect(plan.headerCalls.slice(0, 4)).toEqual([
      { gameId: 'g1', tool: HEADER_TOOLS[0] },
      { gameId: 'g1', tool: HEADER_TOOLS[1] },
      { gameId: 'g2', tool: HEADER_TOOLS[0] },
      { gameId: 'g2', tool: HEADER_TOOLS[1] },
    ]);
    expect(plan.propBudget).toBe(6);
  });
});

describe('buildGameScopedPropPrefetchCalls', () => {
  it('prefetches the named game props inside the remaining budget', () => {
    const calls = buildGameScopedPropPrefetchCalls({
      gameIds: ['g1', 'g2'],
      propParamsByGame: {
        g1: [
          { player_id: 'p1', stat_category: 'points' },
          { player_id: 'p2', stat_category: 'rebounds' },
        ],
        g2: [{ player_id: 'p3', stat_category: 'assists' }],
      },
      maxCalls: 2,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.tool).toBe('get_player_prop_splits');
    expect(calls[0]!.parameters).toEqual({
      game_id: 'g1',
      player_id: 'p1',
      stat_category: 'points',
    });
    expect(calls[1]!.parameters.game_id).toBe('g1');
  });

  it('keeps the existing path for runs with more than two games', () => {
    const calls = buildGameScopedPropPrefetchCalls({
      gameIds: ['g1', 'g2', 'g3'],
      propParamsByGame: { g1: [{ player_id: 'p1', stat_category: 'points' }] },
      maxCalls: 5,
    });

    expect(calls).toEqual([]);
  });

  it('ignores incomplete prop params and duplicate requests', () => {
    const calls = buildGameScopedPropPrefetchCalls({
      gameIds: ['g1'],
      propParamsByGame: {
        g1: [
          { player_id: 'p1', stat_category: 'points' },
          { player_id: 'p1', stat_category: 'points' },
          { player_id: 'p2' },
        ],
      },
      maxCalls: 5,
    });

    expect(calls).toHaveLength(1);
  });
});
