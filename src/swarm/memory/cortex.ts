import { QdrantClient } from '@qdrant/js-client-rest';
import { type VectorIndexMetrics } from '../vectorIndex.ts';
import { SemanticCacheInterceptor, type SemanticCacheStats } from '../semanticCacheInterceptor.ts';
import { ActionPlanCacheInterceptor, type ActionPlanCacheStats, type ActionPlan, type ActionPlanInput, type ActionPlanCacheLookupResult } from '../actionPlanCache.ts';
import { SparseTokenizer } from './tokenizer.ts';
import {
    GeminiEmbeddingProvider,
    DeterministicLocalEmbeddingProvider,
    DEFAULT_GEMINI_EMBEDDING_MODEL,
    resolveGeminiEmbeddingModel
} from './embeddings.ts';
import { collectCortexDiagnostics } from './diagnostics.ts';
import { globalTelemetryCollector } from '../telemetry.ts';
import { InMemoryStorageAdapter } from './storage/inMemoryStorage.ts';
import { QdrantStorageAdapter, toValidQdrantId } from './storage/qdrantStorage.ts';
import { hashString } from '../cache/payloadCache.ts';
import { buildMemoryConflictKey } from './conflictKey.ts';
import { matchesScopedMemoryFilter, type StorageBackend } from './storage/types.ts';
import { RrfRanker } from './ranking/rrfRanker.ts';
import {
    deriveMarketLabel,
    isMarketLabel,
    readMarketLabel,
    type MarketLabel
} from '../feedback/marketLabel.ts';
import { CortexPersistenceManager } from './persistence/cortexPersistence.ts';
import { CortexConsolidator } from './consolidation/cortexConsolidator.ts';
import {
    isInactiveConsolidatedMemory,
    isMemoryConsolidationV2Enabled
} from './consolidation/consolidationPolicy.ts';
import {
    DEFAULT_CORTEX_COLLECTION,
    isGradedWagerLoss,
    isGradedWagerWin,
    isSafeExemplarRecord,
    isSafeRetrievedBaseline,
    isZeroBetPassRecord,
    resolveCortexCollectionName,
    sanitizeMemoryRecallFields,
    sanitizeMemoryWrite
} from './memorySanitizer.ts';
import { sanitizeStaleRowReferences } from '../contract/wireContract.ts';
import {
    type MemoryMetadata,
    type RetrievalOptions,
    type ConsolidationOptions,
    type ConsolidationResult,
    type DiagnosticsOptions,
    type ExportMemoriesOptions,
    type MemorySnapshot,
    type ImportMemoriesOptions,
    type ImportMemoriesResult,
    type StoredMemoryPoint,
    type EmbeddingProvider,
    type MemoryCortexDiagnostics,
    type MemoryCortexConfig,
    type MemoryType,
    normalizeDomain,
    normalizeMemoryType,
    extractEntityIds
} from './types.ts';

/** Stable point id for a lesson: the lesson id when present, else the content hash. */
export function lessonPointId(appId: string, lessonId: string | null | undefined, content: string): string {
    const app = String(appId || 'default').trim();
    const id = String(lessonId || '').trim();
    const key = id ? `${app}:${id}` : `${app}:content:${String(content || '').trim()}`;
    return toValidQdrantId(hashString(key));
}

/** Qdrant accepts only an unsigned integer or a UUID as a point id. */
export function isValidQdrantPointId(id: string | number): boolean {
    const value = String(id ?? '').trim();
    if (/^\d+$/.test(value)) return true;
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Older lessons may carry a legacy string id such as `lesson:failure_reflection:wf-1:abc`. */
let invalidPointIdLogged = false;

/**
 * Lesson timestamp: gradedAt when present, else the older date, timestamp or
 * createdAt field. Returns undefined when the point has none of them.
 */
export function readLessonTimestamp(payload: Record<string, any>): string | undefined {
    for (const key of ['gradedAt', 'date', 'timestamp', 'createdAt']) {
        const raw = payload?.[key];
        if (raw === undefined || raw === null || raw === '') continue;
        if (typeof raw === 'number') {
            const date = new Date(raw < 1e12 ? raw * 1000 : raw);
            if (!Number.isNaN(date.getTime())) return date.toISOString();
            continue;
        }
        if (typeof raw === 'string') {
            const text = raw.trim();
            if (/^\d+$/.test(text)) {
                const date = new Date(Number(text) < 1e12 ? Number(text) * 1000 : Number(text));
                if (!Number.isNaN(date.getTime())) return date.toISOString();
                continue;
            }
            const date = new Date(text);
            return Number.isNaN(date.getTime()) ? text : date.toISOString();
        }
    }
    return undefined;
}

function resolveMarketLabelFromRecords(primary: Record<string, any>, fallback?: Record<string, any>, outcomeOverride?: string): MarketLabel | null {
    if (isMarketLabel(primary.marketLabel)) return primary.marketLabel;
    const result = deriveMarketLabel({
        outcome: outcomeOverride ?? primary.outcome ?? fallback?.outcome,
        closingLineValue: primary.closingLineValue ?? primary.clv ?? fallback?.closingLineValue ?? fallback?.clv,
        priceAtPick: primary.priceAtPick ?? primary.oddsBucket ?? primary.bookOdds ?? primary.book_odds ?? fallback?.priceAtPick ?? fallback?.oddsBucket ?? fallback?.bookOdds ?? fallback?.book_odds,
        bookOdds: primary.bookOdds ?? primary.book_odds ?? primary.oddsBucket ?? fallback?.bookOdds ?? fallback?.book_odds ?? fallback?.oddsBucket,
        fairProb: primary.fairProb ?? primary.fairProbAtPick ?? primary.fair_prob ?? fallback?.fairProb ?? fallback?.fairProbAtPick ?? fallback?.fair_prob,
        predictedProbability: primary.predictedProbability ?? fallback?.predictedProbability
    });
    return result.marketLabel;
}

export class MemoryCortex {
    private inMemoryStorage: InMemoryStorageAdapter;
    private qdrantStorage: QdrantStorageAdapter | null = null;
    private rrfRanker: RrfRanker;
    private persistence: CortexPersistenceManager;
    private consolidator: CortexConsolidator;

    private embeddingProvider: EmbeddingProvider;
    private collectionName: string;
    private collectionNameTemplate?: string;
    private defaultAppId: string;
    private isolatedStoreMode: boolean = false;
    private initialized: boolean = false;
    private persistenceLoaded: boolean = false;
    private storesSinceConsolidation: number = 0;
    private autoConsolidateThreshold: number = 50;
    private autoConsolidationOptions?: ConsolidationOptions;
    private persistPath?: string;
    private autoSave: boolean = true;
    private semanticCache: SemanticCacheInterceptor;
    private actionPlanCache: ActionPlanCacheInterceptor;
    private lastEmbedError: string | null = null;
    private lastQdrantError: string | null = null;
    private lastTopRawScore: number | null = null;
    private queryEmbeddingCache: Map<string, number[]> = new Map();

    static clearFallbackStore(collectionName: string = DEFAULT_CORTEX_COLLECTION): void {
        InMemoryStorageAdapter.clearGlobalStore(resolveCortexCollectionName(collectionName));
    }

    constructor(config: MemoryCortexConfig) {
        const safeEnv = typeof process !== 'undefined' ? process.env : {} as Record<string, string | undefined>;
        const url = config.url !== undefined ? config.url : (config.isolatedStore ? undefined : safeEnv.QDRANT_URL);
        const apiKey = config.apiKey !== undefined ? config.apiKey : (config.isolatedStore ? undefined : safeEnv.QDRANT_API_KEY);
        this.collectionNameTemplate = config.collectionNameTemplate;
        this.collectionName = resolveCortexCollectionName(config.collectionName);
        this.defaultAppId = config.defaultAppId || 'default';
        this.isolatedStoreMode = config.isolatedStore === true;
        this.autoConsolidateThreshold = config.autoConsolidateThreshold !== undefined ? config.autoConsolidateThreshold : 50;
        this.autoConsolidationOptions = config.autoConsolidationOptions;
        this.persistPath = config.persistPath;
        this.autoSave = config.autoSave !== false;

        this.inMemoryStorage = new InMemoryStorageAdapter({
            collectionName: this.collectionName,
            isolatedStore: config.isolatedStore
        });

        if (url) {
            this.qdrantStorage = new QdrantStorageAdapter({
                url,
                apiKey,
                collectionName: this.collectionName,
                collectionNameTemplate: this.collectionNameTemplate,
                denseDimension: 768
            });
        }

        if (config.embeddingProvider) {
            this.embeddingProvider = config.embeddingProvider;
        } else if (config.aiClient) {
            this.embeddingProvider = new GeminiEmbeddingProvider(
                config.aiClient,
                resolveGeminiEmbeddingModel(config.embeddingModel)
            );
        } else {
            this.embeddingProvider = new DeterministicLocalEmbeddingProvider();
        }

        this.rrfRanker = new RrfRanker({ rrfK: 60 });

        this.persistence = new CortexPersistenceManager({
            storage: this.getActiveStorage(),
            persistPath: this.persistPath,
            autoSave: this.autoSave,
            collectionName: this.collectionName,
            defaultAppId: this.defaultAppId,
            embedder: (text) => this.safeEmbed(text)
        });

        this.consolidator = new CortexConsolidator({
            storage: this.getActiveStorage(),
            onSave: () => this.savePersistFileIfConfigured()
        });

        this.semanticCache = new SemanticCacheInterceptor({
            similarityThreshold: config.semanticCacheConfig?.similarityThreshold ?? 0.96,
            maxEntries: config.semanticCacheConfig?.maxEntries ?? 500,
            defaultTtlMs: config.semanticCacheConfig?.defaultTtlMs
        });

        this.actionPlanCache = config.actionPlanCache || new ActionPlanCacheInterceptor({
            similarityThreshold: config.actionPlanCacheConfig?.similarityThreshold ?? 0.96,
            maxEntries: config.actionPlanCacheConfig?.maxEntries ?? 500,
            defaultTtlMs: config.actionPlanCacheConfig?.defaultTtlMs
        });
    }

    private getActiveStorage(): StorageBackend {
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            return this.qdrantStorage;
        }
        return this.inMemoryStorage;
    }

    get fallbackStore(): StoredMemoryPoint[] {
        return this.inMemoryStorage.getRawStore();
    }

    get qdrant(): QdrantClient | null {
        return this.qdrantStorage?.getRawClient() ?? null;
    }

    set qdrant(client: QdrantClient | null) {
        if (!this.qdrantStorage) {
            this.qdrantStorage = new QdrantStorageAdapter({
                collectionName: this.collectionName,
                collectionNameTemplate: this.collectionNameTemplate,
                client: client || undefined
            });
        } else if (client) {
            (this.qdrantStorage as any).client = client;
            (this.qdrantStorage as any).available = true;
        } else {
            (this.qdrantStorage as any).client = null;
            (this.qdrantStorage as any).available = false;
        }
    }

    get isAvailable(): boolean {
        return this.qdrantStorage?.isAvailable ?? false;
    }

    /** An isolated cortex is a sandbox; request scoping may share it. */
    get isIsolated(): boolean {
        return this.isolatedStoreMode;
    }

    set isAvailable(val: boolean) {
        if (this.qdrantStorage) {
            (this.qdrantStorage as any).available = val;
        }
    }

    getIndexMetrics(): VectorIndexMetrics {
        return this.inMemoryStorage.getIndexMetrics();
    }

    getEmbedModel(): string {
        if (typeof (this.embeddingProvider as any)?.getActiveModel === 'function') {
            return (this.embeddingProvider as any).getActiveModel();
        }
        if (this.embeddingProvider instanceof DeterministicLocalEmbeddingProvider) {
            return 'deterministic-local-768';
        }
        return DEFAULT_GEMINI_EMBEDDING_MODEL;
    }

    resetTelemetryState(): void {
        this.lastEmbedError = null;
        this.lastQdrantError = null;
        this.lastTopRawScore = null;
    }

    getTelemetryState(): {
        collectionName: string;
        embedModel: string;
        embedError: string | null;
        qdrantError: string | null;
        topRawScore: number | null;
    } {
        const providerErr = typeof (this.embeddingProvider as any)?.getLastError === 'function'
            ? (this.embeddingProvider as any).getLastError()
            : null;
        return {
            collectionName: this.collectionName,
            embedModel: this.getEmbedModel(),
            embedError: this.lastEmbedError || providerErr || null,
            qdrantError: this.lastQdrantError || this.qdrantStorage?.getLastError?.() || null,
            topRawScore: this.lastTopRawScore
        };
    }

    async getCollectionPointCount(appId?: string): Promise<number> {
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            const remoteCount = await this.qdrantStorage.getCollectionPointCount(appId);
            if (typeof remoteCount === 'number') return remoteCount;
        }
        return this.fallbackStore.length;
    }

    private async safeEmbed(text: string): Promise<number[]> {
        try {
            const vec = await this.embeddingProvider.embed(text);
            this.lastEmbedError = null;
            return vec;
        } catch (err: any) {
            const msg = String(err?.message || err || '');
            this.lastEmbedError = msg;
            console.warn(`[MemoryCortex] Primary embedding provider failed (${msg}). Using DeterministicLocalEmbeddingProvider fallback for this request only.`);
            const fallbackEmbedder = new DeterministicLocalEmbeddingProvider();
            return await fallbackEmbedder.embed(text);
        }
    }

    private async embedQuery(query: string): Promise<number[]> {
        const key = `${this.getEmbedModel()}::${query}`;
        const cached = this.queryEmbeddingCache.get(key);
        if (cached) {
            this.queryEmbeddingCache.delete(key);
            this.queryEmbeddingCache.set(key, cached);
            return cached.slice();
        }
        const vec = await this.safeEmbed(query);
        this.queryEmbeddingCache.set(key, vec);
        while (this.queryEmbeddingCache.size > 32) {
            const oldest = this.queryEmbeddingCache.keys().next().value;
            if (oldest === undefined) break;
            this.queryEmbeddingCache.delete(oldest);
        }
        return vec.slice();
    }

    private resolveRetrievalCacheNamespace(
        options: RetrievalOptions,
        readerApp: string
    ): { cacheNamespace: string; planLookupNamespace: string | undefined } {
        const requestedDomain = options.domain ? normalizeDomain(options.domain) : undefined;
        const hasScopeConstraints = Boolean(
            options.asOf ||
            options.sport ||
            (Array.isArray(options.eventIds) && options.eventIds.length > 0) ||
            options.eventId ||
            (Array.isArray(options.entityIds) && options.entityIds.length > 0) ||
            options.entityId ||
            options.publicOnly ||
            options.snapshotHash
        );
        const scopeParts = [
            readerApp,
            requestedDomain,
            options.sport ? `sport=${options.sport}` : '',
            options.asOf ? `asOf=${options.asOf}` : '',
            Array.isArray(options.eventIds) && options.eventIds.length > 0
                ? `ev=${[...options.eventIds].sort().join(',')}`
                : options.eventId
                  ? `ev=${options.eventId}`
                  : '',
            Array.isArray(options.entityIds) && options.entityIds.length > 0
                ? `ent=${[...options.entityIds].sort().join(',')}`
                : options.entityId
                  ? `ent=${options.entityId}`
                  : '',
            options.publicOnly ? 'pub=1' : '',
            options.snapshotHash ? `hash=${options.snapshotHash}` : ''
        ].filter(Boolean);
        const cacheNamespace = scopeParts.join(':');
        return {
            cacheNamespace,
            planLookupNamespace: hasScopeConstraints ? cacheNamespace : options.appId
        };
    }

    private rankRetrievedCandidates(
        candidates: any[],
        effectiveQueryOptions: RetrievalOptions,
        query: string
    ): any[] {
        const rankedResults = this.rrfRanker.rankAndFilter(
            candidates,
            { ...effectiveQueryOptions, query },
            this.defaultAppId
        );
        const safeResults = rankedResults.filter((item: any) =>
            matchesScopedMemoryFilter(item, effectiveQueryOptions) && isSafeRetrievedBaseline(item)
        );
        const results = isMemoryConsolidationV2Enabled()
            ? safeResults.filter((item: any) => !isInactiveConsolidatedMemory(item))
            : safeResults;
        return results.map((item: any) => sanitizeMemoryRecallFields(item));
    }

    private getCandidatePoolLimit(limit: number): number {
        const storage = this.qdrantStorage && this.qdrantStorage.isAvailable
            ? this.qdrantStorage
            : this.inMemoryStorage;
        const value = storage.getCandidatePoolLimit?.(limit);
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.max(0, Math.floor(value))
            : Number.POSITIVE_INFINITY;
    }

    private filterCandidatesByMinRating(candidates: any[], minRating?: number): any[] {
        if (minRating === undefined) return candidates;
        return candidates.filter((item: any) => {
            const raw = item?.payload?.qualityRating ?? item?.qualityRating;
            return (typeof raw === 'number' && Number.isFinite(raw) ? raw : 0) >= minRating;
        });
    }

    async initialize(appId?: string, options?: { createIfMissing?: boolean }): Promise<boolean> {
        const createIfMissing = options?.createIfMissing !== false;
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            await this.qdrantStorage.initialize(appId, { createIfMissing });
        }

        if (!this.persistenceLoaded) {
            this.persistenceLoaded = true;
            await this.persistence.autoLoadIfConfigured();
        }
        if (createIfMissing) {
            this.initialized = true;
        }
        return true;
    }

    private async savePersistFileIfConfigured(): Promise<void> {
        await this.persistence.autoSaveIfConfigured();
    }

    async store(content: string, metadata: MemoryMetadata, deduplicate: boolean = true): Promise<string | null> {
        const sanitized = sanitizeMemoryWrite(content, metadata as Record<string, any>);
        if (sanitized.blocked) {
            return null;
        }
        const originApp = sanitized.metadata.originApp || sanitized.metadata.appId || this.defaultAppId;
        await this.initialize(originApp, { createIfMissing: true });
        const appId = originApp;
        const domain = sanitized.metadata.domain ? normalizeDomain(sanitized.metadata.domain, sanitized.content) : 'general';
        const memoryType = normalizeMemoryType(sanitized.metadata.memoryType, sanitized.metadata);
        const entityIds = extractEntityIds(sanitized.content, sanitized.metadata.entityIds);
        const now = new Date().toISOString();
        const rawLessonId = (sanitized.metadata as any)?.lessonId ?? (sanitized.metadata as any)?.lesson_id;
        const lessonId = typeof rawLessonId === 'string' && rawLessonId.trim() ? rawLessonId.trim() : undefined;
        const lessonWrite = memoryType === 'graded_lesson' || Boolean(lessonId);
        // A lesson is keyed by its lesson id, else by a hash of its content, so a
        // second write bumps the existing point instead of inserting a copy.
        const stableId = lessonWrite ? lessonPointId(appId, lessonId, sanitized.content) : undefined;
        if (stableId && await this.bumpExistingLesson(stableId, sanitized.content)) {
            return stableId;
        }

        const {
            app_id: _legacyAppId,
            memory_type: _legacyMemoryType,
            ...metaRest
        } = sanitized.metadata as Record<string, any>;
        const pointPayload = {
            frequency: 1,
            qualityRating: sanitized.metadata.qualityRating ?? 0.5,
            verified: memoryType === 'fact',
            timestamp: now,
            lastSeen: now,
            ...metaRest,
            content: sanitized.content,
            originApp,
            appId,
            domain,
            memoryType,
            ...(lessonId ? { lessonId } : {}),
            entityIds,
            embedModel: this.getEmbedModel()
        };

        const denseVector = await this.safeEmbed(sanitized.content);
        const sparseVector = SparseTokenizer.encode(sanitized.content);
        const pointId = stableId || crypto.randomUUID();

        const point: StoredMemoryPoint = {
            id: pointId,
            denseVector,
            sparseVector,
            payload: pointPayload
        };

        let storedId: string | null = null;

        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            storedId = await this.qdrantStorage.store(point, deduplicate);
        }

        if (!storedId) {
            storedId = await this.inMemoryStorage.store(point, deduplicate);
        }

        if (storedId) {
            this.semanticCache.clear();
            this.storesSinceConsolidation++;
            if (this.autoConsolidateThreshold > 0 && this.storesSinceConsolidation >= this.autoConsolidateThreshold) {
                this.storesSinceConsolidation = 0;
                await this.consolidateMemories(this.autoConsolidationOptions);
            }
            await this.savePersistFileIfConfigured();
        }

        return storedId;
    }

    async storeBatch(memories: { content: string; metadata: MemoryMetadata }[]): Promise<string[]> {
        if (memories.length === 0) return [];
        const sanitizedItems = memories
            .map((m) => sanitizeMemoryWrite(m.content, m.metadata as Record<string, any>))
            .filter((item) => !item.blocked);
        if (sanitizedItems.length === 0) return [];

        const firstItem = sanitizedItems[0];
        if (!firstItem) return [];
        const firstApp = firstItem.metadata.originApp || firstItem.metadata.appId || this.defaultAppId;
        await this.initialize(firstApp, { createIfMissing: true });
        const now = new Date().toISOString();

        const points: StoredMemoryPoint[] = await Promise.all(
            sanitizedItems.map(async (item) => {
                const denseVector = await this.safeEmbed(item.content);
                const sparseVector = SparseTokenizer.encode(item.content);
                const id = crypto.randomUUID();
                const originApp = item.metadata.originApp || item.metadata.appId || this.defaultAppId;
                const appId = originApp;
                const domain = item.metadata.domain ? normalizeDomain(item.metadata.domain, item.content) : 'general';
                const memoryType = normalizeMemoryType(item.metadata.memoryType, item.metadata);
                const entityIds = extractEntityIds(item.content, item.metadata.entityIds);
                const {
                    app_id: _legacyAppId,
                    memory_type: _legacyMemoryType,
                    ...metaRest
                } = item.metadata as Record<string, any>;

                return {
                    id,
                    denseVector,
                    sparseVector,
                    payload: {
                        frequency: 1,
                        qualityRating: item.metadata.qualityRating ?? 0.5,
                        verified: memoryType === 'fact',
                        timestamp: now,
                        lastSeen: now,
                        ...metaRest,
                        content: item.content,
                        originApp,
                        appId,
                        domain,
                        memoryType,
                        entityIds,
                        embedModel: this.getEmbedModel()
                    }
                };
            })
        );

        let storedIds: string[] = [];
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            storedIds = await this.qdrantStorage.storeBatch(points);
        }

        if (storedIds.length === 0) {
            storedIds = await this.inMemoryStorage.storeBatch(points);
        }

        if (storedIds.length > 0) {
            this.semanticCache.clear();
            this.storesSinceConsolidation += storedIds.length;
            if (this.autoConsolidateThreshold > 0 && this.storesSinceConsolidation >= this.autoConsolidateThreshold) {
                this.storesSinceConsolidation = 0;
                await this.consolidateMemories(this.autoConsolidationOptions);
            }
            await this.savePersistFileIfConfigured();
        }

        return storedIds;
    }

    async rateMemory(id: string, rating: number, feedback?: string): Promise<boolean> {
        await this.initialize();
        const normalizedRating = Math.max(0, Math.min(1, rating));
        const updates: Record<string, any> = {
            qualityRating: normalizedRating,
            verified: normalizedRating >= 0.8,
            feedback: feedback || undefined,
            ratedAt: new Date().toISOString()
        };

        if (normalizedRating >= 0.8) {
            const existingPoint =
                (this.qdrantStorage && this.qdrantStorage.isAvailable
                    ? await this.qdrantStorage.get(id)
                    : null) ?? (await this.inMemoryStorage.get(id));
            const existingPayload = (existingPoint?.payload || {}) as Record<string, any>;
            const isLossOrPass =
                existingPayload.outcome === 'loss' ||
                existingPayload.outcome === 'lost' ||
                existingPayload.outcome === 'push' ||
                isZeroBetPassRecord(existingPayload);
            if (!isLossOrPass) {
                updates.memoryType = 'fact';
            }
        }

        let updated = false;
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            updated = await this.qdrantStorage.setPayload(id, updates);
        }

        const inMemoryUpdated = await this.inMemoryStorage.setPayload(id, updates);
        updated = updated || inMemoryUpdated;

        if (updated) {
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
        }
        return updated;
    }

    /** Bump a lesson that already exists instead of embedding and inserting it again. */
    private async bumpExistingLesson(id: string, expectedContent?: string): Promise<boolean> {
        const existing =
            (this.qdrantStorage && this.qdrantStorage.isAvailable ? await this.qdrantStorage.get(id) : null) ??
            (await this.inMemoryStorage.get(id));
        if (!existing) return false;
        if (expectedContent !== undefined && existing.payload.content !== expectedContent) return false;
        const updates = {
            frequency: ((existing.payload.frequency as number) || 1) + 1,
            lastSeen: new Date().toISOString()
        };
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            await this.qdrantStorage.setPayload(id, updates);
        }
        await this.inMemoryStorage.setPayload(id, updates);
        this.semanticCache.clear();
        await this.savePersistFileIfConfigured();
        return true;
    }

    async upsertGradedLesson(lessonId: string, payload: Record<string, any>): Promise<string | null> {
        await this.initialize();
        payload = sanitizeMemoryRecallFields(payload);
        const originApp = payload.appId || payload.app_id || payload.originApp || this.defaultAppId;
        const now = payload.gradedAt || payload.date || new Date().toISOString();
        const memoryType: MemoryType = 'graded_lesson';
        const content = sanitizeStaleRowReferences(String(payload.content || payload.reason || payload.rule || JSON.stringify(payload)));

        const normalizedLessonDomain = normalizeDomain(
            payload.domain || payload.sportKey || payload.sport_key || payload.sport || 'general',
            content
        );
        const resolvedMarketLabel = resolveMarketLabelFromRecords(payload);
        // Same id scheme as before for lesson ids, so existing points are updated in place.
        const scopedValidId = lessonPointId(originApp, lessonId, content);
        const existing =
            (this.qdrantStorage && this.qdrantStorage.isAvailable ? await this.qdrantStorage.get(scopedValidId) : null) ??
            (await this.inMemoryStorage.get(scopedValidId));
        if (existing && existing.payload.content === content) {
            const prev = (existing.payload || {}) as Record<string, any>;
            const updates: Record<string, any> = {
                frequency: ((prev.frequency as number) || 1) + 1,
                lastSeen: new Date().toISOString(),
                ...(prev.gradedAt ? {} : { gradedAt: now }),
                ...(payload.feedbackProcessed === true ? { feedbackProcessed: true } : {}),
                ...(payload.outcome ? { outcome: payload.outcome } : {}),
                ...(resolvedMarketLabel ? { marketLabel: resolvedMarketLabel } : {}),
                ...(payload.closingLineValue !== undefined ? { closingLineValue: payload.closingLineValue } : {}),
                ...(typeof payload.qualityRating === 'number' ? { qualityRating: payload.qualityRating } : {})
            };
            if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
                await this.qdrantStorage.setPayload(scopedValidId, updates);
            }
            await this.inMemoryStorage.setPayload(scopedValidId, updates);
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
            return lessonId;
        }

        // Write one name per field. Old snake_case input is still accepted above,
        // but it never reaches the stored payload.
        const {
            app_id: _legacyAppId,
            memory_type: _legacyMemoryType,
            appId: _payloadAppId,
            originApp: _payloadOriginApp,
            ...rest
        } = payload as Record<string, any>;
        const pointPayload = {
            ...rest,
            id: scopedValidId,
            lessonId,
            betId: payload.betId || payload.pickId || lessonId,
            workflowId: payload.workflowId,
            sportKey: payload.sportKey,
            rule: payload.rule,
            reason: payload.reason,
            reasonSource: payload.reasonSource,
            oddsBucket: payload.oddsBucket,
            category: payload.category || 'betting_lesson',
            date: now,
            type: 'graded_lesson',
            appId: originApp,
            originApp,
            domain: normalizedLessonDomain,
            memoryType,
            closingLineValue: payload.closingLineValue,
            marketLabel: resolvedMarketLabel,
            rawOutcome: payload.rawOutcome ?? (typeof payload.outcome === 'string' ? payload.outcome : null),
            content,
            gradedAt: now,
            feedbackProcessed: payload.feedbackProcessed === true,
            frequency: existing ? (((existing.payload.frequency as number) || 1) + 1) : 1,
            qualityRating: payload.qualityRating ?? 0.85,
            verified: true,
            timestamp: payload.timestamp || now,
            lastSeen: now,
            embedModel: this.getEmbedModel()
        };

        let denseVector: number[];
        try {
            denseVector = await this.embeddingProvider.embed(content);
        } catch (firstErr: any) {
            this.lastEmbedError = String(firstErr?.message || firstErr || '');
            console.warn(`[MemoryCortex] Primary embedder failed (${this.lastEmbedError}); retrying once.`);
            try {
                denseVector = await this.embeddingProvider.embed(content);
            } catch (retryErr: any) {
                console.warn(`[MemoryCortex] Primary embedder retry failed (${retryErr?.message || retryErr}). Falling back for this request only.`);
                const fallbackEmbedder = new DeterministicLocalEmbeddingProvider();
                denseVector = await fallbackEmbedder.embed(content);
            }
        }

        const sparseVector = SparseTokenizer.encode(content);
        const point: StoredMemoryPoint = {
            id: scopedValidId,
            denseVector,
            sparseVector,
            payload: pointPayload
        };

        let storedId: string | null = null;
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            const qdrantPoint: StoredMemoryPoint = {
                ...point,
                id: scopedValidId
            };
            const qdrantStored = await this.qdrantStorage.store(qdrantPoint, false);
            if (qdrantStored) storedId = lessonId;
        }

        if (!storedId) {
            const memStored = await this.inMemoryStorage.store(point, false);
            if (memStored) storedId = lessonId;
        }

        if (storedId) {
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
        }

        return storedId;
    }

    /**
     * Graded lessons the learning loop has not processed yet. Qdrant is read
     * first; the in-memory store covers local and test runs.
     *
     * Older lessons have no gradedAt and no feedbackProcessed. Their date,
     * timestamp or createdAt is the lesson timestamp; a lesson with none of
     * them is skipped.
     */
    async listUnprocessedGradedLessons(options?: {
        appId?: string;
        limit?: number;
    }): Promise<Array<{
        id: string;
        lessonId?: string;
        appId: string;
        gradedAt: string;
        outcome?: string;
        marketLabel?: string | null;
        qualityRating?: number;
    }>> {
        await this.initialize(options?.appId);
        const limit = Math.max(1, Math.min(500, options?.limit ?? 100));
        const targetApp = options?.appId ? String(options.appId).trim() : undefined;
        const out: Array<{
            id: string;
            lessonId?: string;
            appId: string;
            gradedAt: string;
            outcome?: string;
            marketLabel?: string | null;
            qualityRating?: number;
        }> = [];
        const seen = new Set<string>();

        const collect = (id: string, payload: Record<string, any>) => {
            if (seen.has(id)) return;
            const memoryType = payload.memoryType || payload.memory_type;
            if (memoryType !== 'graded_lesson') return;
            if (payload.feedbackProcessed === true) return;
            const itemApp = String(payload.appId || payload.app_id || payload.originApp || '').trim();
            if (targetApp && itemApp !== targetApp) return;
            const gradedAt = readLessonTimestamp(payload);
            if (!gradedAt) return;
            seen.add(id);
            out.push({
                id,
                ...(payload.lessonId ? { lessonId: String(payload.lessonId) } : {}),
                appId: itemApp,
                gradedAt,
                ...(payload.outcome !== undefined ? { outcome: String(payload.outcome) } : {}),
                marketLabel: readMarketLabel(payload),
                ...(typeof payload.qualityRating === 'number' ? { qualityRating: payload.qualityRating } : {})
            });
        };

        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            const qClient = this.qdrantStorage.getRawClient();
            if (qClient) {
                try {
                    const must: any[] = [{ key: 'memoryType', match: { value: 'graded_lesson' } }];
                    if (targetApp) must.push({ key: 'appId', match: { value: targetApp } });
                    const res: any = await (qClient as any).scroll(this.collectionName, {
                        limit,
                        filter: {
                            must,
                            must_not: [{ key: 'feedbackProcessed', match: { value: true } }]
                        },
                        with_payload: true,
                        with_vector: false
                    });
                    for (const pt of res?.points || []) collect(String(pt.id), pt.payload || {});
                } catch (err: any) {
                    console.warn(`[MemoryCortex] listUnprocessedGradedLessons error: ${err?.message || err}`);
                }
            }
        }

        for (const pt of this.fallbackStore) collect(pt.id, (pt.payload || {}) as Record<string, any>);
        return out.slice(0, limit);
    }

    /** Mark one graded lesson as processed by the feedback pass. */
    async markGradedLessonFeedbackProcessed(lessonIdOrPointId: string, appId?: string): Promise<boolean> {
        const app = String(appId || this.defaultAppId).trim();
        const raw = String(lessonIdOrPointId || '').trim();
        if (!raw) return false;
        const updates = { feedbackProcessed: true, lastSeen: new Date().toISOString() };
        // The caller passes the point id when it has one. A legacy string lesson
        // id is not a Qdrant point id; keep the derived-hash pass for the
        // in-memory store and for callers that still pass a lesson id.
        const candidates: string[] = [];
        for (const id of [raw, lessonPointId(app, raw, '')]) {
            if (id && !candidates.includes(id)) candidates.push(id);
        }
        let updated = false;
        for (const id of candidates) {
            if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
                if (isValidQdrantPointId(id)) {
                    if (await this.qdrantStorage.setPayload(id, updates)) {
                        updated = true;
                        break;
                    }
                } else if (!invalidPointIdLogged) {
                    invalidPointIdLogged = true;
                    console.debug(`[MemoryCortex] Skipping a non point id for setPayload: ${id}`);
                }
            }
            if (await this.inMemoryStorage.setPayload(id, updates)) {
                updated = true;
                break;
            }
        }
        if (updated) {
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
        }
        return updated;
    }

    /**
     * TEN-01/TEN-16: the trusted `trustedAppId` is the only write authority.
     * A lesson's own `originApp`/`appId`/`app_id` is ignored, and point IDs are
     * scoped by app so two apps can use the same lessonId without colliding.
     */
    async ingestLessons(
        lessons: Array<Record<string, any>>,
        trustedAppId: string,
        options?: { allowShared?: boolean }
    ): Promise<{ ingested: number; ids: string[]; collectionName: string; embedModel: string }> {
        if (!trustedAppId || !String(trustedAppId).trim()) {
            throw new Error('trustedAppId is required');
        }
        const appId = String(trustedAppId).trim();
        if ((appId === 'global' || appId === 'shared') && options?.allowShared !== true) {
            throw new Error('shared_write_forbidden');
        }
        if (!Array.isArray(lessons) || lessons.length === 0) {
            return {
                ingested: 0,
                ids: [],
                collectionName: this.collectionName,
                embedModel: this.getEmbedModel()
            };
        }

        const appNs = appId;
        await this.initialize(appNs, { createIfMissing: true });
        const now = new Date().toISOString();
        const embedModel = this.getEmbedModel();
        const ids: string[] = [];

        for (let i = 0; i < lessons.length; i++) {
            let raw = lessons[i];
            if (!raw || typeof raw !== 'object') continue;
            raw = sanitizeMemoryRecallFields(raw as Record<string, any>);
            const lessonId = String(raw.lessonId || raw.lesson_id || raw.id || `lesson-${i}-${raw.eventId || raw.sport || 'general'}`).trim();
            const deterministicId = toValidQdrantId(hashString(`${appNs}:${lessonId}`));
            const content = sanitizeStaleRowReferences(String(raw.content || raw.reason || raw.rule || raw.summary || JSON.stringify(raw)).trim());
            if (!content) continue;

            const requestedApp = raw.originApp || raw.appId || raw.app_id;
            if (requestedApp && String(requestedApp).trim() !== appNs) {
                // Log the attempt only. Lesson content and the value never leave this line.
                console.warn('[Cortex] ingest_appid_override_ignored', {
                    requested: String(requestedApp).trim(),
                    trustedAppId: appNs
                });
            }
            const originApp = appNs;
            const sportVal = typeof raw.sport === 'string' ? raw.sport : (typeof raw.sportKey === 'string' ? raw.sportKey : undefined);
            const domain = normalizeDomain(raw.domain || sportVal || 'general', content);
            const clvVal = typeof raw.clv === 'number'
                ? raw.clv
                : (typeof raw.closingLineValue === 'number' ? raw.closingLineValue : undefined);
            const rawOutcome = typeof raw.outcome === 'string' ? raw.outcome.trim().toLowerCase() : undefined;
            const normalizedOutcome: 'win' | 'loss' | 'push' | undefined = rawOutcome === 'won' || rawOutcome === 'win'
                ? 'win'
                : (rawOutcome === 'lost' || rawOutcome === 'loss'
                    ? 'loss'
                    : (rawOutcome === 'push' ? 'push' : undefined));
            const entityIds = extractEntityIds(content, Array.isArray(raw.entityIds) ? raw.entityIds : undefined);
            const memoryType = normalizeMemoryType(raw.memoryType || 'graded_lesson', raw);
            // Old snake_case input is accepted, then dropped: one name per field.
            const {
                app_id: _rawLegacyAppId,
                memory_type: _rawLegacyMemoryType,
                appId: _rawAppId,
                ...rawRest
            } = raw as Record<string, any>;

            if (await this.bumpExistingLesson(deterministicId, content)) {
                ids.push(deterministicId);
                continue;
            }

            const denseVector = await this.safeEmbed(content);
            const sparseVector = SparseTokenizer.encode(content);
            const payload: StoredMemoryPoint['payload'] = {
                frequency: 1,
                qualityRating: typeof raw.qualityRating === 'number'
                    ? raw.qualityRating
                    : (normalizedOutcome === 'win' || (clvVal !== undefined && clvVal > 0) ? 0.9 : (normalizedOutcome === 'loss' ? 0.2 : 0.6)),
                verified: true,
                timestamp: raw.timestamp || raw.gradedAt || raw.date || now,
                lastSeen: now,
                ...rawRest,
                lessonId,
                ...(sportVal ? { sport: sportVal } : {}),
                ...(raw.market ? { market: raw.market } : {}),
                ...(Array.isArray(raw.pillars) ? { pillars: raw.pillars } : {}),
                ...(typeof raw.vetoFlag === 'boolean' ? { vetoFlag: raw.vetoFlag } : {}),
                ...(clvVal !== undefined ? { clv: clvVal, closingLineValue: clvVal } : {}),
                ...(normalizedOutcome ? { outcome: normalizedOutcome } : {}),
                content,
                originApp,
                appId: originApp,
                domain,
                memoryType,
                ...(memoryType === 'graded_lesson'
                    ? { gradedAt: raw.gradedAt || raw.date || now, feedbackProcessed: raw.feedbackProcessed === true }
                    : {}),
                entityIds,
                embedModel
            };

            const point: StoredMemoryPoint = {
                id: deterministicId,
                denseVector,
                sparseVector,
                payload
            };

            let storedId: string | null = null;
            if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
                storedId = await this.qdrantStorage.store(point, false);
            }
            if (!storedId) {
                storedId = await this.inMemoryStorage.store(point, false);
            }
            if (storedId) ids.push(storedId);
        }

        if (ids.length > 0) {
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
        }

        return {
            ingested: ids.length,
            ids,
            collectionName: this.collectionName,
            embedModel
        };
    }

    /**
     * TEN-02: delete only when the stored point belongs to `appId`. A legacy
     * unscoped `duelodds` point ID is still matched, but only for its owner.
     */
    async deleteOwned(lessonId: string, appId: string): Promise<boolean> {
        if (!appId || !String(appId).trim()) return false;
        const owner = String(appId).trim();
        await this.initialize(owner, { createIfMissing: false });
        const candidateIds = new Set<string>([
            toValidQdrantId(hashString(`${owner}:${lessonId}`)),
            toValidQdrantId(lessonId)
        ]);
        for (const id of candidateIds) {
            let point: any = null;
            if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
                point = await this.qdrantStorage.get(id);
            }
            if (!point) point = await this.inMemoryStorage.get(id);
            if (!point?.payload) continue;
            const pointApp = String(
                point.payload.originApp || point.payload.appId || point.payload.app_id || ''
            ).trim();
            if (pointApp !== owner) continue;
            let deleted = false;
            if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
                deleted = await this.qdrantStorage.delete([id]);
            }
            const memDeleted = await this.inMemoryStorage.delete([id]);
            if (memDeleted) deleted = true;
            if (deleted) {
                this.semanticCache.clear();
                await this.savePersistFileIfConfigured();
            }
            return deleted;
        }
        return false;
    }

    async deletePoint(id: string): Promise<boolean> {
        await this.initialize();
        let deleted = false;
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            const qdrantDeleted = await this.qdrantStorage.delete([id]);
            if (qdrantDeleted) deleted = true;
        }
        const memDeleted = await this.inMemoryStorage.delete([id]);
        if (memDeleted) deleted = true;

        if (deleted) {
            this.semanticCache.clear();
            await this.savePersistFileIfConfigured();
        }
        return deleted;
    }

    async retrieve(
        query: string,
        optionsOrDomain?: string | RetrievalOptions,
        limit: number = 3
    ): Promise<any[]> {
        const startTime = Date.now();

        let options: RetrievalOptions = {};
        if (typeof optionsOrDomain === 'string') {
            options = { domain: optionsOrDomain, limit };
        } else if (typeof optionsOrDomain === 'object' && optionsOrDomain !== null) {
            options = { ...optionsOrDomain, limit: optionsOrDomain.limit || limit };
        } else {
            options = { limit };
        }

        const readerApp = options.appId || options.originApp || this.defaultAppId;
        await this.initialize(readerApp, { createIfMissing: false });

        const queryDense = await this.embedQuery(query);
        const requestedLimit = options.limit || limit;
        const { cacheNamespace, planLookupNamespace } = this.resolveRetrievalCacheNamespace(options, readerApp);

        const planMatch = this.actionPlanCache.lookup(queryDense, planLookupNamespace);
        if (planMatch.hit && planMatch.actionPlan) {
            return [{
                id: planMatch.actionPlan.id,
                content: `ActionPlan:${planMatch.actionPlan.intent}`,
                actionPlan: planMatch.actionPlan,
                isActionPlanHit: true,
                latencySavedMs: 43
            }];
        }

        const cachedMatch = this.semanticCache.lookup<any[]>(queryDense, cacheNamespace);
        if (cachedMatch.hit && cachedMatch.payload) {
            return cachedMatch.payload
                .slice(0, requestedLimit)
                .map((item: any) => sanitizeMemoryRecallFields(item));
        }

        const querySparse = SparseTokenizer.encode(query);
        const effectiveQueryOptions: RetrievalOptions = {
            ...options,
            ...(options.appId || options.originApp ? {} : { appId: readerApp })
        };
        let candidates: any[] = [];

        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            candidates = await this.qdrantStorage.search(queryDense, effectiveQueryOptions, querySparse);
        }
        if ((!this.qdrantStorage || !this.qdrantStorage.isAvailable) && this.inMemoryStorage.size > 0) {
            candidates = await this.inMemoryStorage.search(queryDense, effectiveQueryOptions, querySparse);
        }

        if (candidates.length > 0) {
            const rawTop = candidates.reduce((best, c) => {
                const s = typeof c?.vectorScore === 'number' ? c.vectorScore : (typeof c?.score === 'number' ? c.score : 0);
                return s > best ? s : best;
            }, 0);
            this.lastTopRawScore = this.lastTopRawScore === null ? rawTop : Math.max(this.lastTopRawScore, rawTop);
        }
        if (this.qdrantStorage?.getLastError?.()) {
            this.lastQdrantError = this.qdrantStorage.getLastError();
        }

        const recallSafeResults = this.rankRetrievedCandidates(candidates, effectiveQueryOptions, query);

        if (recallSafeResults.length > 0) {
            this.semanticCache.set(queryDense, recallSafeResults, cacheNamespace);
        }

        const durationMs = Date.now() - startTime;
        globalTelemetryCollector.recordRetrievalLatency(durationMs);

        return recallSafeResults;
    }

    async retrieveExemplars(task: string, options?: RetrievalOptions): Promise<string> {
        const requestedLimit = options?.limit || 2;
        const topMemories = await this.retrieve(task, {
            ...options,
            minRating: options?.minRating ?? 0.7,
            limit: Math.max(requestedLimit * 4, 8)
        });

        const safeMemories = topMemories
            .filter((m) => isSafeExemplarRecord(m))
            .slice(0, requestedLimit);

        return this.consolidator.formatExemplars(safeMemories);
    }

    private async buildContrastivePostMortems(
        task: string,
        options: RetrievalOptions | undefined,
        limit: number,
        prefetchedCandidates?: any[]
    ): Promise<{ wins: any[]; losses: any[]; formattedBlock: string }> {
        const readerApp = options?.appId || options?.originApp || this.defaultAppId;
        await this.initialize(readerApp, { createIfMissing: false });
        const candidates = prefetchedCandidates ?? await this.retrieve(task, {
            ...options,
            limit: Math.max(limit * 4, 12)
        }).catch((): any[] => []);

        const fallbackCandidates: any[] = [];
        const effectiveContrastiveOpts: RetrievalOptions = {
            ...options,
            appId: readerApp
        };
        for (const pt of this.fallbackStore) {
            const p: Record<string, any> = (pt.payload || {}) as Record<string, any>;
            if (!matchesScopedMemoryFilter(p, effectiveContrastiveOpts)) continue;
            if (!isGradedWagerLoss(p) && !isGradedWagerWin(p)) continue;

            fallbackCandidates.push({
                id: pt.id,
                ...p
            });
        }

        const mergedMap = new Map<string, any>();
        for (const c of [...candidates, ...fallbackCandidates]) {
            const key = buildMemoryConflictKey(c, readerApp)
                || String(c.lessonId || c.eventId || c.workflowId || c.id || c.content || Math.random());
            if (!mergedMap.has(key)) {
                mergedMap.set(key, c);
            }
        }

        const all = Array.from(mergedMap.values());
        const wins = all
            .filter(m => isGradedWagerWin(m))
            .sort((a, b) => {
                const scoreA = (typeof a.clv === 'number' ? a.clv : (typeof a.closingLineValue === 'number' ? a.closingLineValue : 0)) * 2 + (a.qualityRating ?? 0.5);
                const scoreB = (typeof b.clv === 'number' ? b.clv : (typeof b.closingLineValue === 'number' ? b.closingLineValue : 0)) * 2 + (b.qualityRating ?? 0.5);
                return scoreB - scoreA;
            })
            .slice(0, limit);

        const losses = all
            .filter(m => isGradedWagerLoss(m))
            .sort((a, b) => {
                const vetoDiff = (b.vetoFlag ? 1 : 0) - (a.vetoFlag ? 1 : 0);
                if (vetoDiff !== 0) return vetoDiff;
                const clvA = typeof a.clv === 'number' ? a.clv : (typeof a.closingLineValue === 'number' ? a.closingLineValue : 0);
                const clvB = typeof b.clv === 'number' ? b.clv : (typeof b.closingLineValue === 'number' ? b.closingLineValue : 0);
                return clvA - clvB;
            })
            .slice(0, limit);

        const safeWins = wins.map((item: any) => sanitizeMemoryRecallFields(item));
        const safeLosses = losses.map((item: any) => sanitizeMemoryRecallFields(item));
        const formattedBlock = this.consolidator.formatContrastivePostMortems(safeWins, safeLosses);

        return {
            wins: safeWins,
            losses: safeLosses,
            formattedBlock
        };
    }

    async retrieveContrastivePostMortems(
        task: string,
        options?: RetrievalOptions
    ): Promise<{ wins: any[]; losses: any[]; formattedBlock: string }> {
        return this.buildContrastivePostMortems(task, options, options?.limit ?? 3);
    }

    /** One embedding and one search feed baselines, exemplars, and contrastive twins together. */
    async retrieveGroundingBundle(
        query: string,
        options: RetrievalOptions = {},
        config: {
            lessonLimit?: number;
            exemplarLimit?: number;
            exemplarMinRating?: number;
            contrastiveLimit?: number;
            includeExemplars?: boolean;
            includeContrastive?: boolean;
        } = {}
    ): Promise<{ baselines: any[]; exemplars: string; contrastive: { wins: any[]; losses: any[]; formattedBlock: string } }> {
        const startTime = Date.now();
        const lessonLimit = Math.max(0, config.lessonLimit ?? options.limit ?? 3);
        const exemplarLimit = Math.max(0, config.exemplarLimit ?? 2);
        const contrastiveLimit = Math.max(0, config.contrastiveLimit ?? 3);
        const includeExemplars = config.includeExemplars !== false;
        const includeContrastive = config.includeContrastive !== false;
        const exemplarSearchLimit = includeExemplars ? Math.max(exemplarLimit * 4, 8) : 0;
        const contrastiveSearchLimit = includeContrastive ? Math.max(contrastiveLimit * 4, 12) : 0;
        const broadLimit = Math.max(1, lessonLimit, exemplarSearchLimit, contrastiveSearchLimit);
        const broadOptions: RetrievalOptions = { ...options, limit: broadLimit };
        delete (broadOptions as any).minRating;

        const readerApp = options.appId || options.originApp || this.defaultAppId;
        await this.initialize(readerApp, { createIfMissing: false });
        const queryDense = await this.embedQuery(query);
        const { cacheNamespace, planLookupNamespace } = this.resolveRetrievalCacheNamespace(options, readerApp);
        const bundleCacheNamespace = `${cacheNamespace}::grounding_bundle`;
        const cachedBundle = this.semanticCache.lookup<any>(queryDense, bundleCacheNamespace);
        if (cachedBundle.hit && cachedBundle.payload?.__groundingBundle === true) {
            const cached = cachedBundle.payload;
            return {
                baselines: Array.isArray(cached.baselines)
                    ? cached.baselines.map((item: any) => sanitizeMemoryRecallFields(item))
                    : [],
                exemplars: typeof cached.exemplars === 'string' ? cached.exemplars : '',
                contrastive: {
                    wins: Array.isArray(cached.contrastive?.wins)
                        ? cached.contrastive.wins.map((item: any) => sanitizeMemoryRecallFields(item))
                        : [],
                    losses: Array.isArray(cached.contrastive?.losses)
                        ? cached.contrastive.losses.map((item: any) => sanitizeMemoryRecallFields(item))
                        : [],
                    formattedBlock: typeof cached.contrastive?.formattedBlock === 'string'
                        ? cached.contrastive.formattedBlock
                        : ''
                }
            };
        }

        const planMatch = this.actionPlanCache.lookup(queryDense, planLookupNamespace);
        if (planMatch.hit && planMatch.actionPlan) {
            const planEntries = [{
                id: planMatch.actionPlan.id,
                content: `ActionPlan:${planMatch.actionPlan.intent}`,
                actionPlan: planMatch.actionPlan,
                isActionPlanHit: true,
                latencySavedMs: 43
            }];
            const baselines = lessonLimit > 0 ? planEntries.slice(0, lessonLimit) : [];
            const exemplars = includeExemplars && exemplarLimit > 0
                ? this.consolidator.formatExemplars(
                      planEntries.filter((item) => isSafeExemplarRecord(item)).slice(0, exemplarLimit)
                  )
                : '';
            const contrastive = includeContrastive && contrastiveLimit > 0
                ? await this.buildContrastivePostMortems(
                      query,
                      options,
                      contrastiveLimit,
                      planEntries.slice(0, contrastiveSearchLimit)
                  )
                : { wins: [], losses: [], formattedBlock: '' };
            return { baselines, exemplars, contrastive };
        }

        const querySparse = SparseTokenizer.encode(query);
        const appIdFallback = options.appId || options.originApp ? {} : { appId: readerApp };
        const effectiveBroadOptions: RetrievalOptions = { ...broadOptions, ...appIdFallback };
        let rawCandidates: any[] = [];
        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            rawCandidates = await this.qdrantStorage.search(queryDense, effectiveBroadOptions, querySparse);
        }
        if ((!this.qdrantStorage || !this.qdrantStorage.isAvailable) && this.inMemoryStorage.size > 0) {
            rawCandidates = await this.inMemoryStorage.search(queryDense, effectiveBroadOptions, querySparse);
        }
        if (rawCandidates.length > 0) {
            const rawTop = rawCandidates.reduce((best, candidate) => {
                const score = typeof candidate?.vectorScore === 'number'
                    ? candidate.vectorScore
                    : (typeof candidate?.score === 'number' ? candidate.score : 0);
                return score > best ? score : best;
            }, 0);
            this.lastTopRawScore = this.lastTopRawScore === null
                ? rawTop
                : Math.max(this.lastTopRawScore, rawTop);
        }
        if (this.qdrantStorage?.getLastError?.()) {
            this.lastQdrantError = this.qdrantStorage.getLastError();
        }

        // Each view keeps the candidate pool that its old standalone call saw.
        const baselineOptions: RetrievalOptions = { ...options, limit: lessonLimit, ...appIdFallback };
        const baselinePool = this.filterCandidatesByMinRating(rawCandidates, options.minRating)
            .slice(0, this.getCandidatePoolLimit(lessonLimit));
        const baselines = lessonLimit > 0
            ? this.rankRetrievedCandidates(baselinePool, baselineOptions, query)
            : [];

        let exemplars = '';
        if (includeExemplars && exemplarLimit > 0) {
            const minRating = config.exemplarMinRating ?? options.minRating ?? 0.7;
            const exemplarOptions: RetrievalOptions = {
                ...options,
                minRating,
                limit: exemplarSearchLimit,
                ...appIdFallback
            };
            const exemplarPool = this.filterCandidatesByMinRating(rawCandidates, minRating)
                .slice(0, this.getCandidatePoolLimit(exemplarSearchLimit));
            const exemplarResults = this.rankRetrievedCandidates(exemplarPool, exemplarOptions, query);
            const safeExemplars = exemplarResults
                .filter((item: any) => isSafeExemplarRecord(item))
                .slice(0, exemplarLimit);
            exemplars = this.consolidator.formatExemplars(safeExemplars);
        }

        let contrastive = { wins: [] as any[], losses: [] as any[], formattedBlock: '' };
        if (includeContrastive && contrastiveLimit > 0) {
            const contrastiveOptions: RetrievalOptions = {
                ...options,
                limit: contrastiveSearchLimit,
                ...appIdFallback
            };
            const contrastivePool = this.filterCandidatesByMinRating(rawCandidates, options.minRating)
                .slice(0, this.getCandidatePoolLimit(contrastiveSearchLimit));
            const contrastiveResults = this.rankRetrievedCandidates(contrastivePool, contrastiveOptions, query);
            contrastive = await this.buildContrastivePostMortems(
                query,
                options,
                contrastiveLimit,
                contrastiveResults
            );
        }

        if (
            baselines.length > 0 ||
            exemplars ||
            contrastive.wins.length > 0 ||
            contrastive.losses.length > 0
        ) {
            this.semanticCache.set(
                queryDense,
                { __groundingBundle: true, baselines, exemplars, contrastive },
                bundleCacheNamespace
            );
        }
        globalTelemetryCollector.recordRetrievalLatency(Date.now() - startTime);
        return { baselines, exemplars, contrastive };
    }

    async consolidateMemories(options?: ConsolidationOptions): Promise<ConsolidationResult> {
        await this.initialize();
        this.semanticCache.clear();
        return this.consolidator.consolidate(options);
    }

    async exportMemories(options?: ExportMemoriesOptions): Promise<MemorySnapshot> {
        await this.initialize();
        return this.persistence.exportSnapshot(options);
    }

    async exportJson(options?: ExportMemoriesOptions): Promise<string> {
        const snapshot = await this.exportMemories(options);
        return JSON.stringify(snapshot, null, 2);
    }

    async exportJsonl(options?: ExportMemoriesOptions): Promise<string> {
        const snapshot = await this.exportMemories(options);
        return snapshot.memories.map(m => JSON.stringify(m)).join('\n');
    }

    async saveToFile(filePath?: string): Promise<string> {
        return this.persistence.saveToFile(filePath);
    }

    async loadFromFile(filePath?: string, options?: ImportMemoriesOptions): Promise<ImportMemoriesResult> {
        const res = await this.persistence.loadFromFile(filePath, options);
        this.semanticCache.clear();
        return res;
    }

    async importMemories(
        input: MemorySnapshot | string | any[],
        options?: ImportMemoriesOptions
    ): Promise<ImportMemoriesResult> {
        await this.initialize();
        const res = await this.persistence.importMemories(input, options);
        this.semanticCache.clear();
        return res;
    }

    async wipeCollection(appId?: string): Promise<boolean> {
        this.semanticCache.clear();
        await this.inMemoryStorage.wipe(appId);
        if (this.qdrantStorage) {
            await this.qdrantStorage.wipe(appId);
        }
        this.storesSinceConsolidation = 0;
        if (appId) {
            await this.savePersistFileIfConfigured();
        } else {
            if (this.persistPath) {
                try {
                    const fs = await import('no' + 'de:fs');
                    if (fs.existsSync(this.persistPath)) {
                        fs.unlinkSync(this.persistPath);
                    }
                } catch {}
            }
            if (!this.qdrantStorage || !this.qdrantStorage.isAvailable) {
                this.initialized = false;
            }
        }
        return true;
    }

    async wipeApp(appId: string): Promise<boolean> {
        return this.wipeCollection(appId);
    }

    async gradeMemoryByWorkflowId(options: {
        workflowId: string;
        originApp: string;
        outcome: 'win' | 'loss' | 'push';
        gradedAt?: string | number;
        brierScore?: number;
        margin?: number;
        predictedProbability?: number;
        settledSummary?: string;
        closingLineValue?: number;
        priceAtPick?: number | string;
        bookOdds?: number | string;
        fairProb?: number;
        marketLabel?: string;
    }): Promise<{ found: boolean; alreadyProcessed: boolean; point?: any; updatedScore?: number; marketLabel?: MarketLabel | null }> {
        await this.initialize();
        const targetWorkflowId = options.workflowId.trim();
        const targetOriginApp = options.originApp.trim();
        const outcomeScore = options.outcome === 'win' ? 1.0 : options.outcome === 'loss' ? 0.0 : 0.5;
        const nowIso = typeof options.gradedAt === 'string'
            ? options.gradedAt
            : (typeof options.gradedAt === 'number' ? new Date(options.gradedAt).toISOString() : new Date().toISOString());
        const settledSummary = typeof options.settledSummary === 'string'
            ? sanitizeStaleRowReferences(options.settledSummary)
            : options.settledSummary;

        let matchedPoint: any = null;
        let isAlreadyProcessed = false;
        let resolvedMarketLabel: MarketLabel | null | undefined;
        const resolveFor = (existing: Record<string, any>): MarketLabel | null => resolveMarketLabelFromRecords({
            ...existing,
            outcome: options.outcome,
            ...(isMarketLabel(options.marketLabel) ? { marketLabel: options.marketLabel } : {}),
            ...(options.closingLineValue !== undefined ? { closingLineValue: options.closingLineValue } : {}),
            ...(options.priceAtPick !== undefined ? { priceAtPick: options.priceAtPick } : {}),
            ...(options.bookOdds !== undefined ? { bookOdds: options.bookOdds } : {}),
            ...(options.fairProb !== undefined ? { fairProb: options.fairProb } : {}),
            ...(options.predictedProbability !== undefined ? { predictedProbability: options.predictedProbability } : {})
        }, existing, options.outcome);

        for (const pt of this.fallbackStore) {
            const itemWorkflowId = pt.payload.workflowId;
            const itemOriginApp = pt.payload.originApp || pt.payload.appId;
            if (itemWorkflowId === targetWorkflowId && itemOriginApp === targetOriginApp) {
                matchedPoint = pt;
                if (pt.payload.feedbackProcessed === true) {
                    isAlreadyProcessed = true;
                    resolvedMarketLabel = readMarketLabel(pt.payload);
                } else {
                    const label = resolveFor((pt.payload || {}) as Record<string, any>);
                    resolvedMarketLabel = label;
                    pt.payload.qualityRating = outcomeScore;
                    pt.payload.memoryType = 'fact';
                    pt.payload.outcome = options.outcome;
                    pt.payload.rawOutcome = options.outcome;
                    pt.payload.marketLabel = label;
                    if (options.closingLineValue !== undefined) pt.payload.closingLineValue = options.closingLineValue;
                    pt.payload.gradedAt = nowIso;
                    pt.payload.feedbackProcessed = true;
                    pt.payload.verified = outcomeScore >= 0.8;
                    if (options.brierScore !== undefined) pt.payload.brierScore = options.brierScore;
                    if (options.margin !== undefined) pt.payload.margin = options.margin;
                    if (options.predictedProbability !== undefined) pt.payload.predictedProbability = options.predictedProbability;
                    if (settledSummary !== undefined) pt.payload.settledSummary = settledSummary;
                }
                break;
            }
        }

        if (this.qdrantStorage && this.qdrantStorage.isAvailable) {
            const qClient = this.qdrantStorage.getRawClient();
            if (qClient) {
                try {
                    const scrollRes = await (qClient as any).scroll(this.collectionName, {
                        limit: 1,
                        filter: {
                            must: [
                                { key: 'workflowId', match: { value: targetWorkflowId } },
                                {
                                    should: [
                                        { key: 'originApp', match: { value: targetOriginApp } },
                                        { key: 'appId', match: { value: targetOriginApp } }
                                    ]
                                }
                            ]
                        },
                        with_payload: true,
                        with_vector: false
                    });

                    const points = (scrollRes as any)?.points || [];
                    if (points.length > 0) {
                        const qPoint = points[0];
                        const qPayload = qPoint.payload || {};
                        const pointApp = qPayload.originApp || qPayload.appId;
                        if (pointApp === targetOriginApp) {
                            matchedPoint = matchedPoint || qPoint;
                            if (qPayload.feedbackProcessed === true) {
                                isAlreadyProcessed = true;
                                resolvedMarketLabel = resolvedMarketLabel ?? readMarketLabel(qPayload);
                            } else {
                                const label = resolveFor(qPayload);
                                resolvedMarketLabel = label;
                                await this.qdrantStorage.setPayload(qPoint.id, {
                                    qualityRating: outcomeScore,
                                    memoryType: 'fact',
                                    outcome: options.outcome,
                                    rawOutcome: options.outcome,
                                    marketLabel: label,
                                    ...(options.closingLineValue !== undefined ? { closingLineValue: options.closingLineValue } : {}),
                                    gradedAt: nowIso,
                                    feedbackProcessed: true,
                                    verified: outcomeScore >= 0.8,
                                    ...(options.brierScore !== undefined ? { brierScore: options.brierScore } : {}),
                                    ...(options.margin !== undefined ? { margin: options.margin } : {}),
                                    ...(options.predictedProbability !== undefined ? { predictedProbability: options.predictedProbability } : {}),
                                    ...(settledSummary !== undefined ? { settledSummary } : {})
                                });
                            }
                        }
                    }
                } catch (err: any) {
                    console.warn(`[MemoryCortex] Qdrant gradeMemoryByWorkflowId error: ${err.message || err}`);
                }
            }
        }

        if (!matchedPoint) {
            return { found: false, alreadyProcessed: false };
        }

        await this.savePersistFileIfConfigured();

        const point = matchedPoint.payload || matchedPoint;
        return {
            found: true,
            alreadyProcessed: isAlreadyProcessed,
            point: sanitizeMemoryRecallFields(point),
            updatedScore: outcomeScore,
            marketLabel: resolvedMarketLabel ?? readMarketLabel(point)
        };
    }

    async getDiagnostics(appIdFilter?: string, options?: DiagnosticsOptions): Promise<MemoryCortexDiagnostics> {
        if (this.qdrantStorage && this.qdrantStorage.isAvailable && !this.initialized) {
            await this.initialize(appIdFilter && appIdFilter !== 'global' ? appIdFilter : undefined).catch(() => false);
        }
        return collectCortexDiagnostics({
            qdrant: this.qdrantStorage?.getRawClient() ?? null,
            isAvailable: this.isAvailable,
            collectionName: this.collectionName,
            fallbackStore: this.fallbackStore,
            defaultAppId: this.defaultAppId,
            withTimeout: async (p: Promise<any>, ms: number = 3000) => {
                let timeoutId: any;
                const timeoutPromise = new Promise((_, reject) => {
                    timeoutId = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms);
                });
                try {
                    return await Promise.race([p, timeoutPromise]);
                } finally {
                    clearTimeout(timeoutId);
                }
            }
        }, appIdFilter, options);
    }

    get ready(): boolean {
        return true;
    }

    get isQdrantAvailable(): boolean {
        return this.isAvailable;
    }

    get fallbackCount(): number {
        return this.fallbackStore.length;
    }

    get pendingConsolidationCount(): number {
        return this.storesSinceConsolidation;
    }

    getSemanticCacheStats(): SemanticCacheStats {
        return this.semanticCache.getStats();
    }

    getActionPlanCacheStats(): ActionPlanCacheStats {
        return this.actionPlanCache.getStats();
    }

    getActionPlanCache(): ActionPlanCacheInterceptor {
        return this.actionPlanCache;
    }

    async lookupActionPlan(query: string, appId?: string): Promise<ActionPlanCacheLookupResult & { queryDense: number[] }> {
        const queryDense = await this.embedQuery(query);
        const res = this.actionPlanCache.lookup(queryDense, appId || this.defaultAppId);
        return {
            ...res,
            queryDense
        };
    }

    async cacheActionPlan(query: string, plan: ActionPlanInput, ttlMs?: number): Promise<ActionPlan> {
        const queryDense = await this.embedQuery(query);
        return this.actionPlanCache.set(queryDense, plan, ttlMs);
    }
}
