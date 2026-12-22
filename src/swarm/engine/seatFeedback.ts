import type { MemoryCortex } from '../memory.ts';
import { normalizeDomain } from '../memory/tags.ts';
import type { SwarmContext } from '../context.ts';
import { hashString } from '../cache/payloadCache.ts';
import {
    isSeatMemoryBudgetSpent,
    recordSeatMemoryUse,
    releaseSeatMemoryLessons,
    reserveSeatMemoryLessons,
    type SeatMemoryBudget
} from './memoryGrounding.ts';
import { sanitizeStaleRowReferences } from '../memory/memorySanitizer.ts';

/** Short seat note cap: a handful of lines, never the full lesson text. */
export const SEAT_FEEDBACK_NOTE_MAX_LINES = 4;
export const SEAT_FEEDBACK_NOTE_MAX_CHARS = 360;
export const SEAT_FEEDBACK_NOTE_MAX_LESSONS = 2;
const SEAT_FEEDBACK_CACHE_MAX_PER_SEAT = 8;

export type SeatFeedbackKind = 'repair' | 'rewrite' | 'reject';

export interface SeatFeedbackInput {
    cortex?: MemoryCortex;
    context?: SwarmContext;
    appId?: string;
    originApp?: string;
    workflowId?: string;
    seat: string;
    role?: string;
    gameId?: string;
    gameIds?: string[];
    domain?: string;
    kind: SeatFeedbackKind;
    source: string;
    reason: string;
    fix: string;
    produced?: string;
    rule?: string;
    attempt?: number | string;
}

export interface SeatFeedbackNoteItem {
    appId: string;
    seat: string;
    gameId: string;
    kind: SeatFeedbackKind;
    reason: string;
    fix: string;
    createdAt: string;
}

export interface SeatFeedbackNoteOptions {
    cortex?: MemoryCortex;
    appId?: string;
    seat: string;
    gameId?: string;
    domain?: string;
    memoryBudget?: SeatMemoryBudget;
    disableCortexRead?: boolean;
    maxLessons?: number;
}

const recordedFeedbackByCortex = new WeakMap<object, Set<string>>();
const seatFeedbackCache = new Map<string, SeatFeedbackNoteItem[]>();

function cleanLine(value: unknown, maxChars: number): string {
    return String(value ?? '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxChars);
}

function cleanLessonLine(value: unknown, maxChars: number): string {
    return cleanLine(sanitizeStaleRowReferences(String(value ?? '')), maxChars);
}

/** Stored seat lesson fields keep their full text; only the derived short note is capped. */
function cleanWholeLessonLine(value: unknown): string {
    return sanitizeStaleRowReferences(String(value ?? ''))
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function cacheKey(appId: string, seat: string): string {
    return `${appId.trim().toLowerCase()}::${seat.trim().toLowerCase()}`;
}

function rememberNote(appId: string, item: SeatFeedbackNoteItem): void {
    if (!appId || !item.seat) return;
    const key = cacheKey(appId, item.seat);
    const list = seatFeedbackCache.get(key) ?? [];
    if (!list.some(x => x.gameId === item.gameId && x.reason === item.reason && x.fix === item.fix && x.kind === item.kind)) {
        list.unshift(item);
    }
    if (list.length > SEAT_FEEDBACK_CACHE_MAX_PER_SEAT) {
        list.length = SEAT_FEEDBACK_CACHE_MAX_PER_SEAT;
    }
    seatFeedbackCache.set(key, list);
}

export function clearSeatFeedbackCache(): void {
    seatFeedbackCache.clear();
}

export function isSeatFeedbackLesson(record: any): boolean {
    if (!record || typeof record !== 'object') return false;
    return record.seatFeedback === true || record.category === 'seat_feedback';
}

export function describeAnalystGuardRepair(parsed: any, role: string = 'Analyst'): string {
    const flags = Array.isArray(parsed?.flags) ? parsed.flags.map(String) : [];
    const isCritic = /critic|\brisk\b/i.test(role || '');
    if (flags.includes('missing_pass_field') || (parsed?._placeholder === true && isCritic)) {
        return 'missing pass/criticApproved boolean in critic verdict';
    }
    if (flags.includes('seat_emitted_pricing')) {
        return 'seat emitted approximate odds or stake pricing';
    }
    if (isCritic) {
        return 'malformed critic JSON or verdict field';
    }
    if (parsed?._placeholder === true) {
        return 'unparsed JSON or placeholder analyst reply';
    }
    return 'malformed JSON or analyst schema field';
}

function resolveGameId(input: SeatFeedbackInput): string {
    const explicit = cleanLine(input.gameId, 80);
    if (explicit) return explicit;
    const fromList = Array.isArray(input.gameIds)
        ? input.gameIds.map(g => cleanLine(g, 80)).filter(Boolean)
        : [];
    if (fromList.length === 0) return 'unknown-game';
    if (fromList.length === 1) return fromList[0]!;
    return `${fromList[0]!}+${fromList.length - 1}`;
}

/**
 * Records one short structured seat lesson through the existing graded lesson
 * path. Idempotent per workflow/event so a retry cannot write twice.
 */
export async function recordSeatFeedback(input: SeatFeedbackInput): Promise<string | null> {
    const cortex = input.cortex;
    const seat = cleanLine(input.seat, 80);
    if (!cortex || typeof (cortex as any).upsertGradedLesson !== 'function' || !seat) return null;

    const appId = cleanLine(input.appId || input.originApp || 'swarm', 120) || 'swarm';
    const workflowId = cleanLine(input.workflowId || (input.context as any)?.id || 'no-workflow', 120) || 'no-workflow';
    const gameId = resolveGameId(input);
    const kind: SeatFeedbackKind = input.kind;
    const reason = cleanWholeLessonLine(input.reason) || 'rule_or_field_violation';
    const fix = cleanWholeLessonLine(input.fix) || 'repaired by deterministic guard';
    const produced = cleanWholeLessonLine(input.produced) || 'unknown output';
    const rule = cleanWholeLessonLine(input.rule) || `Seat ${seat}: ${reason}; fix: ${fix}`;
    const source = cleanLine(input.source, 80) || 'seat_feedback';
    // Key on sanitized lesson text so the same repair has one stable id across slates.
    const digest = hashString(`${gameId}|${source}|${kind}|${reason}|${fix}|${produced}|${input.attempt ?? ''}`);
    const lessonId = `seat_feedback:${workflowId}:${seat}:${source}:${digest}`;
    const nowIso = new Date().toISOString();
    // Keep the raw seat output in the produced field only; the embedded lesson text carries the full guidance.
    const content = sanitizeStaleRowReferences(`Seat ${seat} (${gameId}): Wrong: ${reason}. Fixed: ${fix}.`);

    let seen = recordedFeedbackByCortex.get(cortex as object);
    if (!seen) {
        seen = new Set<string>();
        recordedFeedbackByCortex.set(cortex as object, seen);
    }
    if (seen.has(lessonId)) return lessonId;

    const pointPayload = {
        id: lessonId,
        lessonId,
        workflowId,
        appId,
        originApp: appId,
        domain: normalizeDomain(input.domain || 'sports-betting', content),
        rule,
        reason,
        content,
        triggerCondition: sanitizeStaleRowReferences(`seat=${seat}${gameId !== 'unknown-game' ? ` game=${gameId}` : ''}`),
        verificationCheck: fix,
        severity: kind === 'reject' ? 'high' : 'medium',
        category: 'seat_feedback',
        type: 'graded_lesson',
        memoryType: 'graded_lesson',
        gradedAt: nowIso,
        feedbackProcessed: true,
        date: nowIso,
        agentRole: seat,
        seat,
        ...(input.role ? { role: cleanLine(input.role, 80) } : {}),
        seatFeedback: true,
        feedbackKind: kind,
        source,
        gameId,
        eventId: gameId,
        produced,
        wrong: reason,
        fix,
        qualityRating: 0.85,
        verified: true
    };

    try {
        const storedId = await (cortex as any).upsertGradedLesson(lessonId, pointPayload);
        if (storedId === null) return null;
        seen.add(lessonId);
        rememberNote(appId, {
            appId,
            seat,
            gameId,
            kind,
            reason,
            fix,
            createdAt: nowIso
        });
        console.warn(
            `[SeatFeedback] seat=${seat} game=${gameId} reason=${reason} kind=${kind} source=${source}`
        );
        return storedId === undefined ? lessonId : String(storedId);
    } catch (err: any) {
        console.warn(`[SeatFeedback] record failed seat=${seat} game=${gameId} reason=${reason}: ${err?.message || err}`);
        return null;
    }
}

export function snapshotSeatOutput(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value ?? null);
    } catch {
        return String(value ?? '');
    }
}

/** Records a rewrite only when a deterministic guard actually changed the output. */
export async function recordSeatFeedbackOnChange(
    input: SeatFeedbackInput,
    before: string,
    after: string
): Promise<string | null> {
    if (before === after) return null;
    return recordSeatFeedback({
        ...input,
        ...(input.produced ? {} : { produced: before })
    });
}

function itemFromLesson(record: any, fallbackSeat: string, appId: string): SeatFeedbackNoteItem | null {
    if (!isSeatFeedbackLesson(record)) return null;
    const recordSeat = cleanLine(record.agentRole || record.seat || '', 80);
    if (!recordSeat || recordSeat !== fallbackSeat) return null;
    if (record.appId && cleanLine(record.appId, 120) !== appId) return null;
    const reason = cleanLessonLine(record.wrong || record.reason || record.rule || 'prior answer was repaired', 160);
    const fix = cleanLessonLine(record.fix || record.verificationCheck || 'follow the corrected rule', 160);
    const gameId = cleanLine(record.gameId || record.eventId || 'unknown-game', 80);
    const kind: SeatFeedbackKind =
        record.feedbackKind === 'reject' || record.feedbackKind === 'rewrite' ? record.feedbackKind : 'repair';
    return {
        appId: cleanLine(record.appId || record.originApp || appId, 120) || appId,
        seat: recordSeat,
        gameId,
        kind,
        reason,
        fix,
        createdAt: cleanLine(record.gradedAt || record.date || record.timestamp || '', 60)
    };
}

function formatSeatFeedbackNote(seat: string, items: SeatFeedbackNoteItem[]): string {
    if (items.length === 0) return '';
    const lines: string[] = [`=== SEAT FEEDBACK FOR ${seat.toUpperCase()} (PRIOR REPAIRS/REJECTIONS) ===`];
    const maxBullets = Math.max(0, SEAT_FEEDBACK_NOTE_MAX_LINES - 1);
    for (const item of items.slice(0, maxBullets)) {
        const line = cleanLessonLine(
            `- [${item.gameId}] ${item.kind}: ${item.reason} -> ${item.fix}`,
            SEAT_FEEDBACK_NOTE_MAX_CHARS
        );
        if (line) lines.push(line);
    }
    if (lines.length <= 1) return '';
    const block = lines.join('\n');
    return block.length <= SEAT_FEEDBACK_NOTE_MAX_CHARS
        ? block
        : block.slice(0, Math.max(0, SEAT_FEEDBACK_NOTE_MAX_CHARS - 3)).trimEnd() + '...';
}

/**
 * Returns a short note for one seat only. Uses the existing seat/run lesson
 * budget when provided, then the bounded per-seat cache, then the cortex.
 */
export async function getSeatFeedbackNote(options: SeatFeedbackNoteOptions): Promise<string> {
    const seat = cleanLine(options.seat, 80);
    if (!seat) return '';
    const appId = cleanLine(options.appId || 'swarm', 120) || 'swarm';
    const budget = options.memoryBudget;
    if (budget && isSeatMemoryBudgetSpent(budget)) return '';
    const maxLessons = Math.max(
        1,
        Math.min(options.maxLessons ?? SEAT_FEEDBACK_NOTE_MAX_LESSONS, SEAT_FEEDBACK_NOTE_MAX_LESSONS)
    );

    const cached = (seatFeedbackCache.get(cacheKey(appId, seat)) ?? [])
        .filter(item => item.seat === seat);
    if (cached.length > 0) {
        const reserved = reserveSeatMemoryLessons(budget, Math.min(maxLessons, cached.length));
        if (budget && reserved === 0) return '';
        const selected = reserved > 0 ? cached.slice(0, reserved) : cached.slice(0, maxLessons);
        return formatSeatFeedbackNote(seat, selected);
    }

    const cortex = options.cortex;
    if (!cortex || typeof (cortex as any).retrieve !== 'function' || options.disableCortexRead) return '';
    const reserved = reserveSeatMemoryLessons(budget, maxLessons);
    if (budget && reserved === 0) return '';
    const readLimit = reserved > 0 ? reserved : maxLessons;
    try {
        recordSeatMemoryUse(budget, { retrievals: 1 });
        const retrieved = await (cortex as any).retrieve(
            `seat feedback repair rewrite reject ${seat}`,
            {
                appId,
                agentRole: seat,
                includeShared: false,
                domain: options.domain || undefined,
                limit: readLimit
            },
            readLimit
        );
        const items = (Array.isArray(retrieved) ? retrieved : [])
            .map(item => itemFromLesson(item, seat, appId))
            .filter((item): item is SeatFeedbackNoteItem => Boolean(item))
            .slice(0, readLimit);
        if (budget) releaseSeatMemoryLessons(budget, Math.max(0, reserved - items.length));
        for (const item of [...items].reverse()) rememberNote(appId, item);
        return formatSeatFeedbackNote(seat, items);
    } catch {
        if (budget) releaseSeatMemoryLessons(budget, reserved);
        return '';
    }
}
