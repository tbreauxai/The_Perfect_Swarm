import { createVectorIndex, type VectorIndex, type VectorIndexMetrics } from '../../vectorIndex.ts';
import { cosineSimilarity } from '../vectorMath.ts';
import { normalizeDomain, type StoredMemoryPoint, type SparseVector } from '../types.ts';
import { DEFAULT_CORTEX_COLLECTION, resolveCortexCollectionName } from '../memorySanitizer.ts';
import { matchesScopedMemoryFilter, type StorageBackend, type StorageFilterOptions, type StorageQueryOptions, type StorageQueryResult } from './types.ts';

export interface InMemoryStorageConfig {
    collectionName?: string;
    isolatedStore?: boolean;
}

export class InMemoryStorageAdapter implements StorageBackend {
    private static globalStores = new Map<string, StoredMemoryPoint[]>();
    private static globalVectorIndexes = new Map<string, VectorIndex<StoredMemoryPoint>>();

    readonly isAvailable: boolean = true;
    private collectionName: string;
    private points: StoredMemoryPoint[];
    private vectorIndex: VectorIndex<StoredMemoryPoint>;

    static clearGlobalStore(collectionName: string = DEFAULT_CORTEX_COLLECTION): void {
        const resolved = resolveCortexCollectionName(collectionName);
        const store = InMemoryStorageAdapter.globalStores.get(resolved);
        if (store) store.length = 0;
        const idx = InMemoryStorageAdapter.globalVectorIndexes.get(resolved);
        if (idx) idx.clear();
    }

    constructor(config: InMemoryStorageConfig = {}) {
        this.collectionName = resolveCortexCollectionName(config.collectionName);

        if (config.isolatedStore) {
            this.points = [];
            this.vectorIndex = createVectorIndex<StoredMemoryPoint>('vptree', { metric: 'cosine' });
        } else {
            const existingPoints = InMemoryStorageAdapter.globalStores.get(this.collectionName);
            if (existingPoints !== undefined) {
                this.points = existingPoints;
            } else {
                this.points = [];
                InMemoryStorageAdapter.globalStores.set(this.collectionName, this.points);
            }

            const existingIndex = InMemoryStorageAdapter.globalVectorIndexes.get(this.collectionName);
            if (existingIndex !== undefined) {
                this.vectorIndex = existingIndex;
            } else {
                const idx = createVectorIndex<StoredMemoryPoint>('vptree', { metric: 'cosine' });
                for (const pt of this.points) {
                    idx.insert(pt.id, pt.denseVector, pt);
                }
                InMemoryStorageAdapter.globalVectorIndexes.set(this.collectionName, idx);
                this.vectorIndex = idx;
            }
            if (this.points.length > 0 && this.vectorIndex.size !== this.points.length) {
                this.syncVectorIndex();
            }
        }
    }

    get size(): number {
        return this.points.length;
    }

    async initialize(_appId?: string): Promise<boolean> {
        return true;
    }

    private syncVectorIndex(): void {
        this.vectorIndex.clear();
        for (const pt of this.points) {
            this.vectorIndex.insert(pt.id, pt.denseVector, pt);
        }
    }

    getIndexMetrics(): VectorIndexMetrics {
        return this.vectorIndex.getMetrics();
    }

    async get(id: string): Promise<StoredMemoryPoint | null> {
        const pt = this.points.find(p => p.id === id);
        return pt ? { ...pt } : null;
    }

    async store(point: StoredMemoryPoint, deduplicate: boolean = true): Promise<string | null> {
        const originApp = point.payload.originApp || point.payload.appId || 'default';
        const now = new Date().toISOString();

        if (deduplicate) {
            const match = this.vectorIndex.findMostSimilar(
                point.denseVector,
                0.92,
                (item) => {
                    const itemApp = item.data.payload.originApp || item.data.payload.appId;
                    if (itemApp !== originApp) return false;

                    const existingWf = item.data.payload.workflowId;
                    const newWf = point.payload.workflowId;
                    if (existingWf && newWf && existingWf !== newWf) return false;
                    return true;
                }
            );

            if (match) {
                const existing = match.data;
                existing.payload.frequency = (existing.payload.frequency || 1) + 1;
                existing.payload.lastSeen = now;
                if (point.payload.qualityRating !== undefined) {
                    existing.payload.qualityRating = Math.max(
                        point.payload.qualityRating,
                        existing.payload.qualityRating || 0
                    );
                }
                if (point.payload.verified !== undefined) {
                    existing.payload.verified = point.payload.verified;
                }
                if (point.payload.feedback) {
                    existing.payload.feedback = point.payload.feedback;
                }
                return existing.id;
            }
        }

        const existingIdx = this.points.findIndex(p => p.id === point.id);
        if (existingIdx >= 0) {
            this.points[existingIdx] = point;
        } else {
            this.points.push(point);
        }
        this.vectorIndex.insert(point.id, point.denseVector, point);
        return point.id;
    }

    async storeBatch(points: StoredMemoryPoint[], options?: { deduplicate?: boolean }): Promise<string[]> {
        const deduplicate = options?.deduplicate ?? false;
        const ids: string[] = [];
        for (const pt of points) {
            const id = await this.store(pt, deduplicate);
            if (id) ids.push(id);
        }
        return ids;
    }

    async setPayload(id: string, payload: Partial<Record<string, any>>): Promise<boolean> {
        const pt = this.points.find(p => p.id === id);
        if (!pt) return false;

        pt.payload = {
            ...pt.payload,
            ...payload
        };
        return true;
    }

    getCandidatePoolLimit(limit: number = 3): number {
        const requestedLimit = limit || 3;
        const searchK = Math.min(this.vectorIndex.size, Math.max(requestedLimit * 3, 15));
        const candidateLimit = limit ? Math.max(limit * 5, 25) : 25;
        return Math.min(searchK, candidateLimit);
    }

    async search(
        queryDense: number[],
        options: StorageQueryOptions,
        _querySparse?: SparseVector
    ): Promise<StorageQueryResult[]> {
        if (this.points.length === 0) return [];

        const readerApp = options.appId || options.originApp;
        const requestedDomain = options.domain ? normalizeDomain(options.domain) : undefined;
        const isSportsReaderDomain = Boolean(
            requestedDomain && ['americanfootball_nfl', 'basketball_nba', 'baseball_mlb', 'icehockey_nhl', 'americanfootball_ncaaf', 'basketball_ncaab', 'basketball_wnba', 'multi-sport', 'parlay'].includes(requestedDomain)
        );
        const requestedDomains =
            Array.isArray(options.domains) && options.domains.length > 0
                ? new Set([
                      ...options.domains.map((d) => normalizeDomain(d)),
                      'multi',
                      'multi-sport',
                      'parlay',
                      'odds',
                      'general'
                  ])
                : (requestedDomain && ((options as any).allowParlay === true || isSportsReaderDomain)
                    ? new Set([requestedDomain, 'multi', 'multi-sport', 'parlay', 'odds', 'general'])
                    : null);

        const filterPredicate = (pt: StoredMemoryPoint) => {
            if (!matchesScopedMemoryFilter(pt.payload, options)) return false;
            if (options.includeShared === false && readerApp) {
                const itemApp = pt.payload.originApp || pt.payload.appId || pt.payload.app_id;
                if (itemApp !== readerApp) return false;
            }
            const rawPtDomain = pt.payload.domain || pt.payload.sport || pt.payload.sportKey || pt.payload.sport_key;
            if (requestedDomains) {
                const itemDomain = normalizeDomain(rawPtDomain);
                const itemSportNorm = pt.payload.sport ? normalizeDomain(pt.payload.sport) : itemDomain;
                if (!requestedDomains.has(itemDomain) && !requestedDomains.has(itemSportNorm)) return false;
            } else if (requestedDomain && requestedDomain !== 'multi-sport' && requestedDomain !== 'multi') {
                const itemDomain = normalizeDomain(rawPtDomain);
                if (itemDomain !== requestedDomain) return false;
            }
            if (options.agentRole && pt.payload.agentRole !== options.agentRole) return false;
            if (options.minRating !== undefined && (pt.payload.qualityRating ?? 0) < options.minRating) return false;
            if (options.verifiedOnly && pt.payload.verified !== true && pt.payload.memoryType !== 'fact') return false;
            return true;
        };

        const searchK = Math.min(this.vectorIndex.size, Math.max((options.limit || 3) * 3, 15));
        const indexHits = this.vectorIndex.search(queryDense, {
            k: searchK,
            filter: (item) => filterPredicate(item.data)
        });

        let candidates: StoredMemoryPoint[];
        if (indexHits.length > 0) {
            candidates = indexHits.map(h => h.data);
        } else {
            candidates = this.points.filter(filterPredicate);
        }

        if (candidates.length === 0) return [];

        const results: StorageQueryResult[] = candidates.map(pt => ({
            id: pt.id,
            payload: pt.payload,
            vectorScore: cosineSimilarity(queryDense, pt.denseVector)
        }));

        const scoreThreshold = options.scoreThreshold;
        if (scoreThreshold !== undefined) {
            return results.filter(r => r.vectorScore >= scoreThreshold);
        }

        const candidateLimit = options.limit ? Math.max(options.limit * 5, 25) : 25;
        return results.sort((a, b) => b.vectorScore - a.vectorScore).slice(0, candidateLimit);
    }

    async delete(ids: string[]): Promise<boolean> {
        const idSet = new Set(ids);
        const originalLen = this.points.length;
        const remaining = this.points.filter(pt => !idSet.has(pt.id));
        this.points.length = 0;
        this.points.push(...remaining);
        this.syncVectorIndex();
        return this.points.length < originalLen;
    }

    async deleteOwned(id: string, appId: string): Promise<boolean> {
        const owner = String(appId || '').trim();
        if (!owner) return false;
        const pt = this.points.find(p => p.id === id);
        if (!pt) return false;
        const pointApp = String(pt.payload.originApp || pt.payload.appId || pt.payload.app_id || '').trim();
        if (pointApp !== owner) return false;
        return this.delete([id]);
    }

    async wipe(appId?: string): Promise<boolean> {
        if (!appId) {
            this.points.length = 0;
            this.vectorIndex.clear();
            return true;
        }

        const remaining = this.points.filter(pt => {
            const itemApp = pt.payload.originApp || pt.payload.appId;
            return itemApp !== appId;
        });
        this.points.length = 0;
        this.points.push(...remaining);
        this.syncVectorIndex();
        return true;
    }

    async scroll(filter?: StorageFilterOptions): Promise<StoredMemoryPoint[]> {
        if (!filter) {
            return [...this.points];
        }

        const readerApp = filter.appId || filter.originApp;
        const requestedDomain = filter.domain ? normalizeDomain(filter.domain) : undefined;

        const matched = this.points.filter(pt => {
            if (!matchesScopedMemoryFilter(pt.payload, filter)) return false;
            if (filter.includeShared === false && readerApp) {
                const itemApp = pt.payload.originApp || pt.payload.appId;
                if (itemApp !== readerApp) return false;
            }
            if (readerApp && !filter.includeShared) {
                const itemApp = pt.payload.originApp || pt.payload.appId;
                if (itemApp !== readerApp) return false;
            }
            if (requestedDomain) {
                const itemDomain = normalizeDomain(pt.payload.domain);
                if (itemDomain !== requestedDomain) return false;
            }
            if (filter.agentRole && pt.payload.agentRole !== filter.agentRole) return false;
            if (filter.minRating !== undefined && (pt.payload.qualityRating ?? 0) < filter.minRating) return false;
            if (filter.verifiedOnly && pt.payload.verified !== true && pt.payload.memoryType !== 'fact') return false;
            return true;
        });

        if (filter.maxPoints && matched.length > filter.maxPoints) {
            return matched.slice(0, filter.maxPoints);
        }
        return matched;
    }

    getRawStore(): StoredMemoryPoint[] {
        return this.points;
    }
}
