import { describe, it, expect, vi } from 'vitest';
import { createAnalystExecutor } from './analystExecution.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { GameQueryCache } from '../cache/gameQueryCache.ts';
import { CRITIC_VERDICT_SYSTEM_INSTRUCTION } from './constants.ts';

describe('Critic Scoped Evidence Pulls (Goal 2 & Goal 3)', () => {
  const SLATE = [
    'event_id=nba-lal | sport=nba | SAS @ Los Angeles Lakers | options: R1 Lakers -7.5',
    'event_id=nba-lac | sport=nba | SAC @ Los Angeles Clippers | options: R2 Clippers -6.5',
    'event_id=nhl-dal | sport=nhl | MIN @ Dallas Stars | options: R3 Dallas ML',
    'event_id=nba-orl | sport=nba | MIA @ Orlando Magic | options: R4 Magic -2.5',
    'event_id=nfl-kc | sport=nfl | BUF @ Kansas City Chiefs | options: R5 Chiefs -3.0'
  ].join('\n');

  it('CRITIC_VERDICT_SYSTEM_INSTRUCTION includes SCOPE rules', () => {
    expect(CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('SCOPE:');
    expect(CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('Pull evidence only for proposed legs');
    expect(CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('never full slate');
  });

  it('Stage 2 Risk Critic sees the full board and keeps tool pulls scoped to targetGameIds', async () => {
    const pulledByTool: Array<{ tool: string; gameId: string }> = [];
    const mkTool = (name: string) => ({
      name,
      description: name,
      parameters: {
        game_id: { type: 'string' as const, description: 'id', required: true },
        market_type: { type: 'string' as const, description: 'm' }
      },
      execute: vi.fn(async ({ game_id }: any) => {
        pulledByTool.push({ tool: name, gameId: game_id });
        return { success: true, summary: `[${name}: ${game_id}] verified` };
      })
    });

    const registry = new ToolRegistry([
      mkTool('get_injury_and_roster_delta'),
      mkTool('get_market_movement'),
      mkTool('get_matchup_fundamentals'),
      mkTool('get_environment_and_weather')
    ]);

    let capturedCriticPrompt = '';
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'openrouter',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (p: string) => {
        capturedCriticPrompt = p;
        return JSON.stringify({ pass: true, verdict: 'All 3 legs verified', flags: [] });
      })
    };

    const executeAnalyst = createAnalystExecutor({
      task: 'Build a 3-leg parlay',
      historicalContext: '',
      chunks: [SLATE],
      context: new SwarmContext(),
      profile: {} as any,
      targetAppId: 'duelodds',
      toolRegistry: registry,
      analystClusterMap: new Map(),
      bypassCache: true
    });

    const res: any = await executeAnalyst(criticAgent, SLATE, 0, {
      summaryText: '- [Quant] Proposed 3 leg(s): Lakers -7.5 | Clippers -6.5 | Dallas ML',
      targetGameIds: ['nba-lal', 'nba-lac', 'nhl-dal']
    });

    expect(res.pass).toBe(true);
    // Full board: every slate game appears in the Critic prompt.
    expect(capturedCriticPrompt).toContain('nba-lal');
    expect(capturedCriticPrompt).toContain('nba-lac');
    expect(capturedCriticPrompt).toContain('nhl-dal');
    expect(capturedCriticPrompt).toContain('nba-orl');
    expect(capturedCriticPrompt).toContain('nfl-kc');
    expect(capturedCriticPrompt).toContain('Game Slate:');

    // Tool pulls only ran for selected games
    const pulledGameIds = new Set(pulledByTool.map(x => x.gameId));
    expect(pulledGameIds).toEqual(new Set(['nba-lal', 'nba-lac', 'nhl-dal']));
    expect(pulledByTool.some(x => x.tool === 'get_market_movement')).toBe(true);
    expect(pulledByTool.some(x => x.tool === 'get_injury_and_roster_delta')).toBe(true);
  });

  it('2 cited of 12 games: critic pages the full board and tool calls stay scoped to those 2', async () => {
    const twelveGames = Array.from({ length: 12 }, (_, i) => {
      const idx = i + 1;
      return `event_id=nba-g${idx} | sport=nba | Away${idx} @ Home${idx} | options: R${idx} Home${idx} -${idx}.5 (-110)`;
    }).join('\n');

    const pulledByTool: Array<{ tool: string; gameId: string }> = [];
    const mkTool = (name: string) => ({
      name,
      description: name,
      parameters: { game_id: { type: 'string' as const, description: 'id', required: true } },
      execute: vi.fn(async ({ game_id }: any) => {
        pulledByTool.push({ tool: name, gameId: game_id });
        return { success: true, summary: `[${name}: ${game_id}] ok` };
      })
    });

    const registry = new ToolRegistry([
      mkTool('get_injury_and_roster_delta'),
      mkTool('get_market_movement'),
      mkTool('get_matchup_fundamentals'),
      mkTool('get_environment_and_weather')
    ]);

    const capturedPrompts: string[] = [];
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (p: string) => {
        capturedPrompts.push(p);
        return JSON.stringify({ pass: true, verdict: 'Verified 2 cited games', flags: [] });
      })
    };

    const executeAnalyst = createAnalystExecutor({
      task: 'Audit 2 cited games',
      historicalContext: '',
      chunks: [twelveGames],
      profile: null,
      targetAppId: 'duelodds',
      bypassCache: false,
      context: new SwarmContext(),
      settings: { appId: 'duelodds' },
      toolRegistry: registry,
      analystClusterMap: new Map()
    });

    await executeAnalyst(criticAgent, twelveGames, 0, {
      summaryText: 'Proposed: Home3 -3.5, Home10 -10.5',
      targetGameIds: ['nba-g3', 'nba-g10'],
      proposerReports: [],
      proposedPicks: []
    });

    const pulledIds = new Set(pulledByTool.map(p => p.gameId));
    expect(pulledIds).toEqual(new Set(['nba-g3', 'nba-g10']));
    const capturedPrompt = capturedPrompts.join('\n');
    for (const callPrompt of capturedPrompts) {
      expect(callPrompt.length).toBeLessThanOrEqual(5600);
    }
    expect(capturedPrompt).toContain('Away3 @ Home3');
    expect(capturedPrompt).toContain('Away10 @ Home10');
    for (let i = 1; i <= 12; i++) {
      expect(capturedPrompt).toContain(`event_id=nba-g${i}|`);
    }
    expect(capturedPrompt).toContain('Game Slate:');
  });

  it('0 cited games: full board still shown, no tool pulls, critic confirms pass/no-picks', async () => {
    const pulledByTool: Array<{ tool: string; gameId: string }> = [];
    const mkTool = (name: string) => ({
      name,
      description: name,
      parameters: { game_id: { type: 'string' as const, description: 'id', required: true } },
      execute: vi.fn(async ({ game_id }: any) => {
        pulledByTool.push({ tool: name, gameId: game_id });
        return { success: true, summary: `[${name}: ${game_id}] ok` };
      })
    });

    const registry = new ToolRegistry([
      mkTool('get_injury_and_roster_delta'),
      mkTool('get_market_movement')
    ]);

    let capturedPrompt = '';
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (p: string) => {
        capturedPrompt = p;
        return JSON.stringify({ pass: true, verdict: 'No picks proposed', flags: [] });
      })
    };

    const executeAnalyst = createAnalystExecutor({
      task: 'Audit slate',
      historicalContext: '',
      chunks: [SLATE],
      profile: null,
      targetAppId: 'duelodds',
      bypassCache: false,
      context: new SwarmContext(),
      settings: { appId: 'duelodds' },
      toolRegistry: registry,
      analystClusterMap: new Map()
    });

    await executeAnalyst(criticAgent, SLATE, 0, {
      summaryText: 'No picks proposed',
      targetGameIds: [],
      proposerReports: [],
      proposedPicks: []
    });

    expect(pulledByTool).toHaveLength(0);
    expect(capturedPrompt).toContain('Game Slate:');
    expect(capturedPrompt).toContain('nba-lal');
    expect(capturedPrompt).toContain('nba-orl');
    expect(capturedPrompt).toContain('Confirm pass/no-picks');
  });

  it('legs present with empty targetGameIds: recovers gameIds from leg eventIds and prompt includes "Audit all"', async () => {
    const pulledGameIds: string[] = [];
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'get_market_movement',
        parameters: { game_id: { type: 'string' as const, description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => {
          pulledGameIds.push(game_id);
          return { success: true, summary: `[get_market_movement: ${game_id}] ok` };
        })
      }
    ]);
    let capturedPrompt = '';
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (p: string) => {
        capturedPrompt = p;
        return JSON.stringify({ pass: true, verdict: 'Verified Lakers -7.5 and Magic -2.5', flags: [] });
      })
    };

    const executeAnalyst = createAnalystExecutor({
      task: 'Audit slate',
      historicalContext: '',
      chunks: [SLATE],
      profile: null,
      targetAppId: 'duelodds',
      bypassCache: false,
      context: new SwarmContext(),
      settings: { appId: 'duelodds' },
      toolRegistry: registry,
      analystClusterMap: new Map()
    });

    const res: any = await executeAnalyst(criticAgent, SLATE, 0, {
      summaryText: '- [Quant] Proposed 2 leg(s): Lakers -7.5 | Magic -2.5',
      targetGameIds: [],
      proposerReports: [
        {
          role: 'Quant',
          picks: [
            { row: 'R1', side: 'Lakers -7.5' },
            { row: 'R4', side: 'Magic -2.5' }
          ]
        }
      ],
      proposedPicks: [
        { row: 'R1', side: 'Lakers -7.5' },
        { row: 'R4', side: 'Magic -2.5' }
      ]
    });

    expect(capturedPrompt).toContain('Audit all 2 proposed leg(s)');
    expect(pulledGameIds).toEqual(['nba-lal', 'nba-orl']);
    expect(res.coveredEventIds).toEqual(['nba-lal', 'nba-orl']);
  });
});
