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
  steamToward: Set<string>;
  steamAgainst: Set<string>;
}

function emptySignals(): SnapshotEventSignals {
  return { lineTimestamps: [], steamToward: new Set(), steamAgainst: new Set() };
}

function parseSteamLine(line: string): { toward: Set<string>; against: Set<string> } {
  const toward = new Set<string>();
  const against = new Set<string>();
  for (const part of line.replace(/^Steam:\s*/i, '').split('|')) {
    for (const match of part.matchAll(/\b(TOWARD|AGAINST)\s+(home|away|over|under)\b/gi)) {
      const direction = match[1]!.toLowerCase();
      const side = match[2]!.toLowerCase();
      if (direction === 'toward') toward.add(side);
      else against.add(side);
    }
  }
  return { toward, against };
}

/** Reads per-event line timestamps and steam direction from snapshot dossier text. */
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
  const addSteam = (eventId: string, steamText: string) => {
    const parsed = parseSteamLine(steamText);
    const entry = ensure(eventId);
    for (const side of parsed.toward) entry.steamToward.add(side);
    for (const side of parsed.against) entry.steamAgainst.add(side);
  };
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
      const steamStart = line.search(/\bSteam:\s*/i);
      if (steamStart >= 0) addSteam(currentEvent, line.slice(steamStart));
      continue;
    }
    if (/^Steam:/i.test(line) && currentEvent) {
      addSteam(currentEvent, line);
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

function sideForLeg(leg: EngineVetoLegInput, rowMath: ShadowRowMath | null): string | null {
  const rawSide = String(rowMath?.side ?? '').trim().toLowerCase();
  if (rawSide === 'home' || rawSide === 'away' || rawSide === 'over' || rawSide === 'under') {
    return rawSide;
  }
  const selection = String(leg.selection ?? '').trim().toLowerCase();
  if (/\bover\b/.test(selection) || /^\s*(?:tot\s*)?o\b/.test(selection)) return 'over';
  if (/\bunder\b/.test(selection) || /^\s*(?:tot\s*)?u\b/.test(selection)) return 'under';
  return null;
}

function marketIsMoneyline(market: unknown): boolean {
  const m = String(market ?? '').trim().toLowerCase();
  return m === 'moneyline' || m === 'h2h' || m === 'ml';
}

function isContraSteamLeg(
  leg: EngineVetoLegInput,
  rowMath: ShadowRowMath | null,
  signals: SnapshotEventSignals | undefined
): boolean {
  if (leg.isSteamMove === true && leg.steamDirection === 'against_pick') return true;
  if (!signals) return false;
  const side = sideForLeg(leg, rowMath);
  if (side && signals.steamAgainst.has(side)) return true;
  return false;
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

  // 2. Steam: engine rule is sharp money against the picked side.
  if (isContraSteamLeg(leg, rowMath, signals)) {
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

  // 4. Edge hurdle: engine edgeGate with the dynamic hurdle. Missing EV or price skips only this check.
  const evRaw = rowMath?.ev_percentage;
  const evPct = typeof evRaw === 'number' && Number.isFinite(evRaw) ? evRaw : null;
  const priceRaw = rowMath?.price_american ?? leg.oddsAmerican;
  const price = typeof priceRaw === 'number' && Number.isFinite(priceRaw) ? priceRaw : null;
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

  return { failure, skippedChecks };
}

/** Applies the engine veto rules to shadow pick legs. Returns the first failing reason. */
export function applyEngineVetoRules(params: {
  legs: EngineVetoLegInput[];
  rowMath: ShadowRowMathDocument | null | undefined;
  snapshotData: unknown;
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
  now: Date;
}): Map<string, EngineVetoLegResult> {
  const nowMs = params.now.getTime();
  const signalsByEvent = readSnapshotEventSignals(params.snapshotData);
  const out = new Map<string, EngineVetoLegResult>();
  for (const leg of params.legs) {
    out.set(leg.rowId.toUpperCase(), {
      ...evaluateOneLeg({ leg, rowMath: params.rowMath, signalsByEvent, nowMs }),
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
