/**
 * Gate-aware proposer shortlist.
 *
 * Proposer seats (a1/a2) see only rows that can pass the existing engine gates
 * (market match, frozen row math, engine veto, freshness) with the existing
 * heavy-chalk rule and its >5% waiver. No threshold is changed here.
 *
 * Every gate-passing row is offered in R# order with no cap and no ranking.
 * Context text and dossier `Rows:` lines stay on the full board; only the
 * pickable slate is narrowed.
 *
 * Legacy full slate is kept only when snapshot `row_math` is absent. When
 * row_math is present and zero rows qualify, the shortlist is empty and names
 * `no_gate_eligible_rows`; the full board is never reused.
 */
import { parseGameHeaders, type GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from '../../src/swarm/engine/unifiedDossier.ts';
import type { RowLineFreshness } from '../../src/swarm/tools/marketRowBinding.ts';
import { resolveRowEvPercentage, type EngineVetoLegResult, type ShadowRowMath } from './engineVeto.ts';
import type { ShadowSnapshot } from './adapter.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import {
  buildSnapshotBoardFreshness,
  type ShadowBoardFreshness,
} from './lineFreshness.ts';

export const PROPOSER_SHORTLIST_BYPASS_ROW_MATH_MISSING = 'row_math_missing' as const;
export const PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS = 'no_gate_eligible_rows' as const;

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
  | 'row_math_missing';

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
}

export interface ProposerShortlistResult {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  offeredRowIds: string[];
  offeredEventIds: string[];
  dropped: ProposerShortlistDroppedRow[];
  bypassed: boolean;
  bypassReason: ProposerShortlistBypassReason | null;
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
  const price = rowMath.price_american;
  if (typeof price !== 'number' || !Number.isFinite(price) || price === 0) {
    return { eligible: false, reason: 'price_missing' };
  }
  const ev = resolveRowEvPercentage(rowMath);
  if (ev === null) {
    return { eligible: false, reason: 'ev_missing' };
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
    };
  }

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
    } else if (reason === 'ev_missing') {
      detail = 'ev_unpriceable: missing finite p_final and price_american inputs';
    } else if (reason === 'market_not_approved' || reason === 'market_mismatch') {
      detail = `row_math.market=${clean(rowMath?.market) || 'missing'}`;
    }
    dropped.push({ rowId: row.rowId, reason, ...(detail ? { detail } : {}) });
  }

  const offeredRows = eligibleRows;
  const offeredRowIds = offeredRows.map((row) => row.rowId);
  const offeredRowSet = new Set(offeredRowIds);

  if (offeredRowIds.length === 0) {
    return {
      headers: [],
      entries: [],
      offeredRowIds: [],
      offeredEventIds: [],
      dropped,
      bypassed: false,
      bypassReason: PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS,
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
  const filteredHeaders: GameHeader[] = headers
    .map((header) => ({
      ...header,
      options: (header.options || []).filter((option) => offeredRowSet.has(String(option.id || '').trim().toUpperCase())),
    }))
    .filter((header) => header.options.length > 0);

  return {
    headers: filteredHeaders,
    entries,
    offeredRowIds,
    offeredEventIds,
    dropped,
    bypassed: false,
    bypassReason: null,
  };
}
