import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  runMorningSlate,
  createMorningSlateMemoryBudget,
  MORNING_SLATE_MEMORY_LESSON_LIMIT,
  resetMorningSingleFlight
} from './index.ts';
import { executeSwarmWorkflow } from '../engine/index.ts';
import { resolveMemoryGrounding } from '../engine/memoryGrounding.ts';
import { getDistilledDomainGuardrails } from '../feedback/offlineReflection.ts';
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
  workflowId: 'wf-s4a',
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
        { homeAway: 'home', team: { displayName: `Home ${id}` } },
        { homeAway: 'away', team: { displayName: `Away ${id}` } }
      ],
      odds: [{ details: 'HOME -3.0', spread: -3, overUnder: 48 }]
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
    const home = String(params.task).match(/Home [^|@\n]+/)?.[0]?.trim() || 'Home';
    return JUDGE_REPLY(home);
  });
}

function createLessonReadSpyCortex() {
  return {
    lookupActionPlan: vi.fn(async () => ({ hit: false })),
    retrieve: vi.fn(async () => [{ id: 'lesson-1', rule: 'NFL lesson.' }]),
    retrieveExemplars: vi.fn(async () => ''),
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

describe('S4a morning slate memory budget', () => {
  it('shares one small slate budget and turns memory retrieval off for every game', async () => {
    const events = Array.from({ length: 4 }, (_, i) => espnEvent(`g${i + 1}`));
    const executeWorkflowFn = enginesFor();

    const result = await runMorningSlate({
      dateInput: '2026-10-18',
      env: { GEMINI_API_KEY: 'test-key' },
      fetchFn: slateFetch(events),
      executeWorkflowFn
    });

    expect(result.judged).toBe(4);
    expect(executeWorkflowFn).toHaveBeenCalledTimes(4);
    const budgets = executeWorkflowFn.mock.calls.map(([params]: any[]) => params.runMemoryBudget);
    expect(budgets[0]).toMatchObject({
      lessonLimit: MORNING_SLATE_MEMORY_LESSON_LIMIT,
      usedLessons: 0
    });
    for (const budget of budgets) {
      expect(budget).toBe(budgets[0]);
    }
    for (const [params] of executeWorkflowFn.mock.calls as any[]) {
      expect(params.disableMemoryRetrieval).toBe(true);
    }
  });

  it('makes no lesson retrieval calls across a multi-game morning slate', async () => {
    const events = [espnEvent('g1'), espnEvent('g2')];
    const ctx = createLessonReadSpyCortex();
    const capturedBudgets: any[] = [];
    const calls: Array<{ provider: string; model: string; judge: boolean }> = [];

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
    ProviderRegistry.list();
    for (const providerName of ['gemini', 'groq', 'openrouter', 'mistral']) {
      ProviderRegistry.register({
        providerName,
        async call(o: any) {
          const sys = String(o.systemInstruction || '');
          const judge =
            sys.includes('Morning Swarm Judge') || sys.includes('Swarm Orchestrator');
          calls.push({ provider: providerName, model: o.modelName, judge });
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

    const espnFetch = vi.fn(async (url: string) => {
      if (String(url).includes('/sports/football/nfl/')) {
        return new Response(
          JSON.stringify({
            events: events.map((e) => ({
              ...e,
              competitions: [
                {
                  ...e.competitions[0],
                  competitors: [
                    { homeAway: 'home', team: { displayName: 'Kansas City Chiefs' } },
                    { homeAway: 'away', team: { displayName: 'Denver Broncos' } }
                  ]
                }
              ]
            }))
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ events: [] }), { status: 200 });
    }) as any;

    const executeWorkflowFn = (params: any) => {
      capturedBudgets.push(params.runMemoryBudget);
      return executeSwarmWorkflow({ ...params, memoryCortex: ctx as any });
    };

    const result = await runMorningSlate({
      dateInput: '2026-10-18',
      env: { ...ALL_KEYS },
      fetchFn: espnFetch,
      executeWorkflowFn
    });

    expect(result.judged).toBe(2);
    expect(calls.length).toBeGreaterThan(0);
    expect(capturedBudgets).toHaveLength(2);
    expect(capturedBudgets[0]).toBe(capturedBudgets[1]);
    expect(capturedBudgets[0]?.lessonLimit).toBe(MORNING_SLATE_MEMORY_LESSON_LIMIT);
    expect(ctx.retrieve).not.toHaveBeenCalled();
    expect(ctx.retrieveExemplars).not.toHaveBeenCalled();
    expect(ctx.retrieveContrastivePostMortems).not.toHaveBeenCalled();
    expect(ctx.retrieveMemories).not.toHaveBeenCalled();
    expect(ctx.listUnprocessedGradedLessons).not.toHaveBeenCalled();
  });

  it('returns the normal empty result with lesson_limit_reached when the slate budget is spent', async () => {
    const runBudget = createMorningSlateMemoryBudget();
    runBudget.usedLessons = runBudget.lessonLimit;
    const ctx = createLessonReadSpyCortex();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const result = await resolveMemoryGrounding({
        ...GROUNDING_PARAMS,
        memoryCortex: ctx as any,
        context: new SwarmContext(),
        disableMemoryRetrieval: true,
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

  it('keeps multiple games inside one small shared slate lesson budget', async () => {
    const runBudget = createMorningSlateMemoryBudget();
    const ctx = createLessonReadSpyCortex();
    ctx.retrieve.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => ({
        id: `lesson-${i + 1}`,
        rule: `Lesson ${i + 1}.`
      }))
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      const first = await resolveMemoryGrounding({
        ...GROUNDING_PARAMS,
        memoryCortex: ctx as any,
        context: new SwarmContext(),
        disableMemoryRetrieval: false,
        runBudget,
        memoryCaller: 'morning_slate'
      });
      expect(first.historicalContext).toContain(
        `Retrieved ${MORNING_SLATE_MEMORY_LESSON_LIMIT} relevant historical baselines`
      );
      expect(runBudget.usedLessons).toBe(MORNING_SLATE_MEMORY_LESSON_LIMIT);

      const second = await resolveMemoryGrounding({
        ...GROUNDING_PARAMS,
        memoryCortex: ctx as any,
        context: new SwarmContext(),
        disableMemoryRetrieval: false,
        runBudget,
        memoryCaller: 'morning_slate'
      });
      expect(second.historicalContext).toBe('');
      expect(second.reason).toBe('lesson_limit_reached');
      expect(ctx.retrieve).toHaveBeenCalledTimes(1);
      const spentWarnings = warn.mock.calls.filter((c) => String(c[0]).includes('lesson_limit_reached'));
      expect(spentWarnings).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('skips Qdrant guardrail retrieval when memory retrieval is off', async () => {
    const ctx = {
      retrieveMemories: vi.fn(async () => [
        { category: 'failure_reflection', memory_type: 'failure_reflection', rule: 'Bad lesson.' }
      ])
    };

    const result = await getDistilledDomainGuardrails({
      appId: 's4a-off-app',
      domain: 's4a-off-domain',
      cortex: ctx as any,
      disableMemoryRetrieval: true
    });

    expect(result).toEqual([]);
    expect(ctx.retrieveMemories).not.toHaveBeenCalled();
  });

  it('keeps guardrail Qdrant retrieval inside the shared slate budget', async () => {
    const ctx = {
      retrieveMemories: vi.fn(async () => [
        { category: 'failure_reflection', memory_type: 'failure_reflection', rule: 'Rule one.' },
        { category: 'failure_reflection', memory_type: 'failure_reflection', rule: 'Rule two.' }
      ])
    };
    const runBudget = createMorningSlateMemoryBudget();
    runBudget.lessonLimit = 1;

    const first = await getDistilledDomainGuardrails({
      appId: 's4a-budget-app',
      domain: 's4a-budget-domain',
      cortex: ctx as any,
      runBudget
    });
    expect(first.map((g) => g.rule)).toEqual(['Rule one.']);
    expect(runBudget.usedLessons).toBe(1);
    expect(ctx.retrieveMemories).toHaveBeenCalledTimes(1);

    runBudget.usedLessons = runBudget.lessonLimit;
    const second = await getDistilledDomainGuardrails({
      appId: 's4a-budget-app',
      domain: 's4a-budget-domain',
      cortex: ctx as any,
      runBudget
    });
    expect(second).toEqual([]);
    expect(ctx.retrieveMemories).toHaveBeenCalledTimes(1);
  });
});
