import type { Agent } from '../agent.ts';
import type { AnalystScorecard, CriticScorecard } from '../types.ts';
import type { AnalystConsensusDigest } from './consensusPipeline.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry, UnifiedSlateDossier } from './unifiedDossier.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';
import { buildFullBoardEntries } from './fullSlatePaging.ts';
import { formatFullBoardCompactText } from './fullBoardContext.ts';

/** One blackboard entry per analyst report: a valid scorecard, or <= 600 chars of unstructured text. */
export type BlackboardScorecard =
    | (AnalystScorecard & { role: string; chunk?: number; unstructured?: false })
    | { seat: string; role: string; chunk?: number; unstructured: true; text: string };

export interface CitedRow {
    row: string;
    /** The row's original table line, copied verbatim from the request `data`. */
    line: string;
}

/** R2-S3: shared workflow state for scorecard mode. */
export interface Blackboard {
    brief: string;
    scorecards: BlackboardScorecard[];
    degraded: string[];
    citedRows: CitedRow[];
    /** The table header line (`id|...`) above the first cited row, when the data has one. */
    header?: string;
    /** Row ids an analyst cited that are not in `data` (never sent to the critic or manager). */
    unknownRows: string[];
    /** The full board (all games up to the 64-event cap, all fields). Cited rows are the analysts' shortlist. */
    board?: string;
    /** Parsed full-board headers (all games/options/prices) for paged critic/manager prompts. */
    boardHeaders?: GameHeader[];
    /** Full-board per-game dossier entries (rows, form, injuries, market movement). */
    boardEntries?: UnifiedGameDossierEntry[];
    /** R2-S4: the critic's scorecard (or its unstructured text), when a critic ran. */
    critic?: (CriticScorecard & { unstructured?: false }) | { seat: string; unstructured: true; text: string };
    /** Event IDs whose tool results actually made it into the prompt */
    coveredEventIds?: string[];
    /** L78: cross-analyst consensus digest when computed for this run. */
    consensus?: AnalystConsensusDigest;
    /** Shadow-runner analyst row overlap (a1 vs a2) injected into the manager context. */
    analystOverlap?: {
        count: number;
        rows: string[];
        a1Rows: string[];
        a2Rows: string[];
    };
    /** L94: live control-plane guardrails and skill packs (read-only). */
    controlPlanePromptBlock?: string;
}

const ROW_LINE = /^\s*(R\d+)\s*\|/;
const HEADER_LINE = /^\s*id\s*\|/i;

/** Map of row id -> original table line (first occurrence), plus the nearest `id|...` header above each row. */
export function indexTableRows(data: string): { lines: Map<string, string>; headers: Map<string, string> } {
    const lines = new Map<string, string>();
    const headers = new Map<string, string>();
    let currentHeader: string | undefined;
    for (const rawLine of (data || '').split(/\r?\n/)) {
        if (HEADER_LINE.test(rawLine)) {
            currentHeader = rawLine.trim();
            continue;
        }
        const m = rawLine.match(ROW_LINE);
        const rowKey = m?.[1];
        if (m && rowKey !== undefined && !lines.has(rowKey)) {
            lines.set(rowKey, rawLine.trim());
            if (currentHeader) headers.set(rowKey, currentHeader);
        }
    }
    return { lines, headers };
}

function rowNumber(row: string): number {
    return Number(row.slice(1)) || 0;
}

import { parseGameHeaders } from '../context/gameHeaders.ts';

/** Row ids cited by structured scorecards (picks + parlay legs), de-duplicated. */
export function collectCitedRowIds(scorecards: BlackboardScorecard[]): string[] {
    const ids = new Set<string>();
    for (const sc of scorecards) {
        if (sc.unstructured) continue;
        const card = sc as AnalystScorecard;
        for (const p of card.picks || []) ids.add(p.row);
        for (const r of card.parlay?.rows || []) ids.add(r);
    }
    return Array.from(ids).sort((a, b) => rowNumber(a) - rowNumber(b));
}

/** citedRows = union of the cited row ids, each with its option text or table line from `data`. */
export function buildCitedRows(data: string, rowIds: string[]): { citedRows: CitedRow[]; header?: string; unknownRows: string[] } {
    const gameHeaders = parseGameHeaders(data);
    const optionMap = new Map<string, string>();
    for (const gh of gameHeaders) {
        for (const opt of gh.options) {
            optionMap.set(opt.id, opt.text);
        }
    }

    const { lines, headers } = indexTableRows(data);
    const citedRows: CitedRow[] = [];
    const unknownRows: string[] = [];
    let header: string | undefined;
    for (const row of rowIds) {
        const optionLine = optionMap.get(row);
        if (optionLine !== undefined) {
            // L39c: compact game-header option text drops the R# prefix; keep it so the
            // critic can match analyst scorecard row ids to the cited rows.
            const trimmedOption = optionLine.trim();
            const hasRowId = new RegExp(`^\\s*${row}(?:\\s*\\||\\s*:)`, 'i').test(trimmedOption);
            citedRows.push({ row, line: hasRowId ? trimmedOption : `${row} | ${trimmedOption}` });
            continue;
        }
        const line = lines.get(row);
        if (line === undefined) {
            unknownRows.push(row);
            continue;
        }
        citedRows.push({ row, line });
        if (!header && headers.has(row)) header = headers.get(row);
    }
    return { citedRows, header, unknownRows };
}

/** Builds the blackboard from the analyst reports produced in scorecard mode. */
export function buildBlackboard(p: {
    brief: string;
    data: string;
    analysts: Agent[];
    allAnalystReports: any[][];
    degraded: string[];
    unifiedDossier?: UnifiedSlateDossier | UnifiedGameDossierEntry[];
    eventIds?: string[];
}): Blackboard {
    const scorecards: BlackboardScorecard[] = [];
    const coveredEventIds = new Set<string>();
    p.analysts.forEach((a, i) => {
        for (const r of p.allAnalystReports[i] || []) {
            if (!r || typeof r !== 'object') continue;
            if (Array.isArray(r.coveredEventIds)) {
                for (const id of r.coveredEventIds) coveredEventIds.add(id);
            }
            const seat = r.seat || (a as any).id || a.role;
            const chunk = typeof r._chunkIndex === 'number' ? r._chunkIndex : undefined;
            if (r.scorecard) {
                scorecards.push({
                    ...r.scorecard,
                    seat,
                    role: a.role,
                    ...(chunk !== undefined ? { chunk } : {})
                });
            } else if (r.unstructured) {
                scorecards.push({
                    seat,
                    role: a.role,
                    ...(chunk !== undefined ? { chunk } : {}),
                    unstructured: true,
                    text: String(r.summary || '')
                });
            }
        }
    });
    const { citedRows, header, unknownRows } = buildCitedRows(p.data, collectCitedRowIds(scorecards));
    const boardHeaders = parseGameHeaders(p.data, p.eventIds).slice(0, MAX_SLATE_EVENTS);
    const dossierEntries = Array.isArray(p.unifiedDossier)
        ? p.unifiedDossier
        : p.unifiedDossier?.entries;
    const boardEntries = boardHeaders.length > 0
        ? buildFullBoardEntries(boardHeaders, dossierEntries)
        : undefined;
    const board = boardHeaders.length > 0
        ? formatFullBoardCompactText(boardHeaders, dossierEntries)
        : (boardTable(p.data, Number.MAX_SAFE_INTEGER) || compactSlateBoard(p.data, MAX_SLATE_EVENTS));
    return {
        brief: p.brief,
        scorecards,
        degraded: [...p.degraded],
        citedRows,
        ...(header ? { header } : {}),
        unknownRows,
        ...(board ? { board } : {}),
        ...(boardHeaders.length > 0 ? { boardHeaders } : {}),
        ...(boardEntries ? { boardEntries } : {}),
        coveredEventIds: Array.from(coveredEventIds)
    };
}

/** Compact one-line-per-seat rendering used by the critic and manager prompts. */
export function renderScorecardLines(scorecards: BlackboardScorecard[]): string {
    if (scorecards.length === 0) return '(none)';
    return scorecards.map(sc => {
        if (sc.unstructured) return `${sc.seat} (unstructured): ${sc.text}`;
        const { role: _role, chunk: _chunk, unstructured: _u, ...card } = sc as any;
        return JSON.stringify(card);
    }).join('\n');
}

export function renderCitedRows(bb: Pick<Blackboard, 'citedRows' | 'header'>): string {
    if (bb.citedRows.length === 0) return '(no rows cited)';
    return [
        bb.header,
        ...bb.citedRows.map((r) => {
            const line = String(r.line || '').trim();
            const hasRowId = new RegExp(`^\\s*${r.row}(?:\\s*\\||\\s*:)`, 'i').test(line);
            return hasRowId || !line ? line : `${r.row} | ${line}`;
        })
    ].filter(Boolean).join('\n');
}

/** Compact slate lines (`event_id=... | rows=R1:...`) when the data is not an R# table. */
export function compactSlateBoard(data: string, maxEvents = MAX_SLATE_EVENTS): string {
    return (data || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^event_id\s*=/i.test(line))
        .slice(0, maxEvents)
        .join('\n');
}

/** Board table from the request data (all rows by default). The manager gets this on every scorecard run. */
export function boardTable(data: string, maxRows = Number.MAX_SAFE_INTEGER): string {
    const { lines, headers } = indexTableRows(data);
    const rows = Array.from(lines.entries()).slice(0, maxRows);
    if (rows.length === 0) return '';
    const firstRowId = rows[0]?.[0];
    const header = firstRowId === undefined ? undefined : headers.get(firstRowId);
    return [header, ...rows.map(([, line]) => line)].filter(Boolean).join('\n');
}
