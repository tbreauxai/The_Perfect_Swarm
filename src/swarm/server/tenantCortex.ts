/**
 * P1: memory cortex per saved app profile.
 *
 * The profile decides the collection mode. `dedicated` apps get their own
 * collection; `shared` apps reuse the default cortex for that app id.
 */
import type { GoogleGenAI } from '@google/genai';
import { MemoryCortex } from '../memory.ts';
import { getAppProfile } from '../appProfiles.ts';
import { getOrCreateDefaultCortex } from '../engine/cortex.ts';

const tenantCortexes = new Map<string, MemoryCortex>();

/** Qdrant collection name for a dedicated cursor: swarm_<safe app id>. */
export function safeCortexCollection(appId: string): string {
    const safe = String(appId || '')
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 40);
    return `swarm_${safe || 'app'}`;
}

export function getCortexForTenant(appId: string | undefined | null, aiClient?: GoogleGenAI): MemoryCortex {
    const profile = getAppProfile(appId);
    const cacheKey = `${profile.memory.collectionMode}:${profile.appId}`;
    const cached = tenantCortexes.get(cacheKey);
    if (cached) return cached;

    const cortex = profile.memory.collectionMode === 'dedicated'
        ? new MemoryCortex({
            defaultAppId: profile.appId,
            aiClient,
            collectionName: safeCortexCollection(profile.appId)
        })
        : getOrCreateDefaultCortex(profile.appId, aiClient);

    tenantCortexes.set(cacheKey, cortex);
    return cortex;
}

export function resetTenantCortexesForTests(): void {
    tenantCortexes.clear();
}
