import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createSwarmServer } from './app.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { DEFAULT_TUNABLE_PARAMETERS } from '../feedback/types.ts';
import { _resetFeedbackDedupe } from './feedbackDedupe.ts';
import { FeedbackOutbox, MemoryFeedbackOutbox, resetFeedbackOutboxForTests } from './feedbackOutbox.ts';

function seedOutcome(appId: string, workflowId: string, parametersUsed = { ...DEFAULT_TUNABLE_PARAMETERS }) {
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
        agentRoles: ['Quant Specialist'],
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
