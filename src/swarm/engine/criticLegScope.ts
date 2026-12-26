/**
 * AFTERNOON_CRITIC_LEG_SCOPE: the afternoon Risk Critic gets only the legs the
 * analysts proposed (full dossier, price, and stated reasons), not the full board.
 * Default off; when off the existing full-board critic prompt runs unchanged.
 */

import type { Blackboard, BlackboardScorecard, CitedRow } from './blackboard.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { formatDossierGapLine, getDossierEntryGaps, selectTopPassAuditEventIds } from './unifiedDossier.ts';

export const AFTERNOON_CRITIC_LEG_SCOPE_FLAG = 'AFTERNOON_CRITIC_LEG_SCOPE';

export function isAfternoonCriticLegScopeEnabled(
    env: Record<string, string | undefined> | undefined = typeof process !== 'undefined' ? process.env : undefined
): boolean {
    const raw = String(env?.[AFTERNOON_CRITIC_LEG_SCOPE_FLAG] ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true';
}

/** Effective critic-scope gate: request intent plus resolved scorecard mode. */
export function isAfternoonCriticLegScopeActive(
    params: { afternoonCriticLegScope?: boolean } | undefined,
    scorecardMode: boolean
): boolean {
    return Boolean(params?.afternoonCriticLegScope) && scorecardMode;
}

export interface CriticLegAnalystReason {
    seat: string;
    role?: string;
    reason: string;
}

export interface CriticProposedLeg {
    legId: string;
    row: string;
    eventId?: string;
    game?: string;
    selection: string;
    price?: string;
    analystReasons: CriticLegAnalystReason[];
    dossier?: UnifiedGameDossierEntry;
}

export interface CriticLegScopeData {
    /** Proposed row ids, de-duplicated and sorted by row number. */
    rowIds: string[];
    legs: CriticProposedLeg[];
    scorecards: BlackboardScorecard[];
    citedRows: CitedRow[];
    header?: string;
}

function compact(value: unknown): string {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function rowNumber(row: string): number {
    return Number(row.slice(1)) || 0;
}

function priceFromText(value: unknown): string | undefined {
    const text = String(value ?? '');
    const matches = [...text.matchAll(/([+-]\d{3,5})/g)].map((m) => m[1]!);
    return matches.length > 0 ? matches[matches.length - 1] : undefined;
}

function gameFromLine(line: string): string | undefined {
    const m = String(line || '').match(/@\s*[^|]+/);
    if (!m) return undefined;
    const left = String(line || '').match(/[^|:]+\s+@/);
    return left ? `${left[0].trim()}${m[0].slice(1)}`.trim() : m[0].trim();
}

function rowFromValue(value: unknown): string {
    const raw = typeof value === 'string' ? value : (value as any)?.row ?? (value as any)?.rowId ?? (value as any)?.id;
    const match = String(raw ?? '').trim().match(/\bR\d+\b/i);
    return match ? match[0].toUpperCase() : String(raw ?? '').trim().toUpperCase();
}

/** True for structured proposer scorecards (any non-critic analyst seat). */
export function isProposerScorecard(scorecard: any): boolean {
    if (!scorecard || scorecard.unstructured) return false;
    const seat = String(scorecard.seat || scorecard.id || '').trim();
    const role = String(scorecard.role || '').trim();
    if (/critic|\brisk\b/i.test(seat) || /critic|\brisk\b/i.test(role)) return false;
    return true;
}

/** Only structured analyst scorecards propose legs; filter picks/parlay rows to proposed rows. */
export function filterScorecardsToProposedRows(
    scorecards: BlackboardScorecard[],
    rowIds: string[]
): BlackboardScorecard[] {
    const allowed = new Set(rowIds);
    const out: BlackboardScorecard[] = [];
    for (const sc of scorecards) {
        if (!sc || (sc as any).unstructured) continue;
        const card = sc as any;
        const picks = (Array.isArray(card.picks) ? card.picks : []).filter((p: any) =>
            allowed.has(rowFromValue(p))
        );
        const parlayRows = (Array.isArray(card.parlay?.rows) ? card.parlay.rows : [])
            .map((r: any) => rowFromValue(r))
            .filter((r: string) => allowed.has(r));
        if (picks.length === 0 && parlayRows.length === 0) continue;
        out.push({
            ...card,
            picks,
            ...(card.parlay && parlayRows.length > 0
                ? { parlay: { ...card.parlay, rows: parlayRows } }
                : { parlay: undefined }),
        } as BlackboardScorecard);
    }
    return out;
}

/** Build the scoped critic input: only proposed legs, their dossiers, prices, and analyst reasons. */
export interface CriticLegScopeOptions {
    /** Pass-audit event ids to scope to when both proposers emitted no picks (double no_play). */
    passAuditEventIds?: string[];
    /** When true and no proposer rows exist, select the top-4 pass-audit games automatically. */
    useTopPassAuditFallback?: boolean;
}

export function buildCriticLegScope(
    bb: Blackboard,
    headers?: GameHeader[],
    entries?: UnifiedGameDossierEntry[],
    options?: CriticLegScopeOptions,
): CriticLegScopeData {
    const allScorecards = Array.isArray(bb.scorecards) ? bb.scorecards : [];
    const scorecards = allScorecards.filter(isProposerScorecard);
    const rows = new Set<string>();
    for (const sc of scorecards) {
        const card = sc as any;
        for (const pick of Array.isArray(card.picks) ? card.picks : []) {
            const row = rowFromValue(pick);
            if (/^R\d+$/.test(row)) rows.add(row);
        }
        for (const r of Array.isArray(card.parlay?.rows) ? card.parlay.rows : []) {
            const row = rowFromValue(r);
            if (/^R\d+$/.test(row)) rows.add(row);
        }
    }
    const scopeHeaders = headers ?? bb.boardHeaders ?? [];
    const scopeEntries = entries ?? bb.boardEntries ?? [];
    if (rows.size === 0) {
        const passAuditIds = (options?.passAuditEventIds && options.passAuditEventIds.length > 0
            ? options.passAuditEventIds
            : (options?.useTopPassAuditFallback
                ? selectTopPassAuditEventIds(scopeEntries, scopeHeaders, 4)
                : []));
        const passSet = new Set(passAuditIds.map((id) => String(id || '').trim()).filter(Boolean));
        if (passSet.size > 0) {
            for (const header of scopeHeaders) {
                if (!passSet.has(header.eventId)) continue;
                for (const option of header.options || []) {
                    const row = String(option.id || '').trim().toUpperCase();
                    if (/^R\d+$/.test(row)) rows.add(row);
                }
            }
            for (const entry of scopeEntries) {
                if (!passSet.has(entry.eventId)) continue;
                for (const match of String(entry.rows || '').matchAll(/\bR\d+\b/gi)) {
                    rows.add(match[0].toUpperCase());
                }
            }
        }
    }
    const rowIds = Array.from(rows).sort((a, b) => rowNumber(a) - rowNumber(b));
    const headerByRow = new Map<string, { header: GameHeader; optionText: string }>();
    for (const header of scopeHeaders) {
        for (const option of header.options || []) {
            const id = String(option.id || '').trim().toUpperCase();
            if (id && !headerByRow.has(id)) {
                headerByRow.set(id, { header, optionText: String(option.text || '') });
            }
        }
    }
    const entryByEvent = new Map<string, UnifiedGameDossierEntry>();
    const entryByRow = new Map<string, UnifiedGameDossierEntry>();
    for (const entry of scopeEntries) {
        if (entry?.eventId && !entryByEvent.has(entry.eventId)) entryByEvent.set(entry.eventId, entry);
        // Synthetic headers (sp/ml/tot) can carry row ids only in the enriched entry rows.
        for (const match of String(entry?.rows || '').matchAll(/\bR\d+\b/gi)) {
            const row = match[0].toUpperCase();
            if (!entryByRow.has(row)) entryByRow.set(row, entry);
        }
    }
    const citedByRow = new Map<string, CitedRow>();
    for (const cited of bb.citedRows || []) {
        const row = String(cited?.row || '').trim().toUpperCase();
        if (row) citedByRow.set(row, cited);
    }

    const legs: CriticProposedLeg[] = rowIds.map((row, index) => {
        const headerInfo = headerByRow.get(row);
        const header = headerInfo?.header;
        const cited = citedByRow.get(row);
        const entryRow = entryByRow.get(row);
        const eventId = header?.eventId ?? entryRow?.eventId;
        const entry = eventId ? entryByEvent.get(eventId) : entryRow;
        const line = compact(cited?.line || headerInfo?.optionText || '');
        const entryRowSegment = compact(entry?.rows || '')
            .split('|')
            .map((part) => part.trim())
            .find((part) => new RegExp(`^${row}(?:\\b|\\s|[:|])`, 'i').test(part));
        const price = priceFromText(line) ?? priceFromText(entryRowSegment) ?? priceFromText(entry?.rows);
        const game = header ? `${header.away} @ ${header.home}` : (entry?.matchup || gameFromLine(line));
        const analystReasons: CriticLegAnalystReason[] = [];
        const seenReasons = new Set<string>();
        for (const sc of scorecards) {
            const card = sc as any;
            const seat = String(card.seat || 'analyst');
            const role = String(card.role || '').trim() || undefined;
            const pickMatch = (Array.isArray(card.picks) ? card.picks : []).find(
                (pick: any) => rowFromValue(pick) === row
            );
            const inParlay = (Array.isArray(card.parlay?.rows) ? card.parlay.rows : [])
                .map((r: any) => rowFromValue(r))
                .includes(row);
            if (!pickMatch && !inParlay) continue;
            const reason = String(
                pickMatch?.reason ?? pickMatch?.note ?? card.key_risk ?? (inParlay ? 'Proposed parlay leg.' : '')
            ).trim();
            const key = `${seat}\u0000${reason}`;
            if (!reason || seenReasons.has(key)) continue;
            seenReasons.add(key);
            analystReasons.push({ seat, ...(role ? { role } : {}), reason });
        }
        return {
            legId: `L${index + 1}`,
            row,
            ...(eventId ? { eventId } : {}),
            ...(game ? { game } : {}),
            selection: line || row,
            ...(price ? { price } : {}),
            analystReasons,
            ...(entry ? { dossier: entry } : {}),
        };
    });

    const citedRows = (bb.citedRows || []).filter((cited) =>
        rows.has(String(cited?.row || '').trim().toUpperCase())
    );

    return {
        rowIds,
        legs,
        scorecards: filterScorecardsToProposedRows(scorecards, rowIds),
        citedRows,
        ...(citedRows.length > 0 && bb.header ? { header: bb.header } : {}),
    };
}

function renderLegDossier(entry: UnifiedGameDossierEntry | undefined): string[] {
    if (!entry) return ['- Key numbers: not provided', '- Data gaps: no dossier entry for this event'];
    const lines: string[] = [];
    const add = (label: string, value: unknown) => {
        const text = compact(value);
        if (text && !/^unavailable$/i.test(text)) lines.push(`- ${label}: ${text}`);
    };
    add('Key numbers', entry.rows || 'not provided');
    add('Ratings / Form', entry.fundamentals);
    add('Injuries', entry.injuries);
    add('Line move / Market', entry.market);
    add('Weather', entry.weather);
    const gapLine = formatDossierGapLine(
      getDossierEntryGaps(entry),
      entry.gapNotes,
      entry.fundamentalsUnavailableReason
    );
    if (gapLine) lines.push(`- ${gapLine}`);
    if (lines.length === 0) return ['- Key numbers: not provided'];
    return lines;
}

/** Renders only the proposed legs; no other board games and no full-slate text. */
export function renderCriticLegScopeSection(scope: CriticLegScopeData): string {
    const lines: string[] = [
        'Proposed legs (only the legs the analysts proposed; full dossier, price, and stated reasons):'
    ];
    if (scope.legs.length === 0) {
        lines.push('(none - no analyst proposed a leg)');
        return lines.join('\n');
    }
    for (const leg of scope.legs) {
        lines.push(
            `LEG ${leg.legId} | Row ${leg.row} | Game: ${compact(leg.game || 'unknown game')}${leg.eventId ? ` | event_id=${leg.eventId}` : ''}`,
            `Selection: ${compact(leg.selection || leg.row)} | Price: ${compact(leg.price || 'not provided')}`
        );
        if (leg.analystReasons.length > 0) {
            for (const entry of leg.analystReasons) {
                lines.push(
                    `Analyst stated reason (${entry.seat}${entry.role ? ` / ${entry.role}` : ''}): ${compact(entry.reason)}`
                );
            }
        } else {
            lines.push('Analyst stated reason: not provided');
        }
        lines.push('Game dossier:', ...renderLegDossier(leg.dossier), '');
    }
    return lines.join('\n').trimEnd();
}

/** Keep critic output within the scoped rows: one row_risks entry maps to each proposed leg row it names. */
export function scopeCriticScorecard<T extends Record<string, any>>(scorecard: T, scope: CriticLegScopeData): T {
    if (!scorecard || scorecard.unstructured) return scorecard;
    const allowed = new Set(scope.rowIds);
    const picks = (Array.isArray(scorecard.picks) ? scorecard.picks : []).filter((p: any) =>
        allowed.has(rowFromValue(p))
    );
    const parlayRows = (Array.isArray(scorecard.parlay?.rows) ? scorecard.parlay.rows : [])
        .map((r: any) => rowFromValue(r))
        .filter((r: string) => allowed.has(r));
    const rowRisks = (Array.isArray(scorecard.row_risks) ? scorecard.row_risks : []).filter((r: any) =>
        allowed.has(rowFromValue(r))
    );
    const rowRiskByRow = new Map(rowRisks.map((r: any) => [rowFromValue(r), r]));
    const orderedRisks = scope.rowIds
        .map((row) => rowRiskByRow.get(row))
        .filter((r): r is any => Boolean(r));
    return {
        ...scorecard,
        picks,
        ...(scorecard.parlay ? { parlay: { ...scorecard.parlay, rows: parlayRows } } : {}),
        row_risks: orderedRisks,
    } as T;
}
