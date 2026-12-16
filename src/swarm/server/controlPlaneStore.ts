/**
 * Hybrid Conductor stage 3a: typed Supabase storage layer for the learning
 * control-plane tables.
 *
 * Tables (created by DuelOdds migration 20261216221500_swarm_control_plane_tables.sql):
 * - swarm_guardrails
 * - swarm_skill_packs
 * - swarm_learning_promotions
 * - swarm_eval_runs
 *
 * The layer reuses getSupabaseConfig() and the existing service-role PostgREST
 * pattern (SupabaseProfileStore, SupabaseFeedbackOutbox). No new env vars and
 * no new flags are read. It reads process.env only through a typeof guard so
 * the core stays portable. Reads use a bounded per-app LRU cache with a TTL;
 * writes invalidate the affected cache entries. Each list returns at most
 * maxRowsPerApp newest rows for the app (default 200); secondary filters apply
 * to that bounded set.
 */
import { z } from 'zod';
import { getSupabaseConfig } from '../morning/supabase.ts';

export const CONTROL_PLANE_TABLES = {
    guardrails: 'swarm_guardrails',
    skillPacks: 'swarm_skill_packs',
    promotions: 'swarm_learning_promotions',
    evalRuns: 'swarm_eval_runs'
} as const;

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_CACHED_APPS = 16;
const DEFAULT_MAX_ROWS_PER_APP = 200;

export class ControlPlaneStoreError extends Error {
    readonly code: string;
    readonly status?: number;

    constructor(code: string, message: string, options: { status?: number } = {}) {
        super(message);
        this.name = 'ControlPlaneStoreError';
        this.code = code;
        this.status = options.status;
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidSchema = z.string().trim().regex(UUID_RE, 'must be a UUID');

const guardrailStatusSchema = z.enum(['candidate', 'live', 'retired']);
const skillPackStatusSchema = z.enum(['candidate', 'live', 'retired']);
const promotionKindSchema = z.enum(['policy', 'guardrail', 'skill', 'playbook']);
const promotionStatusSchema = z.enum(['shadow', 'promoted', 'rejected', 'rolled_back']);

const guardrailRowSchema = z.object({
    id: z.string(),
    app_id: z.string(),
    domain: z.string(),
    rule: z.string(),
    trigger_condition: z.string(),
    verification_check: z.string(),
    severity: z.string(),
    confidence: z.coerce.number(),
    occurrences: z.coerce.number().int(),
    source_feedback_ids: z.array(z.string()),
    status: guardrailStatusSchema,
    created_at: z.string(),
    updated_at: z.string()
});

const skillPackRowSchema = z.object({
    skill_id: z.string(),
    version: z.string(),
    app_scope: z.array(z.string()),
    domains: z.array(z.string()),
    triggers: z.array(z.unknown()),
    allowed_tools: z.array(z.string()),
    delegation_roles: z.array(z.string()),
    verification_rules: z.array(z.unknown()),
    playbook_markdown: z.string(),
    checksum: z.string(),
    status: skillPackStatusSchema,
    created_at: z.string(),
    updated_at: z.string()
});

const promotionRowSchema = z.object({
    candidate_id: z.string(),
    app_id: z.string(),
    kind: promotionKindSchema,
    candidate_payload: z.record(z.string(), z.unknown()),
    eval_run_id: z.string().nullable(),
    eval_pass_rate: z.coerce.number().nullable(),
    baseline_pass_rate: z.coerce.number().nullable(),
    status: promotionStatusSchema,
    previous_live_snapshot: z.record(z.string(), z.unknown()).nullable(),
    actor: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string()
});

const evalRunRowSchema = z.object({
    id: z.string(),
    app_id: z.string(),
    suite_version: z.string(),
    candidate_id: z.string().nullable(),
    total: z.coerce.number().int(),
    passed: z.coerce.number().int(),
    pass_rate: z.coerce.number(),
    metrics: z.record(z.string(), z.unknown()),
    results: z.array(z.unknown()),
    created_at: z.string()
});

export type GuardrailStatus = z.infer<typeof guardrailStatusSchema>;
export type SkillPackStatus = z.infer<typeof skillPackStatusSchema>;
export type PromotionKind = z.infer<typeof promotionKindSchema>;
export type PromotionStatus = z.infer<typeof promotionStatusSchema>;

export type SwarmGuardrailRow = z.infer<typeof guardrailRowSchema>;
export type SwarmSkillPackRow = z.infer<typeof skillPackRowSchema>;
export type SwarmLearningPromotionRow = z.infer<typeof promotionRowSchema>;
export type SwarmEvalRunRow = z.infer<typeof evalRunRowSchema>;

const guardrailUpsertSchema = z.object({
    id: uuidSchema.optional(),
    app_id: z.string().trim().min(1),
    domain: z.string().trim().min(1),
    rule: z.string().min(1),
    trigger_condition: z.string().min(1),
    verification_check: z.string().min(1),
    severity: z.string().min(1).optional(),
    confidence: z.number().optional(),
    occurrences: z.number().int().min(0).optional(),
    source_feedback_ids: z.array(z.string()).optional(),
    status: guardrailStatusSchema.optional()
}).strict();

const guardrailPatchSchema = z.object({
    domain: z.string().trim().min(1).optional(),
    rule: z.string().min(1).optional(),
    trigger_condition: z.string().min(1).optional(),
    verification_check: z.string().min(1).optional(),
    severity: z.string().min(1).optional(),
    confidence: z.number().optional(),
    occurrences: z.number().int().min(0).optional(),
    source_feedback_ids: z.array(z.string()).optional(),
    status: guardrailStatusSchema.optional()
}).strict().refine((patch) => Object.keys(patch).length > 0, {
    message: 'patch must include at least one field'
});

const skillPackUpsertSchema = z.object({
    skill_id: z.string().trim().min(1),
    version: z.string().trim().min(1),
    app_scope: z.array(z.string().trim().min(1)).optional(),
    domains: z.array(z.string().trim().min(1)).optional(),
    triggers: z.array(z.unknown()).optional(),
    allowed_tools: z.array(z.string().trim().min(1)).optional(),
    delegation_roles: z.array(z.string().trim().min(1)).optional(),
    verification_rules: z.array(z.unknown()).optional(),
    playbook_markdown: z.string().min(1),
    checksum: z.string().trim().min(1),
    status: skillPackStatusSchema.optional()
}).strict();

const promotionUpsertSchema = z.object({
    candidate_id: z.string().trim().min(1),
    app_id: z.string().trim().min(1),
    kind: promotionKindSchema,
    candidate_payload: z.record(z.string(), z.unknown()).optional(),
    eval_run_id: uuidSchema.nullable().optional(),
    eval_pass_rate: z.number().nullable().optional(),
    baseline_pass_rate: z.number().nullable().optional(),
    status: promotionStatusSchema.optional(),
    previous_live_snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    actor: z.string().nullable().optional()
}).strict();

const promotionPatchSchema = z.object({
    kind: promotionKindSchema.optional(),
    candidate_payload: z.record(z.string(), z.unknown()).optional(),
    eval_run_id: uuidSchema.nullable().optional(),
    eval_pass_rate: z.number().nullable().optional(),
    baseline_pass_rate: z.number().nullable().optional(),
    status: promotionStatusSchema.optional(),
    previous_live_snapshot: z.record(z.string(), z.unknown()).nullable().optional(),
    actor: z.string().nullable().optional()
}).strict().refine((patch) => Object.keys(patch).length > 0, {
    message: 'patch must include at least one field'
});

const evalRunInputSchema = z.object({
    id: uuidSchema.optional(),
    app_id: z.string().trim().min(1),
    suite_version: z.string().trim().min(1),
    candidate_id: z.string().trim().min(1).nullable().optional(),
    total: z.number().int().min(0),
    passed: z.number().int().min(0),
    pass_rate: z.number(),
    metrics: z.record(z.string(), z.unknown()).optional(),
    results: z.array(z.unknown()).optional()
}).strict().refine((run) => run.passed <= run.total, {
    message: 'passed must be <= total',
    path: ['passed']
});

export type GuardrailUpsertInput = z.infer<typeof guardrailUpsertSchema>;
export type GuardrailPatch = z.infer<typeof guardrailPatchSchema>;
export type SkillPackUpsertInput = z.infer<typeof skillPackUpsertSchema>;
export type PromotionUpsertInput = z.infer<typeof promotionUpsertSchema>;
export type PromotionPatch = z.infer<typeof promotionPatchSchema>;
export type EvalRunInput = z.infer<typeof evalRunInputSchema>;

export interface ControlPlaneStoreOptions {
    url?: string;
    serviceKey?: string;
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    cacheTtlMs?: number;
    maxCachedApps?: number;
    maxRowsPerApp?: number;
    /** Test seam for cache TTL checks. */
    now?: () => number;
}

type CacheKey = 'guardrails' | 'skillPacks' | 'promotions' | 'evalRuns';

interface CacheSlot {
    rows: unknown[];
    expiresAt: number;
}

type AppCacheEntry = Partial<Record<CacheKey, CacheSlot>>;

function processEnv(): Record<string, string | undefined> {
    return typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {};
}

function positiveInt(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
    return Math.floor(value);
}

function createTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
    if (typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') return undefined;
    try {
        return AbortSignal.timeout(timeoutMs);
    } catch {
        return undefined;
    }
}

function cloneValue<T>(value: T): T {
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall through to JSON cloning.
        }
    }
    return JSON.parse(JSON.stringify(value)) as T;
}

function cloneRows<T>(rows: T[]): T[] {
    return rows.map((row) => cloneValue(row));
}

function requireNonEmpty(value: string, label: string): string {
    if (typeof value !== 'string' || !value.trim()) {
        throw new ControlPlaneStoreError('control_plane_store_validation', `${label} is required`);
    }
    return value.trim();
}

function issuePath(path: ReadonlyArray<PropertyKey> | undefined): string {
    if (!path || path.length === 0) return 'input';
    return path.map((part) => String(part)).join('.');
}

function parseInput<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new ControlPlaneStoreError(
            'control_plane_store_validation',
            `${label}: ${issuePath(issue?.path)}: ${issue?.message || 'invalid input'}`
        );
    }
    return parsed.data;
}

function parseRowList<T>(schema: z.ZodType<T>, raw: unknown, table: string): T[] {
    if (!Array.isArray(raw)) {
        throw new ControlPlaneStoreError('control_plane_store_bad_payload', `${table}: expected an array of rows`);
    }
    const rows: T[] = [];
    for (const item of raw) {
        const parsed = schema.safeParse(item);
        if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new ControlPlaneStoreError(
                'control_plane_store_bad_payload',
                `${table}: ${issuePath(issue?.path)}: ${issue?.message || 'invalid row'}`
            );
        }
        rows.push(parsed.data);
    }
    return rows;
}

/** Typed service-role store for the four learning control-plane tables. */
export class ControlPlaneStore {
    readonly kind = 'supabase' as const;

    private readonly explicitUrl?: string;
    private readonly explicitServiceKey?: string;
    private readonly env?: Record<string, string | undefined>;
    private readonly fetchFn: typeof fetch | null;
    private readonly timeoutMs: number;
    private readonly cacheTtlMs: number;
    private readonly maxCachedApps: number;
    private readonly maxRowsPerApp: number;
    private readonly now: () => number;
    private cache = new Map<string, AppCacheEntry>();

    constructor(options: ControlPlaneStoreOptions = {}) {
        this.explicitUrl = options.url;
        this.explicitServiceKey = options.serviceKey;
        this.env = options.env;
        this.fetchFn = options.fetchFn || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
        this.timeoutMs = positiveInt(options.timeoutMs, DEFAULT_TIMEOUT_MS);
        this.cacheTtlMs =
            typeof options.cacheTtlMs === 'number' && Number.isFinite(options.cacheTtlMs) && options.cacheTtlMs >= 0
                ? Math.floor(options.cacheTtlMs)
                : DEFAULT_CACHE_TTL_MS;
        this.maxCachedApps = positiveInt(options.maxCachedApps, DEFAULT_MAX_CACHED_APPS);
        this.maxRowsPerApp = positiveInt(options.maxRowsPerApp, DEFAULT_MAX_ROWS_PER_APP);
        this.now = options.now || (() => Date.now());
    }

    isConfigured(): boolean {
        return this.config() !== null;
    }

    clearCache(): void {
        this.cache.clear();
    }

    // --- Guardrails ---------------------------------------------------------

    async listGuardrails(
        appId: string,
        options: { domain?: string; status?: GuardrailStatus; fresh?: boolean } = {}
    ): Promise<SwarmGuardrailRow[]> {
        const id = requireNonEmpty(appId, 'appId');
        const path = `${CONTROL_PLANE_TABLES.guardrails}?select=*&app_id=eq.${encodeURIComponent(id)}&order=created_at.desc&limit=${this.maxRowsPerApp}`;
        const rows = await this.cachedList(id, 'guardrails', options.fresh, guardrailRowSchema, CONTROL_PLANE_TABLES.guardrails, path);
        return rows.filter(
            (row) =>
                (options.domain === undefined || row.domain === options.domain) &&
                (options.status === undefined || row.status === options.status)
        );
    }

    async upsertGuardrail(input: GuardrailUpsertInput): Promise<SwarmGuardrailRow> {
        const parsed = parseInput(guardrailUpsertSchema, input, 'guardrail');
        const { id, ...fields } = parsed;
        const table = CONTROL_PLANE_TABLES.guardrails;
        let raw: unknown;
        if (id) {
            // Scope the update by app_id so an id owned by another app cannot move.
            raw = await this.request(`${table}?id=eq.${encodeURIComponent(id)}&app_id=eq.${encodeURIComponent(parsed.app_id)}`, {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { ...fields, updated_at: this.nowIso() }
            });
            const patched = parseRowList(guardrailRowSchema, raw, table)[0];
            if (patched) {
                this.invalidateApp(parsed.app_id);
                return cloneValue(patched);
            }
            // No row for this app yet: insert with the id. A primary-key conflict
            // means another app owns the id, and the insert fails instead of moving it.
            raw = await this.request(table, {
                method: 'POST',
                prefer: 'return=representation',
                body: { id, ...fields, updated_at: this.nowIso() }
            });
        } else {
            raw = await this.request(table, {
                method: 'POST',
                prefer: 'return=representation',
                body: { ...fields, updated_at: this.nowIso() }
            });
        }
        const row = this.singleRow(parseRowList(guardrailRowSchema, raw, table), table);
        this.invalidateApp(parsed.app_id);
        return cloneValue(row);
    }

    async updateGuardrail(appId: string, id: string, patch: GuardrailPatch): Promise<SwarmGuardrailRow> {
        const appKey = requireNonEmpty(appId, 'appId');
        const guardrailId = requireNonEmpty(id, 'guardrailId');
        const parsed = parseInput(guardrailPatchSchema, patch, 'guardrail patch');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.guardrails}?id=eq.${encodeURIComponent(guardrailId)}&app_id=eq.${encodeURIComponent(appKey)}`,
            {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { ...parsed, updated_at: this.nowIso() }
            }
        );
        const rows = parseRowList(guardrailRowSchema, raw, CONTROL_PLANE_TABLES.guardrails);
        const row = rows[0];
        if (!row) {
            throw new ControlPlaneStoreError(
                'control_plane_store_not_found',
                `${CONTROL_PLANE_TABLES.guardrails}: guardrail ${guardrailId} not found for app ${appKey}`
            );
        }
        this.invalidateApp(appKey);
        return cloneValue(row);
    }

    // --- Skill packs --------------------------------------------------------

    async listSkillPacks(
        options: { appId?: string; status?: SkillPackStatus; fresh?: boolean } = {}
    ): Promise<SwarmSkillPackRow[]> {
        const appId = options.appId === undefined ? undefined : requireNonEmpty(options.appId, 'appId');
        const cacheKey = appId ?? '*';
        const filters = ['select=*'];
        if (appId !== undefined) {
            // Filter by app scope on the server so the row cap applies to this app.
            filters.push(`app_scope=cs.${encodeURIComponent(JSON.stringify([appId]))}`);
        }
        filters.push('order=skill_id.asc,version.asc', `limit=${this.maxRowsPerApp}`);
        const path = `${CONTROL_PLANE_TABLES.skillPacks}?${filters.join('&')}`;
        const rows = await this.cachedList(cacheKey, 'skillPacks', options.fresh, skillPackRowSchema, CONTROL_PLANE_TABLES.skillPacks, path);
        return rows.filter((row) => options.status === undefined || row.status === options.status);
    }

    async getSkillPack(skillId: string, version: string): Promise<SwarmSkillPackRow | null> {
        const id = requireNonEmpty(skillId, 'skillId');
        const ver = requireNonEmpty(version, 'version');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.skillPacks}?select=*&skill_id=eq.${encodeURIComponent(id)}&version=eq.${encodeURIComponent(ver)}&limit=1`,
            { method: 'GET' }
        );
        const rows = parseRowList(skillPackRowSchema, raw, CONTROL_PLANE_TABLES.skillPacks);
        const row = rows[0];
        return row ? cloneValue(row) : null;
    }

    async upsertSkillPack(input: SkillPackUpsertInput): Promise<SwarmSkillPackRow> {
        const parsed = parseInput(skillPackUpsertSchema, input, 'skill pack');
        const raw = await this.request(`${CONTROL_PLANE_TABLES.skillPacks}?on_conflict=skill_id,version`, {
            method: 'POST',
            prefer: 'resolution=merge-duplicates,return=representation',
            body: { ...parsed, updated_at: this.nowIso() }
        });
        const row = this.singleRow(parseRowList(skillPackRowSchema, raw, CONTROL_PLANE_TABLES.skillPacks), CONTROL_PLANE_TABLES.skillPacks);
        this.invalidateSkillPacks();
        return cloneValue(row);
    }

    async updateSkillPackStatus(skillId: string, version: string, status: SkillPackStatus): Promise<SwarmSkillPackRow> {
        const id = requireNonEmpty(skillId, 'skillId');
        const ver = requireNonEmpty(version, 'version');
        const nextStatus = parseInput(skillPackStatusSchema, status, 'skill pack status');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.skillPacks}?skill_id=eq.${encodeURIComponent(id)}&version=eq.${encodeURIComponent(ver)}`,
            {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { status: nextStatus, updated_at: this.nowIso() }
            }
        );
        const row = parseRowList(skillPackRowSchema, raw, CONTROL_PLANE_TABLES.skillPacks)[0];
        if (!row) {
            throw new ControlPlaneStoreError(
                'control_plane_store_not_found',
                `${CONTROL_PLANE_TABLES.skillPacks}: skill pack ${id}@${ver} not found`
            );
        }
        this.invalidateSkillPacks();
        return cloneValue(row);
    }

    // --- Learning promotions ------------------------------------------------

    async listPromotions(
        appId: string,
        options: { status?: PromotionStatus; kind?: PromotionKind; fresh?: boolean } = {}
    ): Promise<SwarmLearningPromotionRow[]> {
        const id = requireNonEmpty(appId, 'appId');
        const path = `${CONTROL_PLANE_TABLES.promotions}?select=*&app_id=eq.${encodeURIComponent(id)}&order=created_at.desc&limit=${this.maxRowsPerApp}`;
        const rows = await this.cachedList(id, 'promotions', options.fresh, promotionRowSchema, CONTROL_PLANE_TABLES.promotions, path);
        return rows.filter(
            (row) =>
                (options.status === undefined || row.status === options.status) &&
                (options.kind === undefined || row.kind === options.kind)
        );
    }

    async getPromotion(candidateId: string): Promise<SwarmLearningPromotionRow | null> {
        const id = requireNonEmpty(candidateId, 'candidateId');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.promotions}?select=*&candidate_id=eq.${encodeURIComponent(id)}&limit=1`,
            { method: 'GET' }
        );
        const rows = parseRowList(promotionRowSchema, raw, CONTROL_PLANE_TABLES.promotions);
        const row = rows[0];
        return row ? cloneValue(row) : null;
    }

    async upsertPromotion(input: PromotionUpsertInput): Promise<SwarmLearningPromotionRow> {
        const parsed = parseInput(promotionUpsertSchema, input, 'learning promotion');
        const { candidate_id, ...fields } = parsed;
        const table = CONTROL_PLANE_TABLES.promotions;
        // Scope the update by app_id so a candidate owned by another app cannot move.
        let raw = await this.request(
            `${table}?candidate_id=eq.${encodeURIComponent(candidate_id)}&app_id=eq.${encodeURIComponent(parsed.app_id)}`,
            {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { ...fields, updated_at: this.nowIso() }
            }
        );
        let row = parseRowList(promotionRowSchema, raw, table)[0];
        if (!row) {
            // New candidate: insert. A primary-key conflict means another app owns it.
            raw = await this.request(table, {
                method: 'POST',
                prefer: 'return=representation',
                body: { candidate_id, ...fields, updated_at: this.nowIso() }
            });
            row = this.singleRow(parseRowList(promotionRowSchema, raw, table), table);
        }
        this.invalidateApp(parsed.app_id);
        return cloneValue(row);
    }

    async updatePromotion(appId: string, candidateId: string, patch: PromotionPatch): Promise<SwarmLearningPromotionRow> {
        const appKey = requireNonEmpty(appId, 'appId');
        const candidate = requireNonEmpty(candidateId, 'candidateId');
        const parsed = parseInput(promotionPatchSchema, patch, 'learning promotion patch');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.promotions}?candidate_id=eq.${encodeURIComponent(candidate)}&app_id=eq.${encodeURIComponent(appKey)}`,
            {
                method: 'PATCH',
                prefer: 'return=representation',
                body: { ...parsed, updated_at: this.nowIso() }
            }
        );
        const row = parseRowList(promotionRowSchema, raw, CONTROL_PLANE_TABLES.promotions)[0];
        if (!row) {
            throw new ControlPlaneStoreError(
                'control_plane_store_not_found',
                `${CONTROL_PLANE_TABLES.promotions}: candidate ${candidate} not found for app ${appKey}`
            );
        }
        this.invalidateApp(appKey);
        return cloneValue(row);
    }

    // --- Eval runs ----------------------------------------------------------

    async listEvalRuns(
        appId: string,
        options: { candidateId?: string; limit?: number; fresh?: boolean } = {}
    ): Promise<SwarmEvalRunRow[]> {
        const id = requireNonEmpty(appId, 'appId');
        if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
            throw new ControlPlaneStoreError('control_plane_store_validation', 'limit must be a positive integer');
        }
        const path = `${CONTROL_PLANE_TABLES.evalRuns}?select=*&app_id=eq.${encodeURIComponent(id)}&order=created_at.desc&limit=${this.maxRowsPerApp}`;
        const rows = await this.cachedList(id, 'evalRuns', options.fresh, evalRunRowSchema, CONTROL_PLANE_TABLES.evalRuns, path);
        const filtered =
            options.candidateId === undefined
                ? rows
                : rows.filter((row) => row.candidate_id === options.candidateId);
        return options.limit === undefined ? filtered : filtered.slice(0, options.limit);
    }

    async getEvalRun(id: string): Promise<SwarmEvalRunRow | null> {
        const runId = requireNonEmpty(id, 'evalRunId');
        const raw = await this.request(
            `${CONTROL_PLANE_TABLES.evalRuns}?select=*&id=eq.${encodeURIComponent(runId)}&limit=1`,
            { method: 'GET' }
        );
        const rows = parseRowList(evalRunRowSchema, raw, CONTROL_PLANE_TABLES.evalRuns);
        const row = rows[0];
        return row ? cloneValue(row) : null;
    }

    async recordEvalRun(input: EvalRunInput): Promise<SwarmEvalRunRow> {
        const parsed = parseInput(evalRunInputSchema, input, 'eval run');
        const raw = await this.request(CONTROL_PLANE_TABLES.evalRuns, {
            method: 'POST',
            prefer: 'return=representation',
            body: parsed
        });
        const row = this.singleRow(parseRowList(evalRunRowSchema, raw, CONTROL_PLANE_TABLES.evalRuns), CONTROL_PLANE_TABLES.evalRuns);
        this.invalidateApp(parsed.app_id);
        return cloneValue(row);
    }

    // --- Internals ----------------------------------------------------------

    private config(): { supabaseUrl: string; supabaseServiceKey: string } | null {
        const env = this.env ?? processEnv();
        const fromEnv = getSupabaseConfig(env);
        const supabaseUrl = (this.explicitUrl ?? fromEnv?.supabaseUrl ?? '').trim().replace(/\/+$/, '');
        const supabaseServiceKey = (this.explicitServiceKey ?? fromEnv?.supabaseServiceKey ?? '').trim();
        if (!supabaseUrl || !supabaseServiceKey) return null;
        return { supabaseUrl, supabaseServiceKey };
    }

    private nowIso(): string {
        return new Date(this.now()).toISOString();
    }

    private singleRow<T>(rows: T[], table: string): T {
        const row = rows[0];
        if (!row) {
            throw new ControlPlaneStoreError('control_plane_store_bad_payload', `${table}: expected one row`);
        }
        return row;
    }

    private async request(
        path: string,
        init: { method: 'GET' | 'POST' | 'PATCH'; body?: unknown; prefer?: string }
    ): Promise<unknown> {
        const cfg = this.config();
        if (!cfg) {
            throw new ControlPlaneStoreError('control_plane_store_unavailable', 'Supabase control-plane store is not configured.');
        }
        if (!this.fetchFn) {
            throw new ControlPlaneStoreError('control_plane_store_unavailable', 'fetch is not available in this runtime.');
        }
        const headers: Record<string, string> = {
            apikey: cfg.supabaseServiceKey,
            Authorization: `Bearer ${cfg.supabaseServiceKey}`,
            'Content-Type': 'application/json',
            ...(init.prefer ? { Prefer: init.prefer } : {})
        };
        const signal = createTimeoutSignal(this.timeoutMs);
        let res: Response;
        try {
            res = await this.fetchFn(`${cfg.supabaseUrl}/rest/v1/${path}`, {
                method: init.method,
                headers,
                ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
                ...(signal ? { signal } : {})
            });
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            throw new ControlPlaneStoreError('control_plane_store_unreachable', `Supabase control-plane request failed: ${message}`);
        }
        if (!res.ok) {
            let detail = '';
            try {
                if (typeof res.text === 'function') detail = (await res.text()).slice(0, 200);
            } catch {
                detail = '';
            }
            throw new ControlPlaneStoreError(
                'control_plane_store_http_error',
                `Supabase control-plane request failed [${res.status}]${detail ? `: ${detail}` : ''}`,
                { status: res.status }
            );
        }
        if (res.status === 204) return null;
        let text = '';
        try {
            text = await res.text();
        } catch {
            return null;
        }
        if (!text) return null;
        try {
            return JSON.parse(text);
        } catch {
            throw new ControlPlaneStoreError('control_plane_store_bad_payload', 'Supabase control-plane response is not valid JSON');
        }
    }

    private async cachedList<T>(
        appKey: string,
        key: CacheKey,
        fresh: boolean | undefined,
        schema: z.ZodType<T>,
        table: string,
        path: string
    ): Promise<T[]> {
        const cached = this.readCache<T>(appKey, key, fresh);
        if (cached) return cached;
        const raw = await this.request(path, { method: 'GET' });
        const rows = parseRowList(schema, raw, table).slice(0, this.maxRowsPerApp);
        this.writeCache(appKey, key, rows);
        return cloneRows(rows);
    }

    private readCache<T>(appKey: string, key: CacheKey, fresh: boolean | undefined): T[] | null {
        if (fresh || this.cacheTtlMs <= 0) return null;
        const entry = this.cache.get(appKey);
        if (!entry) return null;
        const slot = entry[key];
        if (!slot) return null;
        if (this.now() >= slot.expiresAt) {
            delete entry[key];
            if (Object.keys(entry).length === 0) this.cache.delete(appKey);
            return null;
        }
        // Refresh LRU order.
        this.cache.delete(appKey);
        this.cache.set(appKey, entry);
        return cloneRows(slot.rows as T[]);
    }

    private writeCache(appKey: string, key: CacheKey, rows: unknown[]): void {
        if (this.cacheTtlMs <= 0) return;
        const entry = this.touchEntry(appKey);
        entry[key] = {
            rows: cloneRows(rows.slice(0, this.maxRowsPerApp)),
            expiresAt: this.now() + this.cacheTtlMs
        };
    }

    private touchEntry(appKey: string): AppCacheEntry {
        const existing = this.cache.get(appKey);
        if (existing) {
            this.cache.delete(appKey);
            this.cache.set(appKey, existing);
            return existing;
        }
        const entry: AppCacheEntry = {};
        this.cache.set(appKey, entry);
        while (this.cache.size > this.maxCachedApps) {
            const oldest = this.cache.keys().next();
            if (oldest.done) break;
            this.cache.delete(oldest.value);
        }
        return entry;
    }

    private invalidateApp(appId: string): void {
        this.cache.delete(appId);
    }

    private invalidateSkillPacks(): void {
        for (const key of Array.from(this.cache.keys())) {
            const entry = this.cache.get(key);
            if (!entry) continue;
            delete entry.skillPacks;
            if (Object.keys(entry).length === 0) this.cache.delete(key);
        }
    }
}

/** Create a control-plane store. No work happens until a method is called. */
export function createControlPlaneStore(options: ControlPlaneStoreOptions = {}): ControlPlaneStore {
    return new ControlPlaneStore(options);
}
