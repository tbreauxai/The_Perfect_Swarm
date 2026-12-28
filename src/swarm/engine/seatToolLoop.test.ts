import { describe, it, expect, vi } from 'vitest';
import {
  runSeatWithTools,
  getRoleToolNames,
  getSeatCallDeadlineMs,
  resolveRunAwareSeatDeadlineMs,
  RUN_CRITIC_STAGE_RESERVE_MS,
  RUN_AGGREGATION_RESERVE_MS,
  OFFLINE_CALL_DEADLINE_MS
} from './seatToolLoop.ts';
import { ToolRegistry } from '../tools/registry.ts';
import type { SwarmTool } from '../tools/types.ts';
import { DEFAULT_RUN_DEADLINE_MS } from '../server/runLimits.ts';
import {
  MARKET_NVIDIA_SEAT_DEADLINE_MS,
  QUANT_NVIDIA_SEAT_DEADLINE_MS,
  MARKET_NVIDIA_CALL_DEADLINE_MS,
  QUANT_NVIDIA_CALL_DEADLINE_MS,
  NVIDIA_REASONING_SEAT_TIMEOUT_MS,
} from '../providers/profiles/registry.ts';
import { ANALYST_WINDOW_MS } from '../server/runLimits.ts';

function createMockTool(name: string, summary: string = `[${name} summary]`): SwarmTool {
  return {
    name,
    description: `Mock tool ${name}`,
    parameters: {
      game_id: { type: 'string', description: 'Game ID', required: true }
    },
    execute: vi.fn(async () => ({ success: true, summary }))
  };
}

describe('Seat Tool Loop (PS2 Role-Scoped 2-Round Execution)', () => {
  it('keeps a grading seat alive past the 20s Groq call deadline', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ToolRegistry([createMockTool('get_market_movement')]);
      const mockAgent: any = {
        provider: 'groq',
        role: 'Grading Analyst',
        run: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve('Late autopsy rule.'), 21000)))
      };

      const pending = runSeatWithTools({
        agent: mockAgent,
        seat: 'a2',
        prompt: 'Grade this lost bet',
        registry
      });
      await vi.advanceTimersByTimeAsync(25000);
      const res = await pending;

      expect(res.report).toBe('Late autopsy rule.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives grader, analyst, critic, and manager seats their own deadlines', () => {
    expect(getSeatCallDeadlineMs('groq', 'a2', 'Grading Analyst')).toBe(OFFLINE_CALL_DEADLINE_MS);
    expect(getSeatCallDeadlineMs('cloudflare', 'cf-fallback', 'Cloudflare Grading Fallback')).toBe(OFFLINE_CALL_DEADLINE_MS);
    expect(getSeatCallDeadlineMs('groq', 'a2', 'Market Proposer')).toBe(45000);
    expect(getSeatCallDeadlineMs('groq', 'a1', 'Quant Proposer')).toBe(45000);
    expect(getSeatCallDeadlineMs('nvidia', 'a1', 'Quant Proposer')).toBe(362000);
    expect(getSeatCallDeadlineMs('nvidia', 'a2', 'Market Proposer')).toBe(362000);
    expect(getSeatCallDeadlineMs('gemini', 'a1', 'Quant Proposer')).toBe(122000);
    expect(getSeatCallDeadlineMs('gemini', 'a2', 'Market Proposer')).toBe(122000);
    expect(getSeatCallDeadlineMs('cloudflare', 'a1', 'Quant Proposer')).toBe(45000);
    expect(getSeatCallDeadlineMs('groq', 'critic', 'Risk Critic')).toBe(150000);
    expect(getSeatCallDeadlineMs('groq', 'manager', 'Manager Node')).toBe(75000);
  });

  it('passes NVIDIA a1 and a2 a 360s request timeout, Gemini a1 a 120s timeout, and keeps other analyst seats at 43s', async () => {
    const registry = new ToolRegistry([createMockTool('get_market_movement')]);
    const runCase = async (provider: string, seat: string, role: string, fallbacks: any[] = []) => {
      let seenTimeoutMs: number | undefined;
      const mockAgent: any = {
        provider,
        role,
        fallbacks,
        run: vi.fn(async (_p: string, _ctx: any, cfg: any) => {
          seenTimeoutMs = cfg?.timeoutMs;
          return 'Final report.';
        })
      };
      await runSeatWithTools({ agent: mockAgent, seat, prompt: 'Analyze', registry });
      return seenTimeoutMs;
    };

    expect(await runCase('nvidia', 'a1', 'Quant Proposer')).toBe(360000);
    expect(await runCase('nvidia', 'a2', 'Market Proposer')).toBe(360000);
    expect(await runCase('gemini', 'a1', 'Quant Proposer')).toBe(120000);
    expect(await runCase('gemini', 'a1', 'Quant Proposer', [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' }])).toBe(360000);
    expect(await runCase('groq', 'a1', 'Quant Proposer')).toBe(43000);
    expect(await runCase('cloudflare', 'a1', 'Quant Proposer')).toBe(43000);
  });

  it('gives the morning judge Groq seat the same longer deadline', () => {
    expect(getSeatCallDeadlineMs('groq', 'a2', 'Market Proposer', true)).toBe(OFFLINE_CALL_DEADLINE_MS);
    expect(getSeatCallDeadlineMs('groq', 'a2', 'Market Proposer', false)).toBe(45000);
    expect(getSeatCallDeadlineMs('groq', 'critic', 'Risk Critic', true)).toBe(OFFLINE_CALL_DEADLINE_MS);
  });

  it('keeps a morning judge seat alive past the 20s Groq call deadline', async () => {
    vi.useFakeTimers();
    try {
      const registry = new ToolRegistry([createMockTool('get_market_movement')]);
      const mockAgent: any = {
        provider: 'groq',
        role: 'Market Proposer',
        run: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve('Judge JSON after limiter wait.'), 60000)))
      };

      const pending = runSeatWithTools({
        agent: mockAgent,
        seat: 'a2',
        prompt: 'Judge this game',
        registry,
        runConfig: { groqMode: 'morning', responseMimeType: 'application/json' }
      });
      await vi.advanceTimersByTimeAsync(65000);
      const res = await pending;

      expect(res.report).toBe('Judge JSON after limiter wait.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('threads the parent run AbortSignal into the seat agent call', async () => {
    const runController = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const mockAgent: any = {
      provider: 'groq',
      role: 'Quant Proposer',
      run: vi.fn(async (_p: string, _ctx: any, cfg: any) => {
        seenSignal = cfg?.signal;
        return 'Final report.';
      })
    };
    const context: any = { abortSignal: runController.signal, addEvent: vi.fn(), events: [] };

    await runSeatWithTools({
      agent: mockAgent,
      seat: 'a1',
      prompt: 'Analyze',
      registry: new ToolRegistry([createMockTool('get_market_movement')]),
      context,
      runConfig: {}
    });

    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal?.aborted).toBe(false);
    runController.abort('run_deadline_exceeded');
    expect(seenSignal?.aborted).toBe(true);
  });

  it('correctly maps seat roles to tools', () => {
    // P7: outdoor physics reaches the general proposer; the market seat keeps its tight budget.
    expect(getRoleToolNames('a1')).toEqual(['get_matchup_fundamentals', 'get_player_prop_splits']);
    expect(getRoleToolNames('a2')).toEqual(['get_market_movement']);
    expect(getRoleToolNames('critic')).toEqual(['get_injury_and_roster_delta', 'get_market_movement', 'get_matchup_fundamentals', 'get_environment_and_weather']);
  });

  it('completes in 1 round when Round 1 emits no tool calls', async () => {
    const registry = new ToolRegistry([createMockTool('get_matchup_fundamentals')]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi.fn(async () => 'Final report without tool calls.')
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a1',
      prompt: 'Analyze KC vs BUF',
      registry
    });

    expect(res.rounds).toBe(1);
    expect(res.report).toBe('Final report without tool calls.');
    expect(res.toolCallsExecuted).toHaveLength(0);
    expect(mockAgent.run).toHaveBeenCalledTimes(1);
  });

  it('executes tools and feeds results into Round 2 (2 rounds max)', async () => {
    const registry = new ToolRegistry([createMockTool('get_market_movement', 'Market delta: -1.0')]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi
        .fn()
        .mockResolvedValueOnce('[TOOL_CALL:{"tool":"get_market_movement","parameters":{"game_id":"nfl-123"}}]')
        .mockResolvedValueOnce('Analysis based on market movement: Home steam detected.')
    };

    const events: string[] = [];
    const mockContext: any = {
      addEvent: (evt: string) => events.push(evt)
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-123',
      registry,
      context: mockContext
    });

    expect(res.rounds).toBe(2);
    expect(res.report).toContain('Analysis based on market movement');
    expect(res.toolCallsExecuted).toEqual(['get_market_movement']);
    expect(events).toContain('Executed Tool: get_market_movement');
    expect(mockAgent.run).toHaveBeenCalledTimes(2);

    // Verify round 2 call received tool results
    const secondCallPrompt = mockAgent.run.mock.calls[1][0];
    expect(secondCallPrompt).toContain('Tool results:');
    expect(secondCallPrompt).toContain('Market delta: -1.0');
  });

  it('falls back to prefetch on Groq native tool 400 rejection', async () => {
    const registry = new ToolRegistry([createMockTool('get_market_movement', 'Prefetched movement: -2.5')]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi
        .fn()
        .mockRejectedValueOnce(new Error('Groq 400 Bad Request: tool_use_failed'))
        .mockResolvedValueOnce('Report using prefetched tool results.')
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'custom_analyst',
      prompt: 'Check market movement for nfl-123',
      gameId: 'nfl-123',
      registry
    });

    expect(res.rounds).toBe(1);
    expect(res.report).toBe('Report using prefetched tool results.');
    expect(res.toolCallsExecuted).toEqual(['get_market_movement']);

    const fallbackPrompt = mockAgent.run.mock.calls[1][0];
    expect(fallbackPrompt).toContain('Prefetched movement: -2.5');
  });

  it('reuses a Risk Critic Round 1 verdict after prefetching role evidence with one LLM call', async () => {
    const injury = createMockTool('get_injury_and_roster_delta', 'Injury report');
    const registry = new ToolRegistry([injury]);
    const verdict = JSON.stringify({ pass: true, criticApproved: true, verdict: 'All legs verified', flags: [] });
    const mockAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      run: vi.fn(async () => verdict)
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'critic',
      prompt: 'Audit R1',
      gameIds: ['nfl-401'],
      registry
    });

    expect(mockAgent.run).toHaveBeenCalledTimes(1);
    expect(res.rounds).toBe(1);
    expect(res.report).toBe(verdict);
    expect(res.toolCallsExecuted).toEqual(['get_injury_and_roster_delta']);
    expect(res.toolEvidence).toContain('Injury report');
    expect(mockAgent.run.mock.calls[0][0]).toContain('Injury report');
  });

  it('returns toolEvidenceItems for successful calls only and omits errors', async () => {
    const registry = new ToolRegistry([
      {
        name: 'get_injury_and_roster_delta',
        description: 'inj',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => ({ success: true, summary: `inj:${game_id}` }))
      },
      {
        name: 'get_matchup_fundamentals',
        description: 'fund',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async () => ({ success: false, error: 'timeout', summary: 'Error: timeout' }))
      }
    ]);
    const mockAgent: any = {
      id: 'a1',
      role: 'a1',
      provider: 'openrouter',
      run: vi.fn(async () => JSON.stringify({ insights: ['ok'], summary: 'ok' }))
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'critic',
      prompt: 'Analyze',
      gameIds: ['nba-1', 'nba-2'],
      registry
    });

    expect(res.toolEvidenceItems).toEqual([
      { tool: 'get_injury_and_roster_delta', eventId: 'nba-1', summary: 'inj:nba-1' },
      { tool: 'get_injury_and_roster_delta', eventId: 'nba-2', summary: 'inj:nba-2' }
    ]);
  });

  it('compacts 9 market entries via compactToolLine within 1100 chars keeping MKT: and ML for each game', async () => {
    const gameIds = Array.from({ length: 9 }, (_, i) => `nba-${i + 1}`);
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'mkt',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => ({
          success: true,
          summary: [
            `[MARKET MOVEMENT: ${game_id} | all]`,
            'Open: -3.5 | Current: -4.5',
            'Steam: neutral (no sharp move) | Divergence: none',
            `ML: -180 / +155 (${game_id})`,
            'Total: 221.5'
          ].join('\n')
        }))
      }
    ]);

    let capturedRound2Prompt = '';
    const mockAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'openrouter',
      run: vi.fn(async (p: string, _ctx: any, opts: any) => {
        if (opts?.tools?.length) {
          return JSON.stringify({
            toolCalls: gameIds.map(id => ({ name: 'get_market_movement', args: { game_id: id } }))
          });
        }
        capturedRound2Prompt = p;
        return JSON.stringify({ pass: true, verdict: 'ok', flags: [] });
      })
    };

    const longSystem = 'S'.repeat(12650);
    await runSeatWithTools({
      agent: mockAgent,
      seat: 'critic',
      prompt: 'Audit picks',
      systemInstruction: longSystem,
      gameIds,
      priorEvidenceItems: [
        {
          tool: 'get_market_movement',
          eventId: 'nba-9',
          summary: '[MARKET MOVEMENT: nba-9 | all]\nOpen: -3.5 | Current: -4.5\nSteam: neutral (no sharp move) | Divergence: none\nML: -180 / +155 (nba-9)\nTotal: 221.5'
        }
      ],
      registry
    });

    const toolSection = capturedRound2Prompt.split('Tool results:\n')[1] || '';
    const mktLines = toolSection.split('\n').filter(l => l.startsWith('MKT:'));
    expect(mktLines.length).toBe(9);
    for (const line of mktLines) {
      expect(line).toContain('ML:');
    }
    expect(toolSection.length).toBeLessThanOrEqual(1100);
  });

  it('re-runs a2 with anti-pass instruction when it passes despite prefetched market data', async () => {
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'mkt',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => ({
          success: true,
          summary: `[MARKET MOVEMENT: ${game_id} | all]\nOpen: -3.5 | Current: -4.5\nSteam: neutral | Divergence: none\nML: -180 / +155 (${game_id})\nTotal: 221.5`
        }))
      }
    ]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi
        .fn()
        .mockResolvedValueOnce(JSON.stringify({ pass: true, verdict: 'no_play', reason: 'no market data fetched' }))
        .mockResolvedValueOnce(JSON.stringify({ picks: [{ eventId: 'nfl-123', side: 'home', line: -4.5 }] }))
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-123',
      gameIds: ['nfl-123'],
      registry
    });

    expect(res.rounds).toBe(2);
    expect(mockAgent.run).toHaveBeenCalledTimes(2);
    const secondCallPrompt = mockAgent.run.mock.calls[1][0];
    expect(secondCallPrompt).toContain('PREFETCHED MARKET DATA AVAILABLE — DO NOT PASS');
    expect(secondCallPrompt).toContain('nfl-123');
    expect(secondCallPrompt).toContain('ML: -180 / +155');
    expect(res.report).toContain('picks');
  });

  it.each([
    { label: 'groqMode morning', runConfig: { groqMode: 'morning', responseMimeType: 'application/json' } },
    { label: 'responseSchema morning_judge', runConfig: { responseSchema: 'morning_judge' } }
  ])('keeps the first morning pass without an anti-pass re-run ($label)', async ({ runConfig }) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const registry = new ToolRegistry([
        {
          name: 'get_market_movement',
          description: 'mkt',
          parameters: { game_id: { type: 'string', description: 'id', required: true } },
          execute: vi.fn(async ({ game_id }: any) => ({
            success: true,
            summary: `[MARKET MOVEMENT: ${game_id} | all]\nOpen: -3.5 | Current: -4.5\nSteam: neutral | Divergence: none\nML: -180 / +155 (${game_id})\nTotal: 221.5`
          }))
        }
      ]);
      const passOutput = JSON.stringify({ pass: true, verdict: 'no_play', reason: 'no market data fetched' });
      const mockAgent: any = {
        provider: 'groq',
        run: vi.fn(async () => passOutput)
      };

      const res = await runSeatWithTools({
        agent: mockAgent,
        seat: 'a2',
        prompt: 'Check market movement for nfl-123',
        gameIds: ['nfl-123'],
        registry,
        runConfig
      });

      expect(res.rounds).toBe(1);
      expect(res.report).toBe(passOutput);
      expect(mockAgent.run).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).includes('morning pass'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('keeps a morning pass without prefetch re-run for a non-betting seat', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const registry = new ToolRegistry([createMockTool('get_market_movement')]);
      const passOutput = JSON.stringify({ pass: true, verdict: 'no_play', reason: 'no market data' });
      const mockAgent: any = {
        provider: 'groq',
        role: 'Analyst',
        run: vi.fn(async () => passOutput)
      };

      const res = await runSeatWithTools({
        agent: mockAgent,
        seat: 'analyst',
        prompt: 'Analyze nfl-123',
        gameIds: ['nfl-123'],
        registry,
        runConfig: { groqMode: 'morning' }
      });

      expect(res.rounds).toBe(1);
      expect(res.report).toBe(passOutput);
      expect(mockAgent.run).toHaveBeenCalledTimes(1);
      expect(log.mock.calls.some((c) => String(c[0]).includes('morning pass'))).toBe(true);
    } finally {
      log.mockRestore();
    }
  });

  it('still retries a morning seat after a Groq native tool 400 error', async () => {
    const registry = new ToolRegistry([createMockTool('get_market_movement', 'Prefetched movement: -2.5')]);
    const mockAgent: any = {
      provider: 'groq',
      role: 'Analyst',
      run: vi
        .fn()
        .mockRejectedValueOnce(new Error('Groq 400 Bad Request: tool_use_failed'))
        .mockResolvedValueOnce('Report using prefetched tool results.')
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'analyst',
      prompt: 'Check market movement for nfl-123',
      gameId: 'nfl-123',
      registry,
      runConfig: { groqMode: 'morning' }
    });

    expect(res.rounds).toBe(1);
    expect(res.report).toBe('Report using prefetched tool results.');
    expect(mockAgent.run).toHaveBeenCalledTimes(2);
    expect(mockAgent.run.mock.calls[1][0]).toContain('Prefetched movement: -2.5');
  });

  it('does not re-run a2 when it passes but prefetched market data is empty', async () => {
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'mkt',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async () => ({
          success: true,
          summary: 'no FanDuel snapshots tracked'
        }))
      }
    ]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi.fn(async () => JSON.stringify({ pass: true, verdict: 'no_play', reason: 'no market data' }))
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-123',
      gameIds: ['nfl-123'],
      registry
    });

    expect(res.rounds).toBe(1);
    expect(mockAgent.run).toHaveBeenCalledTimes(1);
  });

  it('does not re-run a2 when it does not pass despite having prefetched market data', async () => {
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'mkt',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => ({
          success: true,
          summary: `[MARKET MOVEMENT: ${game_id} | all]\nOpen: -3.5 | Current: -4.5\nSteam: neutral | Divergence: none\nML: -180 / +155 (${game_id})\nTotal: 221.5`
        }))
      }
    ]);
    const mockAgent: any = {
      provider: 'groq',
      run: vi.fn(async () => JSON.stringify({ picks: [{ eventId: 'nfl-123', side: 'home', line: -4.5 }] }))
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-123',
      gameIds: ['nfl-123'],
      registry
    });

    expect(res.rounds).toBe(1);
    expect(mockAgent.run).toHaveBeenCalledTimes(1);
    expect(res.report).toContain('picks');
  });

  it('lifts NVIDIA reasoning-seat constants and fits one full attempt plus reserves in the run window', () => {
    expect(NVIDIA_REASONING_SEAT_TIMEOUT_MS).toBe(360000);
    expect(QUANT_NVIDIA_CALL_DEADLINE_MS).toBe(NVIDIA_REASONING_SEAT_TIMEOUT_MS + 2000);
    expect(MARKET_NVIDIA_CALL_DEADLINE_MS).toBe(NVIDIA_REASONING_SEAT_TIMEOUT_MS + 2000);
    expect(QUANT_NVIDIA_SEAT_DEADLINE_MS).toBe(380000);
    expect(MARKET_NVIDIA_SEAT_DEADLINE_MS).toBe(380000);
    const reserves = RUN_CRITIC_STAGE_RESERVE_MS + RUN_AGGREGATION_RESERVE_MS;
    expect(ANALYST_WINDOW_MS).toBe(500000);
    expect(DEFAULT_RUN_DEADLINE_MS).toBe(620000);
    expect(ANALYST_WINDOW_MS).toBe(DEFAULT_RUN_DEADLINE_MS - reserves);
    expect(ANALYST_WINDOW_MS).toBeGreaterThanOrEqual(MARKET_NVIDIA_SEAT_DEADLINE_MS);
    expect(QUANT_NVIDIA_CALL_DEADLINE_MS + reserves).toBeLessThanOrEqual(ANALYST_WINDOW_MS);
    expect(MARKET_NVIDIA_SEAT_DEADLINE_MS + reserves).toBeLessThanOrEqual(DEFAULT_RUN_DEADLINE_MS);
  });

  it('keeps two parallel NVIDIA proposer seats alive past the 360s request timeout in the run window', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.setSystemTime(0);
      expect(DEFAULT_RUN_DEADLINE_MS).toBe(620000);
      const analystWindowMs = DEFAULT_RUN_DEADLINE_MS - RUN_CRITIC_STAGE_RESERVE_MS - RUN_AGGREGATION_RESERVE_MS;
      expect(analystWindowMs).toBe(500000);
      expect(analystWindowMs).toBeGreaterThanOrEqual(MARKET_NVIDIA_SEAT_DEADLINE_MS);
      const registry = new ToolRegistry([]);
      const seen: Record<string, number | undefined> = {};
      const a2Agent: any = {
        id: 'a2',
        provider: 'nvidia',
        role: 'Market Proposer',
        modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        run: vi.fn(async (_p: string, _c: any, cfg: any) => {
          seen.a2 = cfg?.timeoutMs;
          await new Promise((resolve) => setTimeout(resolve, 359_000));
          return 'a2 finished after 359s';
        })
      };
      const a1Agent: any = {
        id: 'a1',
        provider: 'nvidia',
        role: 'Quant Proposer',
        modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
        run: vi.fn(async (_p: string, _c: any, cfg: any) => {
          seen.a1 = cfg?.timeoutMs;
          await new Promise((resolve) => setTimeout(resolve, 359_000));
          return 'a1 finished after 359s';
        })
      };
      const runConfig = { responseMimeType: 'application/json', bypassCache: true, runDeadlineAt: DEFAULT_RUN_DEADLINE_MS };
      const a2Pending = runSeatWithTools({ agent: a2Agent, seat: 'a2', prompt: 'Propose market picks', registry, runConfig });
      const a1Pending = runSeatWithTools({ agent: a1Agent, seat: 'a1', prompt: 'Propose quant picks', registry, runConfig });
      await vi.advanceTimersByTimeAsync(360_000);
      expect(seen.a2).toBe(360000);
      expect(seen.a1).toBe(360000);
      const [a2Res, a1Res] = await Promise.all([a2Pending, a1Pending]);
      expect(a2Res.report).toContain('a2 finished after 359s');
      expect(a1Res.report).toContain('a1 finished after 359s');
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('L42: reserves critic and cluster-aggregation budget from the run deadline', () => {
    expect(resolveRunAwareSeatDeadlineMs({
      baseDeadlineMs: 75000,
      isCritic: false,
      now: 0,
      runDeadlineAt: 240000
    })).toBe(75000);
    expect(resolveRunAwareSeatDeadlineMs({
      baseDeadlineMs: 240000,
      isCritic: true,
      now: 78000,
      runDeadlineAt: 240000
    })).toBe(240000 - 78000 - RUN_AGGREGATION_RESERVE_MS);
    expect(resolveRunAwareSeatDeadlineMs({
      baseDeadlineMs: 240000,
      isCritic: true,
      now: 150000,
      runDeadlineAt: 240000
    })).toBe(240000 - 150000 - RUN_AGGREGATION_RESERVE_MS);
    expect(resolveRunAwareSeatDeadlineMs({
      baseDeadlineMs: 75000,
      isCritic: false,
      now: 100000,
      runDeadlineAt: 240000
    })).toBe(240000 - 100000 - RUN_CRITIC_STAGE_RESERVE_MS - RUN_AGGREGATION_RESERVE_MS);
  });

  it('L42: caps a late critic seat so cluster aggregation keeps its tail budget', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.setSystemTime(0);
      const runController = new AbortController();
      (runController.signal as any).deadlineAt = 240000;
      vi.setSystemTime(170000);
      const registry = new ToolRegistry();
      const hangingAgent: any = {
        provider: 'groq',
        role: 'Risk Critic',
        run: vi.fn(() => new Promise(() => {}))
      };
      const pending = runSeatWithTools({
        agent: hangingAgent,
        seat: 'critic',
        prompt: 'Audit picks',
        registry,
        context: { abortSignal: runController.signal, addEvent: vi.fn(), events: [] } as any
      });
      const assertion = expect(pending).rejects.toThrow('seat_timeout');
      await vi.advanceTimersByTimeAsync(10001);
      await assertion;
      expect(Date.now()).toBe(180001);
      expect(Date.now()).toBeLessThanOrEqual(240000 - RUN_AGGREGATION_RESERVE_MS + 1000);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('L42: caps a late proposer seat before it can consume critic + aggregation budget', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.setSystemTime(0);
      const runController = new AbortController();
      (runController.signal as any).deadlineAt = 240000;
      vi.setSystemTime(100000);
      const registry = new ToolRegistry();
      const hangingAgent: any = {
        provider: 'groq',
        role: 'Quant Proposer',
        id: 'a1',
        run: vi.fn(() => new Promise(() => {}))
      };
      const pending = runSeatWithTools({
        agent: hangingAgent,
        seat: 'a1',
        prompt: 'Analyze slate',
        registry,
        context: { abortSignal: runController.signal, addEvent: vi.fn(), events: [] } as any
      });
      const assertion = expect(pending).rejects.toThrow('seat_timeout');
      await vi.advanceTimersByTimeAsync(20001);
      await assertion;
      expect(Date.now()).toBe(120001);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
