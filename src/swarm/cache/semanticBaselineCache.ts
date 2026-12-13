import { createVectorIndex, type VectorIndex } from '../vectorIndex.ts';
import type {
    SemanticCacheEntry,
    SemanticCacheStats,
    SemanticCacheConfig,
    SemanticMatchResult
} from './types.ts';
import { SemanticSimilarityEngine } from './semanticSimilarityEngine.ts';
import { hashString } from './payloadCache.ts';

/** Deterministic key sorting so two equal payloads always hash the same. */
export function sortKeysDeep(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortKeysDeep);
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
        }
        return out;
    }
    return value;
}

export function stableDataHash(value: unknown): string {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(sortKeysDeep(value));
    } catch {
        return String(value);
    }
}

let semanticContractWarned = false;

function warnSemanticCacheContract(op: string): void {
    if (semanticContractWarned) return;
    semanticContractWarned = true;
    console.warn(`[SemanticCache] ${op} ignored: appId and dataHash are required.`);
}

/**
 * Returns false by default unless SEMANTIC_CACHE_ENABLED is explicitly enabled ('true', '1', 'on', 'yes').
 */
export function isSemanticCacheEnabled(): boolean {
    const raw = typeof process !== 'undefined' ? process.env?.SEMANTIC_CACHE_ENABLED : undefined;
    if (raw === undefined || raw === '') return false;
    const normalized = String(raw).trim().toLowerCase();
    return normalized === 'true' || normalized === '1' || normalized === 'on' || normalized === 'yes';
}

/**
 * Lightweight Semantic Baseline Cache to match near-identical tasks and baseline queries,
 * immediately lowering token expenditure and bypassing redundant LLM executions.
 */
export class SemanticBaselineCache {
    private maxEntries: number;
    private defaultTtlMs: number;
    private similarityThreshold: number;
    private entries: Map<string, SemanticCacheEntry> = new Map();
    private vectorIndex: VectorIndex<SemanticCacheEntry> = createVectorIndex('vptree', { metric: 'cosine' });
    private hitsCount: number = 0;
    private missesCount: number = 0;
    private evictionsCount: number = 0;
    private totalEstimatedTokensSaved: number = 0;

    constructor(config?: SemanticCacheConfig) {
        this.maxEntries = config?.maxEntries ?? 200;
        this.defaultTtlMs = config?.defaultTtlMs ?? 30 * 60 * 1000;
        this.similarityThreshold = config?.similarityThreshold ?? 0.80;
    }

    set<T = any>(
        task: string,
        payload: T,
        options?: {
            appId?: string;
            dataHash?: string;
            data?: string;
            ttlMs?: number;
            metadata?: Record<string, any>;
            estimatedTokens?: number;
            configVersion?: string;
        }
    ): void {
        const now = Date.now();
        const duration = options?.ttlMs ?? this.defaultTtlMs;
        const normalizedTask = SemanticSimilarityEngine.normalizeText(task);
        if (!normalizedTask) return;
        // TEN-05: fail closed. No owner or no data hash means no cache write.
        const appId = typeof options?.appId === 'string' ? options.appId.trim() : '';
        if (!appId || options?.dataHash === undefined) {
            warnSemanticCacheContract('set');
            return;
        }
        const dataHash = String(options.dataHash);

        const id = hashString(`semantic:${appId}:${normalizedTask}:${dataHash}`).substring(0, 32);

        if (this.entries.has(id)) {
            this.entries.delete(id);
            this.vectorIndex.delete(id);
        } else if (this.entries.size >= this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey) {
                this.entries.delete(oldestKey);
                this.vectorIndex.delete(oldestKey);
                this.evictionsCount++;
            }
        }

        const entry: SemanticCacheEntry<T> = {
            id,
            appId,
            dataHash,
            task,
            dataSample: (options?.data || '').substring(0, 500),
            normalizedTask,
            taskTokens: SemanticSimilarityEngine.tokenize(task),
            taskTrigrams: SemanticSimilarityEngine.extractTrigrams(task),
            payload,
            createdAt: now,
            expiresAt: now + duration,
            hits: 0,
            lastAccessedAt: now,
            configVersion: options?.configVersion,
            metadata: options?.metadata
        };

        this.entries.set(id, entry);
        const vector = SemanticSimilarityEngine.computeVector(normalizedTask);
        this.vectorIndex.insert(id, vector, entry);
    }

    findMatch<T = any>(
        task: string,
        options?: { appId?: string; dataHash?: string; data?: string; threshold?: number; configVersion?: string }
    ): SemanticMatchResult<T> {
        const threshold = options?.threshold ?? this.similarityThreshold;
        const now = Date.now();

        // TEN-05: a caller without an app or data hash never gets a hit.
        const appId = typeof options?.appId === 'string' ? options.appId.trim() : '';
        if (!appId || options?.dataHash === undefined) {
            warnSemanticCacheContract('findMatch');
            this.missesCount++;
            return { hit: false, similarity: 0 };
        }
        const dataHash = String(options.dataHash);

        if (!task || this.entries.size === 0) {
            this.missesCount++;
            return { hit: false, similarity: 0 };
        }

        let bestMatch: SemanticCacheEntry<T> | undefined;
        let highestSimilarity = 0;

        const queryTokens = SemanticSimilarityEngine.tokenize(task);
        const queryTrigrams = SemanticSimilarityEngine.extractTrigrams(task);

        // Retrieve candidate entries: use sub-linear vector index when cache exceeds threshold
        const candidateEntries: SemanticCacheEntry<T>[] = [];
        if (this.entries.size > 20) {
            const queryVec = SemanticSimilarityEngine.computeVector(SemanticSimilarityEngine.normalizeText(task));
            const hits = this.vectorIndex.search(queryVec, { k: Math.min(25, this.entries.size) });
            for (const h of hits) {
                if (h.data) candidateEntries.push(h.data as SemanticCacheEntry<T>);
            }
        } else {
            candidateEntries.push(...(Array.from(this.entries.values()) as SemanticCacheEntry<T>[]));
        }

        for (const entry of candidateEntries) {
            // Exact owner and input-data match are required before any similarity check.
            if (entry.appId !== appId || entry.dataHash !== dataHash) continue;
            if (now > entry.expiresAt) {
                this.entries.delete(entry.id);
                this.vectorIndex.delete(entry.id);
                continue;
            }

            // Config-version gate: a cached analysis is only valid for runs using the
            // same agent provider/model configuration. Stale entries from a previous
            // config are treated as misses instead of served.
            if (options?.configVersion && entry.configVersion && entry.configVersion !== options.configVersion) {
                continue;
            }

            const sim = SemanticSimilarityEngine.computeSimilarity(
                task,
                entry.task,
                {
                    tokensA: queryTokens,
                    trigramsA: queryTrigrams,
                    tokensB: entry.taskTokens,
                    trigramsB: entry.taskTrigrams
                }
            );

            if (sim > highestSimilarity) {
                highestSimilarity = sim;
                bestMatch = entry as SemanticCacheEntry<T>;
            }
        }

        if (bestMatch && highestSimilarity >= threshold) {
            this.entries.delete(bestMatch.id);
            bestMatch.hits++;
            bestMatch.lastAccessedAt = now;
            this.entries.set(bestMatch.id, bestMatch);

            this.hitsCount++;
            const estTokens = Math.max(50, Math.ceil((task.length + (options?.data?.length || 0)) / 4));
            this.totalEstimatedTokensSaved += estTokens;

            return {
                hit: true,
                entry: bestMatch,
                similarity: highestSimilarity,
                matchedTask: bestMatch.task,
                reason: `Semantic match with ${(highestSimilarity * 100).toFixed(1)}% confidence against baseline '${bestMatch.task.substring(0, 50)}'`
            };
        }

        this.missesCount++;
        return {
            hit: false,
            similarity: highestSimilarity,
            matchedTask: bestMatch?.task,
            reason: highestSimilarity > 0 ? `Highest similarity ${(highestSimilarity * 100).toFixed(1)}% fell below threshold ${(threshold * 100).toFixed(0)}%` : 'No similar baseline found'
        };
    }

    getStats(): SemanticCacheStats {
        const total = this.hitsCount + this.missesCount;
        return {
            size: this.entries.size,
            maxEntries: this.maxEntries,
            hits: this.hitsCount,
            misses: this.missesCount,
            evictions: this.evictionsCount,
            hitRatio: total === 0 ? 0 : Number((this.hitsCount / total).toFixed(4)),
            estimatedTokensSaved: this.totalEstimatedTokensSaved
        };
    }

    clear(): void {
        this.entries.clear();
        this.vectorIndex.clear();
        this.hitsCount = 0;
        this.missesCount = 0;
        this.evictionsCount = 0;
        this.totalEstimatedTokensSaved = 0;
    }

    getIndexMetrics() {
        return this.vectorIndex.getMetrics();
    }
}
