import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createSwarmServer } from './app.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { analystLedger } from '../feedback.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { observationsForApp } from '../feedback/probabilityCalibration.ts';
import { DEFAULT_TUNABLE_PARAMETERS } from '../feedback/types.ts';
import { _resetFeedbackDedupe } from './feedbackDedupe.ts';
import { FeedbackOutbox, MemoryFeedbackOutbox, resetFeedbackOutboxForTests } from './feedbackOutbox.ts';

function seedOutcome(appId: string, workflowId: string, parametersUsed = { ...DEFAULT_TUNABLE_PARAMETERS }, agentRoles: string[] = ['Quant Specialist']) {
    return globalFeedbackEngine.getKnowledgeRepository().recordOutcome({
        id: `outcome-${appId}-${workflowId}`,
        workflowId,
        task: 'graded route test',
        appId,
        finalInsightSnippet: '',
        metrics: {
            workflowId,
            task: 'graded route test',
            appId,
            durationMs: 100,
            targetTier: 'instant',
            tokenSavings: 100,
            tokensConsumed: 100,
            qualityScore: 0.9,
            errorCount: 0,
            anomalyCount: 0,
            timestamp: Date.now()
        },
        reward: {
            compositeReward: 0.5,
            components: {
                qualityReward: 0,
                accuracyReward: 0,
                latencyPenalty: 0,
                costPenalty: 0,
                savingsReward: 0
            },
            weights: { quality: 0.35, accuracy: 0.35, latency: 0.15, cost: 0.05, tokenSavings: 0.1 },
            timestamp: Date.now()
        },
        parametersUsed,
        driftAlerts: [],
        agentRoles,
        timestamp: Date.now()
    });
}

function makeApp() {
    const base = createSwarmServer({ defaultSettings: { appId: 'route-default' } });
    const app = new Hono();
    app.use('*', async (c: any, next: any) => {
        c.set('callerAppId', (c.req.header('x-test-app') || 'route-app-b'));
        await next();
    });
    app.route('/', base);
    return app;
}

async function postFeedback(app: any, appId: string, body: Record<string, any>) {
    return app.request('/api/swarm/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-app': appId },
        body: JSON.stringify(body)
    });
}

beforeEach(() => {
    _resetFeedbackDedupe();
    globalFeedbackEngine.reset();
    analystLedger.clear();
    globalSpecialistProfiler.reset();
    resetFeedbackOutboxForTests(new FeedbackOutbox(new MemoryFeedbackOutbox()));
    vi.stubEnv('SWARM_LEARNING_PROMOTION', 'live');
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    globalFeedbackEngine.reset();
    resetFeedbackOutboxForTests(null);
});

describe('graded feedback learning', () => {
    it('sends a win to the target app optimizer only', async () => {
        const app = makeApp();
        await seedOutcome('route-app-b', 'wf-route-b');
        const beforeA = globalFeedbackEngine.getPolicyOptimizer('route-app-a').getBestPolicy();
        const spy = vi.spyOn(globalFeedbackEngine, 'processFeedback');

        const res = await postFeedback(app, 'route-app-b', { workflowId: 'wf-route-b', outcome: 'win' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ok).toBe(true);
        expect(body.outcome).toBe('win');

        expect(spy).toHaveBeenCalledTimes(1);
        const learningCall = spy.mock.calls[0]?.[0];
        expect(learningCall?.appId).toBe('route-app-b');
        expect(learningCall?.outcome).toBe('win');
        expect(learningCall?.parametersUsed).toEqual({ ...DEFAULT_TUNABLE_PARAMETERS });
        expect(globalFeedbackEngine.getPolicyOptimizer('route-app-a').getBestPolicy()).toEqual(beforeA);
    });

    it('separates home-win calibration from prediction correctness and credits each seat its own pick', async () => {
        const app = makeApp();
        const workflowId = 'wf-f1-away-pick';
        const roles = ['Quant Proposer', 'Market Proposer', 'Risk Critic'];
        await seedOutcome('route-app-b', workflowId, undefined, roles);

        const res = await postFeedback(app, 'route-app-b', {
            workflowId,
            outcome: 'loss',
            predictionCorrect: false,
            probabilityOutcome: 'win',
            homeWin: true,
            homeScore: 110,
            awayScore: 102,
            predictedProbability: 0.65,
            sportKey: 'basketball_nba',
            market: 'moneyline',
            seatOutcomes: [
                { seat: 'Quant Proposer', outcome: 'win' },
                { seat: 'Market Proposer', outcome: 'loss' },
                { seat: 'Risk Critic', outcome: 'push' }
            ]
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.outcome).toBe('loss');
        expect(body.probabilityOutcome).toBe('win');
        expect(body.predictionCorrect).toBe(false);
        expect(body.accuracyScore).toBe(0);
        expect(body.ledgerUpdated).toBe(true);

        expect(analystLedger.getRecord('route-app-b', 'Quant Proposer')?.wins).toBe(1);
        expect(analystLedger.getRecord('route-app-b', 'Market Proposer')?.losses).toBe(1);
        expect(analystLedger.getRecord('route-app-b', 'Risk Critic')?.pushes).toBe(1);
        expect(analystLedger.getRecord('route-app-b', 'Quant Specialist')).toBeUndefined();
        expect(observationsForApp('route-app-b').find((row) => row.workflowId === workflowId)?.outcome).toBe(1.0);

        const record = globalFeedbackEngine.getKnowledgeRepository().queryOutcomes({ appId: 'route-app-b' }).find((row: any) => row.workflowId === workflowId);
        expect(record).toMatchObject({
            outcome: 'loss',
            probabilityOutcome: 'win',
            homeWin: true,
            predictionCorrect: false,
            homeScore: 110,
            awayScore: 102
        });
        expect((record as any).seatOutcomes).toEqual([
            { seat: 'Quant Proposer', outcome: 'win' },
            { seat: 'Market Proposer', outcome: 'loss' },
            { seat: 'Risk Critic', outcome: 'push' }
        ]);
    });

    it('home pick with home win: workflow win and calibration target 1.0', async () => {
        const app = makeApp();
        const workflowId = 'wf-f1-home-pick';
        await seedOutcome('route-app-b', workflowId, undefined, ['Quant Proposer']);
        const res = await postFeedback(app, 'route-app-b', {
            workflowId,
            outcome: 'win',
            predictionCorrect: true,
            probabilityOutcome: 'win',
            homeWin: true,
            homeScore: 110,
            awayScore: 102,
            predictedProbability: 0.65,
            seatOutcomes: [{ seat: 'Quant Proposer', outcome: 'win' }]
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.outcome).toBe('win');
        expect(body.probabilityOutcome).toBe('win');
        expect(body.accuracyScore).toBe(1);
        expect(analystLedger.getRecord('route-app-b', 'Quant Proposer')?.wins).toBe(1);
        expect(observationsForApp('route-app-b').find((row) => row.workflowId === workflowId)?.outcome).toBe(1.0);
    });

    it('no per-seat picks: credits no seat instead of the whole room', async () => {
        const app = makeApp();
        const workflowId = 'wf-f1-no-picks';
        await seedOutcome('route-app-b', workflowId, undefined, ['Quant Proposer', 'Market Proposer']);
        const res = await postFeedback(app, 'route-app-b', { workflowId, outcome: 'win' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.ledgerUpdated).toBe(false);
        expect(analystLedger.getMetrics()).toEqual({});
        expect(globalSpecialistProfiler.getAllProfiles('route-app-b')).toEqual({});
    });

    it('duplicate POST from worker and backfill writes once', async () => {
        const app = makeApp();
        const workflowId = 'wf-f1-duplicate';
        await seedOutcome('route-app-b', workflowId, undefined, ['Quant Proposer', 'Market Proposer']);
        const payload = {
            workflowId,
            outcome: 'loss',
            predictionCorrect: false,
            probabilityOutcome: 'win',
            homeWin: true,
            homeScore: 110,
            awayScore: 102,
            predictedProbability: 0.65,
            seatOutcomes: [
                { seat: 'Quant Proposer', outcome: 'win' },
                { seat: 'Market Proposer', outcome: 'loss' }
            ]
        };
        const first = await postFeedback(app, 'route-app-b', payload);
        expect(first.status).toBe(200);
        const second = await postFeedback(app, 'route-app-b', payload);
        expect(second.status).toBe(200);
        const secondBody = await second.json();
        expect(secondBody.duplicate).toBe(true);
        expect(analystLedger.getRecord('route-app-b', 'Quant Proposer')?.wins).toBe(1);
        expect(analystLedger.getRecord('route-app-b', 'Market Proposer')?.losses).toBe(1);
        expect(observationsForApp('route-app-b').filter((row) => row.workflowId === workflowId)).toHaveLength(1);
    });

    it('queues a failed learning write and drains it on the next request', async () => {
        const app = makeApp();
        await seedOutcome('route-app-b', 'wf-route-outbox');
        const memory = new MemoryFeedbackOutbox();
        resetFeedbackOutboxForTests(new FeedbackOutbox(memory));

        const spy = vi.spyOn(globalFeedbackEngine, 'processFeedback').mockRejectedValue(new Error('db down'));
        const first = await postFeedback(app, 'route-app-b', { workflowId: 'wf-route-outbox', outcome: 'loss' });
        expect(first.status).toBe(200);
        const firstBody = await first.json();
        expect(firstBody.queuedForRetry).toBe(true);
        expect(memory.rows.length).toBe(1);
        expect(memory.rows[0]?.next_retry_at).toBeTruthy();

        spy.mockRestore();
        // The next request drains before it checks the duplicate marker.
        const second = await postFeedback(app, 'route-app-b', { workflowId: 'wf-route-outbox', outcome: 'loss' });
        expect(second.status).toBe(200);
        expect(memory.rows.length).toBe(0);
    });
});
