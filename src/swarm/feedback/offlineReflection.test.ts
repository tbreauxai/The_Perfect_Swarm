import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { triggerOfflineFailureReflection, getDistilledDomainGuardrails, clearDistilledGuardrails } from './offlineReflection.ts';
import { DEFAULT_PROVIDER_MODELS } from '../agent.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { GeminiAdapter } from '../providers/gemini.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { MemoryCortex } from '../memory/cortex.ts';

const REFLECTION_ENV_KEYS = ['GEMINI_API_KEY', 'GROQ_API_KEY'] as const;
const originalReflectionEnv = Object.fromEntries(REFLECTION_ENV_KEYS.map((key) => [key, process.env[key]]));

function resetReflectionEnv(): void {
  for (const key of REFLECTION_ENV_KEYS) delete process.env[key];
}

function restoreReflectionEnv(): void {
  for (const key of REFLECTION_ENV_KEYS) {
    const value = originalReflectionEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe('Meta-Learning Failure Reflection (offline)', () => {
  beforeEach(() => {
    resetReflectionEnv();
    clearDistilledGuardrails();
    globalProviderLimiter.reset();
  });

  afterEach(() => {
    restoreReflectionEnv();
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    clearDistilledGuardrails();
    globalProviderLimiter.reset();
  });

    it('executes reflection prompt with agent, parses rule, and upserts graded lesson', async () => {
        let capturedPrompt = '';
        let capturedConfig: any;
        const mockAgent = {
            async run(prompt: string, _context: any, config: any) {
                capturedPrompt = prompt;
                capturedConfig = config;
                return JSON.stringify({
                    rule: 'Do not extrapolate momentum across liquidity regime shifts.',
                    reason: 'Unstated assumption that trading volume would remain above $1M failed.',
                    category: 'failure_reflection'
                });
            }
        };

        const upsertSpy = vi.fn().mockResolvedValue('qdrant-point-123');
        const mockCortex = {
            upsertGradedLesson: upsertSpy
        };

        const result = await triggerOfflineFailureReflection({
            workflowId: 'wf-test-fail-1',
            originApp: 'duelodds',
            outcome: 'loss',
            task: 'Predict Chiefs vs Bills total points',
            reason: 'Heavy rain suppressed passing volume contrary to initial baseline',
            predictionSummary: 'Initial model predicted over 54.5 points with 68% confidence',
            cortex: mockCortex as any,
            agent: mockAgent as any
        });

        expect(capturedConfig?.maxTokens).toBeUndefined();
        expect(capturedConfig?.maxTokensCap).toBeUndefined();
        expect(capturedPrompt).toContain('What unstated assumption or missed anomaly caused this prediction to fail?');
        expect(capturedPrompt).toContain('Formulate 1 concise, preventative, actionable rule');
        expect(result.rule).toBe('Do not extrapolate momentum across liquidity regime shifts.');
        expect(result.reason).toContain('Unstated assumption that trading volume');
        expect(result.category).toBe('failure_reflection');
        expect(result.storedId).toBe('qdrant-point-123');

        expect(upsertSpy).toHaveBeenCalledTimes(1);
        const firstUpsertCall = upsertSpy.mock.calls[0];
        if (!firstUpsertCall) {
            throw new Error(`Expected one guardrail upsert, received ${upsertSpy.mock.calls.length}`);
        }
        const [calledId, calledPayload] = firstUpsertCall;
        expect(calledId).toContain('lesson:failure_reflection:wf-test-fail-1:');
        expect(calledPayload.rule).toBe('Do not extrapolate momentum across liquidity regime shifts.');
        expect(calledPayload.category).toBe('failure_reflection');
        expect(calledPayload.outcome).toBe('loss');
        expect(calledPayload.memoryType).toBe('graded_lesson');
        expect(calledPayload.gradedAt).toBeDefined();
    });

    it('falls back to heuristic preventative rule when agent throws', async () => {
        const mockFailingAgent = {
            async run() {
                throw new Error('LLM rate limited');
            }
        };

        const upsertSpy = vi.fn().mockResolvedValue('qdrant-point-fallback');
        const mockCortex = {
            upsertGradedLesson: upsertSpy
        };

        const result = await triggerOfflineFailureReflection({
            workflowId: 'wf-fallback-2',
            originApp: 'perfect-swarm',
            outcome: 'loss',
            task: 'Analyze system telemetry for outlier anomalies',
            reason: 'Node crash due to memory limit spike',
            cortex: mockCortex as any,
            agent: mockFailingAgent as any
        });

        expect(result.rule).toContain('Preventative Rule:');
        expect(result.rule).toContain('Analyze system telemetry');
        expect(result.category).toBe('failure_reflection');
        expect(result.storedId).toBe('qdrant-point-fallback');

        expect(upsertSpy).toHaveBeenCalledTimes(1);
        const fallbackUpsertCall = upsertSpy.mock.calls[0];
        if (!fallbackUpsertCall) {
            throw new Error(`Expected one guardrail upsert, received ${upsertSpy.mock.calls.length}`);
        }
        const [, calledPayload] = fallbackUpsertCall;
            expect(calledPayload.category).toBe('failure_reflection');
    expect(calledPayload.outcome).toBe('loss');
  });

  it('strips stale R# row ids from reflected guardrails and stored lessons', async () => {
    const upsertSpy = vi.fn().mockResolvedValue('qdrant-point-stale');
    const result = await triggerOfflineFailureReflection({
      workflowId: 'wf-stale-row',
      originApp: 'duelodds',
      outcome: 'loss',
      task: 'Analyze R53 against the late slate',
      reason: 'R75 missed the closing line move',
      predictionSummary: 'R53 was the strongest side',
      cortex: { upsertGradedLesson: upsertSpy } as any,
      agent: {
        async run() {
          return JSON.stringify({
            rule: 'R53: Check late injury news before backing favorites.',
            reason: 'R75 had a stale line.',
            triggerCondition: 'R53 outdoor late game',
            verificationCheck: 'Confirm R75 injury delta before betting.'
          });
        }
      }
    });
    expect(result.rule).toContain('Check late injury news');
    expect(result.reason).toContain('stale line');
    expect(result.distilledGuardrail.rule).not.toMatch(/\bR\d+\b/);
    expect(result.distilledGuardrail.triggerCondition).not.toMatch(/\bR\d+\b/);
    expect(result.distilledGuardrail.verificationCheck).not.toMatch(/\bR\d+\b/);
    const payload = upsertSpy.mock.calls[0]![1]!;
    expect(payload.rule).not.toMatch(/\bR\d+\b/);
    expect(payload.reason).not.toMatch(/\bR\d+\b/);
    expect(payload.triggerCondition).not.toMatch(/\bR\d+\b/);
    expect(payload.verificationCheck).not.toMatch(/\bR\d+\b/);
  });

  it('sanitizes stale R# row ids when reading stored guardrails', async () => {
    const cortex = {
      retrieve: vi.fn(async () => [
        {
          category: 'failure_reflection',
          memoryType: 'graded_lesson',
          rule: 'R53: Old guardrail rule',
          triggerCondition: 'R75 trigger',
          verificationCheck: 'R53 verification check',
          appId: 'stale-guardrail-app',
          domain: 'nba'
        }
      ])
    };
    const guardrails = await getDistilledDomainGuardrails({
      appId: 'stale-guardrail-app',
      domain: 'nba',
      cortex: cortex as any,
      limit: 4
    });
    expect(guardrails[0]?.rule).toContain('Old guardrail rule');
    expect(guardrails[0]?.verificationCheck).toContain('verification check');
    expect(JSON.stringify(guardrails)).not.toMatch(/\bR\d+\b/);
  });

  it('L45: resolves the configured free default model when no reflection agent is injected', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    let capturedModel = '';
    let capturedApiKey = '';
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        capturedModel = options.modelName;
        capturedApiKey = options.apiKey;
        return JSON.stringify({
          rule: 'L45 model reflection: verify late injury news before finalizing.',
          reason: 'L45 model reflection identified a missed injury delta.',
          triggerCondition: 'domain=probe',
          verificationCheck: 'Check the injury report delta.',
          category: 'failure_reflection'
        });
      }
    } as any);

    const upsertSpy = vi.fn().mockResolvedValue('l45-point');
    const result = await triggerOfflineFailureReflection({
      workflowId: 'wf-l45-default-model',
      originApp: 'duelodds',
      outcome: 'loss',
      domain: 'probe',
      task: 'L45 unique task: predict injury impact on late slate',
      reason: 'L45 unique missed injury delta',
      cortex: { upsertGradedLesson: upsertSpy } as any
    });

    expect(capturedModel).toBe(DEFAULT_PROVIDER_MODELS.gemini);
    expect(capturedModel).not.toBe('default');
    expect(capturedApiKey).toBe('test-gemini-key');
    expect(result.rule).toBe('L45 model reflection: verify late injury news before finalizing.');
    expect(result.reason).toContain('L45 model reflection identified');
    expect(result.storedId).toBe('l45-point');
    expect(upsertSpy).toHaveBeenCalledTimes(1);
  });

  it('L45: skips a cooling-down provider and uses the next healthy free default model', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    process.env.GROQ_API_KEY = 'test-groq-key';
    globalProviderLimiter.openModelCooldown('gemini', String(DEFAULT_PROVIDER_MODELS.gemini), 60_000, 'L45 test cooldown');

    let geminiCalls = 0;
    let groqModel = '';
    ProviderRegistry.register({
      providerName: 'gemini',
      async call() {
        geminiCalls += 1;
        return JSON.stringify({ rule: 'Gemini should be skipped.', reason: 'Skipped.' });
      }
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        groqModel = options.modelName;
        return JSON.stringify({
          rule: 'L45 healthy fallback rule: use the next free provider.',
          reason: 'L45 groq reflection reason.',
          category: 'failure_reflection'
        });
      }
    } as any);

    const result = await triggerOfflineFailureReflection({
      workflowId: 'wf-l45-healthy-provider',
      originApp: 'duelodds',
      outcome: 'loss',
      domain: 'probe',
      task: 'L45 unique task: skip cooling-down reflection provider',
      reason: 'L45 unique cooldown path',
      cortex: { upsertGradedLesson: vi.fn().mockResolvedValue('l45-healthy-point') } as any
    });

    expect(geminiCalls).toBe(0);
    expect(groqModel).toBe(DEFAULT_PROVIDER_MODELS.groq);
    expect(groqModel).not.toBe('default');
    expect(result.rule).toBe('L45 healthy fallback rule: use the next free provider.');
  });

  it('L45: fails over to the next configured free provider when the primary model fails', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    process.env.GROQ_API_KEY = 'test-groq-key';
    const modelsCalled: string[] = [];

    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        modelsCalled.push(options.modelName);
        throw new Error('Mock API Error (400): primary model unavailable');
      }
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        modelsCalled.push(options.modelName);
        return JSON.stringify({
          rule: 'L45 failover reflection rule: continue with the healthy fallback.',
          reason: 'L45 failover reflection reason.',
          category: 'failure_reflection'
        });
      }
    } as any);

    const result = await triggerOfflineFailureReflection({
      workflowId: 'wf-l45-failover',
      originApp: 'duelodds',
      outcome: 'loss',
      domain: 'probe',
      task: 'L45 unique task: fail over between configured reflection providers',
      reason: 'L45 unique primary failure',
      cortex: { upsertGradedLesson: vi.fn().mockResolvedValue('l45-failover-point') } as any
    });

    expect(modelsCalled).toEqual([DEFAULT_PROVIDER_MODELS.gemini, DEFAULT_PROVIDER_MODELS.groq]);
    expect(result.rule).toBe('L45 failover reflection rule: continue with the healthy fallback.');
  });

  it('L45: falls back to the heuristic rule when configured reflection providers are unavailable', async () => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    let attempts = 0;
    ProviderRegistry.register({
      providerName: 'gemini',
      async call() {
        attempts += 1;
        throw new Error('Mock API Error (400): reflection provider unavailable');
      }
    } as any);

    const upsertSpy = vi.fn().mockResolvedValue('l45-heuristic-point');
    const result = await triggerOfflineFailureReflection({
      workflowId: 'wf-l45-heuristic',
      originApp: 'duelodds',
      outcome: 'loss',
      domain: 'probe',
      task: 'L45 unavailable heuristic task',
      reason: 'L45 unique unavailable provider path',
      cortex: { upsertGradedLesson: upsertSpy } as any
    });

    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(result.rule).toContain('Preventative Rule:');
    expect(result.rule).toContain('L45 unavailable heuristic task');
    expect(result.storedId).toBe('l45-heuristic-point');
    expect(upsertSpy).toHaveBeenCalledTimes(1);
  });

  it('L46: reloads a stored guardrail from the cortex retrieve path after the in-memory store is cleared', async () => {
    const cortex = new MemoryCortex({ defaultAppId: 'l46-reload-app', isolatedStore: true });
    const stored = await triggerOfflineFailureReflection({
      workflowId: 'wf-l46-reload',
      originApp: 'l46-reload-app',
      outcome: 'loss',
      domain: 'nba',
      task: 'L46 task: predict late injury impact',
      reason: 'L46 reason: missed late injury news',
      cortex,
      agent: {
        async run() {
          return JSON.stringify({
            rule: 'L46 stored guardrail: confirm late injury reports before locking player props.',
            reason: 'Late injury news changed the rotation.',
            triggerCondition: 'domain=nba late scratches',
            verificationCheck: 'Check the final injury report before finalizing.',
            category: 'failure_reflection'
          });
        }
      }
    });
    expect(stored.storedId).toBeTruthy();
    expect((cortex as any).retrieveMemories).toBeUndefined();
    expect(typeof cortex.retrieve).toBe('function');

    clearDistilledGuardrails();

    const reloaded = await getDistilledDomainGuardrails({
      appId: 'l46-reload-app',
      domain: 'nba',
      cortex,
      limit: 4
    });

    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.rule).toContain('confirm late injury reports');
    expect(reloaded[0]?.triggerCondition).toContain('late scratches');
    expect(reloaded[0]?.verificationCheck).toContain('final injury report');
    expect(reloaded[0]?.severity).toBe('high');
  });

  it('L46: reloads sport-keyed guardrails for the sports_analytics persona profile', async () => {
    const cortex = new MemoryCortex({ defaultAppId: 'l46-sports-app', isolatedStore: true });
    await triggerOfflineFailureReflection({
      workflowId: 'wf-l46-sports',
      originApp: 'l46-sports-app',
      outcome: 'loss',
      domain: 'basketball_nba',
      task: 'L46 sports task: predict late lineup impact',
      reason: 'L46 sports reason: missed late lineup news',
      cortex,
      agent: {
        async run() {
          return JSON.stringify({
            rule: 'L46 sports guardrail: confirm starting lineups before locking props.',
            reason: 'A late lineup change changed the rotation.',
            triggerCondition: 'domain=basketball_nba',
            verificationCheck: 'Confirm the official starting lineup.',
            category: 'failure_reflection'
          });
        }
      }
    });
    clearDistilledGuardrails();

    const reloaded = await getDistilledDomainGuardrails({
      appId: 'l46-sports-app',
      domain: 'sports_analytics',
      cortex,
      limit: 4
    });

    expect(reloaded).toHaveLength(1);
    expect(reloaded[0]?.rule).toContain('confirm starting lineups');
  });

  it('L46: reloads a stored guardrail through the Qdrant retrieve query with app and domain filters', async () => {
    const pointId = '11111111-1111-4111-8111-111111111111';
    const queryMock = vi.fn(async (_collection: string, _params: any) => ({
      points: [
        {
          id: pointId,
          score: 0.92,
          payload: {
            id: pointId,
            lessonId: 'lesson:failure_reflection:wf-l46-qdrant:abc12345',
            appId: 'l46-qdrant-app',
            originApp: 'l46-qdrant-app',
            domain: 'basketball_nba',
            rule: 'L46 Qdrant guardrail: verify starting lineups before locking player props.',
            reason: 'L46 Qdrant reason: a late lineup change altered the projection.',
            triggerCondition: 'domain=basketball_nba lineup changes',
            verificationCheck: 'Confirm the official starting lineup before output.',
            severity: 'high',
            category: 'failure_reflection',
            outcome: 'loss',
            type: 'graded_lesson',
            memoryType: 'graded_lesson',
            qualityRating: 0.85,
            verified: true,
            feedbackProcessed: true,
            gradedAt: '2026-12-16T10:00:00.000Z',
            date: '2026-12-16T10:00:00.000Z',
            content: 'L46 Qdrant content about late lineup verification'
          }
        }
      ]
    }));
    const mockClient: any = {
      getCollections: vi.fn().mockResolvedValue({ collections: [{ name: 'l46_qdrant_cortex' }] }),
      getCollection: vi.fn().mockResolvedValue({ payload_schema: {} }),
      createPayloadIndex: vi.fn().mockResolvedValue(true),
      query: queryMock
    };
    const cortex = new MemoryCortex({
      defaultAppId: 'l46-qdrant-app',
      collectionName: 'l46_qdrant_cortex',
      isolatedStore: true
    });
    cortex.qdrant = mockClient;
    clearDistilledGuardrails();

    const guardrails = await getDistilledDomainGuardrails({
      appId: 'l46-qdrant-app',
      domain: 'nba',
      cortex,
      limit: 4
    });

    expect(guardrails).toHaveLength(1);
    expect(guardrails[0]?.rule).toContain('verify starting lineups');
    expect(guardrails[0]?.verificationCheck).toContain('official starting lineup');
    expect(guardrails[0]?.severity).toBe('high');
    expect(cortex.fallbackStore).toHaveLength(0);
    expect(queryMock).toHaveBeenCalledTimes(1);
    const mockCall = queryMock.mock.calls[0];
    expect(mockCall?.[0]).toBe('l46_qdrant_cortex');
    const queryParams = mockCall?.[1] as any;
    expect(queryParams?.with_payload).toBe(true);
    const filter = queryParams?.prefetch?.[0]?.filter;
    const mustJson = JSON.stringify(filter?.must || []);
    expect(mustJson).toContain('l46-qdrant-app');
    expect(mustJson).toContain('basketball_nba');
    expect(mustJson).not.toContain('"value":"global"');
    expect(mustJson).not.toContain('"value":"shared"');
  });

  it('L46: fails closed when the cortex is unavailable or returns no guardrails', async () => {
    const unavailableCortex = new MemoryCortex({ defaultAppId: 'l46-empty-app', isolatedStore: true });
    clearDistilledGuardrails();

    expect(unavailableCortex.isAvailable).toBe(false);
    await expect(
      getDistilledDomainGuardrails({
        appId: 'l46-empty-app',
        domain: 'observability_logs',
        cortex: unavailableCortex
      })
    ).resolves.toEqual([]);

    const emptyCortex = { retrieve: vi.fn(async () => []) };
    await expect(
      getDistilledDomainGuardrails({
        appId: 'l46-empty-app',
        domain: 'observability_logs',
        cortex: emptyCortex as any
      })
    ).resolves.toEqual([]);
    expect(emptyCortex.retrieve).toHaveBeenCalledTimes(1);
  });

  it('L46: keeps an in-memory guardrail and does not throw when the cortex read fails', async () => {
    const upsertSpy = vi.fn().mockResolvedValue('l46-fail-point');
    await triggerOfflineFailureReflection({
      workflowId: 'wf-l46-fail',
      originApp: 'l46-fail-app',
      outcome: 'loss',
      domain: 'observability_logs',
      task: 'L46 fail-closed task',
      reason: 'L46 fail-closed reason',
      cortex: { upsertGradedLesson: upsertSpy } as any,
      agent: {
        async run() {
          return JSON.stringify({
            rule: 'L46 fail-closed rule: check retry counts before finalizing.',
            reason: 'Retry amplification was missed.',
            category: 'failure_reflection'
          });
        }
      }
    });

    const failingCortex = {
      retrieve: vi.fn(async () => {
        throw new Error('Qdrant unavailable');
      })
    };
    const guardrails = await getDistilledDomainGuardrails({
      appId: 'l46-fail-app',
      domain: 'observability_logs',
      cortex: failingCortex as any
    });

    expect(guardrails).toHaveLength(1);
    expect(guardrails[0]?.rule).toContain('check retry counts');
    expect(failingCortex.retrieve).toHaveBeenCalledTimes(1);
  });
});
