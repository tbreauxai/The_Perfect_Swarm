import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { triggerOfflineFailureReflection, getDistilledDomainGuardrails, clearDistilledGuardrails } from './offlineReflection.ts';
import { DEFAULT_PROVIDER_MODELS } from '../agent.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { GeminiAdapter } from '../providers/gemini.ts';
import { GroqAdapter } from '../providers/groq.ts';
import { MistralAdapter } from '../providers/mistral.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';

const REFLECTION_ENV_KEYS = ['GEMINI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY'] as const;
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
    ProviderRegistry.register(new MistralAdapter());
    clearDistilledGuardrails();
    globalProviderLimiter.reset();
  });

    it('executes reflection prompt with agent, parses rule, and upserts graded lesson', async () => {
        let capturedPrompt = '';
        const mockAgent = {
            async run(prompt: string) {
                capturedPrompt = prompt;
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
      retrieveMemories: vi.fn(async () => [
        {
          category: 'failure_reflection',
          rule: 'R53: Old guardrail rule',
          triggerCondition: 'R75 trigger',
          verificationCheck: 'R53 verification check',
          app_id: 'stale-guardrail-app',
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
});
