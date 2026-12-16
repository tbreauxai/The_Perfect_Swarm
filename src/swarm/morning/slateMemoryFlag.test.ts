import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  createMorningSlateMemoryBudget,
  MORNING_SLATE_MEMORY_LESSON_LIMIT,
  resetMorningSingleFlight,
  isMorningMemoryRetrievalEnabled
} from './index.ts';
import { executeSwarmWorkflow } from '../engine/index.ts';
import { resolveMemoryGrounding } from '../engine/memoryGrounding.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { globalSemanticCache } from '../cache.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager
} from '../loadBalancer.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';

const ALL_KEYS = {
  GEMINI_API_KEY: 'g-key',
  GROQ_API_KEY: 'gsk-key',
  OPENROUTER_API_KEY: 'sk-or-v1-key',
  MISTRAL_API_KEY: 'm-key'
};

const JUDGE_REPLY = (home: string) => ({
  workflowId: 'wf-s4b',
  finalAnalysis: JSON.stringify({
    likelyWinner: home,
    winProbHome: 0.6,
    winProbAway: 0.4,
    fairSpread: -3,
    fairTotal: 48,
    totalLean: 'none',
    arguments: []
  })
});

const espnEvent = (id: string) => ({
  id,
  date: '2026-10-18T17:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: 'Kansas City Chiefs' } },
        { homeAway: 'away', team: { displayName: 'Denver Broncos' } }
      ],
      odds: [{ details: 'KC -6.5', spread: -6.5, overUnder: 44.5 }]
    }
  ]
});

function slateFetch(events: any[]): typeof fetch {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events }), { status: 200 });
    }
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
}

function enginesFor() {
  return vi.fn().mockImplementation(async (params: any) => {
    const home = String(params.task).match(/Home [^|@\n]+/)?.[0]?.trim() || 'Kansas City Chiefs';
    return JUDGE_REPLY(home);
  });
}

function createSpyCortex() {
  return {
    lookupActionPlan: vi.fn(async () => ({ hit: false })),
    retrieve: vi.fn(async () => [{ id: 'lesson-1', rule: 'NFL lesson one.' }]),
    retrieveExemplars: vi.fn(async () => 'EXEMPLAR'),
    retrieveContrastivePostMortems: vi.fn(async () => ({
      wins: [],
      losses: [],
      formattedBlock: ''
    })),
    retrieveMemories: vi.fn(async () => [
      { category: 'failure_reflection', memory_type: 'failure_reflection', rule: 'Guardrail lesson.' }
    ]),
    listUnprocessedGradedLessons: vi.fn(async () => [
      {
        id: 'graded-1',
        lessonId: 'lesson-1',
        appId: 'duelodds',
        gradedAt: '2026-10-15T00:00:00.000Z'
      }
    ]),
    markGradedLessonFeedbackProcessed: vi.fn(async () => true),
    getActionPlanCache: vi.fn(() => ({ executeLivePlan: vi.fn(async () => []) })),
    resetTelemetryState: vi.fn(),
    getTelemetryState: vi.fn(() => ({
      collectionName: 'test',
      embedModel: 'test',
      embedError: null,
      qdrantError: null,
      topRawScore: null
    })),
    getCollectionPointCount: vi.fn(async () => 0),
    store: vi.fn(async () => 'stored-id'),
    cacheActionPlan: vi.fn(async () => ({ id: 'plan-1' }))
  };
}

function installStubProviders() {
  ProviderRegistry.list();
  for (const providerName of ['gemini', 'groq', 'openrouter', 'mistral']) {
    ProviderRegistry.register({
      providerName,
      async call(o: any) {
        const sys = String(o.systemInstruction || '');
        const judge =
          sys.includes('Morning Swarm Judge') || sys.includes('Swarm Orchestrator');
        if (!judge) {
          return JSON.stringify({
            insights: ['KC rested'],
            anomalies: [],
            summary: 'lean KC'
          });
        }
        if (sys.includes('Morning Swarm Judge')) {
          return JSON.stringify({
            likelyWinner: 'Kansas City Chiefs',
            winProbHome: 0.66,
            winProbAway: 0.34,
            fairSpread: -6,
            fairTotal: 44,
            totalLean: 'none',
            arguments: [],
            invalidationConditions: []
          });
        }
        return JSON.stringify({
          ui_title: 'Call',
          summary: 'Lean KC.',
          components: []
        });
      }
    } as any);
  }
  globalSemanticCache.clear();
  globalTokenBudgetManager.reset();
  globalSpecialistProfiler.reset();
  globalNodeCapacityManager.reset();
  globalProviderLimiter.reset();
}

const GROUNDING_PARAMS = {
  task: 'Analyze this matchup',
  data: '#GAME:EVENT_ID|SPORT|MATCHUP|COMMENCE|WEATHER|POSTED_ODDS\nnfl-1|americanfootball_nfl|Away @ Home|2026-10-18T17:00:00Z|Dome|Home -3',
  targetAppId: 'duelodds',
  includeShared: false,
  bypassCache: true,
  domains: ['nfl'],
  toolRegistry: new ToolRegistry()
};

beforeEach(() => {
  resetMorningSingleFlight();
});

afterEach(() => {
  resetMorningSingleFlight();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalProviderLimiter.reset();
});

describe('S4b morning memory retrieval flag', () => {
  it('reads MORNING_MEMORY_RETRIEVAL with default off', () => {
    expect(isMorningMemoryRetrievalEnabled(undefined)).toBe(false);
    expect(isMorningMemoryRetrievalEnabled({})).toBe(false);
    expect(isMorningMemoryRetrievalEnabled({ MORNING_MEMORY_RETRIEVAL: '0' })).toBe(false);
    expect(isMorningMemoryRetrievalEnabled({ MORNING_MEMORY_RETRIEVAL: 'yes' })).toBe(false);
    expect(isMorningMemoryRetrievalEnabled({ MORNING_MEMORY_RETRIEVAL: '1' })).toBe(true);
    expect(isMorningMemoryRetrievalEnabled({ MORNING_MEMORY_RETRIEVAL: ' TRUE ' })).toBe(true);
  });

  it('keeps retrieval off by default and for non-true flag values', async () => {
    for (const flag of [undefined, '0', 'yes']) {
      const events = [espnEvent(`g-${flag ?? 'missing'}`)];
      const executeWorkflowFn = enginesFor();
      const result = await runMorningSlate({
        dateInput: '2026-10-18',
        env: {
          GEMINI_API_KEY: 'test-key',
          ...(flag !== undefined ? { MORNING_MEMORY_RETRIEVAL: flag } : {})
        },
        fetchFn: slateFetch(events),
        executeWorkflowFn
      });

      expect(result.judged).toBe(1);
      const params = executeWorkflowFn.mock.calls[0]?.[0] as any;
      expect(params.disableMemoryRetrieval).toBe(true);
      expect(params.morningMemoryRetrieval).toBe(false);
    }
  });

  it('passes retrieval-on and the shared slate budget for every game when the flag is on', async () => {
    const events = Array.from({ length: 3 }, (_, i) => espnEvent(`g${i + 1}`));
    const executeWorkflowFn = enginesFor();

    const result = await runMorningSlate({
      dateInput: '2026-10-18',
      env: { GEMINI_API_KEY: 'test-key', MORNING_MEMORY_RETRIEVAL: '1' },
      fetchFn: slateFetch(events),
      executeWorkflowFn
    });

    expect(result.judged).toBe(3);
    const calls = executeWorkflowFn.mock.calls as any[];
    expect(calls).toHaveLength(3);
    const budgets = calls.map(([params]) => params.runMemoryBudget);
    expect(budgets[0]).toMatchObject({
      lessonLimit: MORNING_SLATE_MEMORY_LESSON_LIMIT,
      usedLessons: 0
    });
    for (const [params] of calls) {
      expect(params.disableMemoryRetrieval).toBe(false);
      expect(params.morningMemoryRetrieval).toBe(true);
      expect(params.runMemoryBudget).toBe(budgets[0]);
    }
  });

  it('flag on gives one bounded lesson read per game inside the shared slate cap', async () => {
    const events = Array.from({ length: 4 }, (_, i) => espnEvent(`g${i + 1}`));
    const ctx = createSpyCortex();
    const capturedBudgets: any[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const k of [
      'GEMINI_API_KEY',
      'GROQ_API_KEY',
      'OPENROUTER_API_KEY',
      'MISTRAL_API_KEY',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'NVIDIA_API_KEY'
    ]) {
      vi.stubEnv(k, '');
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        throw new Error(`unexpected network call in test: ${url}`);
      })
    );
    installStubProviders();

    const executeWorkflowFn = (params: any) => {
      capturedBudgets.push(params.runMemoryBudget);
      return executeSwarmWorkflow({ ...params, memoryCortex: ctx as any });
    };

    try {
      const result = await runMorningSlate({
        dateInput: '2026-10-18',
        env: { ...ALL_KEYS, MORNING_MEMORY_RETRIEVAL: '1' },
        fetchFn: slateFetch(events),
        executeWorkflowFn
      });

      expect(result.judged).toBe(4);
      expect(capturedBudgets).toHaveLength(4);
      expect(capturedBudgets[0]).toBe(capturedBudgets[1]);
      expect(capturedBudgets[0]).toMatchObject({
        lessonLimit: MORNING_SLATE_MEMORY_LESSON_LIMIT,
        usedLessons: MORNING_SLATE_MEMORY_LESSON_LIMIT
      });
      expect(ctx.retrieve).toHaveBeenCalledTimes(MORNING_SLATE_MEMORY_LESSON_LIMIT);
      for (const [query, opts, limit] of ctx.retrieve.mock.calls as any[]) {
        expect(typeof query).toBe('string');
        expect(opts).toBeTruthy();
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(MORNING_SLATE_MEMORY_LESSON_LIMIT);
      }
      expect(ctx.retrieveExemplars).not.toHaveBeenCalled();
      expect(ctx.retrieveContrastivePostMortems).not.toHaveBeenCalled();
      expect(ctx.retrieveMemories).not.toHaveBeenCalled();
      expect(ctx.listUnprocessedGradedLessons).not.toHaveBeenCalled();
      expect(ctx.lookupActionPlan).not.toHaveBeenCalled();
      const spentWarnings = warn.mock.calls.filter((c) =>
        String(c[0]).includes('lesson_limit_reached')
      );
      expect(spentWarnings.length).toBeGreaterThanOrEqual(1);
      expect(spentWarnings.some((c) => String(c[0]).includes('seat=morning_slate'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('flag on spent budget returns the normal empty result with lesson_limit_reached', async () => {
    const runBudget = createMorningSlateMemoryBudget();
    runBudget.usedLessons = runBudget.lessonLimit;
    const ctx = createSpyCortex();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await resolveMemoryGrounding({
        ...GROUNDING_PARAMS,
        memoryCortex: ctx as any,
        context: new SwarmContext(),
        disableMemoryRetrieval: false,
        singleLessonRead: true,
        runBudget,
        memoryCaller: 'morning_slate'
      });

      expect(result.historicalContext).toBe('');
      expect(result.actionPlanBypassedQdrant).toBe(false);
      expect(result.reason).toBe('lesson_limit_reached');
      expect(result.memoryBudget?.runBudget).toBe(runBudget);
      expect(ctx.retrieve).not.toHaveBeenCalled();
      expect(ctx.retrieveExemplars).not.toHaveBeenCalled();
      expect(ctx.retrieveContrastivePostMortems).not.toHaveBeenCalled();
      expect(ctx.retrieveMemories).not.toHaveBeenCalled();
      expect(ctx.listUnprocessedGradedLessons).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain('lesson_limit_reached');
      expect(String(warn.mock.calls[0]?.[0])).toContain('seat=morning_slate');
    } finally {
      warn.mockRestore();
    }
  });
});
