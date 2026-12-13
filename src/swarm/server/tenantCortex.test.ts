import { afterEach, describe, expect, it } from 'vitest';
import { createSafeDefaultProfile, registerAppProfileSource, resetAppProfileSources } from '../appProfiles.ts';
import { getCortexForTenant, resetTenantCortexesForTests, safeCortexCollection } from './tenantCortex.ts';

/**
 * P1: the saved profile decides the cortex. `dedicated` apps get their own
 * collection; `shared` apps reuse the default cortex for their app id.
 */
afterEach(() => {
    resetAppProfileSources();
    resetTenantCortexesForTests();
});

describe('tenant cortex', () => {
    it('builds a dedicated collection name from the app id', () => {
        expect(safeCortexCollection('ainvestor')).toBe('swarm_ainvestor');
        expect(safeCortexCollection('My App!')).toBe('swarm_my_app');
        expect(safeCortexCollection('')).toBe('swarm_app');
    });

    it('uses the dedicated collection when the profile says so', () => {
        const profile = createSafeDefaultProfile('dedicated-app');
        profile.memory.collectionMode = 'dedicated';
        registerAppProfileSource({ get: (appId) => (appId === 'dedicated-app' ? profile : undefined) });

        const cortex = getCortexForTenant('dedicated-app');
        expect((cortex as any).collectionName).toBe('swarm_dedicated-app'.replace('-', '_'));
        expect((cortex as any).defaultAppId).toBe('dedicated-app');
        expect(getCortexForTenant('dedicated-app')).toBe(cortex);
    });

    it('keeps the shared cortex for a generic app', () => {
        const cortex = getCortexForTenant('shared-app');
        expect(getCortexForTenant('shared-app')).toBe(cortex);
        expect(getCortexForTenant('other-shared-app')).not.toBe(cortex);
    });
});
