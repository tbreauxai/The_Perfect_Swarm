import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveCortexForRequest, resetTenantCortexesForTests } from './tenantCortex.ts';
import {
    createSafeDefaultProfile,
    registerAppProfileSource,
    resetAppProfileSources
} from '../appProfiles.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { getHypothesisLayer, resetHypothesisLayersForTests } from '../coordination.ts';
import { resolveEarlyCacheHit } from '../engine/cachingPipeline.ts';
import { globalTieredCache } from '../tieredCache.ts';
import { SwarmContext } from '../context.ts';

afterEach(() => {
    vi.restoreAllMocks();
    resetAppProfileSources();
    resetTenantCortexesForTests();
    resetHypothesisLayersForTests();
    globalTieredCache.clear();
});

describe('per-request tenant runtime', () => {
    it('gives two apps separate cortexes in one process', () => {
        const a = resolveCortexForRequest('scope-app-a', 'perfect-swarm');
        const b = resolveCortexForRequest('scope-app-b', 'perfect-swarm');
        expect(a).not.toBe(b);
        expect(resolveCortexForRequest('scope-app-a', 'perfect-swarm')).toBe(a);

        const injected = resolveCortexForRequest('perfect-swarm', 'perfect-swarm', {} as any);
        expect(injected).toBeDefined();
    });

    it('honours a dedicated profile for a non-default app', () => {
        const dedicated = createSafeDefaultProfile('scope-dedicated');
        dedicated.memory = { ...dedicated.memory, collectionMode: 'dedicated' };
        registerAppProfileSource({
            get: (appId: string) => (appId === 'scope-dedicated' ? dedicated : undefined)
        });
        const cortex = resolveCortexForRequest('scope-dedicated', 'perfect-swarm');
        expect(cortex.getTelemetryState().collectionName).toBe('swarm_scope_dedicated');
    });

    it('keeps optimizers and drift detectors per app', () => {
        const a = globalFeedbackEngine.getPolicyOptimizer('scope-policy-a');
        const b = globalFeedbackEngine.getPolicyOptimizer('scope-policy-b');
        a.setPolicy({ schedulerMaxConcurrency: 2 });
        b.setPolicy({ schedulerMaxConcurrency: 9 });

        expect(a).not.toBe(b);
        expect(globalFeedbackEngine.getPolicyOptimizer('scope-policy-a').getBestPolicy().schedulerMaxConcurrency).toBe(2);
        expect(globalFeedbackEngine.getPolicyOptimizer('scope-policy-b').getBestPolicy().schedulerMaxConcurrency).toBe(9);
        expect(globalFeedbackEngine.getDriftDetector('scope-policy-a')).not.toBe(
            globalFeedbackEngine.getDriftDetector('scope-policy-b')
        );
    });

    it('keys hypotheses by app and workflow', () => {
        getHypothesisLayer('scope-hyp-a', 'wf-1').proposeHypothesis({
            claim: 'Scope A claim for workflow one',
            proposedBy: 'Analyst',
            confidence: 0.7,
            evidence: ['evidence-a']
        });
        expect(getHypothesisLayer('scope-hyp-a', 'wf-1').getHypotheses()).toHaveLength(1);
        expect(getHypothesisLayer('scope-hyp-a', 'wf-2').getHypotheses()).toHaveLength(0);
        expect(getHypothesisLayer('scope-hyp-b', 'wf-1').getHypotheses()).toHaveLength(0);
    });

    it('uses app B policy for a cache write from app B', async () => {
        globalFeedbackEngine.getPolicyOptimizer('scope-cache-a').setPolicy({ schedulerMaxConcurrency: 2 });
        globalFeedbackEngine.getPolicyOptimizer('scope-cache-b').setPolicy({ schedulerMaxConcurrency: 9 });
        const spy = vi.spyOn(globalFeedbackEngine, 'processFeedback').mockResolvedValue({
            reward: {} as any,
            tunedParameters: {} as any,
            driftAlerts: [],
            outcomeId: 'outcome-test',
            policyUpdated: false
        });

        const query = `scope-cache-query-${Date.now()}`;
        globalTieredCache.set(query, { ui_title: 'cached for B' }, query, { appId: 'scope-cache-b' });
        const result = await resolveEarlyCacheHit({
            task: 'scope cache task',
            data: 'payload',
            cacheKey: 'scope-cache-key',
            cacheQuery: query,
            agentConfigVersion: 'v1',
            tieredCacheEnabled: true,
            forceFullSwarm: false,
            bypassCache: false,
            workflowStartTime: Date.now(),
            targetAppId: 'scope-cache-b',
            settings: {
                feedbackSettings: { enabled: true },
                profilingSettings: { enabled: false }
            } as any,
            context: new SwarmContext(),
            params: { task: 'scope cache task' } as any
        });

        expect(result).not.toBeNull();
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]?.[0].parametersUsed?.schedulerMaxConcurrency).toBe(9);
    });
});
