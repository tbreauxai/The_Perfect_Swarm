/**
 * P1: per-app profile store.
 *
 * The store sits behind `AppProfileBackend`. Two durable backends exist:
 * - `AppProfileStore` writes one JSON file atomically (temp file, fsync, rename).
 * - `SupabaseProfileStore` keeps the same records in the `swarm_app_profiles`
 *   table through the Supabase REST API. The migration is checked in but must
 *   be approved and applied before this backend can report ready.
 *
 * With no durable path the store keeps the built-in profiles and refuses
 * writes. A failed write never removes an existing record.
 */
import { z } from 'zod';
import {
    type AppProfile,
    createSafeDefaultProfile,
    getBuiltinAppProfile,
    registerAppProfileSource
} from '../appProfiles.ts';

const RECORD_VERSION = 1;
const FILE_NAME = 'swarm-app-profiles.json';
const SECRET_KEY = /(key|token|secret|password|authorization)/i;
const SUPABASE_TABLE = 'swarm_app_profiles';

interface NodeFsModule {
    closeSync(fd: number): void;
    existsSync(path: string): boolean;
    fsyncSync(fd: number): void;
    mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
    openSync(path: string, flags: string, mode?: number): number;
    readFileSync(path: string, encoding: string): string;
    renameSync(oldPath: string, newPath: string): void;
    writeSync(fd: number, data: string): number;
}

interface NodePathModule {
    dirname(path: string): string;
    join(...parts: string[]): string;
}

interface NodeCryptoModule {
    randomUUID(): string;
}

function loadNodeBuiltin<T>(name: string): T | null {
    const proc = typeof process !== 'undefined' ? (process as any) : undefined;
    if (!proc || typeof proc.getBuiltinModule !== 'function') return null;
    try {
        return proc.getBuiltinModule(name) as T;
    } catch {
        return null;
    }
}

function getNodeFs(): NodeFsModule | null {
    return loadNodeBuiltin<NodeFsModule>('no' + 'de:fs');
}

function getNodePath(): NodePathModule | null {
    return loadNodeBuiltin<NodePathModule>('no' + 'de:path');
}

function getNodeCrypto(): NodeCryptoModule | null {
    return loadNodeBuiltin<NodeCryptoModule>('no' + 'de:crypto');
}

/** Fields an app owner may change. Everything else needs an admin. */
export const PRIVILEGED_PROFILE_FIELDS = ['memory', 'tools', 'capabilities', 'learning', 'limits'] as const;

export class ProfileStoreUnavailableError extends Error {
    readonly code = 'profile_store_unavailable';
    constructor(message = 'No persistent profile path is configured.') {
        super(message);
        this.name = 'ProfileStoreUnavailableError';
    }
}

const CapabilitySchema = z.object({
    analyze: z.boolean(),
    stream: z.boolean(),
    morning: z.boolean(),
    debugTrace: z.boolean(),
    ingest: z.boolean(),
    deleteLesson: z.boolean(),
    sharedWrite: z.boolean(),
    dueloddsContext: z.boolean()
}).partial().strict();

const ProfilePatchSchema = z.object({
    displayName: z.string().min(1).max(80).optional(),
    domain: z.string().min(1).max(80).optional(),
    agents: z.array(z.record(z.string(), z.any())).max(20).optional(),
    critic: z.record(z.string(), z.any()).optional(),
    memory: z.object({
        includeShared: z.boolean().optional(),
        publicLessons: z.boolean().optional(),
        collectionMode: z.enum(['shared', 'dedicated']).optional()
    }).strict().optional(),
    tools: z.object({
        allow: z.array(z.string().min(1)).max(200).optional(),
        deny: z.array(z.string().min(1)).max(200).optional(),
        duelodds: z.boolean().optional()
    }).strict().optional(),
    capabilities: CapabilitySchema.optional(),
    cache: z.object({
        semantic: z.boolean().optional(),
        tiered: z.boolean().optional()
    }).strict().optional(),
    learning: z.object({
        calibrate: z.boolean().optional(),
        applyPolicy: z.boolean().optional()
    }).strict().optional(),
    limits: z.object({
        maxConcurrentRuns: z.number().int().min(1).max(32).optional()
    }).strict().optional()
}).strict();

export type ProfilePatch = z.infer<typeof ProfilePatchSchema>;

export type ProfilePatchResult =
    | { ok: true; patch: ProfilePatch }
    | { ok: false; issues: string[] };

export interface ProfileReadiness {
    ok: boolean;
    reason?: string;
}

/** The storage contract shared by the file, Supabase and in-memory stores. */
export interface AppProfileBackend {
    readonly kind: 'file' | 'supabase' | 'memory';
    isPersistent(): boolean;
    /** Synchronous cache read. A durable backend fills the cache before ready. */
    get(appId: string | undefined | null): AppProfile | undefined;
    list(): AppProfile[];
    update(appId: string, patch: ProfilePatch, actor?: string): AppProfile | Promise<AppProfile>;
    /** Load durable records. Safe to call more than once. */
    initialize?(): Promise<void>;
    readiness(): Promise<ProfileReadiness>;
}

function findSecretKey(value: unknown, path: string = ''): string | undefined {
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const hit = findSecretKey(value[i], `${path}[${i}]`);
            if (hit) return hit;
        }
        return undefined;
    }
    if (!value || typeof value !== 'object') return undefined;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        const next = path ? `${path}.${key}` : key;
        if (SECRET_KEY.test(key)) return next;
        const hit = findSecretKey(child, next);
        if (hit) return hit;
    }
    return undefined;
}

/** Validate a profile body. Unknown keys, secrets and wrong types fail closed. */
export function parseProfilePatch(input: unknown): ProfilePatchResult {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return { ok: false, issues: ['body: must be a JSON object'] };
    }
    const secret = findSecretKey(input);
    if (secret) return { ok: false, issues: [`${secret}: secret-shaped fields are not allowed`] };
    const parsed = ProfilePatchSchema.safeParse(input);
    if (!parsed.success) {
        return {
            ok: false,
            issues: parsed.error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        };
    }
    if (Object.keys(parsed.data).length === 0) {
        return { ok: false, issues: ['body: no profile fields to update'] };
    }
    return { ok: true, patch: parsed.data };
}

function mergeProfile(current: AppProfile, patch: ProfilePatch): AppProfile {
    return {
        ...current,
        appId: current.appId,
        displayName: patch.displayName ?? current.displayName,
        domain: patch.domain ?? current.domain,
        agents: patch.agents ?? current.agents,
        critic: patch.critic ?? current.critic,
        memory: { ...current.memory, ...(patch.memory || {}) },
        tools: { ...current.tools, ...(patch.tools || {}) },
        capabilities: { ...current.capabilities, ...(patch.capabilities || {}) },
        cache: { ...current.cache, ...(patch.cache || {}) },
        learning: { ...current.learning, ...(patch.learning || {}) },
        limits: { ...current.limits, ...(patch.limits || {}) },
        updatedAt: new Date().toISOString()
    };
}

function isProfileRecord(value: unknown): value is AppProfile {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<AppProfile>;
    return candidate.version === 1 && typeof candidate.appId === 'string' && Boolean(candidate.tools) && Boolean(candidate.capabilities);
}

const KNOWN_APP_IDS = ['duelodds', 'ainvestor', 'perfect-swarm'] as const;

function listedAppIds(records: Map<string, AppProfile>): string[] {
    return Array.from(new Set([...records.keys(), ...KNOWN_APP_IDS])).sort();
}

export interface AppProfileStoreOptions {
    /** Explicit file path. An empty string means "no persistent path". */
    filePath?: string;
    env?: Record<string, string | undefined>;
    /** Test seam: replace the atomic file write. */
    writeText?: (path: string, payload: string) => void;
}

/** JSON file backend. Also serves as the in-memory backend when no path exists. */
export class AppProfileStore implements AppProfileBackend {
    private records = new Map<string, AppProfile>();
    private loaded = false;
    private loadError?: string;
    private readonly explicitPath?: string;
    private readonly env?: Record<string, string | undefined>;
    private readonly writeText?: (path: string, payload: string) => void;

    constructor(options: AppProfileStoreOptions = {}) {
        this.explicitPath = options.filePath;
        this.env = options.env;
        this.writeText = options.writeText;
    }

    get kind(): 'file' | 'memory' {
        return this.resolvedPath() ? 'file' : 'memory';
    }

    private environment(): Record<string, string | undefined> {
        if (this.env) return this.env;
        return typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {};
    }

    /** The profile file, or undefined when the host has no persistent disk. */
    resolvedPath(): string | undefined {
        if (this.explicitPath !== undefined) return this.explicitPath.trim() || undefined;
        const env = this.environment();
        const explicit = env.SWARM_APP_PROFILES_PATH?.trim();
        if (explicit) return explicit;
        const disk = env.RENDER_DISK_PATH?.trim();
        if (!disk) return undefined;
        const pathMod = getNodePath();
        if (pathMod) return pathMod.join(disk, FILE_NAME);
        return `${disk.replace(/[\\/]+$/, '')}/${FILE_NAME}`;
    }

    isPersistent(): boolean {
        return Boolean(this.resolvedPath());
    }

    private load(): void {
        if (this.loaded) return;
        this.loaded = true;
        const path = this.resolvedPath();
        if (!path) return;
        const fs = getNodeFs();
        if (!fs) {
            this.loadError = 'file_system_unavailable';
            return;
        }
        if (!fs.existsSync(path)) return;
        let raw: string;
        try {
            raw = fs.readFileSync(path, 'utf8');
        } catch (err: any) {
            this.loadError = err?.message || String(err);
            console.error('[appProfileStore] read failed:', this.loadError);
            return;
        }
        try {
            const parsed = JSON.parse(raw);
            const apps = parsed && typeof parsed === 'object' ? (parsed as any).apps : undefined;
            if (!apps || typeof apps !== 'object') throw new Error('missing apps object');
            for (const [appId, record] of Object.entries(apps)) {
                if (isProfileRecord(record) && record.appId === appId) {
                    this.records.set(appId, record);
                }
            }
            this.loadError = undefined;
        } catch (err: any) {
            const corrupt = `${path}.corrupt-${Date.now()}.json`;
            try {
                fs.renameSync(path, corrupt);
            } catch {
                // Keep booting even when the bad file cannot be moved.
            }
            this.loadError = `corrupt profile file moved to ${corrupt}`;
            console.error(
                `[appProfileStore] corrupt profile file moved to ${corrupt}:`,
                err?.message || err
            );
        }
    }

    /** A saved profile, then the built-in one, then the safe default. */
    get(appId: string | undefined | null): AppProfile {
        const id = (appId || 'perfect-swarm').trim() || 'perfect-swarm';
        this.load();
        const saved = this.records.get(id);
        if (saved) return { ...saved };
        const builtin = getBuiltinAppProfile(id);
        if (builtin) return builtin;
        return createSafeDefaultProfile(id);
    }

    /** Saved and built-in profiles, one per app id, sorted by id. */
    list(): AppProfile[] {
        this.load();
        return listedAppIds(this.records).map((id) => this.get(id));
    }

    /** Save one app record. Atomic; a failed write leaves the old record intact. */
    update(appId: string, patch: ProfilePatch, actor?: string): AppProfile {
        const id = (appId || '').trim();
        if (!id) throw new Error('app id is required');
        this.load();
        const next = mergeProfile(this.get(id), patch);
        // Write the next map before committing it. A failed write cannot remove
        // the saved record that was there before this call.
        const nextRecords = new Map(this.records);
        nextRecords.set(id, next);
        this.persist(nextRecords);
        this.records = nextRecords;
        console.log(
            `[appProfileStore] profile_update app=${id} actor=${actor || 'unknown'} fields=${Object.keys(patch).join(',')}`
        );
        return { ...next };
    }

    private persist(records: Map<string, AppProfile> = this.records): void {
        const path = this.resolvedPath();
        if (!path) throw new ProfileStoreUnavailableError();
        const payload = JSON.stringify(
            { version: RECORD_VERSION, apps: Object.fromEntries(records) },
            null,
            2
        );
        if (this.writeText) {
            try {
                this.writeText(path, payload);
            } catch (err: any) {
                throw new ProfileStoreUnavailableError(
                    `Profile save failed: ${err?.message || String(err)}`
                );
            }
            return;
        }
        const fs = getNodeFs();
        const pathMod = getNodePath();
        const crypto = getNodeCrypto();
        if (!fs || !pathMod || !crypto) {
            throw new ProfileStoreUnavailableError('Profile save failed: file_system_unavailable');
        }
        const pid = typeof process !== 'undefined' && typeof process.pid === 'number' ? process.pid : 0;
        const tmp = `${path}.tmp-${pid}-${crypto.randomUUID()}`;
        try {
            fs.mkdirSync(pathMod.dirname(path), { recursive: true });
            const fd = fs.openSync(tmp, 'w', 0o600);
            try {
                fs.writeSync(fd, payload);
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tmp, path);
        } catch (err: any) {
            throw new ProfileStoreUnavailableError(
                `Profile save failed: ${err?.message || String(err)}`
            );
        }
    }

    async readiness(): Promise<ProfileReadiness> {
        const path = this.resolvedPath();
        if (!path) return { ok: false, reason: 'no_persistent_profile_path' };
        this.load();
        if (this.loadError) return { ok: false, reason: this.loadError };
        return { ok: true };
    }
}

export interface SupabaseProfileStoreOptions {
    url?: string;
    serviceKey?: string;
    table?: string;
    fetchFn?: typeof fetch;
    env?: Record<string, string | undefined>;
}

interface SupabaseProfileRow {
    app_id?: unknown;
    profile?: unknown;
}

const LEGACY_JWT_KEY = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/**
 * Legacy service_role keys are JWTs and go in both headers. New sb_secret_
 * keys are opaque and must go in apikey only; Supabase rejects them as Bearer
 * tokens because they are not JWTs.
 */
function supabaseServiceHeaders(serviceKey: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
        apikey: serviceKey || '',
        'Content-Type': 'application/json',
        ...extra
    };
    if (serviceKey && LEGACY_JWT_KEY.test(serviceKey)) {
        headers.Authorization = `Bearer ${serviceKey}`;
    }
    return headers;
}

/** Supabase REST backend. Reads cache rows; writes commit only on a 2xx reply. */
export class SupabaseProfileStore implements AppProfileBackend {
    readonly kind = 'supabase' as const;
    private records = new Map<string, AppProfile>();
    private initialized = false;
    private initPromise?: Promise<void>;
    private readonly url?: string;
    private readonly serviceKey?: string;
    private readonly table: string;
    private readonly fetchFn: typeof fetch;
    private lastError?: string;

    constructor(options: SupabaseProfileStoreOptions = {}) {
        const env = options.env || (typeof process !== 'undefined' ? process.env as Record<string, string | undefined> : {});
        this.url = (options.url ?? env.SUPABASE_URL)?.trim().replace(/\/+$/, '') || undefined;
        this.serviceKey = (options.serviceKey ?? env.SUPABASE_SERVICE_ROLE_KEY ?? env.SUPABASE_SERVICE_KEY)?.trim() || undefined;
        this.table = (options.table ?? env.SWARM_APP_PROFILES_TABLE ?? SUPABASE_TABLE).trim() || SUPABASE_TABLE;
        this.fetchFn = options.fetchFn || fetch;
    }

    isPersistent(): boolean {
        return Boolean(this.url && this.serviceKey);
    }

    private headers(extra: Record<string, string> = {}): Record<string, string> {
        return supabaseServiceHeaders(this.serviceKey, extra);
    }

    async initialize(): Promise<void> {
        if (this.initialized) return;
        if (!this.initPromise) {
            this.initPromise = this.load().finally(() => {
                this.initialized = true;
            });
        }
        return this.initPromise;
    }

    private async load(): Promise<void> {
        if (!this.url || !this.serviceKey) {
            this.lastError = 'supabase_profile_store_not_configured';
            return;
        }
        try {
            const res = await this.fetchFn(
                `${this.url}/rest/v1/${this.table}?select=app_id,profile`,
                { headers: this.headers(), signal: AbortSignal.timeout(5000) }
            );
            if (!res.ok) {
                this.lastError = res.status === 404 ? 'profile_table_missing' : `profile_store_http_${res.status}`;
                return;
            }
            const rows = await res.json();
            if (!Array.isArray(rows)) {
                this.lastError = 'profile_store_bad_payload';
                return;
            }
            const next = new Map<string, AppProfile>();
            for (const row of rows as SupabaseProfileRow[]) {
                if (typeof row?.app_id !== 'string') continue;
                if (isProfileRecord(row.profile) && row.profile.appId === row.app_id) {
                    next.set(row.app_id, row.profile);
                }
            }
            this.records = next;
            this.lastError = undefined;
        } catch (err: any) {
            this.lastError = `profile_store_unreachable: ${err?.message || String(err)}`;
        }
    }

    get(appId: string | undefined | null): AppProfile | undefined {
        const id = (appId || 'perfect-swarm').trim() || 'perfect-swarm';
        void this.initialize();
        const saved = this.records.get(id);
        if (saved) return { ...saved };
        const builtin = getBuiltinAppProfile(id);
        if (builtin) return builtin;
        return createSafeDefaultProfile(id);
    }

    list(): AppProfile[] {
        void this.initialize();
        return listedAppIds(this.records).map((id) => this.get(id) as AppProfile);
    }

    async update(appId: string, patch: ProfilePatch, actor?: string): Promise<AppProfile> {
        const id = (appId || '').trim();
        if (!id) throw new Error('app id is required');
        if (!this.url || !this.serviceKey) throw new ProfileStoreUnavailableError('Supabase profile store is not configured.');
        await this.initialize();
        const next = mergeProfile(this.get(id) || createSafeDefaultProfile(id), patch);
        let res: Response;
        try {
            res = await this.fetchFn(
                `${this.url}/rest/v1/${this.table}?on_conflict=app_id`,
                {
                    method: 'POST',
                    headers: this.headers({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
                    body: JSON.stringify([{ app_id: id, profile: next, updated_at: new Date().toISOString() }]),
                    signal: AbortSignal.timeout(8000)
                }
            );
        } catch (err: any) {
            throw new ProfileStoreUnavailableError(`Profile save failed: ${err?.message || String(err)}`);
        }
        if (!res.ok) {
            let text = '';
            try {
                text = typeof (res as any).text === 'function' ? await (res as any).text() : '';
            } catch {
                text = '';
            }
            throw new ProfileStoreUnavailableError(
                `Profile save failed: HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ''}`
            );
        }
        this.records.set(id, next);
        console.log(
            `[appProfileStore] profile_update backend=supabase app=${id} actor=${actor || 'unknown'} fields=${Object.keys(patch).join(',')}`
        );
        return { ...next };
    }

    async readiness(): Promise<ProfileReadiness> {
        if (!this.url || !this.serviceKey) return { ok: false, reason: 'supabase_profile_store_not_configured' };
        await this.initialize();
        if (this.lastError) return { ok: false, reason: this.lastError };
        try {
            const res = await this.fetchFn(
                `${this.url}/rest/v1/${this.table}?select=app_id&limit=1`,
                { headers: this.headers(), signal: AbortSignal.timeout(5000) }
            );
            if (!res.ok) {
                return {
                    ok: false,
                    reason: res.status === 404 ? 'profile_table_missing' : `profile_store_http_${res.status}`
                };
            }
            return { ok: true };
        } catch (err: any) {
            return { ok: false, reason: `profile_store_unreachable: ${err?.message || String(err)}` };
        }
    }
}

/**
 * Facade the server uses. The configured backend decides where a save lands.
 * `update` is sync for the file store and async for Supabase, so callers await it.
 */
export class ProfileStore implements AppProfileBackend {
    private readonly backend: AppProfileBackend;

    constructor(backend: AppProfileBackend) {
        this.backend = backend;
    }

    get kind(): 'file' | 'supabase' | 'memory' {
        return this.backend.kind;
    }

    isPersistent(): boolean {
        return this.backend.isPersistent();
    }

    get(appId: string | undefined | null): AppProfile | undefined {
        return this.backend.get(appId);
    }

    list(): AppProfile[] {
        return this.backend.list();
    }

    update(appId: string, patch: ProfilePatch, actor?: string): AppProfile | Promise<AppProfile> {
        return this.backend.update(appId, patch, actor);
    }

    async initialize(): Promise<void> {
        await this.backend.initialize?.();
    }

    readiness(): Promise<ProfileReadiness> {
        return this.backend.readiness();
    }
}

/**
 * Pick the backend once at boot.
 * - `SWARM_PROFILE_STORE=supabase` uses the DB when URL and service key exist.
 * - `SWARM_PROFILE_STORE=memory` keeps profiles in process memory only.
 * - Anything else uses the JSON file when a path is configured, else memory.
 */
export function createProfileBackend(
    env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env as Record<string, string | undefined> : {},
    options: AppProfileStoreOptions = {}
): AppProfileBackend {
    const mode = (env.SWARM_PROFILE_STORE || '').trim().toLowerCase();
    if (mode === 'supabase') {
        const store = new SupabaseProfileStore({ env });
        if (store.isPersistent()) return store;
        console.warn('[appProfileStore] SWARM_PROFILE_STORE=supabase needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY; using the file store.');
    }
    if (mode === 'memory') {
        return new AppProfileStore({ ...options, env, filePath: '' });
    }
    return new AppProfileStore({ ...options, env });
}

export const appProfileStore = new ProfileStore(createProfileBackend());

// The rest of P0 reads the saved profile through getAppProfile().
registerAppProfileSource({
    get: (appId: string) => appProfileStore.get(appId)
});
