import crypto from 'node:crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import type { StoredMemoryPoint, SparseVector } from '../types.ts';
import { normalizeDomain } from '../types.ts';
import { resolveCortexCollectionName } from '../memorySanitizer.ts';
import { cosineSimilarity, sparseDotProduct } from '../vectorMath.ts';
import { MIN_DENSE_SIMILARITY_SCORE, MIN_DENSE_SIMILARITY_ENV_VAR, resolveMinDenseSimilarityScore } from '../tags.ts';
import { matchesScopedMemoryFilter, type StorageBackend, type StorageFilterOptions, type StorageQueryOptions, type StorageQueryResult } from './types.ts';

export { MIN_DENSE_SIMILARITY_SCORE, MIN_DENSE_SIMILARITY_ENV_VAR, resolveMinDenseSimilarityScore };

function extractDenseVector(vector: any): number[] | null {
    if (Array.isArray(vector) && vector.length > 0) return vector as number[];
    const dense = vector && typeof vector === 'object' ? (vector as any).dense : undefined;
    return Array.isArray(dense) && dense.length > 0 ? dense as number[] : null;
}

function extractSparseVector(vector: any): SparseVector | null {
    if (!vector || typeof vector !== 'object' || Array.isArray(vector)) return null;
    const sparse = (vector as any).sparse ?? vector;
    if (sparse && Array.isArray(sparse.indices) && Array.isArray(sparse.values)) {
        return { indices: sparse.indices, values: sparse.values };
    }
    return null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UINT_REGEX = /^\d+$/;

export function toValidQdrantId(id: string): string {
    if (!id) return crypto.randomUUID();
    const str = String(id);
    if (UUID_REGEX.test(str) || UINT_REGEX.test(str)) {
        return str;
    }
    const hash = crypto.createHash('sha256').update(str).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(12, 15)}-a${hash.slice(15, 18)}-${hash.slice(18, 30)}`;
}

export function formatQdrantError(err: any): string {
    const status = err?.status || err?.response?.status || 'unknown';
    let detail = '';
    if (err?.data) {
        detail = typeof err.data === 'string' ? err.data : JSON.stringify(err.data);
    } else if (err?.response?.data) {
        detail = typeof err.response.data === 'string' ? err.response.data : JSON.stringify(err.response.data);
    } else {
        detail = err?.message || String(err);
    }
    const sanitized = detail
        .replace(/api[_-]?key=[^&\s]+/gi, 'api_key=***')
        .replace(/bearer\s+[a-zA-Z0-9_.-]+/gi, 'Bearer ***');
    const truncated = sanitized.length > 300 ? sanitized.slice(0, 297) + '...' : sanitized;
    return `status=${status} detail=${truncated}`;
}

export function isQdrantNotFoundError(err: any): boolean {
    const status = err?.status ?? err?.statusCode ?? err?.response?.status;
    if (status === 404) return true;
    const msg = formatQdrantError(err);
    return /not found.*collection|collection.*doesn'?t exist|\bstatus=404\b|\b404 Not Found\b/i.test(msg);
}

export interface QdrantStorageConfig {
    url?: string;
    apiKey?: string;
    collectionName?: string;
    collectionNameTemplate?: string;
    denseDimension?: number;
    client?: QdrantClient;
    timeoutMs?: number;
    rrfK?: number;
    prefetchFactor?: number;
    hnswConfig?: {
        m?: number;
        ef_construct?: number;
        on_disk?: boolean;
    };
    hnswEf?: number;
    quantizationConfig?: any;
    /** Optional dense relevance floor override; falls back to env/default. */
    minSimilarityScore?: number;
}

const REQUIRED_INDEXES: Array<{ field: string; schema: 'keyword' | 'float' | 'integer' | 'bool' }> = [
    { field: 'originApp', schema: 'keyword' },
    { field: 'domain', schema: 'keyword' },
    { field: 'memoryType', schema: 'keyword' },
    { field: 'entityIds', schema: 'keyword' },
    { field: 'workflowId', schema: 'keyword' },
    { field: 'appId', schema: 'keyword' },
    { field: 'app_id', schema: 'keyword' },
    { field: 'visibility', schema: 'keyword' },
    { field: 'targetApps', schema: 'keyword' },
    { field: 'agentRole', schema: 'keyword' },
    { field: 'qualityRating', schema: 'float' },
    { field: 'verified', schema: 'bool' },
    { field: 'outcome', schema: 'keyword' },
    { field: 'gradedAt', schema: 'keyword' },
    { field: 'feedbackProcessed', schema: 'bool' },
    { field: 'rule_type', schema: 'keyword' },
    { field: 'sport', schema: 'keyword' },
    { field: 'sportKey', schema: 'keyword' },
    { field: 'sport_key', schema: 'keyword' },
    { field: 'eventId', schema: 'keyword' },
    { field: 'eventIds', schema: 'keyword' },
    { field: 'market', schema: 'keyword' },
    { field: 'market_type', schema: 'keyword' },
    { field: 'clv', schema: 'float' },
    { field: 'vetoFlag', schema: 'bool' },
    { field: 'lessonId', schema: 'keyword' },
    { field: 'embedModel', schema: 'keyword' }
];

export class QdrantStorageAdapter implements StorageBackend {
    private client: QdrantClient | null = null;
    private config: QdrantStorageConfig;
    private collectionName: string;
    private collectionNameTemplate?: string;
    private denseDimension: number;
    private timeoutMs: number;
    private initializedCollections: Set<string> = new Set();
    private available: boolean = false;
    private lastError: string | null = null;
    private collectionCountCache = new Map<string, { count: number; at: number }>();

    getLastError(): string | null {
        return this.lastError;
    }

    async getCollectionPointCount(appId?: string): Promise<number | null> {
        if (!this.client || !this.available) return null;
        const targetCollection = this.getTargetCollection(appId);
        const cached = this.collectionCountCache.get(targetCollection);
        if (cached && Date.now() - cached.at < 30_000) {
            return cached.count;
        }
        try {
            if (typeof this.client.getCollection === 'function') {
                const info: any = await this.withTimeout(this.client.getCollection(targetCollection), 3000);
                const count = typeof info?.points_count === 'number'
                    ? info.points_count
                    : (typeof info?.vectors_count === 'number' ? info.vectors_count : null);
                if (count !== null) {
                    this.collectionCountCache.set(targetCollection, { count, at: Date.now() });
                    return count;
                }
            }
        } catch {
            // Fall through to null if collection info unavailable
        }
        return null;
    }

    constructor(config: QdrantStorageConfig = {}) {
        this.config = config;
        this.collectionName = resolveCortexCollectionName(config.collectionName);
        this.collectionNameTemplate = config.collectionNameTemplate;
        this.denseDimension = config.denseDimension || 768;
        this.timeoutMs = config.timeoutMs || 3000;

        if (config.client) {
            this.client = config.client;
            this.available = true;
        } else if (config.url) {
            try {
                new URL(config.url);
                this.client = new QdrantClient({
                    url: config.url,
                    apiKey: config.apiKey,
                    checkCompatibility: false
                });
                this.available = true;
            } catch {
                console.warn(`[MemoryCortex] Invalid Qdrant URL '${config.url}', vector memory will run in disabled mode.`);
                this.available = false;
            }
        }
    }

    get isAvailable(): boolean {
        return this.available && this.client !== null;
    }

    get size(): number {
        return 0; // Dynamic remote count; use count() for exact number
    }

    getRawClient(): QdrantClient | null {
        return this.client;
    }

    private getTargetCollection(appId?: string): string {
        if (this.collectionNameTemplate && appId) {
            return this.collectionNameTemplate.replace('{appId}', appId);
        }
        return this.collectionName;
    }

    private async withTimeout<T>(promise: Promise<T>, ms: number = this.timeoutMs): Promise<T> {
        let timeoutId: any;
        const timeoutPromise = new Promise<T>((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error(`Qdrant operation timed out after ${ms}ms`));
            }, ms);
        });
        try {
            return await Promise.race([promise, timeoutPromise]);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    private async ensurePayloadIndex(
        collection: string,
        fieldName: string,
        fieldSchema: 'keyword' | 'float' | 'integer' | 'bool'
    ): Promise<void> {
        if (!this.client) return;
        try {
            await this.client.createPayloadIndex(collection, {
                field_name: fieldName,
                field_schema: fieldSchema
            });
        } catch {
            // Idempotent: ignore if index already exists
        }
    }

    async initialize(appId?: string, options?: { createIfMissing?: boolean }): Promise<boolean> {
        if (!this.client || !this.available) return false;
        const targetCollection = this.getTargetCollection(appId);
        if (this.initializedCollections.has(targetCollection)) return true;
        const createIfMissing = options?.createIfMissing !== false;

        try {
            const collections = await this.withTimeout(this.client.getCollections(), 5000);
            const exists = collections.collections.some(c => c.name === targetCollection);

            if (!exists) {
                if (!createIfMissing) {
                    return false;
                }
                const hnsw_config = {
                    m: this.config.hnswConfig?.m ?? 16,
                    ef_construct: this.config.hnswConfig?.ef_construct ?? 128,
                    on_disk: this.config.hnswConfig?.on_disk ?? true
                };
                const quantization_config = this.config.quantizationConfig !== undefined
                    ? this.config.quantizationConfig
                    : {
                        scalar: {
                            type: 'int8',
                            quantile: 0.99,
                            always_ram: true
                        }
                    };

                await this.withTimeout(
                    this.client.createCollection(targetCollection, {
                        vectors: {
                            dense: {
                                size: this.denseDimension,
                                distance: 'Cosine',
                                on_disk: true
                            }
                        },
                        sparse_vectors: {
                            sparse: {
                                index: {
                                    on_disk: true
                                }
                            }
                        },
                        quantization_config,
                        hnsw_config,
                        optimizers_config: {
                            default_segment_number: 2,
                            deleted_threshold: 0.2
                        },
                        on_disk_payload: true
                    }),
                    10000
                );
            }

            let existingPayloadSchema: Record<string, any> = {};
            if (typeof this.client.getCollection === 'function') {
                try {
                    const colInfo = await this.withTimeout(this.client.getCollection(targetCollection), 5000);
                    if (colInfo?.payload_schema) {
                        existingPayloadSchema = colInfo.payload_schema;
                    }
                } catch {
                    // Fallback to ensuring all indexes if getCollection fails
                }
            }

            const missingIndexes = REQUIRED_INDEXES.filter(idx => !existingPayloadSchema[idx.field]);
            await Promise.all(
                missingIndexes.map(idx => this.ensurePayloadIndex(targetCollection, idx.field, idx.schema))
            );

            this.initializedCollections.add(targetCollection);
            return true;
        } catch (err: any) {
            const formatted = formatQdrantError(err);
            this.lastError = formatted;
            console.warn(`[QdrantStorageAdapter] Initialization failed for ${targetCollection}: ${formatted}`);
            this.available = false;
            return false;
        }
    }

    async store(point: StoredMemoryPoint, deduplicate: boolean = true): Promise<string | null> {
        if (!this.client || !this.available) return null;
        const originApp = point.payload.originApp || point.payload.appId || 'default';
        const targetCollection = this.getTargetCollection(originApp);
        await this.initialize(originApp);

        const now = new Date().toISOString();
        let storedId: string | null = null;

        try {
            if (deduplicate) {
                const existing = await this.withTimeout(
                    this.client.query(targetCollection, {
                        query: point.denseVector,
                        using: 'dense',
                        limit: 1,
                        score_threshold: 0.92,
                        filter: {
                            must: [{ key: 'appId', match: { value: originApp } }]
                        },
                        with_payload: true
                    })
                );

                const matched = existing.points[0];
                if (matched && (matched.score ?? 0) >= 0.92) {
                    const existingPayload = (matched.payload || {}) as Record<string, any>;
                    const newWf = point.payload.workflowId;

                    if (!newWf || !existingPayload.workflowId || existingPayload.workflowId === newWf) {
                        const newFreq = ((existingPayload.frequency as number) || 1) + 1;
                        const mergedRating = point.payload.qualityRating !== undefined
                            ? Math.max(point.payload.qualityRating, (existingPayload.qualityRating as number) || 0)
                            : existingPayload.qualityRating;

                        await this.withTimeout(
                            this.client.setPayload(targetCollection, {
                                wait: false,
                                points: [matched.id],
                                payload: {
                                    frequency: newFreq,
                                    lastSeen: now,
                                    qualityRating: mergedRating,
                                    verified: point.payload.verified ?? existingPayload.verified,
                                    originApp,
                                    appId: originApp,
                                    domain: point.payload.domain,
                                    memoryType: point.payload.memoryType,
                                    entityIds: point.payload.entityIds
                                }
                            })
                        );

                        storedId = String(matched.id);
                    }
                }
            }

            if (!storedId) {
                const id = point.id || crypto.randomUUID();
                await this.withTimeout(
                    this.client.upsert(targetCollection, {
                        wait: false,
                        points: [
                            {
                                id,
                                vector: {
                                    dense: point.denseVector,
                                    sparse: point.sparseVector
                                },
                                payload: point.payload
                            }
                        ]
                    })
                );
                storedId = id;
            }

            return storedId;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] Store error: ${formatQdrantError(err)}`);
            return null;
        }
    }

    async storeBatch(points: StoredMemoryPoint[], options?: { deduplicate?: boolean }): Promise<string[]> {
        if (!this.client || !this.available || points.length === 0) return [];
        if (options?.deduplicate) {
            const ids: string[] = [];
            for (const pt of points) {
                const id = await this.store(pt, true);
                if (id) ids.push(id);
            }
            return ids;
        }

        const firstPoint = points[0];
        if (!firstPoint) return [];
        const originApp = firstPoint.payload.originApp || firstPoint.payload.appId || 'default';
        const targetCollection = this.getTargetCollection(originApp);
        await this.initialize(originApp);

        try {
            const qdrantPoints = points.map(pt => ({
                id: pt.id || crypto.randomUUID(),
                vector: {
                    dense: pt.denseVector,
                    sparse: pt.sparseVector
                },
                payload: pt.payload
            }));

            await this.withTimeout(
                this.client.upsert(targetCollection, {
                    wait: false,
                    points: qdrantPoints
                })
            );

            return qdrantPoints.map(p => p.id);
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] StoreBatch error: ${formatQdrantError(err)}`);
            return [];
        }
    }

    async get(id: string): Promise<StoredMemoryPoint | null> {
        if (!this.client || !this.available) return null;
        try {
            const res = await this.withTimeout(
                this.client.retrieve(this.collectionName, {
                    ids: [id],
                    with_payload: true,
                    with_vector: true
                })
            );
            if (res.length === 0) return null;
            const pt = res[0];
            if (!pt) return null;
            const vectorObj = pt.vector as any;
            return {
                id: String(pt.id),
                denseVector: Array.isArray(vectorObj) ? vectorObj : vectorObj?.dense || [],
                sparseVector: vectorObj?.sparse || { indices: [], values: [] },
                payload: (pt.payload || {}) as StoredMemoryPoint['payload']
            };
        } catch {
            return null;
        }
    }

    async setPayload(id: string, payload: Partial<Record<string, any>>, originApp?: string): Promise<boolean> {
        if (!this.client || !this.available) return false;
        const app = originApp || payload?.originApp || payload?.appId;
        const targetCollection = this.getTargetCollection(app);
        await this.initialize(app);
        try {
            await this.withTimeout(
                this.client.setPayload(targetCollection, {
                    wait: true,
                    points: [id],
                    payload
                })
            );
            return true;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] SetPayload error: ${formatQdrantError(err)}`);
            return false;
        }
    }

    async search(
        queryDense: number[],
        options: StorageQueryOptions,
        querySparse?: SparseVector
    ): Promise<StorageQueryResult[]> {
        if (!this.client || !this.available) return [];
        const readerApp = options.appId || options.originApp;
        const targetCollection = this.getTargetCollection(readerApp);
        const ready = await this.initialize(readerApp, { createIfMissing: false });
        if (!ready) return [];

        try {
            const expandSportDomainValues = (rawValues: string[]): string[] => {
                const CANONICAL_TO_ODDS_API: Record<string, string[]> = {
                    americanfootball_nfl: ['americanfootball_nfl', 'nfl'],
                    basketball_nba: ['basketball_nba', 'nba'],
                    baseball_mlb: ['baseball_mlb', 'mlb'],
                    icehockey_nhl: ['icehockey_nhl', 'nhl'],
                    americanfootball_ncaaf: ['americanfootball_ncaaf', 'ncaaf', 'college_football', 'cfb'],
                    basketball_ncaab: ['basketball_ncaab', 'ncaab', 'cbb'],
                    basketball_wnba: ['basketball_wnba', 'wnba']
                };
                const expanded = new Set<string>();
                for (const rv of rawValues) {
                    const lower = String(rv || '').trim().toLowerCase();
                    if (!lower) continue;
                    const norm = normalizeDomain(lower);
                    expanded.add(lower);
                    expanded.add(norm);
                    const aliases = CANONICAL_TO_ODDS_API[norm] || [];
                    for (const al of aliases) expanded.add(al);
                }
                return Array.from(expanded);
            };

            const filterMust: any[] = [];
            const strictAppFilter =
                options.includeShared === false ||
                options.publicOnly === true ||
                options.asOf !== undefined ||
                options.sport !== undefined ||
                (Array.isArray(options.domains) && options.domains.length > 0) ||
                (Array.isArray(options.entityIds) && options.entityIds.length > 0) ||
                (Array.isArray(options.eventIds) && options.eventIds.length > 0);
            if (strictAppFilter && readerApp) {
                const appShould: any[] = [
                    { key: 'originApp', match: { value: readerApp } },
                    { key: 'appId', match: { value: readerApp } },
                    { key: 'app_id', match: { value: readerApp } }
                ];
                if (options.includeShared !== false) {
                    appShould.push(
                        { key: 'originApp', match: { value: 'global' } },
                        { key: 'originApp', match: { value: 'shared' } },
                        { key: 'appId', match: { value: 'global' } },
                        { key: 'appId', match: { value: 'shared' } },
                        { key: 'app_id', match: { value: 'global' } },
                        { key: 'app_id', match: { value: 'shared' } }
                    );
                }
                filterMust.push({ should: appShould });
            }
            if (options.sport) {
                const sportVals = Array.from(
                    new Set([...expandSportDomainValues([options.sport]), 'multi', 'multi-sport', 'parlay', 'general'])
                );
                filterMust.push({
                    should: sportVals.flatMap((sv) => [
                        { key: 'sport', match: { value: sv } },
                        { key: 'sportKey', match: { value: sv } },
                        { key: 'sport_key', match: { value: sv } },
                        { key: 'domain', match: { value: sv } }
                    ])
                });
            }
            if (Array.isArray(options.entityIds) && options.entityIds.length > 0) {
                filterMust.push({
                    should: options.entityIds.map((entityId) => ({
                        key: 'entityIds',
                        match: { value: entityId }
                    }))
                });
            }
            if (options.targetApps) {
                const targets = Array.isArray(options.targetApps) ? options.targetApps : [options.targetApps];
                if (targets.length === 1) {
                    filterMust.push({ key: 'targetApps', match: { value: targets[0] } });
                } else {
                    filterMust.push({
                        should: targets.map(t => ({ key: 'targetApps', match: { value: t } }))
                    });
                }
            }
            if (Array.isArray(options.domains) && options.domains.length > 0) {
                const domainValues = Array.from(
                    new Set([
                        ...expandSportDomainValues(options.domains),
                        'multi',
                        'multi-sport',
                        'parlay',
                        'odds',
                        'general'
                    ])
                );
                filterMust.push({
                    should: domainValues.flatMap((d) => [
                        { key: 'domain', match: { value: d } },
                        { key: 'sport', match: { value: d } },
                        { key: 'sportKey', match: { value: d } },
                        { key: 'sport_key', match: { value: d } }
                    ])
                });
            } else if (options.domain && normalizeDomain(options.domain) !== 'multi-sport' && normalizeDomain(options.domain) !== 'multi') {
                const normDom = normalizeDomain(options.domain);
                const isSportsDom = ['nfl', 'nba', 'mlb', 'nhl', 'ncaaf', 'ncaab', 'wnba', 'parlay'].includes(normDom);
                if ((options as any).allowParlay === true || isSportsDom) {
                    const domainValues = Array.from(
                        new Set([
                            ...expandSportDomainValues([options.domain]),
                            'multi',
                            'multi-sport',
                            'parlay',
                            'odds',
                            'general'
                        ])
                    );
                    filterMust.push({
                        should: domainValues.flatMap((d) => [
                            { key: 'domain', match: { value: d } },
                            { key: 'sport', match: { value: d } },
                            { key: 'sportKey', match: { value: d } },
                            { key: 'sport_key', match: { value: d } }
                        ])
                    });
                } else {
                    filterMust.push({
                        should: [
                            { key: 'domain', match: { value: normDom } },
                            { key: 'sport', match: { value: normDom } }
                        ]
                    });
                }
            }
            if (options.agentRole) {
                filterMust.push({ key: 'agentRole', match: { value: options.agentRole } });
            }
            if (options.minRating !== undefined) {
                filterMust.push({ key: 'qualityRating', range: { gte: options.minRating } });
            }
            if (options.verifiedOnly) {
                filterMust.push({ key: 'verified', match: { value: true } });
            }
            if (options.ruleType || (options as any).rule_type) {
                filterMust.push({ key: 'rule_type', match: { value: options.ruleType || (options as any).rule_type } });
            }
            if (options.marketType || (options as any).market_type) {
                filterMust.push({ key: 'market_type', match: { value: options.marketType || (options as any).market_type } });
            }

            const filter = filterMust.length > 0 ? { must: filterMust } : undefined;
            const rrfK = options.rrfK ?? this.config.rrfK ?? 60;
            const prefetchFactor = options.prefetchFactor ?? this.config.prefetchFactor ?? 1;
            const searchLimit = Math.max(options.limit || 3, 5) * 4;
            const prefetchLimit = options.prefetchLimit ?? Math.round(searchLimit * prefetchFactor);
            const hnswEf = options.hnswEf ?? this.config.hnswEf ?? 64;
            const minSimilarityScore = resolveMinDenseSimilarityScore(this.config.minSimilarityScore);
            const isHybrid = Boolean(querySparse && querySparse.indices.length > 0);

            let qdrantRes: any;
            if (isHybrid && querySparse) {
                try {
                    qdrantRes = await this.withTimeout(
                        this.client.query(targetCollection, {
                            prefetch: [
                                {
                                    query: queryDense,
                                    using: 'dense',
                                    limit: prefetchLimit,
                                    filter,
                                    params: { hnsw_ef: hnswEf },
                                    // Dense floor belongs to the dense prefetch; the
                                    // RRF fused score is a rank score, not cosine.
                                    score_threshold: minSimilarityScore
                                },
                                {
                                    query: querySparse,
                                    using: 'sparse',
                                    limit: prefetchLimit,
                                    filter
                                }
                            ],
                            query: {
                                rrf: { k: rrfK }
                            },
                            limit: searchLimit,
                            with_payload: true,
                            with_vector: true
                        })
                    );
                } catch (hybridErr: any) {
                    if (isQdrantNotFoundError(hybridErr)) {
                        this.initializedCollections.delete(targetCollection);
                        return [];
                    }
                    qdrantRes = await this.withTimeout(
                        this.client.query(targetCollection, {
                            prefetch: [
                                {
                                    query: queryDense,
                                    using: 'dense',
                                    limit: prefetchLimit,
                                    filter,
                                    params: { hnsw_ef: hnswEf },
                                    score_threshold: minSimilarityScore
                                },
                                {
                                    query: querySparse,
                                    using: 'sparse',
                                    limit: prefetchLimit,
                                    filter
                                }
                            ],
                            query: {
                                fusion: 'rrf'
                            } as any,
                            limit: searchLimit,
                            with_payload: true,
                            with_vector: true
                        })
                    );
                }
            } else {
                qdrantRes = await this.withTimeout(
                    this.client.query(targetCollection, {
                        query: queryDense,
                        using: 'dense',
                        limit: searchLimit,
                        filter,
                        params: { hnsw_ef: hnswEf },
                        score_threshold: minSimilarityScore,
                        with_payload: true
                    })
                );
            }

            const rawPoints: any[] = qdrantRes?.points || [];
            const scopedPoints = rawPoints.filter((r: any) =>
                matchesScopedMemoryFilter((r.payload || {}) as Record<string, any>, options)
            );
            const relevantPoints = scopedPoints.filter((r: any) => {
                if (isHybrid) {
                    const denseVec = extractDenseVector(r.vector);
                    const sparseVec = extractSparseVector(r.vector);
                    const denseScore = denseVec ? cosineSimilarity(queryDense, denseVec) : null;
                    const sparseScore = sparseVec && querySparse ? sparseDotProduct(querySparse, sparseVec) : null;
                    if (denseScore !== null || sparseScore !== null) {
                        const denseRelevant = denseScore !== null && denseScore >= minSimilarityScore;
                        const sparseRelevant = sparseScore !== null && sparseScore > 0;
                        return denseRelevant || sparseRelevant;
                    }
                    // Without local vectors the fused score is RRF, not cosine;
                    // Qdrant already applied the dense prefetch floor and sparse
                    // hits are lexical, so do not compare fused rank scores here.
                    return true;
                }
                return (r.score ?? 1.0) >= minSimilarityScore;
            });
            const droppedByFloor = scopedPoints.length - relevantPoints.length;
            console.debug(
                `[QdrantStorageAdapter] Relevance floor: mode=${isHybrid ? 'hybrid' : 'dense'} retrieved=${scopedPoints.length} dropped=${droppedByFloor} floor=${minSimilarityScore}`
            );

            return relevantPoints.map((r: any) => ({
                id: String(r.id),
                payload: (r.payload || {}) as Record<string, any>,
                vectorScore: r.score ?? 1.0,
                retrievalMode: isHybrid ? 'hybrid' as const : 'dense' as const
            }));
        } catch (err: any) {
            if (isQdrantNotFoundError(err)) {
                this.initializedCollections.delete(targetCollection);
                return [];
            }
            const formatted = formatQdrantError(err);
            this.lastError = formatted;
            console.warn(`[QdrantStorageAdapter] Search error: ${formatted}`);
            return [];
        }
    }

    async delete(ids: string[]): Promise<boolean> {
        if (!this.client || !this.available || ids.length === 0) return false;
        try {
            await this.withTimeout(
                this.client.delete(this.collectionName, {
                    wait: true,
                    points: ids
                })
            );
            return true;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] Delete error: ${formatQdrantError(err)}`);
            return false;
        }
    }

    async deleteOwned(id: string, appId: string): Promise<boolean> {
        if (!this.client || !this.available || !id || !appId) return false;
        try {
            await this.withTimeout(
                this.client.delete(this.collectionName, {
                    wait: true,
                    filter: {
                        must: [
                            { has_id: [id] },
                            {
                                should: [
                                    { key: 'originApp', match: { value: appId } },
                                    { key: 'appId', match: { value: appId } },
                                    { key: 'app_id', match: { value: appId } }
                                ]
                            }
                        ]
                    }
                } as any)
            );
            return true;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] Owned delete error: ${formatQdrantError(err)}`);
            return false;
        }
    }

    async wipe(appId?: string): Promise<boolean> {
        if (!this.client || !this.available) return false;
        const targetCollection = this.getTargetCollection(appId);
        try {
            if (!appId) {
                await this.withTimeout(this.client.deleteCollection(targetCollection));
                this.initializedCollections.delete(targetCollection);
                return true;
            }

            await this.withTimeout(
                this.client.delete(targetCollection, {
                    wait: true,
                    filter: {
                        must: [{ key: 'appId', match: { value: appId } }]
                    }
                })
            );
            return true;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] Wipe error: ${err.message || err}`);
            return false;
        }
    }

    async scroll(filter?: StorageFilterOptions): Promise<StoredMemoryPoint[]> {
        if (!this.client || !this.available) return [];
        try {
            const filterMust: any[] = [];
            if (filter?.appId) {
                filterMust.push({
                    should: [
                        { key: 'appId', match: { value: filter.appId } },
                        { key: 'app_id', match: { value: filter.appId } },
                        { key: 'originApp', match: { value: filter.appId } }
                    ]
                });
            } else if (filter?.originApp) {
                filterMust.push({
                    should: [
                        { key: 'appId', match: { value: filter.originApp } },
                        { key: 'app_id', match: { value: filter.originApp } },
                        { key: 'originApp', match: { value: filter.originApp } }
                    ]
                });
            }
            if (filter?.domain) {
                filterMust.push({ key: 'domain', match: { value: normalizeDomain(filter.domain) } });
            }
            if (filter?.agentRole) {
                filterMust.push({ key: 'agentRole', match: { value: filter.agentRole } });
            }

            const qFilter = filterMust.length > 0 ? { must: filterMust } : undefined;
            const maxPoints = filter?.maxPoints ?? 10000;
            const points: StoredMemoryPoint[] = [];
            let nextOffset: any = undefined;
            let hasMore = true;

            while (hasMore && points.length < maxPoints) {
                const batchLimit = Math.min(1000, maxPoints - points.length);
                const res = await this.withTimeout(
                    this.client.scroll(this.collectionName, {
                        filter: qFilter,
                        limit: batchLimit,
                        offset: nextOffset ?? undefined,
                        with_payload: true,
                        with_vector: true
                    })
                );

                const batch = res?.points || [];
                for (const pt of batch) {
                    const ptPayload = (pt.payload || {}) as StoredMemoryPoint['payload'];
                    if (filter && !matchesScopedMemoryFilter(ptPayload, filter)) continue;
                    const vectorObj = pt.vector as any;
                    points.push({
                        id: String(pt.id),
                        denseVector: Array.isArray(vectorObj) ? vectorObj : vectorObj?.dense || [],
                        sparseVector: vectorObj?.sparse || { indices: [], values: [] },
                        payload: ptPayload
                    });
                    if (points.length >= maxPoints) break;
                }

                nextOffset = res?.next_page_offset;
                hasMore = nextOffset !== null && nextOffset !== undefined && batch.length > 0;
            }

            return points;
        } catch (err: any) {
            console.warn(`[QdrantStorageAdapter] Scroll error: ${err.message || err}`);
            return [];
        }
    }
}
