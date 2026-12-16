import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GAME_EVIDENCE_PLAN_ENV,
  MAX_EVIDENCE_PLANNED_CALLS,
  formatEvidencePlanLog,
  formatKnownGapsForCritic,
  isGameEvidencePlanEnabled,
  planGameEvidence,
  type GameEvidenceFacts
} from './evidencePlanner.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/registry.ts';
import { executeSwarmWorkflow } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import type { SeedManifest } from '../server/slimPayload.ts';

const CLEAN_FACTS: GameEvidenceFacts = {
  eventId: 'nfl-kc-buf',
  sport: 'nfl',
  homeTeam: 'Kansas City Chiefs',
  awayTeam: 'Buffalo Bills',
  postedLines: {
    spread: -3,
    total: 47.5,
    homeMoneyLine: -160,
    awayMoneyLine: 140,
    details: 'KC -3.0'
  },
  boardData: { present: true, summary: 'KC -3.0' },
  injurySummary: 'Health Balance: home 1 OUT, away 0 OUT',
  weather: { condition: 'Clear', tempF: 65, windMph: 5, precipProb: 10 },
  weatherSummary: 'Conditions: Clear | Temp: 65°F | Wind: 5 mph | Precip: 10%',
  marketSummary: 'Steam: neutral (0 pts) | Divergence: single_book',
  lineMovement: { spreadDelta: 0, totalDelta: 0, steamDirection: 'neutral', snapshotsCount: 2 },
  formSummary: 'Home: W,W,L,W,W | Away: L,W,W,L,W',
  recentForm: { available: true, sampleCount: 5 }
};

describe('AG10 planGameEvidence', () => {
  it('returns a clean checklist and no planned calls for a clean game', () => {
    const plan = planGameEvidence(CLEAN_FACTS);

    expect(plan.ready).toBe(true);
    expect(plan.unsatisfiedItems).toEqual([]);
    expect(plan.plannedToolCalls).toEqual([]);
    expect(plan.items.every((item) => item.satisfied)).toBe(true);
    expect(plan.items.map((item) => item.id)).toEqual([
      'posted_lines',
      'board_data',
      'injury_status',
      'weather_extreme',
      'line_movement',
      'recent_form'
    ]);
    expect(formatEvidencePlanLog(plan)).toContain('evidence ready');
  });

  it('flags missing injury status and requires the injury tool', () => {
    const plan = planGameEvidence({
      ...CLEAN_FACTS,
      injurySummary: undefined,
      injuryStatus: undefined
    });

    expect(plan.ready).toBe(false);
    const gap = plan.unsatisfiedItems.find((item) => item.id === 'injury_status');
    expect(gap).toMatchObject({
      requiredTool: 'get_injury_and_roster_delta',
      priority: 'high',
      satisfied: false,
      reason: 'missing_injury_status'
    });
    expect(plan.plannedToolCalls.map((call) => call.tool)).toContain('get_injury_and_roster_delta');
  });

  it('flags a moved line and requires market movement evidence', () => {
    const plan = planGameEvidence({
      ...CLEAN_FACTS,
      marketSummary: undefined,
      lineMovement: {
        spreadDelta: -2,
        totalDelta: 0,
        steamDirection: 'home_steam',
        snapshotsCount: 2
      }
    });

    expect(plan.ready).toBe(false);
    const gap = plan.unsatisfiedItems.find((item) => item.id === 'line_movement');
    expect(gap).toMatchObject({
      requiredTool: 'get_market_movement',
      priority: 'high',
      satisfied: false,
      reason: 'line_moved_beyond_threshold'
    });
    expect(plan.plannedToolCalls.map((call) => call.tool)).toContain('get_market_movement');
  });

  it('flags extreme weather without weather tool evidence and clears it when the tool returned data', () => {
    const extreme = {
      ...CLEAN_FACTS,
      weatherSummary: undefined,
      weather: { condition: 'Windy', tempF: 40, windMph: 25, precipProb: 20 }
    };
    const gapPlan = planGameEvidence(extreme);
    expect(gapPlan.ready).toBe(false);
    expect(gapPlan.unsatisfiedItems.find((item) => item.id === 'weather_extreme')).toMatchObject({
      requiredTool: 'get_environment_and_weather',
      reason: 'extreme_weather_needs_tool'
    });

    const coveredPlan = planGameEvidence({
      ...extreme,
      weatherSummary: 'Conditions: Windy | Temp: 40°F | Wind: 25 mph | Precip: 20%'
    });
    expect(coveredPlan.unsatisfiedItems.find((item) => item.id === 'weather_extreme')).toBeUndefined();
  });

  it('treats indoor games as weather-satisfied without a weather pull', () => {
    const plan = planGameEvidence({
      ...CLEAN_FACTS,
      eventId: 'nba-lal-bos',
      sport: 'nba',
      weather: null,
      weatherSummary: undefined
    });

    expect(plan.unsatisfiedItems.find((item) => item.id === 'weather_extreme')).toBeUndefined();
    expect(plan.plannedToolCalls.map((call) => call.tool)).not.toContain('get_environment_and_weather');
  });

  it('caps planned calls at the per-game budget and dedupes tools', () => {
    const plan = planGameEvidence({
      eventId: 'nfl-empty',
      sport: 'nfl',
      postedLines: null,
      boardData: { present: false },
      injurySummary: undefined,
      weather: null,
      marketSummary: undefined,
      lineMovement: { spreadDelta: -2, steamDirection: 'home_steam' },
      formSummary: undefined,
      recentForm: { available: false, sampleCount: 0 }
    });

    expect(plan.plannedToolCalls.length).toBeLessThanOrEqual(MAX_EVIDENCE_PLANNED_CALLS);
    expect(new Set(plan.plannedToolCalls.map((call) => call.tool)).size).toBe(
      plan.plannedToolCalls.length
    );
    expect(plan.plannedToolCalls.map((call) => call.tool)).toContain('get_market_movement');
  });

  it('logs gap item names and formats critic known-gaps text', () => {
    const plan = planGameEvidence({
      ...CLEAN_FACTS,
      injurySummary: undefined,
      marketSummary: undefined,
      lineMovement: { spreadDelta: -2, steamDirection: 'home_steam' }
    });

    const log = formatEvidencePlanLog(plan);
    expect(log).toContain('evidence gaps');
    expect(log).toContain('injury_status');
    expect(log).toContain('line_movement');

    const knownGaps = formatKnownGapsForCritic(plan);
    expect(knownGaps).toContain('Known gaps');
    expect(knownGaps).toContain('injury_status [get_injury_and_roster_delta]');
    expect(knownGaps).toContain('line_movement [get_market_movement]');
    expect(formatKnownGapsForCritic(planGameEvidence(CLEAN_FACTS))).toBe('');
  });

  it('is default-off and on only for exactly 1 or true', () => {
    expect(isGameEvidencePlanEnabled({})).toBe(false);
    expect(isGameEvidencePlanEnabled({ [GAME_EVIDENCE_PLAN_ENV]: '0' })).toBe(false);
    expect(isGameEvidencePlanEnabled({ [GAME_EVIDENCE_PLAN_ENV]: 'yes' })).toBe(false);
    expect(isGameEvidencePlanEnabled({ [GAME_EVIDENCE_PLAN_ENV]: '1' })).toBe(true);
    expect(isGameEvidencePlanEnabled({ [GAME_EVIDENCE_PLAN_ENV]: ' TRUE ' })).toBe(true);
  });
});

describe('AG10 engine wiring', () => {
  const manifest: SeedManifest = {
    manifest_version: 'v2-seed',
    candidate_id: 'cand-ag10',
    game_id: 'nfl-ag10',
    sport: 'americanfootball_nfl',
    market_type: 'spread',
    pricing: { selection: 'KC -3.5', book_odds: -110, fair_prob: 0.54, line: -3.5 },
    flags: { is_dome: false, hours_to_kickoff: 4, has_active_injury_tags: true },
    available_tools: [
      'get_matchup_fundamentals',
      'get_injury_and_roster_delta',
      'get_market_movement',
      'get_environment_and_weather'
    ]
  };

  function makeRegistry(injurySummary: string): ToolRegistry {
    const registry = new ToolRegistry();
    const add = (name: string, summary: string) => {
      registry.register({
        name,
        description: name,
        parameters: {},
        execute: async () => ({ success: true, summary })
      });
    };
    add('get_matchup_fundamentals', 'Home: W,W,L,W,W | Away: L,W,W,L,W');
    add('get_injury_and_roster_delta', injurySummary);
    add('get_market_movement', 'Steam: neutral (0 pts) | Divergence: single_book');
    add('get_environment_and_weather', 'Conditions: Clear | Temp: 65°F | Wind: 5 mph | Precip: 10%');
    return registry;
  }

  async function runSeedWorkflow(injurySummary: string) {
    ProviderRegistry.register({
      providerName: 'ag10-mock',
      async call(options: any) {
        if (options.role === 'Manager Node') {
          return JSON.stringify({ recommendation: 'KC -3.5', confidence: 0.8, rationale: 'ok' });
        }
        return JSON.stringify({
          insights: ['KC -3.5 has value'],
          anomalies: [],
          confidence: 0.8,
          summary: 'Recommend KC -3.5 cover.'
        });
      }
    } as any);
    return executeSwarmWorkflow({
      task: 'Evaluate candidate cand-ag10',
      seedManifest: manifest,
      tools: makeRegistry(injurySummary),
      forceFullSwarm: true,
      bypassCache: true,
      settings: {
        agents: [
          { id: 'analyst-1', role: 'Spread Specialist', provider: 'ag10-mock', model: 'mock', apiKey: 'mock' },
          { id: 'manager', role: 'Manager Node', provider: 'ag10-mock', model: 'mock', apiKey: 'mock' }
        ],
        disableMemoryRetrieval: true
      }
    });
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('flag off leaves the result and logs unchanged', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    const result = await runSeedWorkflow('');

    expect(result.evidencePlan).toBeUndefined();
    expect(result.finalAnalysis?.evidencePlan).toBeUndefined();
    expect(logs.join('\n')).not.toContain('[EvidencePlan]');
  });

  it('flag on logs gaps and attaches the checklist to the per-game result', async () => {
    vi.stubEnv(GAME_EVIDENCE_PLAN_ENV, '1');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    const result = await runSeedWorkflow('');

    expect(result.evidencePlan?.eventId).toBe('nfl-ag10');
    expect(result.evidencePlan?.unsatisfiedItems.map((item) => item.id)).toContain('injury_status');
    expect(result.finalAnalysis?.evidencePlan?.eventId).toBe('nfl-ag10');
    expect(logs.join('\n')).toContain('[EvidencePlan] event=nfl-ag10 evidence gaps');
    expect(logs.join('\n')).toContain('injury_status');
  });
});

describe('AG10 critic known-gaps prompt', () => {
  const SLATE = 'event_id=nfl-kc | sport=nfl | BUF @ KC | options: R1 KC -3.0 (-110)';

  it('adds known gaps to the critic prompt only when supplied', async () => {
    let capturedPrompt = '';
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (prompt: string) => {
        capturedPrompt = prompt;
        return JSON.stringify({ pass: true, verdict: 'Approved', flags: [] });
      })
    };
    const executeAnalyst = createAnalystExecutor({
      task: 'Audit proposed pick',
      historicalContext: '',
      chunks: [SLATE],
      profile: null,
      targetAppId: 'duelodds',
      bypassCache: true,
      context: new SwarmContext(),
      settings: { appId: 'duelodds' },
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map()
    });

    await executeAnalyst(criticAgent, SLATE, 0, {
      summaryText: '- [Quant] Proposed 1 leg(s): KC -3.0',
      targetGameIds: ['nfl-kc'],
      knownGaps: ['nfl-kc: injury_status [get_injury_and_roster_delta]']
    });

    expect(capturedPrompt).toContain('Known gaps');
    expect(capturedPrompt).toContain('injury_status [get_injury_and_roster_delta]');
    expect(capturedPrompt).toContain('do not veto solely for these missing items');
  });

  it('does not add a known-gaps line when no gaps are supplied', async () => {
    let capturedPrompt = '';
    const criticAgent: any = {
      id: 'critic',
      role: 'Risk Critic',
      provider: 'groq',
      setSystemInstruction: vi.fn(),
      run: vi.fn(async (prompt: string) => {
        capturedPrompt = prompt;
        return JSON.stringify({ pass: true, verdict: 'Approved', flags: [] });
      })
    };
    const executeAnalyst = createAnalystExecutor({
      task: 'Audit proposed pick',
      historicalContext: '',
      chunks: [SLATE],
      profile: null,
      targetAppId: 'duelodds',
      bypassCache: true,
      context: new SwarmContext(),
      settings: { appId: 'duelodds' },
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map()
    });

    await executeAnalyst(criticAgent, SLATE, 0, {
      summaryText: '- [Quant] Proposed 1 leg(s): KC -3.0',
      targetGameIds: ['nfl-kc']
    });

    expect(capturedPrompt).not.toContain('Known gaps');
  });
});
