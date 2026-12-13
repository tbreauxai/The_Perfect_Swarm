/**
 * P1: JSON-backed per-app profile store.
 *
 * One file, one record per app id. Save is atomic: write a temp file, fsync it,
 * then rename over the old file. Reads never fail the server: a missing record
 * falls back to the built-in profile and then to the safe generic default.
 */
import {
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    writeSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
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

export interface AppProfileStoreOptions {
    /** Explicit file path. An empty string means "no persistent path". */
    filePath?: string;
    env?: Record<string, string | undefined>;
}

export class AppProfileStore {
    private records = new Map<string, AppProfile>();
    private loaded = false;
    private readonly explicitPath?: string;
    private readonly env?: Record<string, string | undefined>;

    constructor(options: AppProfileStoreOptions = {}) {
        this.explicitPath = options.filePath;
        this.env = options.env;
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
        return disk ? join(disk, FILE_NAME) : undefined;
    }

    isPersistent(): boolean {
        return Boolean(this.resolvedPath());
    }

    private load(): void {
        if (this.loaded) return;
        this.loaded = true;
        const path = this.resolvedPath();
        if (!path || !existsSync(path)) return;
        let raw: string;
        try {
            raw = readFileSync(path, 'utf8');
        } catch (err: any) {
            console.error('[appProfileStore] read failed:', err?.message || err);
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
        } catch (err: any) {
            const corrupt = `${path}.corrupt-${Date.now()}.json`;
            try {
                renameSync(path, corrupt);
            } catch {
                // Keep booting even when the bad file cannot be moved.
            }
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
        const ids = new Set<string>(this.records.keys());
        for (const id of ['duelodds', 'ainvestor', 'perfect-swarm']) ids.add(id);
        return Array.from(ids)
            .sort()
            .map((id) => this.get(id));
    }

    /** Save one app record. Atomic; fails closed with no persistent path. */
    update(appId: string, patch: ProfilePatch, actor?: string): AppProfile {
        const id = (appId || '').trim();
        if (!id) throw new Error('app id is required');
        this.load();
        const next = mergeProfile(this.get(id), patch);
        this.records.set(id, next);
        try {
            this.persist();
        } catch (err) {
            this.records.delete(id);
            throw err;
        }
        console.log(
            `[appProfileStore] profile_update app=${id} actor=${actor || 'unknown'} fields=${Object.keys(patch).join(',')}`
        );
        return { ...next };
    }

    private persist(): void {
        const path = this.resolvedPath();
        if (!path) throw new ProfileStoreUnavailableError();
        const payload = JSON.stringify(
            { version: RECORD_VERSION, apps: Object.fromEntries(this.records) },
            null,
            2
        );
        const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
        try {
            mkdirSync(dirname(path), { recursive: true });
            const fd = openSync(tmp, 'w', 0o600);
            try {
                writeSync(fd, payload);
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(tmp, path);
        } catch (err: any) {
            throw new ProfileStoreUnavailableError(
                `Profile save failed: ${err?.message || String(err)}`
            );
        }
    }
}

export const appProfileStore = new AppProfileStore();

// The rest of P0 reads the saved profile through getAppProfile().
registerAppProfileSource(appProfileStore);
