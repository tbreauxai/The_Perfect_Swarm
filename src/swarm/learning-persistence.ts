/**
 * @file learning-persistence.ts
 * @description Durable persistence for the swarm's learning state.
 *
 * The learning loop (outcome records, analyst ledger, specialist accuracy profiles,
 * policy genealogy) historically lived in pure in-memory Maps, so every backend
 * redeploy/restart wiped the swarm's accumulated learning. This module backs those
 * structures with Qdrant (already a configured dependency via QDRANT_URL/QDRANT_API_KEY),
 * which survives redeploys, restarts, and refreshes.
 *
 * Design rules:
 * - Qdrant is a durable *backup*; in-memory Maps stay the read path (zero latency impact).
 * - All writes are fire-and-forget with timeouts and never throw into request handling.
 * - Writes are batched in-memory with a debounce timer and explicit flush().
 * - Failed flushes retain their batch and retry with bounded backoff; the buffer is
 *   capped and only drops oldest events (with a warning) when the cap is exceeded.
 * - If Qdrant is unconfigured or unreachable, the store disables itself and the
 *   system keeps its previous in-memory-only behavior (with a warning).
 * - Point IDs are deterministic (record id / ledger key / role / generation) so
 *   retries and re-saves are idempotent upserts, never duplicates.
 */

import crypto from 'crypto';
import { QdrantClient } from '@qdrant/js-client-rest';
import { sanitizeStaleRowReferences } from './contract/wireContract.ts';

export const LEARNING_COLLECTION = 'swarm_learning';
export const LEARNING_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
export const MODEL_CATALOG_KEY = 'model_catalog_v1';
const VECTOR_SIZE = 8;
const QDRANT_TIMEOUT_MS = 8000;
const BATCH_FLUSH_WINDOW_MS = 35;
const MAX_BATCH_SIZE = 50;
const MAX_WRITE_BUFFER_SIZE = 1000;
const RETRY_BACKOFF_BASE_MS = 250;
const RETRY_BACKOFF_MAX_MS = 30_000;
const SHADOW_PROPOSAL_KIND = 'shadow_proposal';
export const SHADOW_PROPOSAL_CAP = 500;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function dummyVector(size: number = VECTOR_SIZE): number[] {
    const val = 1 / Math.sqrt(size);
    return new Array(size).fill(val);
}

function parseUuidToBytes(uuid: string): Buffer {
    const hex = uuid.replace(/-/g, '');
    return Buffer.from(hex, 'hex');
}

/**
 * Deterministically generates an RFC 4122 compliant UUIDv5 string from a name and namespace.
 */
export function toUuidV5(name: string, namespace: string = LEARNING_NAMESPACE): string {
    const nsBytes = parseUuidToBytes(namespace);
    const nameBytes = Buffer.from(name, 'utf8');
    const hash = crypto.createHash('sha1').update(Buffer.concat([nsBytes, nameBytes])).digest();

    // Set version 5 (0101 in bits 4-7 of octet 6)
    hash[6] = (hash.readUInt8(6) & 0x0f) | 0x50;
    // Set variant RFC 4122 (10 in bits 6-7 of octet 8)
    hash[8] = (hash.readUInt8(8) & 0x3f) | 0x80;

    const hex = hash.subarray(0, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function ensureUuid(idOrKey: string): string {
    if (UUID_REGEX.test(idOrKey)) {
        return idOrKey.toLowerCase();
    }
    return toUuidV5(idOrKey);
}

export const toDeterministicUuid = ensureUuid;

let defaultLearningStore: QdrantLearningStore | null = null;

export function getDefaultLearningStore(): QdrantLearningStore {
    defaultLearningStore ??= new QdrantLearningStore();
    return defaultLearningStore;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: any;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`[LearningPersistence] ${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([
        promise.finally(() => clearTimeout(timer)),
        timeout
    ]) as Promise<T>;
}

export interface LearningStoreConfig {
    url?: string;
    apiKey?: string;
    collection?: string;
    /** Inject a fake client in tests. */
    client?: any;
    debounceMs?: number;
    maxBatchSize?: number;
    /** Maximum buffered writes retained when flushes fail; oldest are dropped only on overflow. */
    maxBufferSize?: number;
    /** Base delay for retrying a failed flush; doubles per consecutive failure. */
    retryBackoffMs?: number;
    /** Maximum delay for retrying a failed flush. */
    maxRetryBackoffMs?: number;
    /** Newest shadow proposals kept per app. */
    shadowProposalCap?: number;
    /** Trim every N shadow writes for an app; 0 disables the periodic trim. */
    shadowTrimEvery?: number;
}

export interface ShadowProposalRecord {
    appId: string;
    workflowId: string;
    createdAt: number;
    reward?: number;
    parameters: Record<string, number>;
}

export interface RestoredLearningState {
    outcomes: Record<string, any>[];
    ledger: Record<string, Record<string, any>>;
    profiles: Record<string, Record<string, any>>;
    policies: { generation: number; policy: any; reward: number; timestamp: number }[];
    optimizers: Record<string, any>;
}

export class QdrantLearningStore {
    public enabled = false;
    private client: any = null;
    private collection: string;
    private readyPromise: Promise<boolean>;
    private writeBuffer: Array<{ id: string; payload: Record<string, any> }> = [];
    private flushTimer: any = null;
    private retryTimer: any = null;
    private flushInFlight: Promise<void> | null = null;
    private consecutiveFlushFailures = 0;
    private debounceMs: number;
    private maxBatchSize: number;
    private maxBufferSize: number;
    private retryBackoffMs: number;
    private maxRetryBackoffMs: number;
    private shadowProposalCap: number;
    private shadowTrimEvery: number;
    private shadowWriteCounts = new Map<string, number>();

    constructor(config: LearningStoreConfig = {}) {
        const safeEnv: Record<string, string | undefined> =
            typeof process !== 'undefined' && (process as any).env ? (process as any).env : {};
        this.collection = config.collection || LEARNING_COLLECTION;
        this.debounceMs = config.debounceMs ?? BATCH_FLUSH_WINDOW_MS;
        this.maxBatchSize = config.maxBatchSize ?? MAX_BATCH_SIZE;
        this.maxBufferSize = Math.max(1, Math.floor(config.maxBufferSize ?? MAX_WRITE_BUFFER_SIZE));
        this.retryBackoffMs = Math.max(0, config.retryBackoffMs ?? RETRY_BACKOFF_BASE_MS);
        this.maxRetryBackoffMs = Math.max(
            this.retryBackoffMs,
            config.maxRetryBackoffMs ?? RETRY_BACKOFF_MAX_MS
        );
        this.shadowProposalCap = Math.max(1, config.shadowProposalCap ?? SHADOW_PROPOSAL_CAP);
        this.shadowTrimEvery = Math.max(0, config.shadowTrimEvery ?? 50);

        if (config.client) {
            this.client = config.client;
            this.readyPromise = this.ensureCollection()
                .then(() => { this.enabled = true; return true; })
                .catch((err) => { this.warn('init', err); return false; });
            return;
        }

        const url = config.url || safeEnv.QDRANT_URL;
        const apiKey = config.apiKey || safeEnv.QDRANT_API_KEY;
        if (!url) {
            this.readyPromise = Promise.resolve(false);
            return;
        }
        try {
            new URL(url);
            this.client = new QdrantClient({ url, apiKey, checkCompatibility: false });
            this.readyPromise = this.ensureCollection()
                .then(() => { this.enabled = true; return true; })
                .catch((err) => { this.warn('init', err); this.client = null; return false; });
        } catch (err) {
            this.warn('init', err);
            this.readyPromise = Promise.resolve(false);
        }
    }

    /** Resolves true when the store is usable (collection exists). Never rejects. */
    public whenReady(): Promise<boolean> {
        return this.readyPromise;
    }

    private warn(op: string, err: any): void {
        console.warn(`[LearningPersistence] Qdrant ${op} failed — learning state stays in-memory only:`, err?.message || err);
    }

    private async ensureCollection(): Promise<void> {
        const cols: any = await withTimeout(this.client.getCollections(), QDRANT_TIMEOUT_MS, 'getCollections');
        const exists = (cols?.collections || []).some((c: any) => c.name === this.collection);
        if (!exists) {
            await withTimeout(
                this.client.createCollection(this.collection, {
                    vectors: { size: VECTOR_SIZE, distance: 'Cosine' }
                }),
                QDRANT_TIMEOUT_MS,
                'createCollection'
            );
        }

        if (typeof this.client.createPayloadIndex === 'function') {
            const indexes: Array<{ field_name: string; field_schema: 'integer' | 'keyword' }> = [
                { field_name: 'ts', field_schema: 'integer' },
                { field_name: 'kind', field_schema: 'keyword' },
                { field_name: 'workflowId', field_schema: 'keyword' },
                { field_name: 'appId', field_schema: 'keyword' },
                { field_name: 'rule_type', field_schema: 'keyword' },
                { field_name: 'sport', field_schema: 'keyword' },
                { field_name: 'market_type', field_schema: 'keyword' }
            ];
            for (const idx of indexes) {
                try {
                    await withTimeout(
                        this.client.createPayloadIndex(this.collection, idx),
                        QDRANT_TIMEOUT_MS,
                        `createPayloadIndex:${idx.field_name}`
                    );
                } catch {
                    // Idempotent: ignore if index already exists
                }
            }
        }
    }

    private enforceWriteBufferCap(): void {
        const overflow = this.writeBuffer.length - this.maxBufferSize;
        if (overflow <= 0) return;
        const dropped = this.writeBuffer.splice(0, overflow);
        console.warn(
            `[LearningPersistence] write buffer exceeded max size ${this.maxBufferSize} — dropped ${dropped.length} oldest event(s)`
        );
    }

    private scheduleDebouncedFlush(): void {
        if (this.flushTimer) return;
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            if (this.consecutiveFlushFailures > 0) {
                this.scheduleRetry();
                return;
            }
            void this.flush()
                .catch((err) => this.warn('flush', err))
                .finally(() => {
                    if (
                        this.consecutiveFlushFailures === 0 &&
                        this.writeBuffer.length > 0 &&
                        !this.flushTimer
                    ) {
                        this.scheduleDebouncedFlush();
                    }
                });
        }, this.debounceMs);
        if (this.flushTimer && typeof this.flushTimer.unref === 'function') {
            this.flushTimer.unref();
        }
    }

    private scheduleRetry(): void {
        if (this.retryTimer || !this.client) return;
        const exponent = Math.min(Math.max(0, this.consecutiveFlushFailures - 1), 30);
        const delayMs = Math.min(
            this.maxRetryBackoffMs,
            this.retryBackoffMs * (2 ** exponent)
        );
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (this.writeBuffer.length === 0) return;
            this.flush().catch((err) => this.warn('flushRetry', err));
        }, delayMs);
        if (this.retryTimer && typeof this.retryTimer.unref === 'function') {
            this.retryTimer.unref();
        }
    }

    private requeueFailedBatch(batch: Array<{ id: string; payload: Record<string, any> }>): void {
        const currentIds = new Set(this.writeBuffer.map((item) => item.id));
        const unsuperseded = batch.filter((item) => !currentIds.has(item.id));
        this.writeBuffer = [...unsuperseded, ...this.writeBuffer];
        this.enforceWriteBufferCap();
    }

    /**
     * Explicitly commits all pending buffered writes immediately.
     * Essential for process exit, test completion, and serverless response delivery.
     * Failed flushes retain the batch and retry with bounded backoff; never throws.
     */
    public flush(): Promise<void> {
        if (this.flushInFlight) return this.flushInFlight;
        this.flushInFlight = this.performFlush().finally(() => {
            this.flushInFlight = null;
        });
        return this.flushInFlight;
    }

    private async performFlush(): Promise<void> {
        if (this.flushTimer) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
        if (this.retryTimer) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }

        if (!this.enabled) {
            const ok = await this.readyPromise;
            if (!ok) {
                // Keep buffered events for a later flush; never drop them on outage.
                return;
            }
        }

        if (this.writeBuffer.length === 0 || !this.client) return;

        const batch = this.writeBuffer.splice(0, this.writeBuffer.length);
        const points = batch.map(item => ({
            id: ensureUuid(item.id),
            vector: dummyVector(),
            payload: { ...item.payload, pointKey: item.id }
        }));

        try {
            await withTimeout(
                this.client.upsert(this.collection, {
                    wait: false,
                    points
                }),
                QDRANT_TIMEOUT_MS,
                'upsertBatch'
            );
            this.consecutiveFlushFailures = 0;
        } catch (err) {
            this.requeueFailedBatch(batch);
            this.consecutiveFlushFailures += 1;
            this.warn('upsertBatch', err);
            this.scheduleRetry();
        }
    }

    private async upsert(id: string, payload: Record<string, any>): Promise<void> {
        if (!this.client) return;

        if (!this.enabled) {
            const ok = await this.readyPromise;
            if (!ok || !this.client) return;
        }

        // Deduplicate within the write buffer by deterministic ID
        const existingIdx = this.writeBuffer.findIndex(item => item.id === id);
        if (existingIdx >= 0) {
            this.writeBuffer[existingIdx] = { id, payload };
        } else {
            this.writeBuffer.push({ id, payload });
        }
        this.enforceWriteBufferCap();

        if (this.writeBuffer.length >= this.maxBatchSize) {
            if (this.consecutiveFlushFailures > 0) {
                this.scheduleRetry();
            } else {
                await this.flush();
                if (
                    this.consecutiveFlushFailures === 0 &&
                    this.writeBuffer.length > 0 &&
                    !this.flushTimer
                ) {
                    this.scheduleDebouncedFlush();
                }
            }
        } else if (this.consecutiveFlushFailures > 0) {
            this.scheduleRetry();
        } else {
            this.scheduleDebouncedFlush();
        }
    }

    /** Persist a full outcome record (idempotent by record.id). */
    public saveOutcome(record: Record<string, any>): Promise<void> {
        if (!record || !record.id) return Promise.resolve();
        const rawId = String(record.id);
        const pointId = ensureUuid(rawId);
        return this.upsert(pointId, {
            kind: 'outcome',
            key: rawId,
            originalKey: rawId,
            appId: record.appId || 'default',
            workflowId: record.workflowId || '',
            ts: record.timestamp || Date.now(),
            data: record
        });
    }

    /** Persist one analyst-ledger entry, keyed `${appId}:${agentRole}`. */
    public saveLedgerEntry(key: string, entry: Record<string, any>): Promise<void> {
        if (!key) return Promise.resolve();
        const textId = `ledger:${key}`;
        const pointId = toUuidV5(textId);
        return this.upsert(pointId, {
            kind: 'ledger',
            key,
            originalKey: textId,
            ts: entry.lastUpdated || Date.now(),
            data: entry
        });
    }

    /** Persist one specialist accuracy profile, keyed by agent role. */
    public saveProfile(agentRole: string, profile: Record<string, any>): Promise<void> {
        const role = (agentRole || '').trim();
        if (!role) return Promise.resolve();
        const textId = `profile:${role}`;
        const pointId = toUuidV5(textId);
        return this.upsert(pointId, {
            kind: 'profile',
            role,
            key: role,
            originalKey: textId,
            ts: profile.lastUpdated || Date.now(),
            data: profile
        });
    }

    /** Persist one optimizer snapshot per app, keyed `optimizer:<appId>`. */
    public saveOptimizerSnapshot(appId: string, snapshot: Record<string, any>): Promise<void> {
        const id = (appId || 'perfect-swarm').trim() || 'perfect-swarm';
        const textId = `optimizer:${id}`;
        return this.upsert(toUuidV5(textId), {
            kind: 'optimizer',
            appId: id,
            key: id,
            originalKey: textId,
            ts: Date.now(),
            data: snapshot
        });
    }

    /** Persist one policy-genealogy generation. */
    public savePolicyGeneration(generation: number, policy: any, reward: number): Promise<void> {
        const textId = `policy:gen:${generation}`;
        const pointId = toUuidV5(textId);
        return this.upsert(pointId, {
            kind: 'policy',
            generation,
            key: textId,
            originalKey: textId,
            ts: Date.now(),
            data: { generation, policy, reward, timestamp: Date.now() }
        });
    }

    /** Persist the latest model catalog and strike counters as one idempotent point. */
    public async saveCatalogState(state: Record<string, any>): Promise<void> {
        const textId = `catalog:${MODEL_CATALOG_KEY}`;
        await this.upsert(toUuidV5(textId), {
            kind: 'catalog',
            key: MODEL_CATALOG_KEY,
            originalKey: textId,
            ts: Date.now(),
            data: state
        });
        await this.flush();
    }

    /** Load the latest model catalog state. Catalog reads are best-effort and never throw. */
    public async loadCatalogState(): Promise<Record<string, any> | null> {
        try {
            const ok = await this.readyPromise;
            if (!ok || !this.client || typeof this.client.retrieve !== 'function') return null;
            const id = toUuidV5(`catalog:${MODEL_CATALOG_KEY}`);
            const points: any[] = await withTimeout(
                this.client.retrieve(this.collection, {
                    ids: [id],
                    with_payload: true,
                    with_vector: false
                }),
                QDRANT_TIMEOUT_MS,
                'retrieveCatalogState'
            );
            const payload = points?.[0]?.payload;
            if (payload?.kind !== 'catalog' || payload?.key !== MODEL_CATALOG_KEY) return null;
            return payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
                ? payload.data
                : null;
        } catch (err) {
            this.warn('loadCatalogState', err);
            return null;
        }
    }

    /** Persist a structured routing rule (e.g. from post-mortem analysis). */
    public saveRoutingRule(rule: {
        id?: string;
        rule_type?: string;
        sport: string;
        market_type: string;
        lesson: string;
        mandated_tools?: string[];
        confidence?: number;
        sample_size?: number;
        timestamp?: number;
    }): Promise<void> {
        const sport = (rule.sport || '').trim().toLowerCase();
        const marketType = (rule.market_type || '').trim().toLowerCase();
        const lesson = sanitizeStaleRowReferences(String(rule.lesson ?? ''));
        const rawId = rule.id || `routing_rule:${sport}:${marketType}:${crypto.createHash('sha1').update(lesson).digest('hex').slice(0, 8)}`;
        const pointId = ensureUuid(rawId);
        return this.upsert(pointId, {
            kind: 'routing_rule',
            rule_type: rule.rule_type || 'routing_rule',
            sport,
            market_type: marketType,
            key: rawId,
            originalKey: rawId,
            lesson,
            mandated_tools: Array.isArray(rule.mandated_tools) ? rule.mandated_tools : [],
            confidence: rule.confidence ?? 1.0,
            sample_size: rule.sample_size ?? 1,
            ts: rule.timestamp || Date.now(),
            data: { ...rule, lesson }
        });
    }

    /** Query routing rules matching sport and market_type. */
    public async queryRoutingRules(options: {
        sport?: string;
        market_type?: string;
        limit?: number;
    }): Promise<Array<{
        id: string;
        sport: string;
        market_type: string;
        lesson: string;
        mandated_tools: string[];
        rule_type: string;
    }>> {
        const ok = await this.readyPromise;
        if (!ok || !this.client) return [];

        const must: any[] = [{ key: 'rule_type', match: { value: 'routing_rule' } }];
        if (options.sport) {
            must.push({ key: 'sport', match: { value: options.sport.trim().toLowerCase() } });
        }
        if (options.market_type) {
            must.push({ key: 'market_type', match: { value: options.market_type.trim().toLowerCase() } });
        }

        try {
            const res: any = await withTimeout(
                this.client.scroll(this.collection, {
                    filter: { must },
                    limit: options.limit || 10,
                    with_payload: true,
                    with_vector: false
                }),
                QDRANT_TIMEOUT_MS,
                'queryRoutingRules'
            );

            return (res?.points || []).map((pt: any) => {
                const p = pt.payload || {};
                return {
                    id: String(pt.id),
                    sport: p.sport || '',
                    market_type: p.market_type || '',
                    lesson: sanitizeStaleRowReferences(String(p.lesson || p.data?.lesson || '')),
                    mandated_tools: Array.isArray(p.mandated_tools) ? p.mandated_tools : (p.data?.mandated_tools || []),
                    rule_type: p.rule_type || 'routing_rule'
                };
            });
        } catch (err) {
            this.warn('queryRoutingRules', err);
            return [];
        }
    }

    /**
     * Read the saved outcome record for one workflow. Used when the in-memory repository is empty
     * after a redeploy, so feedback still finds the seat proposals it needs for the ledger.
     */
    public async loadOutcomeByWorkflowId(
        workflowId: string,
        appId?: string
    ): Promise<Record<string, any> | null> {
        const wf = (workflowId || '').trim();
        if (!wf) return null;
        const ok = await this.readyPromise;
        if (!ok || !this.client) return null;

        const must: any[] = [
            { key: 'kind', match: { value: 'outcome' } },
            { key: 'workflowId', match: { value: wf } }
        ];
        if (appId) must.push({ key: 'appId', match: { value: appId } });

        try {
            const res: any = await withTimeout(
                this.client.scroll(this.collection, {
                    filter: { must },
                    limit: 20,
                    with_payload: true,
                    with_vector: false
                }),
                QDRANT_TIMEOUT_MS,
                'loadOutcomeByWorkflowId'
            );
            const matches = (res?.points || []).filter((pt: any) => {
                const data = pt?.payload?.data;
                if (!data || data.workflowId !== wf) return false;
                if (!appId) return true;
                return (data.appId || data.originApp) === appId;
            });
            // A workflow can own several outcome records; the newest one holds the current seats.
            const newest = matches.sort((a: any, b: any) => {
                const at = (pt: any) => Number(pt?.payload?.data?.timestamp ?? pt?.payload?.ts ?? 0);
                return at(b) - at(a);
            })[0];
            return newest?.payload?.data ?? null;
        } catch (err) {
            this.warn('loadOutcomeByWorkflowId', err);
            return null;
        }
    }

    /**
     * Persist one shadow policy proposal. The point id is stable per app and
     * workflow, so a re-write replaces the record and never duplicates it.
     */
    public async saveShadowProposal(proposal: ShadowProposalRecord): Promise<void> {
        const appId = String(proposal?.appId || 'perfect-swarm').trim() || 'perfect-swarm';
        const workflowId = String(proposal?.workflowId || '').trim();
        if (!workflowId) return;
        const createdAt = Number(proposal.createdAt) || Date.now();
        const reward = typeof proposal.reward === 'number' ? proposal.reward : undefined;
        const parameters = proposal.parameters && typeof proposal.parameters === 'object'
            ? { ...proposal.parameters }
            : {};
        const textId = `shadow:${appId}:${workflowId}`;
        await this.upsert(toUuidV5(textId), {
            kind: SHADOW_PROPOSAL_KIND,
            appId,
            workflowId,
            key: textId,
            originalKey: textId,
            ts: createdAt,
            ...(reward !== undefined ? { reward } : {}),
            data: { workflowId, appId, createdAt, ...(reward !== undefined ? { reward } : {}), parameters }
        });

        const writes = (this.shadowWriteCounts.get(appId) || 0) + 1;
        this.shadowWriteCounts.set(appId, writes);
        if (this.shadowTrimEvery > 0 && writes % this.shadowTrimEvery === 0) {
            this.trimShadowProposals(appId).catch((err) => this.warn('trimShadowProposals', err));
        }
    }

    private async scrollShadowProposalPoints(appId: string): Promise<Array<{ id: string; createdAt: number }>> {
        await this.flush();
        const ok = await this.readyPromise;
        if (!ok || !this.client) return [];
        const out: Array<{ id: string; createdAt: number }> = [];
        let offset: any = undefined;
        for (;;) {
            const res: any = await withTimeout(
                this.client.scroll(this.collection, {
                    filter: { must: [
                        { key: 'kind', match: { value: SHADOW_PROPOSAL_KIND } },
                        { key: 'appId', match: { value: appId } }
                    ] },
                    limit: 500,
                    offset,
                    with_payload: true,
                    with_vector: false
                }),
                QDRANT_TIMEOUT_MS,
                'scrollShadowProposals'
            );
            for (const pt of res?.points || []) {
                const payload = pt?.payload || {};
                out.push({
                    id: String(pt.id),
                    createdAt: Number(payload.createdAt ?? payload.ts ?? payload.data?.createdAt ?? 0)
                });
            }
            offset = res?.next_page_offset;
            if (offset === undefined || offset === null) break;
        }
        return out;
    }

    /** Keep the newest `keep` shadow proposals for one app; returns how many were deleted. */
    public async trimShadowProposals(appId: string, keep: number = this.shadowProposalCap): Promise<number> {
        const id = String(appId || 'perfect-swarm').trim() || 'perfect-swarm';
        const keepCount = Math.max(1, keep);
        const points = await this.scrollShadowProposalPoints(id);
        if (points.length <= keepCount) return 0;
        const ordered = [...points].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
        const deleteIds = ordered.slice(0, ordered.length - keepCount).map((pt) => pt.id);
        const ok = await this.readyPromise;
        if (!ok || !this.client || deleteIds.length === 0) return 0;
        try {
            await withTimeout(this.client.delete(this.collection, { points: deleteIds }), QDRANT_TIMEOUT_MS, 'deleteShadowProposals');
            return deleteIds.length;
        } catch (err) {
            this.warn('deleteShadowProposals', err);
            return 0;
        }
    }

    /** Newest-first shadow proposals for one app. Never throws. */
    public async listShadowProposals(options: { appId?: string; limit?: number } = {}): Promise<ShadowProposalRecord[]> {
        const appId = String(options.appId || 'perfect-swarm').trim() || 'perfect-swarm';
        const limit = Math.max(1, Math.min(this.shadowProposalCap, Math.floor(options.limit ?? 50)));
        const ok = await this.readyPromise;
        if (!ok || !this.client) return [];
        try {
            await this.flush();
            const points = await this.scrollShadowProposalPoints(appId);
            if (points.length === 0) return [];
            const ordered = [...points].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
            const picks = ordered.slice(0, limit);
            const ids = picks.map((pt) => pt.id);
            const res: any = await withTimeout(
                this.client.retrieve(this.collection, { ids, with_payload: true, with_vector: false }),
                QDRANT_TIMEOUT_MS,
                'retrieveShadowProposals'
            );
            const byId = new Map<string, any>();
            for (const pt of res || []) byId.set(String(pt.id), pt.payload || {});
            return picks.flatMap((pick) => {
                const payload = byId.get(pick.id);
                if (!payload) return [];
                const data = payload.data || {};
                const createdAt = Number(data.createdAt ?? payload.createdAt ?? payload.ts) || pick.createdAt;
                const workflowId = String(data.workflowId ?? payload.workflowId ?? '');
                const parameters = data.parameters && typeof data.parameters === 'object' ? data.parameters : {};
                const reward = typeof data.reward === 'number' ? data.reward : (typeof payload.reward === 'number' ? payload.reward : undefined);
                return [{
                    appId,
                    workflowId,
                    createdAt,
                    ...(reward !== undefined ? { reward } : {}),
                    parameters: { ...parameters }
                }];
            });
        } catch (err) {
            this.warn('listShadowProposals', err);
            return [];
        }
    }

    /**
     * Load persisted learning records.
     * Optional sinceTimestamp filter loads only records updated after that timestamp.
     * Default undefined loads all historical records (full restore for cold starts).
     */
    public async loadAll(sinceTimestamp?: number): Promise<RestoredLearningState> {
        const state: RestoredLearningState = { outcomes: [], ledger: {}, profiles: {}, policies: [], optimizers: {} };
        const ok = await this.readyPromise;
        if (!ok || !this.client) return state;

        const filter = sinceTimestamp !== undefined
            ? { must: [{ key: 'ts', range: { gte: sinceTimestamp } }] }
            : undefined;

        try {
            let offset: any = undefined;
            for (;;) {
                const res: any = await withTimeout(
                    this.client.scroll(this.collection, {
                        filter,
                        limit: 500,
                        offset,
                        with_payload: true,
                        with_vector: false
                    }),
                    QDRANT_TIMEOUT_MS,
                    'scroll'
                );
                for (const pt of res?.points || []) {
                    const p = (pt.payload || {}) as any;
                    if (p.kind === 'outcome' && p.data) state.outcomes.push(p.data);
                    else if (p.kind === 'ledger' && p.key && p.data) state.ledger[p.key] = p.data;
                    else if (p.kind === 'profile' && (p.role || p.key) && p.data) state.profiles[p.role || p.key] = p.data;
                    else if (p.kind === 'policy' && p.data) state.policies.push(p.data);
                    else if (p.kind === 'optimizer' && (p.appId || p.key) && p.data) state.optimizers[p.appId || p.key] = p.data;
                }
                offset = res?.next_page_offset;
                if (offset === undefined || offset === null) break;
            }
            state.policies.sort((a, b) => a.generation - b.generation);
        } catch (err) {
            this.warn('load', err);
        }
        return state;
    }
}
