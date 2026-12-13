import { describe, expect, it } from 'vitest';
import { globalFeedbackEngine } from '../feedback.ts';

/**
 * P1: one policy optimizer per app. A new app starts from the shared policy
 * and never writes back into another app's optimizer.
 */
describe('per-app policy optimizer', () => {
    it('keeps one optimizer per app', () => {
        const a = globalFeedbackEngine.getPolicyOptimizer('policy-app-a');
        const b = globalFeedbackEngine.getPolicyOptimizer('policy-app-b');
        expect(a).not.toBe(b);
        expect(globalFeedbackEngine.getPolicyOptimizer('policy-app-a')).toBe(a);
    });

    it('keeps the process-wide optimizer when no app id is given', () => {
        expect(globalFeedbackEngine.getPolicyOptimizer()).toBe(globalFeedbackEngine.getPolicyOptimizer());
        expect(globalFeedbackEngine.getPolicyOptimizer()).toBe(
            globalFeedbackEngine.getPolicyOptimizer('perfect-swarm')
        );
    });

    it('does not leak a policy set on one app to another', () => {
        const a = globalFeedbackEngine.getPolicyOptimizer('policy-app-c');
        const b = globalFeedbackEngine.getPolicyOptimizer('policy-app-d');
        const before = b.getBestPolicy().cacheL1MaxEntries;

        a.setPolicy({ cacheL1MaxEntries: 777 });

        expect(a.getBestPolicy().cacheL1MaxEntries).toBe(777);
        expect(b.getBestPolicy().cacheL1MaxEntries).toBe(before);
    });
});
