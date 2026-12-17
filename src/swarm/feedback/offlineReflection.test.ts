import { describe, it, expect, vi } from 'vitest';
import { triggerOfflineFailureReflection, getDistilledDomainGuardrails } from './offlineReflection.ts';

describe('Meta-Learning Failure Reflection (offline)', () => {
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
});
