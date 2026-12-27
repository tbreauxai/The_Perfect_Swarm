/**
 * Gate-aware proposer shortlist.
 *
 * Proposer seats (a1/a2) see only rows that can pass the existing engine gates
 * (market match, frozen row math, engine veto, freshness) with the existing
 * heavy-chalk rule and its >5% waiver. No threshold is changed here.
 *
 * Legacy full slate is kept only when snapshot `row_math` is absent. When
 * row_math is present and zero rows qualify, the shortlist is empty and names
 * `no_gate_eligible_rows`; the full board is never reused.
 */
import { parseGameHeaders, type GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from '../../src/swarm/engine/unifiedDossier.ts';
import type { RowLineFreshness } from '../../src/swarm/tools/marketRowBinding.ts';
import type { EngineVetoLegResult, ShadowRowMath } from './engineVeto.ts';
import type { ShadowSnapshot } from './adapter.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import {
  buildSnapshotBoardFreshness,
  type ShadowBoardFreshness,
} from './lineFreshness.ts';

export const PROPOSER_SHORTLIST_MAX_ROWS = 16;
export const PROPOSER_SHORTLIST_BYPASS_ROW_MATH_MISSING = 'row_math_missing' as const;
export const PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS = 'no_gate_eligible_rows' as const;
export const PROPOSER_SHORTLIST_OVER_CAP_REASON = 'over_shortlist_cap' as const;

export type ProposerShortlistBypassReason =
  | typeof PROPOSER_SHORTLIST_BYPASS_ROW_MATH_MISSING
  | typeof PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS;

export type ProposerDropReason =
  | 'market_not_approved'
  | 'market_mismatch'
  | 'edge_withheld'
  | 'ev_missing'
  | 'price_missing'
  | 'label_odds_missing'
  | 'engine_veto'
  | 'skipped_check_not_pFinal'
  | 'stale_line'
  | 'row_math_missing'
  | typeof PROPOSER_SHORTLIST_OVER_CAP_REASON;

export interface ProposerShortlistDroppedRow {
  rowId: string;
  reason: string;
  detail?: string;
}

export interface ProposerRowClassificationInput {
  rowId: string;
  optionText: string;
  rowMath: ShadowRowMath | null | undefined;
  engineVeto?: EngineVetoLegResult | null;
  freshness?: RowLineFreshness | null;
}

export interface ProposerRowClassification {
  eligible: boolean;
  reason?: string;
}

export interface BuildProposerShortlistInput {
  snapshot: ShadowSnapshot;
  boardFreshness?: ShadowBoardFreshness;
  maxRows?: number;
}

export interface ProposerShortlistResult {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  offeredRowIds: string[];
  offeredEventIds: string[];
  dropped: ProposerShortlistDroppedRow[];
  bypassed: boolean;
  bypassReason: ProposerShortlistBypassReason | null;
  capApplied: boolean;
}

type ApprovedMarket = 'moneyline' | 'spread' | 'total';

const MARKET_ALIASES: Record<string, ApprovedMarket> = {
  h2h: 'moneyline',
  moneyline: 'moneyline',
  ml: 'moneyline',
  spread: 'spread',
  spreads: 'spread',
  spr: 'spread',
  total: 'total',
  totals: 'total',
  tot: 'total',
  ou: 'total',
  'o/u': 'total',
};

const LABEL_MARKET_ALIASES: Record<string, ApprovedMarket> = {
  ...MARKET_ALIASES,
  h2h: 'moneyline',
  moneyline: 'moneyline',
  ml: 'moneyline',
  spr: 'spread',
  spread: 'spread',
  tot: 'total',
  total: 'total',
  'o/u': 'total',
  ou: 'total',
};

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function rowNumber(rowId: string): number {
  return Number(rowId.replace(/^R/i, ''));
}

function sortRowIds(rowIds: Iterable<string>): string[] {
  return Array.from(new Set(Array.from(rowIds, (id) => id.trim().toUpperCase()).filter((id) => /^R\d+$/.test(id)))).sort(
    (a, b) => rowNumber(a) - rowNumber(b),
  );
}

function normalizeApprovedMarket(raw: unknown): ApprovedMarket | null {
  return MARKET_ALIASES[clean(raw).toLowerCase()] ?? null;
}

function labelMarket(optionText: string): ApprovedMarket | null {
  const match = clean(optionText).match(/^(SPR|SPREAD|ML|MONEYLINE|H2H|TOT|TOTAL|O\/U|OU)\b/i);
  if (!match) return null;
  return LABEL_MARKET_ALIASES[match[1]!.toLowerCase()] ?? null;
}

function labelOdds(optionText: string): number | null {
  const matches = Array.from(clean(optionText).matchAll(/\(\s*([+-]?\d{2,4})\s*\)/g));
  const raw = matches[matches.length - 1]?.[1];
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value !== 0 ? value : null;
}

function rowMathForId(rowMathRows: Record<string, ShadowRowMath | null> | undefined, rowId: string): ShadowRowMath | null {
  if (!rowMathRows) return null;
  const upper = rowId.toUpperCase();
  const direct = rowMathRows[upper];
  if (isRecord(direct)) return direct as ShadowRowMath;
  const lower = rowMathRows[rowId.toLowerCase()];
  if (isRecord(lower)) return lower as ShadowRowMath;
  return null;
}

/** Classifies one proposer row against the existing gates. `ev_percentage` is percentage points. */
export function classifyProposerRow(input: ProposerRowClassificationInput): ProposerRowClassification {
  const { optionText, rowMath, engineVeto, freshness } = input;
  if (!freshness || freshness.stale === true) {
    return { eligible: false, reason: 'stale_line' };
  }
  if (!rowMath) {
    return { eligible: false, reason: 'row_math_missing' };
  }
  const mathMarket = normalizeApprovedMarket(rowMath.market);
  if (!mathMarket) {
    return { eligible: false, reason: 'market_not_approved' };
  }
  const optionMarket = labelMarket(optionText);
  if (!optionMarket || optionMarket !== mathMarket) {
    return { eligible: false, reason: 'market_mismatch' };
  }
  if (clean(rowMath.edge_withheld).toLowerCase() === 'model_disagrees_market') {
    return { eligible: false, reason: 'edge_withheld' };
  }
  const ev = rowMath.ev_percentage;
  if (typeof ev !== 'number' || !Number.isFinite(ev)) {
    return { eligible: false, reason: 'ev_missing' };
  }
  const price = rowMath.price_american;
  if (typeof price !== 'number' || !Number.isFinite(price) || price === 0) {
    return { eligible: false, reason: 'price_missing' };
  }
  if (labelOdds(optionText) === null) {
    return { eligible: false, reason: 'label_odds_missing' };
  }
  if (engineVeto?.failure) {
    return { eligible: false, reason: 'engine_veto' };
  }
  const skipped = engineVeto?.skippedChecks ?? [];
  if (skipped.some((check) => check !== 'pFinal')) {
    return { eligible: false, reason: 'skipped_check_not_pFinal' };
  }
  return { eligible: true };
}

function isLegacyRowMathAbsent(snapshot: ShadowSnapshot): boolean {
  const rows = snapshot.rowMath?.rows;
  return !isRecord(rows) || Object.keys(rows).length === 0;
}

function collectHeaderRows(headers: GameHeader[]): Array<{ rowId: string; eventId: string; optionText: string }> {
  const seen = new Set<string>();
  const rows: Array<{ rowId: string; eventId: string; optionText: string }> = [];
  for (const header of headers) {
    for (const option of header.options || []) {
      const rowId = String(option.id || '').trim().toUpperCase();
      if (!/^R\d+$/.test(rowId) || seen.has(rowId)) continue;
      seen.add(rowId);
      rows.push({ rowId, eventId: header.eventId, optionText: option.text || '' });
    }
  }
  return rows.sort((a, b) => rowNumber(a.rowId) - rowNumber(b.rowId));
}

function filterRowTokens(rowsText: string, offeredRowSet: Set<string>): string[] {
  return rowsText
    .split(/\s*[|,]\s*(?=R\d+\s*[:.\s-])/i)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item) => {
      const id = item.match(/^(R\d+)\b/i)?.[1]?.toUpperCase();
      return id ? offeredRowSet.has(id) : false;
    });
}

const EVENT_ID_TOKEN_RE = /^[a-z][a-z0-9_-]*-\d+$/i;

/**
 * Filters dossier/context text to the shortlist: keeps offered GAME DOSSIER
 * sections, drops event-scoped context lines for non-offered events, and keeps
 * only offered row ids on every `Rows:` line.
 */
export function filterContextTextToShortlist(
  text: string,
  offeredEventIds: Iterable<string>,
  offeredRowIds: Iterable<string>,
): string {
  if (!text) return text;
  const eventSet = new Set(Array.from(offeredEventIds, (id) => String(id || '').trim().toLowerCase()).filter(Boolean));
  const rowSet = new Set(sortRowIds(offeredRowIds));
  const out: string[] = [];
  let skipDossierSection = false;
  for (const line of text.split(/\r?\n/)) {
    const headerMatch = line.trim().match(/^===\s*(.+?)\s*===$/);
    if (headerMatch) {
      const dossier = headerMatch[1]!.trim().match(/^GAME DOSSIER:\s*(.+)$/i);
      if (dossier) {
        const eventId = dossier[1]!.trim().toLowerCase();
        skipDossierSection = !eventSet.has(eventId);
        if (skipDossierSection) continue;
      } else {
        skipDossierSection = false;
      }
      out.push(line);
      continue;
    }
    if (skipDossierSection) continue;
    const rowsMatch = line.match(/^(\s*)Rows\s*:\s*(.*)$/i);
    if (rowsMatch) {
      const kept = filterRowTokens(rowsMatch[2] || '', rowSet);
      if (kept.length > 0) out.push(`${rowsMatch[1]}Rows: ${kept.join(' | ')}`);
      continue;
    }
    if (eventSet.size > 0) {
      const tagged = line.trim().match(/^\[([^\]]+)\]\s*/);
      if (tagged) {
        const token = tagged[1]!.trim();
        if (EVENT_ID_TOKEN_RE.test(token) && !eventSet.has(token.toLowerCase())) continue;
      }
      if (/^Matchup\s*:/i.test(line.trim())) {
        const ids = (line.match(/\b[a-z][a-z0-9_-]*-\d+\b/gi) || []).map((id) => id.toLowerCase());
        if (ids.length > 0 && !ids.some((id) => eventSet.has(id))) continue;
      }
    }
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function filterEntryRows(entry: UnifiedGameDossierEntry, offeredRowSet: Set<string>): UnifiedGameDossierEntry | null {
  if (typeof entry.rows !== 'string' || !entry.rows.trim()) return { ...entry };
  const filtered = filterContextTextToShortlist(`Rows: ${entry.rows}`, [entry.eventId], Array.from(offeredRowSet));
  const rowsLine = filtered.match(/^Rows:\s*(.*)$/m)?.[1]?.trim();
  if (!rowsLine) return null;
  return { ...entry, rows: rowsLine };
}

/** Builds the gate-aware proposer shortlist from the snapshot and board freshness. */
export function buildProposerShortlist(input: BuildProposerShortlistInput): ProposerShortlistResult {
  const { snapshot } = input;
  const headers = parseGameHeaders(snapshot.data, undefined);
  const entries = parseSnapshotUnifiedDossier(snapshot.data);
  const allRows = collectHeaderRows(headers);

  if (isLegacyRowMathAbsent(snapshot)) {
    const offeredRowIds = allRows.map((row) => row.rowId);
    const offeredEventIds: string[] = [];
    const seenEvents = new Set<string>();
    for (const row of allRows) {
      const key = row.eventId.toLowerCase();
      if (!seenEvents.has(key)) {
        seenEvents.add(key);
        offeredEventIds.push(row.eventId);
      }
    }
    if (offeredEventIds.length === 0) {
      for (const eventId of snapshot.eventIds || []) {
        if (eventId && !seenEvents.has(eventId.toLowerCase())) {
          seenEvents.add(eventId.toLowerCase());
          offeredEventIds.push(eventId);
        }
      }
    }
    return {
      headers,
      entries,
      offeredRowIds,
      offeredEventIds,
      dropped: [],
      bypassed: true,
      bypassReason: PROPOSER_SHORTLIST_BYPASS_ROW_MATH_MISSING,
      capApplied: false,
    };
  }

  const requestedMax = Number(input.maxRows);
  const maxRows =
    Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : PROPOSER_SHORTLIST_MAX_ROWS;
  const freshness = input.boardFreshness ?? buildSnapshotBoardFreshness(snapshot);
  const rowMathRows = snapshot.rowMath?.rows;
  const dropped: ProposerShortlistDroppedRow[] = [];
  const eligibleRows: Array<{ rowId: string; eventId: string; optionText: string }> = [];

  for (const row of allRows) {
    const rowMath = rowMathForId(rowMathRows, row.rowId);
    const engineVeto = freshness.engineVetoByRow?.get(row.rowId) ?? null;
    const rowFreshness = freshness.rows.get(row.rowId) ?? null;
    const classification = classifyProposerRow({
      rowId: row.rowId,
      optionText: row.optionText,
      rowMath,
      engineVeto,
      freshness: rowFreshness,
    });
    if (classification.eligible) {
      eligibleRows.push(row);
      continue;
    }
    const reason = classification.reason || 'ineligible';
    let detail: string | undefined;
    if (reason === 'stale_line') {
      detail = rowFreshness ? `${rowFreshness.ageStatus}: ${rowFreshness.reason}` : 'line freshness unavailable';
    } else if (reason === 'engine_veto') {
      detail = engineVeto?.failure || undefined;
    } else if (reason === 'skipped_check_not_pFinal') {
      detail = `skippedChecks=${(engineVeto?.skippedChecks ?? []).join(',')}`;
    } else if (reason === 'edge_withheld') {
      detail = clean(rowMath?.edge_withheld) || undefined;
    } else if (reason === 'market_not_approved' || reason === 'market_mismatch') {
      detail = `row_math.market=${clean(rowMath?.market) || 'missing'}`;
    }
    dropped.push({ rowId: row.rowId, reason, ...(detail ? { detail } : {}) });
  }

  const offeredRows = eligibleRows.slice(0, maxRows);
  const overflow = eligibleRows.slice(maxRows);
  for (const row of overflow) {
    dropped.push({
      rowId: row.rowId,
      reason: PROPOSER_SHORTLIST_OVER_CAP_REASON,
      detail: `cap=${maxRows}`,
    });
  }
  const offeredRowIds = offeredRows.map((row) => row.rowId);
  const offeredRowSet = new Set(offeredRowIds);
  const capApplied = overflow.length > 0;

  if (offeredRowIds.length === 0) {
    return {
      headers: [],
      entries: [],
      offeredRowIds: [],
      offeredEventIds: [],
      dropped,
      bypassed: false,
      bypassReason: PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS,
      capApplied: false,
    };
  }

  const offeredEventIds: string[] = [];
  const seenEvents = new Set<string>();
  for (const row of offeredRows) {
    const key = row.eventId.toLowerCase();
    if (!seenEvents.has(key)) {
      seenEvents.add(key);
      offeredEventIds.push(row.eventId);
    }
  }
  const offeredEventSet = new Set(offeredEventIds.map((id) => id.toLowerCase()));

  const filteredHeaders: GameHeader[] = headers
    .map((header) => ({
      ...header,
      options: (header.options || []).filter((option) => offeredRowSet.has(String(option.id || '').trim().toUpperCase())),
    }))
    .filter((header) => header.options.length > 0);

  const filteredEntries: UnifiedGameDossierEntry[] = [];
  for (const entry of entries) {
    if (!offeredEventSet.has(String(entry.eventId || '').toLowerCase())) continue;
    const filtered = filterEntryRows(entry, offeredRowSet);
    if (filtered) filteredEntries.push(filtered);
  }

  return {
    headers: filteredHeaders,
    entries: filteredEntries,
    offeredRowIds,
    offeredEventIds,
    dropped,
    bypassed: false,
    bypassReason: null,
    capApplied,
  };
}
