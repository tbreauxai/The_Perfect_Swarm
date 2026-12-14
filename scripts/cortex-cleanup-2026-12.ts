#!/usr/bin/env node
/**
 * Cortex cleanup, December 2026.
 *
 * Four read-first steps over one Qdrant collection:
 *   1. field names: copy memory_type/app_id to memoryType/appId
 *   2. gradedAt: backfill graded lessons that have a date
 *   3. duplicates: merge graded lessons by appId + content
 *   4. domains: map short sport names to the stored odds-API keys
 *
 * Dry run is the default. Writes need `--apply`.
 *
 *   QDRANT_URL=... QDRANT_API_KEY=... npx tsx scripts/cortex-cleanup-2026-12.ts
 *   QDRANT_URL=... QDRANT_API_KEY=... npx tsx scripts/cortex-cleanup-2026-12.ts --apply
 *
 * This script never writes vectors, never re-embeds, never creates points,
 * and never sets feedbackProcessed.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SPORT_DOMAIN_ALIASES } from '../src/swarm/memory/tags.ts';

export const DEFAULT_COLLECTION = 'pwa_swarm_dev_cortex_v4';
const SCROLL_BATCH = 500;
const SAMPLE_LIMIT = 5;
const MAX_ERRORS_PRINTED = 10;

export interface QdrantPoint {
    id: string | number;
    payload: Record<string, any>;
}

export interface FieldFix {
    id: string | number;
    changes: string[];
    payload: Record<string, unknown>;
}

export interface GradedAtFix {
    id: string | number;
    gradedAt: string;
}

export interface DuplicateGroup {
    appId: string;
    contentHash: string;
    contentPreview: string;
    keepId: string | number;
    deleteIds: Array<string | number>;
    mergedFrequency: number;
    lastSeen?: string;
}

export interface DomainFix {
    id: string | number;
    from: string;
    to: string;
}

export interface CleanupPlan {
    scannedPoints: number;
    fieldNames: { fixes: FieldFix[]; changeCount: number };
    gradedAt: { fixes: GradedAtFix[]; skipped: number };
    duplicates: { groups: DuplicateGroup[]; pointsToDelete: number; skippedNoContent: number };
    domains: { fixes: DomainFix[] };
}

export interface CleanupArgs {
    apply: boolean;
    collection: string;
    help: boolean;
}

export function parseArgs(argv: string[]): CleanupArgs {
    const args: CleanupArgs = { apply: false, collection: DEFAULT_COLLECTION, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--apply') {
            args.apply = true;
        } else if (arg === '--dry-run') {
            args.apply = false;
        } else if (arg === '--collection') {
            const value = argv[++i];
            if (!value) throw new Error('--collection needs a name');
            args.collection = value;
        } else if (arg === '--help' || arg === '-h') {
            args.help = true;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return args;
}

function normalizeType(payload: Record<string, any>): string {
    return String(payload.memoryType ?? payload.memory_type ?? '').trim().toLowerCase();
}

function normalizeAppId(payload: Record<string, any>): string {
    return String(payload.appId ?? payload.app_id ?? '').trim();
}

function toIso(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number') {
        const ms = value < 1e12 ? value * 1000 : value;
        const date = new Date(ms);
        return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
    }
    if (typeof value === 'string') {
        const numeric = Number(value);
        if (/^\d+$/.test(value.trim()) && Number.isFinite(numeric)) return toIso(numeric);
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? value : date.toISOString();
    }
    return undefined;
}

function frequencyOf(payload: Record<string, any>): number {
    const value = Number(payload.frequency);
    return Number.isFinite(value) && value > 0 ? value : 1;
}

function contentOf(payload: Record<string, any>): string | undefined {
    const content = payload.content;
    return typeof content === 'string' && content.trim() ? content.trim() : undefined;
}

function hashContent(content: string): string {
    let hash = 2166136261;
    for (let i = 0; i < content.length; i++) {
        hash ^= content.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

export function buildCleanupPlan(points: QdrantPoint[]): CleanupPlan {
    const fieldFixes: FieldFix[] = [];
    const gradedAtFixes: GradedAtFix[] = [];
    const domainFixes: DomainFix[] = [];
    let gradedAtSkipped = 0;
    let skippedNoContent = 0;

    for (const point of points) {
        const payload = point.payload || {};

        const memType = payload.memoryType ?? payload.memory_type;
        const appId = payload.appId ?? payload.app_id;
        const changes: string[] = [];
        const fix: Record<string, unknown> = {};
        if (payload.memoryType === undefined && payload.memory_type !== undefined) {
            fix.memoryType = memType;
            fix.memory_type = null;
            changes.push('memory_type -> memoryType');
        }
        if (payload.appId === undefined && payload.app_id !== undefined) {
            fix.appId = appId;
            fix.app_id = null;
            changes.push('app_id -> appId');
        }
        if (changes.length > 0) fieldFixes.push({ id: point.id, changes, payload: fix });

        if (normalizeType(payload) === 'graded_lesson' && payload.gradedAt === undefined) {
            const gradedAt = toIso(payload.date ?? payload.timestamp ?? payload.createdAt ?? payload.graded_at);
            if (gradedAt) gradedAtFixes.push({ id: point.id, gradedAt });
            else gradedAtSkipped += 1;
        }

        if (typeof payload.domain === 'string') {
            const from = payload.domain.trim().toLowerCase();
            const to = SPORT_DOMAIN_ALIASES[from];
            if (to && to !== payload.domain.trim().toLowerCase()) {
                domainFixes.push({ id: point.id, from: payload.domain, to });
            }
        }
    }

    const groups = new Map<string, QdrantPoint[]>();
    for (const point of points) {
        const payload = point.payload || {};
        if (normalizeType(payload) !== 'graded_lesson') continue;
        const content = contentOf(payload);
        if (!content) {
            skippedNoContent += 1;
            continue;
        }
        const key = `${normalizeAppId(payload)}\u0000${content}`;
        const list = groups.get(key);
        if (list) list.push(point);
        else groups.set(key, [point]);
    }

    const duplicateGroups: DuplicateGroup[] = [];
    for (const list of groups.values()) {
        if (list.length < 2) continue;
        const sorted = [...list].sort((a, b) => {
            const freqDiff = frequencyOf(b.payload) - frequencyOf(a.payload);
            if (freqDiff !== 0) return freqDiff;
            const seenA = Date.parse(String(a.payload.lastSeen ?? a.payload.gradedAt ?? a.payload.date ?? '')) || 0;
            const seenB = Date.parse(String(b.payload.lastSeen ?? b.payload.gradedAt ?? b.payload.date ?? '')) || 0;
            if (seenB !== seenA) return seenB - seenA;
            return String(a.id).localeCompare(String(b.id));
        });
        const keep = sorted[0]!;
        const content = contentOf(keep.payload)!;
        const lastSeen = toIso(keep.payload.lastSeen ?? keep.payload.gradedAt ?? keep.payload.date);
        duplicateGroups.push({
            appId: normalizeAppId(keep.payload),
            contentHash: hashContent(content),
            contentPreview: content.length > 60 ? `${content.slice(0, 60)}…` : content,
            keepId: keep.id,
            deleteIds: sorted.slice(1).map((point) => point.id),
            mergedFrequency: sorted.reduce((sum, point) => sum + frequencyOf(point.payload), 0),
            ...(lastSeen ? { lastSeen } : {})
        });
    }

    return {
        scannedPoints: points.length,
        fieldNames: {
            fixes: fieldFixes,
            changeCount: fieldFixes.reduce((sum, fix) => sum + fix.changes.length, 0)
        },
        gradedAt: { fixes: gradedAtFixes, skipped: gradedAtSkipped },
        duplicates: {
            groups: duplicateGroups,
            pointsToDelete: duplicateGroups.reduce((sum, group) => sum + group.deleteIds.length, 0),
            skippedNoContent
        },
        domains: { fixes: domainFixes }
    };
}

function sample<T>(items: T[], format: (item: T) => string): string[] {
    const lines = items.slice(0, SAMPLE_LIMIT).map((item) => `   ${format(item)}`);
    if (items.length > SAMPLE_LIMIT) lines.push(`   … ${items.length - SAMPLE_LIMIT} more`);
    return lines;
}

export function printPlan(plan: CleanupPlan, collection: string, apply: boolean): void {
    const mode = apply ? 'APPLY' : 'DRY RUN (no writes)';
    console.log(`Cortex cleanup 2026-12 — ${collection} — ${mode}`);
    console.log(`scanned ${plan.scannedPoints} points`);
    console.log('');
    console.log(`1. field names: ${plan.fieldNames.fixes.length} points, ${plan.fieldNames.changeCount} changes`);
    console.log(sample(plan.fieldNames.fixes, (fix) => `id ${fix.id}: ${fix.changes.join(', ')}`).join('\n'));
    console.log(`2. gradedAt backfill: ${plan.gradedAt.fixes.length} points, ${plan.gradedAt.skipped} skipped (no date)`);
    console.log(sample(plan.gradedAt.fixes, (fix) => `id ${fix.id}: gradedAt ${fix.gradedAt}`).join('\n'));
    console.log(`3. duplicates: ${plan.duplicates.groups.length} groups, ${plan.duplicates.pointsToDelete} points to delete, ${plan.duplicates.skippedNoContent} skipped (no content)`);
    console.log(sample(plan.duplicates.groups, (group) =>
        `keep ${group.keepId} frequency ${group.mergedFrequency} (${group.appId}, ${group.contentHash})`).join('\n'));
    console.log(`4. domains: ${plan.domains.fixes.length} points`);
    console.log(sample(plan.domains.fixes, (fix) => `id ${fix.id}: ${fix.from} -> ${fix.to}`).join('\n'));
    if (!apply) console.log('\nNo writes made. Run again with --apply to write this plan.');
}

class QdrantRest {
    private readonly base: string;
    private readonly headers: Record<string, string>;

    constructor(url: string, apiKey: string, private readonly collection: string) {
        this.base = url.replace(/\/+$/, '');
        this.headers = { 'content-type': 'application/json', 'api-key': apiKey };
    }

    private async call(pathname: string, body: unknown): Promise<any> {
        const res = await fetch(`${this.base}${pathname}`, {
            method: 'POST',
            headers: this.headers,
            body: JSON.stringify(body)
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`${pathname} failed (${res.status}): ${text.slice(0, 300)}`);
        return text ? JSON.parse(text) : {};
    }

    async scrollAll(): Promise<QdrantPoint[]> {
        const points: QdrantPoint[] = [];
        let offset: string | number | null = null;
        do {
            const result = await this.call(`/collections/${encodeURIComponent(this.collection)}/points/scroll`, {
                limit: SCROLL_BATCH,
                with_payload: true,
                with_vector: false,
                ...(offset !== null ? { offset } : {})
            });
            const page = result?.result?.points ?? [];
            points.push(...page);
            offset = result?.result?.next_page_offset ?? null;
        } while (offset !== null);
        return points;
    }

    async setPayload(ids: Array<string | number>, payload: Record<string, unknown>): Promise<void> {
        await this.call(`/collections/${encodeURIComponent(this.collection)}/points/payload?wait=true`, {
            payload,
            points: ids
        });
    }

    async deletePoints(ids: Array<string | number>): Promise<void> {
        await this.call(`/collections/${encodeURIComponent(this.collection)}/points/delete?wait=true`, {
            points: ids
        });
    }
}

export async function applyPlan(plan: CleanupPlan, client: QdrantRest): Promise<void> {
    let errors = 0;
    const fail = (what: string, err: any) => {
        errors += 1;
        if (errors <= MAX_ERRORS_PRINTED) console.warn(`   ! ${what}: ${err?.message || err}`);
    };

    for (const fix of plan.fieldNames.fixes) {
        try {
            await client.setPayload([fix.id], fix.payload);
        } catch (err) {
            fail(`field names id ${fix.id}`, err);
        }
    }
    console.log(`1. field names: wrote ${plan.fieldNames.fixes.length - errors} of ${plan.fieldNames.fixes.length} points`);

    let gradedAtWritten = 0;
    for (const fix of plan.gradedAt.fixes) {
        try {
            await client.setPayload([fix.id], { gradedAt: fix.gradedAt });
            gradedAtWritten += 1;
        } catch (err) {
            fail(`gradedAt id ${fix.id}`, err);
        }
    }
    console.log(`2. gradedAt backfill: wrote ${gradedAtWritten} of ${plan.gradedAt.fixes.length} points`);

    // One group per request batch: set the kept point, then delete the rest.
    let groupsMerged = 0;
    let deleted = 0;
    for (const group of plan.duplicates.groups) {
        try {
            await client.setPayload([group.keepId], {
                frequency: group.mergedFrequency,
                ...(group.lastSeen ? { lastSeen: group.lastSeen } : {})
            });
            await client.deletePoints(group.deleteIds);
            groupsMerged += 1;
            deleted += group.deleteIds.length;
            console.log(`   kept ${group.keepId} frequency ${group.mergedFrequency}; deleted ${group.deleteIds.length} (${group.appId}, ${group.contentHash})`);
        } catch (err) {
            fail(`duplicate group ${group.keepId}`, err);
        }
    }
    console.log(`3. duplicates: merged ${groupsMerged} groups, deleted ${deleted} points`);

    let domainsWritten = 0;
    for (const fix of plan.domains.fixes) {
        try {
            await client.setPayload([fix.id], { domain: fix.to });
            domainsWritten += 1;
        } catch (err) {
            fail(`domain id ${fix.id}`, err);
        }
    }
    console.log(`4. domains: wrote ${domainsWritten} of ${plan.domains.fixes.length} points`);

    if (errors > 0) {
        console.warn(`${errors} request(s) failed; the next run will plan the remaining work again.`);
    }
}

async function main(): Promise<void> {
    let args: CleanupArgs;
    try {
        args = parseArgs(process.argv.slice(2));
    } catch (err: any) {
        console.error(err?.message || err);
        console.error('Usage: npx tsx scripts/cortex-cleanup-2026-12.ts [--dry-run|--apply] [--collection <name>]');
        process.exitCode = 1;
        return;
    }
    if (args.help) {
        console.log('Usage: npx tsx scripts/cortex-cleanup-2026-12.ts [--dry-run|--apply] [--collection <name>]');
        console.log('Dry run is the default. --apply writes. Needs QDRANT_URL and QDRANT_API_KEY.');
        return;
    }

    const url = process.env.QDRANT_URL;
    const apiKey = process.env.QDRANT_API_KEY;
    if (!url || !apiKey) {
        console.error('Refusing to run: set QDRANT_URL and QDRANT_API_KEY in the environment.');
        process.exitCode = 1;
        return;
    }

    const client = new QdrantRest(url, apiKey, args.collection);
    console.log(`Reading ${args.collection} …`);
    const points = await client.scrollAll();
    const plan = buildCleanupPlan(points);

    if (!args.apply) {
        printPlan(plan, args.collection, false);
        return;
    }

    console.log('APPLY');
    await applyPlan(plan, client);
}

const invokedDirectly = process.argv[1]
    ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
    : false;

if (invokedDirectly) {
    main().catch((err) => {
        console.error(err?.stack || err?.message || err);
        process.exitCode = 1;
    });
}
