// Engine veto rules applied to shadow pick legs before a pick is locked.
// Rule set mirrors DuelOdds scripts/shadow-engine-veto.ts: 6-hour line freshness,
// sharp steam against the pick, manager pFinal and the dynamic edge hurdle.
// Missing pFinal or edge input skips only that one check and is recorded on the
// leg for comparison output under the shared field name skippedChecks.
import {
  baseMinEdgeForMarket,
  computeDynamicEdgeHurdle,
  edgeGate,
} from './enginePolicy.ts';
import { americanToDecimal } from './gradingMath.ts';
import { isFreshContraSteamMovement } from './lineMovement.ts';
import type { RowLineMovement } from '../../src/swarm/tools/marketRowBinding.ts';

export const ENGINE_LINE_STALE_HOURS = 6;
export const ENGINE_LINE_STALE_MINUTES = ENGINE_LINE_STALE_HOURS * 60;
export const ENGINE_H2H_MIN_FINAL_PROBABILITY = 0.52;

export const ENGINE_VETO_SKIP_PFINAL = 'pFinal';
export const ENGINE_VETO_SKIP_EDGE = 'edge';
export type EngineVetoSkippedCheck =
  | typeof ENGINE_VETO_SKIP_PFINAL
  | typeof ENGINE_VETO_SKIP_EDGE;

export interface ShadowRowMath {
  market?: string | null;
  side?: string | null;
  p_final?: number | null;
  ev_percentage?: number | null;
  price_american?: number | null;
  model_spread_a?: number | null;
  lineup_status?: string | null;
  goalie_status?: string | null;
  edge_withheld?: string | null;
  math_status?: 'complete' | 'partial' | 'missing' | string | null;
  missing_fields?: string[];
  [key: string]: unknown;
}

export interface ShadowRowMathDocument {
  rows?: Record<string, ShadowRowMath | null>;
  [key: string]: unknown;
}

export interface EngineVetoLegInput {
  rowId: string;
  eventId: string | null;
  market: string | null;
  selection: string | null;
  oddsAmerican: number | null;
  isSteamMove?: boolean | null;
  steamDirection?: string | null;
}

export interface EngineVetoLegResult {
  failure: string | null;
  skippedChecks: EngineVetoSkippedCheck[];
}

export interface EngineVetoResult {
  failure: string | null;
  skippedChecksByRow: Record<string, EngineVetoSkippedCheck[]>;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function marketLineAsOfTimestamps(line: string): number[] {
  const matches = Array.from(
    line.matchAll(/\bas of\s+([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+-Z]+)/gi)
  );
  const current = matches.filter(
    (match) =>
      !/opening\s+$/i.test(
        line.slice(Math.max(0, (match.index ?? 0) - 12), match.index ?? 0)
      )
  );
  const match = current[current.length - 1];
  if (!match) return [];
  const ms = parseIsoMs(match[1]);
  return ms !== null ? [ms] : [];
}

function oddsFreshnessTimestamps(line: string): number[] {
  const out: number[] = [];
  for (const match of line.matchAll(
    /(?:^|\|)\s*(?:odds_as_of\s+(?:ML|SPR|TOT)|oldest_odds_as_of|newest_odds_as_of)=([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+-Z]+)/gi
  )) {
    const ms = parseIsoMs(match[1]);
    if (ms !== null) out.push(ms);
  }
  return out;
}

export interface SnapshotEventSignals {
  lineTimestamps: number[];
}

function emptySignals(): SnapshotEventSignals {
  return { lineTimestamps: [] };
}

/**
 * Reads per-event line timestamps from snapshot dossier text. Dossier Steam text
 * is not read here: contra-steam vetoes use the computed fresh line movement.
 */
export function readSnapshotEventSignals(data: unknown): Map<string, SnapshotEventSignals> {
  const out = new Map<string, SnapshotEventSignals>();
  if (typeof data !== 'string' || !data.trim()) return out;
  const ensure = (eventId: string): SnapshotEventSignals => {
    const key = eventId.trim().toLowerCase();
    let entry = out.get(key);
    if (!entry) {
      entry = emptySignals();
      out.set(key, entry);
    }
    return entry;
  };
  let inDossier = false;
  let currentEvent: string | null = null;
  let slateFreshness: number[] = [];
  for (const rawLine of data.split(/\r?\n/)) {
    const line = rawLine.trim();
    const header = line.match(/^===\s*(.+?)\s*===$/);
    if (header) {
      const dossier = (header[1] ?? '').trim().match(/^GAME DOSSIER:\s*(.+)$/i);
      inDossier = Boolean(dossier?.[1]?.trim());
      currentEvent = inDossier ? dossier![1]!.trim() : null;
      if (currentEvent) ensure(currentEvent);
      continue;
    }
    if (/^Market:/i.test(line) && currentEvent) {
      const times = marketLineAsOfTimestamps(line);
      if (times.length > 0) ensure(currentEvent).lineTimestamps = times;
      continue;
    }
    if (/^Odds freshness:/i.test(line)) {
      const times = oddsFreshnessTimestamps(line);
      if (times.length === 0) continue;
      if (inDossier && currentEvent) {
        const entry = ensure(currentEvent);
        if (entry.lineTimestamps.length === 0) entry.lineTimestamps = times;
      } else if (!inDossier) {
        slateFreshness = times;
      }
    }
  }
  if (slateFreshness.length > 0) {
    for (const entry of out.values()) {
      if (entry.lineTimestamps.length === 0) entry.lineTimestamps = slateFreshness;
    }
  }
  return out;
}

function marketIsMoneyline(market: unknown): boolean {
  const m = String(market ?? '').trim().toLowerCase();
  return m === 'moneyline' || m === 'h2h' || m === 'ml';
}

/**
 * Resolves EV percentage points for a row. When `ev_percentage` is missing or
 * non-finite, compute it in code from `p_final` and `price_american` when both
 * allow a price. Returns null only when the row truly cannot be priced.
 */
export function resolveRowEvPercentage(rowMath: ShadowRowMath | null | undefined): number | null {
  if (!rowMath) return null;
  const raw = rowMath.ev_percentage;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const pFinal = rowMath.p_final;
  const price = rowMath.price_american;
  if (
    typeof pFinal !== 'number' ||
    !Number.isFinite(pFinal) ||
    pFinal <= 0 ||
    pFinal >= 1 ||
    typeof price !== 'number' ||
    !Number.isFinite(price) ||
    price === 0
  ) {
    return null;
  }
  const decimal = americanToDecimal(price);
  if (decimal === null) return null;
  return Math.round((pFinal * decimal - 1) * 10000) / 100;
}

function rowMathForLeg(
  rowMathDoc: ShadowRowMathDocument | null | undefined,
  rowId: string
): ShadowRowMath | null {
  const rowMathRows = isRecord(rowMathDoc?.rows) ? rowMathDoc!.rows! : {};
  return isRecord(rowMathRows[rowId])
    ? (rowMathRows[rowId] as unknown as ShadowRowMath)
    : isRecord(rowMathRows[rowId.toUpperCase()])
      ? (rowMathRows[rowId.toUpperCase()] as unknown as ShadowRowMath)
      : null;
}

function evaluateOneLeg(params: {
  leg: EngineVetoLegInput;
  rowMath: ShadowRowMathDocument | null | undefined;
  signalsByEvent: Map<string, SnapshotEventSignals>;
  movementsByRow?: Map<string, RowLineMovement> | null;
  nowMs: number;
}): EngineVetoLegResult {
  const { leg, nowMs } = params;
  const rowId = leg.rowId;
  const rowMath = rowMathForLeg(params.rowMath, rowId);
  const eventKey = leg.eventId ? leg.eventId.trim().toLowerCase() : '';
  const signals = eventKey ? params.signalsByEvent.get(eventKey) : undefined;
  const skippedChecks: EngineVetoSkippedCheck[] = [];
  let failure: string | null = null;
  const fail = (reason: string) => {
    if (!failure) failure = reason;
  };

  // 1. Freshness: engine treats line evidence older than 6 hours as stale.
  if (signals && signals.lineTimestamps.length > 0) {
    const oldest = Math.min(...signals.lineTimestamps);
    if (nowMs - oldest > ENGINE_LINE_STALE_MINUTES * 60_000) {
      const ageMinutes = Math.max(0, Math.round((nowMs - oldest) / 60_000));
      fail(`stale_leg_line: ${rowId} age=${ageMinutes}m`);
    }
  }

  // 2. Steam: veto only fresh computed steam against the picked side (same rule as the report).
  // Dossier Steam text and the manager steam flags never veto without it.
  const movement =
    params.movementsByRow?.get(rowId.trim().toUpperCase()) ??
    params.movementsByRow?.get(rowId) ??
    null;
  if (isFreshContraSteamMovement(movement)) {
    fail(`contra_steam_leg: ${rowId}`);
  }

  // 3. Manager pFinal check. Missing pFinal skips only this check and marks the leg.
  const pFinalRaw = rowMath?.p_final;
  const pFinal = typeof pFinalRaw === 'number' && Number.isFinite(pFinalRaw) ? pFinalRaw : null;
  if (pFinal === null) {
    skippedChecks.push(ENGINE_VETO_SKIP_PFINAL);
  } else if (pFinal <= 0 || pFinal >= 1) {
    fail(`p_final_out_of_range: ${rowId}`);
  } else {
    const market = rowMath?.market ?? leg.market;
    if (marketIsMoneyline(market) && pFinal < ENGINE_H2H_MIN_FINAL_PROBABILITY) {
      fail(`p_final_below_min: ${rowId} pFinal=${pFinal}`);
    }
  }

  // 4. Edge hurdle: engine edgeGate with the dynamic hurdle. Withheld EV hard fails;
  // partial-math rows compute EV from p_final + price in code. Missing inputs still skip only this check.
  const priceRaw = rowMath?.price_american ?? leg.oddsAmerican;
  const price = typeof priceRaw === 'number' && Number.isFinite(priceRaw) ? priceRaw : null;
  const withheld = String(rowMath?.edge_withheld ?? '').trim().toLowerCase() === 'model_disagrees_market';
  if (withheld) {
    fail(`edge_below_min: ${rowId}`);
  } else {
    const evPct = resolveRowEvPercentage(rowMath);
    if (evPct === null || price === null) {
      skippedChecks.push(ENGINE_VETO_SKIP_EDGE);
    } else {
      const market = rowMath?.market ?? leg.market;
      const widthRaw = rowMath?.model_spread_a;
      const devigEnvelopeWidth =
        typeof widthRaw === 'number' && Number.isFinite(widthRaw) && widthRaw !== 0
          ? Math.abs(widthRaw)
          : undefined;
      const hurdle = computeDynamicEdgeHurdle({
        baseMinEdgePct: baseMinEdgeForMarket(market, price),
        market,
        americanOdds: price,
        devigEnvelopeWidth,
        lineupStatus: (rowMath?.lineup_status ?? undefined) as any,
        goalieStatus: (rowMath?.goalie_status ?? undefined) as any,
      });
      const gate = edgeGate(market, price, evPct, hurdle.hurdlePct);
      if (!gate.pass) {
        fail(gate.reason === 'edge_below_min' ? `edge_below_min: ${rowId}` : `edge_${gate.reason}: ${rowId}`);
      }
    }
  }

  return { failure, skippedChecks };
}

/** Applies the engine veto rules to shadow pick legs. Returns the first failing reason. */
export function applyEngineVetoRules(params: {
  legs: EngineVetoLegInput[];
  rowMath: ShadowRowMathDocument | null | undefined;
  snapshotData: unknown;
  movementsByRow?: Map<string, RowLineMovement> | null;
  now: Date;
}): EngineVetoResult {
  const nowMs = params.now.getTime();
  const signalsByEvent = readSnapshotEventSignals(params.snapshotData);
  const skippedChecksByRow: Record<string, EngineVetoSkippedCheck[]> = {};
  let failure: string | null = null;
  for (const leg of params.legs) {
    const result = evaluateOneLeg({
      leg,
      rowMath: params.rowMath,
      signalsByEvent,
      movementsByRow: params.movementsByRow,
      nowMs,
    });
    if (!failure && result.failure) failure = result.failure;
    if (result.skippedChecks.length > 0) {
      skippedChecksByRow[leg.rowId] = result.skippedChecks;
    }
  }
  return { failure, skippedChecksByRow };
}

/** Per-row engine veto result for prompts and critic guards (computed once from code). */
export function evaluateEngineVetoRows(params: {
  legs: EngineVetoLegInput[];
  rowMath: ShadowRowMathDocument | null | undefined;
  snapshotData: unknown;
  movementsByRow?: Map<string, RowLineMovement> | null;
  now: Date;
}): Map<string, EngineVetoLegResult> {
  const nowMs = params.now.getTime();
  const signalsByEvent = readSnapshotEventSignals(params.snapshotData);
  const out = new Map<string, EngineVetoLegResult>();
  for (const leg of params.legs) {
    out.set(leg.rowId.toUpperCase(), {
      ...evaluateOneLeg({
        leg,
        rowMath: params.rowMath,
        signalsByEvent,
        movementsByRow: params.movementsByRow,
        nowMs,
      }),
    });
  }
  return out;
}

export function formatEngineVetoResult(result: EngineVetoLegResult | undefined): string {
  if (!result) return 'pass';
  if (result.failure) return result.failure;
  if (result.skippedChecks.length > 0) return `pass (skippedChecks=${result.skippedChecks.join(',')})`;
  return 'pass';
}

export function buildEngineVetoRuleText(): string {
  return 'Engine veto precomputed per row (engineVeto, skippedChecks).';
}
