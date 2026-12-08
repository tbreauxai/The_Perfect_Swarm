import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import {
    triggerOfflineFailureReflection,
    getDistilledDomainGuardrails,
    formatDistilledGuardrailsBlock,
    clearDistilledGuardrails
} from './offlineReflection.ts';
import { registerFeedbackRoutes, normalizeGeneralizedOutcome } from '../server/routes/feedback.ts';
import { globalFeedbackEngine } from '../feedback.ts';

describe('Generalized Feedback & Automated Domain Rule Distillation', () => {
    beforeEach(() => {
        clearDistilledGuardrails();
    });

    it('normalizes rubricScore, numeric deviations, and correctionText accurately', () => {
        const numRes = normalizeGeneralizedOutcome({
            numericActual: 1000,
            numericPredicted: 500
        });
        expect(numRes.valid).toBe(true);
        expect(numRes.numericErrorRatio).toBe(0.5);
        expect(numRes.accuracyScore).toBe(0.5);
        expect(numRes.effectiveOutcome).toBe('push');
        expect(numRes.shouldReflect).toBe(true);

        const rubricLoss = normalizeGeneralizedOutcome({
            rubricScore: 0.35,
            correctionText: 'Check upstream retry storms before attributing to database saturation.'
        });
        expect(rubricLoss.valid).toBe(true);
        expect(rubricLoss.effectiveOutcome).toBe('loss');
        expect(rubricLoss.accuracyScore).toBe(0.35);
        expect(rubricLoss.shouldReflect).toBe(true);

        const invalidRubric = normalizeGeneralizedOutcome({ rubricScore: 1.4 });
        expect(invalidRubric.valid).toBe(false);

        const unpairedNumeric = normalizeGeneralizedOutcome({ numericActual: 100 });
        expect(unpairedNumeric.valid).toBe(false);
    });

    it('distills structured domain guardrails from rubric/numeric/correction feedback and retrieves scoped by appId & domain', async () => {
        const upsertSpy = vi.fn().mockResolvedValue('lesson-pt-1');
        const mockCortex = { upsertGradedLesson: upsertSpy } as any;

        const reflection = await triggerOfflineFailureReflection({
            workflowId: 'wf-obs-900',
            originApp: 'ops-copilot',
            outcome: 'loss',
            domain: 'observability_logs',
            rubricScore: 0.35,
            numericActual: 2150,
            numericPredicted: 980,
            correctionText: 'Include gateway retry_count >= 3 when attributing 504 latency spikes.',
            task: 'Analyze checkout latency logs',
            cortex: mockCortex,
            agent: {
                async run() {
                    return JSON.stringify({
                        rule: 'Always isolate upstream retry loops before diagnosing backend CPU saturation.',
                        reason: 'High p95 latency was driven by 4x retry amplification.',
                        triggerCondition: 'domain=observability_logs & status_code in [502,504]',
                        verificationCheck: 'Query groupBy retry_count alongside latency_ms.',
                        category: 'failure_reflection'
                    });
                }
            }
        });

        expect(reflection.distilledGuardrail.domain).toBe('observability_logs');
        expect(reflection.distilledGuardrail.appId).toBe('ops-copilot');
        expect(reflection.distilledGuardrail.severity).toBe('high');
        expect(reflection.distilledGuardrail.numericErrorRatio).toBeGreaterThan(0.5);
        expect(upsertSpy).toHaveBeenCalledTimes(1);

        // Same app & domain retrieves the guardrail
        const sameApp = await getDistilledDomainGuardrails({
            appId: 'ops-copilot',
            domain: 'observability_logs'
        });
        expect(sameApp.length).toBe(1);
        expect(sameApp[0]?.rule).toContain('retry loops');

        const promptBlock = formatDistilledGuardrailsBlock(sameApp);
        expect(promptBlock).toContain('DISTILLED DOMAIN GUARDRAILS');
        expect(promptBlock).toContain('retry loops');

        // Different appId is isolated and sees 0 guardrails
        const otherApp = await getDistilledDomainGuardrails({
            appId: 'other-app',
            domain: 'observability_logs'
        });
        expect(otherApp.length).toBe(0);
    });

    it('POST /api/swarm/feedback accepts generalized feedback without explicit win/loss/push outcome and distills guardrail', async () => {
        const app = new Hono();
        app.use('*', async (c, next) => {
            (c as any).set('callerAppId', 'finance-bot');
            await next();
        });

        const wfId = `wf-gen-fb-${Date.now()}`;
        globalFeedbackEngine.getKnowledgeRepository().persistOutcome({
            workflowId: wfId,
            appId: 'finance-bot',
            task: 'Forecast Q4 EBITDA variance',
            agentRoles: ['Quantitative Analyst'],
            domain: 'financial_timeseries',
            timestamp: Date.now()
        } as any);

        const mockCortex = {
            gradeMemoryByWorkflowId: vi.fn().mockResolvedValue({ found: true, alreadyProcessed: false }),
            upsertGradedLesson: vi.fn().mockResolvedValue('mem-id-1'),
            deletePoint: vi.fn()
        } as any;

        registerFeedbackRoutes(app, { defaultCortex: mockCortex } as any);

        // Reject out-of-range rubricScore cleanly
        const badRes = await app.fetch(
            new Request('http://127.0.0.1:3000/api/swarm/feedback', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ workflowId: wfId, rubricScore: 2.5 })
            })
        );
        expect(badRes.status).toBe(400);

        const res = await app.fetch(
            new Request('http://127.0.0.1:3000/api/swarm/feedback', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    workflowId: wfId,
                    domain: 'financial_timeseries',
                    rubricScore: 0.45,
                    numericActual: 142000,
                    numericPredicted: 98000,
                    correctionText: 'Account for Enterprise renewal seasonality in Q4 margin model.'
                })
            })
        );

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.outcome).toBe('loss');
        expect(body.accuracyScore).toBe(0.45);
        expect(body.reflectionTriggered).toBe(true);
        expect(body.distilledGuardrail?.domain).toBe('financial_timeseries');
        expect(body.distilledGuardrail?.rule).toContain('Enterprise renewal seasonality');

        const guardrails = await getDistilledDomainGuardrails({
            appId: 'finance-bot',
            domain: 'financial_timeseries'
        });
        expect(guardrails.length).toBeGreaterThanOrEqual(1);
    });
});
