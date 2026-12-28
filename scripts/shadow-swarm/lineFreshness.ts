import { parseGameHeaders, type GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from '../../src/swarm/engine/unifiedDossier.ts';
import {
  extractRowOptions,
  type RowLineFreshness,
  type RowOptionEntry,
} from '../../src/swarm/tools/marketRowBinding.ts';
import type { RowLineMovement } from '../../src/swarm/tools/marketRowBinding.ts';
import type { ShadowSnapshot } from './adapter.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import {
  buildRowLineMovement,
  SHADOW_OPENING_LINE_MISSING,
  SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE,
  SHADOW_STEAM_MOVE_THRESHOLD_POINTS,
  SHADOW_STEAM_WINDOW_MINUTES,
} from './lineMovement.ts';
import {
  buildEngineVetoRuleText,
  ENGINE_LINE_STALE_MINUTES,
  evaluateEngineVetoRows,
  type EngineVetoLegInput,
  type EngineVetoLegResult,
} from './engineVeto.ts';
import type {
  ShadowRunFreshnessSummary,
  ShadowSeatFreshnessStats,
  ShadowSteamSummary,
} from './types.ts';

/** Single freshness threshold shared by proposer, Critic, and lock gates; reuses the engine stale-line constant. */
export const SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES = ENGINE_LINE_STALE_MINUTES;

export const SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE = 'age_unavailable' as const;
export const SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE = 'stale_line_age_unavailable' as const;

const ISO_LINE_TIMESTAMP_RX =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/i;

export interface ShadowBoardFreshness {
  thresholdMinutes: number;
  referenceTimeMs: number | null;
  referenceTime: string | null;
  rows: Map<string, RowLineFreshness>;
  movements: Map<string, RowLineMovement>;
  rowIds: string[];
  eventIdByRow: Map<string, string>;
  staleRowIds: string[];
  ageUnavailableRowIds: string[];
  steamRowIds: string[];
  steamAgainstLegRowIds: string[];
  steamForLegRowIds: string[];
  openingMissingRowIds: string[];
  oldestLineAgeMinutes: number | null;
  newestLineAgeMinutes: number | null;
  oldestEligibleLineAgeMinutes: number | null;
  newestEligibleLineAgeMinutes: number | null;
  /** Per-row engine veto result computed from frozen row math and snapshot signals. */
  engineVetoByRow?: Map<string, EngineVetoLegResult>;
}

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function parseLineIsoMs(value: unknown): number | null {
  const text = clean(value);
  if (!text) return null;
  const match = text.match(ISO_LINE_TIMESTAMP_RX);
  if (!match) return null;
  const ms = Date.parse(match[0]);
  return Number.isFinite(ms) ? ms : null;
}

const CHICAGO_SLATE_DATE = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function chicagoSlateDateFromMs(ms: number): string {
  return CHICAGO_SLATE_DATE.format(new Date(ms));
}

function sourceDateFromMs(ms: number): string {
  return chicagoSlateDateFromMs(ms);
}

export function extractMarketAsOf(market: unknown): string | null {
  const text = clean(market);
  if (!text) return null;
  const arrowIndex = text.search(/->\s*Current\s*:/i);
  const currentText = arrowIndex >= 0 ? text.slice(arrowIndex) : text;
  const matches = Array.from(currentText.matchAll(/\bas of\s+([^|]+?)(?=\s*(?:\||->|$))/gi));
  const raw = clean(matches[matches.length - 1]?.[1]);
  if (raw) return raw;
  if (arrowIndex >= 0) return null;
  const fallback = clean(text.match(/\bas of\s+([^|\n]+)/i)?.[1]);
  return fallback || null;
}

function asOfFromEntry(entry?: UnifiedGameDossierEntry): string | null {
  const explicit = clean(entry?.asOf);
  if (explicit) return explicit;
  return extractMarketAsOf(entry?.market);
}

function slateDateFromHeader(header?: GameHeader, fallbackSlateDate?: string | null): string | null {
  const fallback = clean(fallbackSlateDate);
  if (/^\d{4}-\d{2}-\d{2}$/.test(fallback)) return fallback;
  const commenceMs = parseLineIsoMs(header?.commence);
  if (commenceMs !== null) return sourceDateFromMs(commenceMs);
  return null;
}

export function buildRowLineFreshness(params: {
  placedLine: string;
  market?: string | null;
  asOf?: string | null;
  header?: GameHeader;
  slateDate?: string | null;
  referenceTimeMs?: number | null;
  thresholdMinutes?: number;
}): RowLineFreshness {
  const thresholdMinutes =
    typeof params.thresholdMinutes === 'number' && Number.isFinite(params.thresholdMinutes) && params.thresholdMinutes > 0
      ? params.thresholdMinutes
      : SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES;
  const market = clean(params.market);
  const rawAsOf = clean(params.asOf) || extractMarketAsOf(market) || null;
  const asOfMs = parseLineIsoMs(rawAsOf);
  const commenceMs = parseLineIsoMs(params.header?.commence);
  const sourceDate = asOfMs !== null ? sourceDateFromMs(asOfMs) : null;
  const slateDate = slateDateFromHeader(params.header, params.slateDate);
  const referenceMs =
    typeof params.referenceTimeMs === 'number' && Number.isFinite(params.referenceTimeMs)
      ? params.referenceTimeMs
      : Date.now();
  const ageMinutes =
    asOfMs !== null
      ? Math.max(0, Math.round((referenceMs - asOfMs) / 60000))
      : null;
  const base = {
    placedLine: clean(params.placedLine),
    asOf: rawAsOf,
    ageMinutes,
    sourceDate,
    slateDate,
    thresholdMinutes,
  };
  if (asOfMs === null) {
    return {
      ...base,
      ageStatus: 'age_unavailable',
      stale: true,
      reason: rawAsOf
        ? `${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}: line age unavailable: as-of timestamp is unparseable`
        : `${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}: line age unavailable: as-of timestamp is missing`,
    };
  }
  if (/\bSTALE\b/i.test(market)) {
    return { ...base, ageStatus: 'stale_market', stale: true, reason: 'snapshot market source is marked STALE' };
  }
  if (commenceMs !== null && asOfMs > commenceMs) {
    return { ...base, ageStatus: 'stale_date', stale: true, reason: 'snapshot source as-of is after event start' };
  }
  if (slateDate && sourceDate && sourceDate !== slateDate) {
    return {
      ...base,
      ageStatus: 'stale_date',
      stale: true,
      reason: `snapshot source date ${sourceDate} is not the slate date ${slateDate}`,
    };
  }
  if (commenceMs !== null && commenceMs - asOfMs > 24 * 60 * 60 * 1000) {
    return {
      ...base,
      ageStatus: 'stale_date',
      stale: true,
      reason: 'snapshot source is from another day (>24h before event)',
    };
  }
  if (ageMinutes !== null && ageMinutes > thresholdMinutes) {
    return {
      ...base,
      ageStatus: 'stale_age',
      stale: true,
      reason: `line age ${ageMinutes}m exceeds ${thresholdMinutes}m freshness threshold`,
    };
  }
  return {
    ...base,
    ageStatus: 'fresh',
    stale: false,
    reason: `line age fits ${thresholdMinutes}m threshold and source date matches slate date`,
  };
}

export function buildBoardFreshness(params: {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  rowMap?: Map<string, RowOptionEntry>;
  referenceTimeMs?: number | null;
  now?: Date | null;
  slateDate?: string | null;
}): ShadowBoardFreshness {
  const headers = params.headers || [];
  const entries = params.entries || [];
  const headerByEvent = new Map(
    headers.map((header) => [String(header.eventId || '').toLowerCase(), header] as const)
  );
  const entryByEvent = new Map(
    entries.map((entry) => [String(entry.eventId || '').toLowerCase(), entry] as const)
  );
  const rowText = new Map<string, { text: string; eventId: string }>();
  for (const header of headers) {
    for (const option of header.options || []) {
      const rowId = String(option.id || '').trim().toUpperCase();
      if (!/^R\d+$/.test(rowId)) continue;
      if (!rowText.has(rowId)) {
        rowText.set(rowId, { text: clean(option.text), eventId: String(header.eventId || '') });
      }
    }
  }
  for (const [rawRow, entry] of params.rowMap || []) {
    const rowId = String(rawRow || '').trim().toUpperCase();
    if (!/^R\d+$/.test(rowId)) continue;
    if (!rowText.has(rowId)) {
      rowText.set(rowId, { text: clean(entry.text), eventId: String(entry.eventId || '') });
    }
  }
  const rowIds = Array.from(rowText.keys()).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const referenceTimeMs =
    typeof params.referenceTimeMs === 'number' && Number.isFinite(params.referenceTimeMs)
      ? params.referenceTimeMs
      : params.now instanceof Date && Number.isFinite(params.now.getTime())
        ? params.now.getTime()
        : Date.now();
  const rows = new Map<string, RowLineFreshness>();
  const movements = new Map<string, RowLineMovement>();
  const eventIdByRow = new Map<string, string>();
  for (const rowId of rowIds) {
    const info = rowText.get(rowId)!;
    const header = headerByEvent.get(info.eventId.toLowerCase());
    const entry = entryByEvent.get(info.eventId.toLowerCase());
    const placedLine = clean(params.rowMap?.get(rowId)?.text) || info.text;
    const freshness = buildRowLineFreshness({
      placedLine,
      market: entry?.market,
      asOf: asOfFromEntry(entry),
      header,
      slateDate: params.slateDate,
      referenceTimeMs,
    });
    rows.set(rowId, freshness);
    const movement = buildRowLineMovement({
      placedLine,
      market: entry?.market,
      header,
      freshness,
    });
    movements.set(rowId, movement);
    eventIdByRow.set(rowId, info.eventId);
    const rowEntry = params.rowMap?.get(rowId);
    if (rowEntry) {
      rowEntry.lineFreshness = freshness;
      rowEntry.lineMovement = movement;
    }
  }
  const staleRowIds = rowIds.filter((rowId) => rows.get(rowId)?.stale === true);
  const ageUnavailableRowIds = rowIds.filter((rowId) => rows.get(rowId)?.ageMinutes === null);
  const steamRowIds = rowIds.filter((rowId) => movements.get(rowId)?.steam === true);
  const steamAgainstLegRowIds = rowIds.filter((rowId) => movements.get(rowId)?.steamAgainstLeg === true);
  const steamForLegRowIds = rowIds.filter((rowId) => movements.get(rowId)?.steamForLeg === true);
  const openingMissingRowIds = rowIds.filter(
    (rowId) => movements.get(rowId)?.opening.status === SHADOW_OPENING_LINE_MISSING
  );
  const computedAges = rowIds
    .map((rowId) => rows.get(rowId))
    .filter((item): item is RowLineFreshness => item !== undefined && item.ageMinutes !== null)
    .map((item) => item.ageMinutes as number);
  const eligibleAges = rowIds
    .map((rowId) => rows.get(rowId))
    .filter((item): item is RowLineFreshness => item !== undefined && !item.stale && item.ageMinutes !== null)
    .map((item) => item.ageMinutes as number);
  return {
    thresholdMinutes: SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
    referenceTimeMs,
    referenceTime: referenceTimeMs !== null ? new Date(referenceTimeMs).toISOString() : null,
    rows,
    movements,
    rowIds,
    eventIdByRow,
    staleRowIds,
    ageUnavailableRowIds,
    steamRowIds,
    steamAgainstLegRowIds,
    steamForLegRowIds,
    openingMissingRowIds,
    oldestLineAgeMinutes: computedAges.length > 0 ? Math.max(...computedAges) : null,
    newestLineAgeMinutes: computedAges.length > 0 ? Math.min(...computedAges) : null,
    oldestEligibleLineAgeMinutes: eligibleAges.length > 0 ? Math.max(...eligibleAges) : null,
    newestEligibleLineAgeMinutes: eligibleAges.length > 0 ? Math.min(...eligibleAges) : null,
  };
}

export function engineLegFromPlacedLine(
  rowId: string,
  eventId: string | null | undefined,
  placedLine: string
): EngineVetoLegInput {
  const text = clean(placedLine);
  const oddsMatch = text.match(/\(([+-]?\d{2,4})\)/g);
  const rawOdds = oddsMatch?.[oddsMatch.length - 1]?.match(/[+-]?\d{2,4}/)?.[0];
  const oddsAmerican = rawOdds ? Number(rawOdds) : null;
  const rest = text.replace(/\s*\([+-]?\d{2,4}\)\s*/g, ' ').trim();
  let market: string | null = null;
  let selection: string | null = rest || null;
  const marketMatch = rest.match(/^(SPR|SPREAD|ML|MONEYLINE|H2H|TOT|TOTAL|O\/U)\s+(.*)$/i);
  if (marketMatch) {
    market = marketMatch[1]!.toUpperCase();
    selection = marketMatch[2]!.trim() || null;
  }
  return {
    rowId,
    eventId: eventId || null,
    market,
    selection,
    oddsAmerican: oddsAmerican !== null && Number.isFinite(oddsAmerican) ? oddsAmerican : null,
  };
}

export function buildSnapshotBoardFreshness(
  snapshot: ShadowSnapshot,
  options: {
    rowMap?: Map<string, RowOptionEntry>;
    referenceTimeMs?: number | null;
    now?: Date | null;
    slateDate?: string | null;
  } = {}
): ShadowBoardFreshness {
  const headers = parseGameHeaders(snapshot.data, undefined);
  const entries = parseSnapshotUnifiedDossier(snapshot.data);
  const rowMap = options.rowMap || extractRowOptions([snapshot.data], headers);
  const board = buildBoardFreshness({
    headers,
    entries,
    rowMap,
    referenceTimeMs: options.referenceTimeMs,
    now: options.now,
    slateDate: options.slateDate,
  });
  const referenceMs =
    board.referenceTimeMs !== null && Number.isFinite(board.referenceTimeMs)
      ? board.referenceTimeMs
      : Date.now();
  const legs = board.rowIds.map((rowId) =>
    engineLegFromPlacedLine(
      rowId,
      board.eventIdByRow.get(rowId),
      board.rows.get(rowId)?.placedLine || ''
    )
  );
  const engineVetoByRow = evaluateEngineVetoRows({
    legs,
    rowMath: snapshot.rowMath ?? null,
    snapshotData: snapshot.data,
    movementsByRow: board.movements,
    now: new Date(referenceMs),
  });
  return { ...board, engineVetoByRow };
}

export function buildFreshnessRuleText(): string {
  return (
    `Line freshness rule: NEVER propose a row whose placed line has freshness status stale_age, stale_date, stale_market, or age_unavailable (named rejection ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}), ` +
    `or whose source date is not the slate date. Skip rows whose line age exceeds ${SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES} minutes. ` +
    `The value ${SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE} means the age cannot be computed and the line is rejected as ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}; never invent an age.`
  );
}

export function formatRowFreshnessLine(rowId: string, freshness: RowLineFreshness): string {
  const age = freshness.ageMinutes !== null ? `${freshness.ageMinutes}m` : SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE;
  const rejection =
    freshness.ageStatus === 'age_unavailable' ? ` ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}` : '';
  return (
    `${rowId}|${freshness.placedLine || 'line_unavailable'}|asOf ${freshness.asOf || 'unavailable'}|` +
    `ageMinutes ${age}|sourceDate ${freshness.sourceDate || 'unavailable'}|${freshness.ageStatus}${rejection}` +
    `${freshness.stale ? ' STALE_DO_NOT_PROPOSE' : ''}`
  );
}

export function formatBoardFreshnessPrompt(
  boardFreshness: ShadowBoardFreshness,
  options: { rowIds?: string[] } = {}
): string {
  const ids = (options.rowIds || boardFreshness.rowIds).filter((rowId) => boardFreshness.rows.has(rowId));
  if (ids.length === 0) return '';
  const groups = new Map<
    string,
    { eventId: string; freshness: RowLineFreshness; rowIds: string[] }
  >();
  for (const rowId of ids) {
    const freshness = boardFreshness.rows.get(rowId)!;
    const eventId = boardFreshness.eventIdByRow.get(rowId) || 'unassigned';
    const key = `${eventId}|${freshness.asOf}|${freshness.ageMinutes}|${freshness.sourceDate}|${freshness.ageStatus}|${freshness.stale}`;
    const existing = groups.get(key);
    if (existing) existing.rowIds.push(rowId);
    else groups.set(key, { eventId, freshness, rowIds: [rowId] });
  }
  const fmt = (value: number | null) =>
    value === null ? 'unavailable' : value > 0 ? `+${value}` : `${value}`;
  const movementToken = (rowId: string): string => {
    const movement = boardFreshness.movements?.get(rowId);
    if (!movement) return '';
    if (movement.opening.status === SHADOW_OPENING_LINE_MISSING) {
      return '[om]';
    }
    return (
      `[opening=${fmt(movement.opening.value)} current=${fmt(movement.current.value)} ` +
      `delta=${fmt(movement.delta)} direction=${movement.direction} steam=${movement.steam}` +
      `${movement.steam ? (movement.steamAgainstLeg ? ' steam_against_leg' : movement.steamForLeg ? ' steam_for_leg' : '') : ''}` +
      `${movement.steamUnavailableReason ? ` steamUnavailableReason=${movement.steamUnavailableReason}` : ''}]`
    );
  };
  const lines = Array.from(groups.values()).map((group) => {
    const f = group.freshness;
    const age = f.ageMinutes !== null ? `${f.ageMinutes}m` : SHADOW_LINE_FRESHNESS_AGE_UNAVAILABLE;
    const rows = group.rowIds
      .map((rowId) => {
        const base = f.stale ? `${rowId}:${age}:${f.ageStatus}:STALE_DO_NOT_PROPOSE` : `${rowId}:${age}`;
        return `${base}${movementToken(rowId)}`;
      })
      .join(' ');
    const rejection =
      f.ageStatus === 'age_unavailable' ? ` ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE}` : '';
    return (
      `${group.eventId} asOf=${f.asOf || 'unavailable'} sourceDate=${f.sourceDate || 'unavailable'} ` +
      `${age} ${f.ageStatus}${rejection}${f.stale ? ' STALE_DO_NOT_PROPOSE' : ''} rows: ${rows}`
    );
  });
  let engineSummary = '';
  if (boardFreshness.engineVetoByRow) {
    const failures: string[] = [];
    const skipped = new Set<string>();
    for (const rowId of ids) {
      const result = boardFreshness.engineVetoByRow.get(rowId);
      if (!result) continue;
      if (result.failure) failures.push(`${rowId} ${result.failure}`);
      for (const check of result.skippedChecks) skipped.add(check);
    }
    const failuresText = failures.length > 0 ? failures.join('; ') : 'none';
    engineSummary =
      `\nEngine veto: failures=${failuresText.length <= 100 ? failuresText : `${failuresText.slice(0, 97)}...`}; ` +
      `skipped=${skipped.size > 0 ? Array.from(skipped).join(',') : 'none'}.`;
  }
  return (
    `\n\nRow Freshness (threshold ${boardFreshness.thresholdMinutes}m; ` +
    `skip stale rows or sourceDate != slate date; age_unavailable = no age; ${SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE} = line rejected; current=row label; ` +
    `[om]=opening_missing,current=row label,delta=missing,direction=unknown,steam=false; ` +
    `present rows show opening,current,delta,direction,steam):\n` +
    `${lines.join('\n')}${engineSummary}\n${buildEngineVetoRuleText()}`
  );
}

export function filterScorecardForFreshness<T extends object>(
  scorecard: T,
  freshnessByRow: Map<string, RowLineFreshness>
): { scorecard: T; droppedRowIds: string[] } {
  const source = scorecard as Record<string, any>;
  const dropped = new Set<string>();
  const isStale = (row: unknown) => {
    const rowId = String(row || '').trim().toUpperCase();
    if (!rowId) return false;
    const stale = freshnessByRow.get(rowId)?.stale === true;
    if (stale) dropped.add(rowId);
    return stale;
  };
  const next: Record<string, any> = { ...source };
  if (Array.isArray(source.picks)) {
    next.picks = source.picks.filter((pick: any) => !isStale(typeof pick === 'string' ? pick : pick?.row));
  }
  if (source.parlay && Array.isArray(source.parlay.rows)) {
    const rows = source.parlay.rows.filter((row: unknown) => !isStale(row));
    if (rows.length === source.parlay.rows.length) {
      // Keep original parlay unchanged.
    } else if (rows.length >= 2) {
      next.parlay = { ...source.parlay, rows };
    } else {
      delete next.parlay;
    }
  }
  if (dropped.size > 0 && Array.isArray(next.picks) && next.picks.length === 0) {
    next.status = 'no_play';
  }
  if (dropped.size === 0) {
    return { scorecard, droppedRowIds: [] };
  }
  return {
    scorecard: next as T,
    droppedRowIds: Array.from(dropped).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))),
  };
}

export function seatFreshnessStats(
  boardFreshness: ShadowBoardFreshness,
  extras: { proposalRowsDropped?: number } = {}
): ShadowSeatFreshnessStats {
  return {
    thresholdMinutes: boardFreshness.thresholdMinutes,
    rowsInBoard: boardFreshness.rowIds.length,
    droppedForFreshness: boardFreshness.staleRowIds.length,
    droppedRowIds: [...boardFreshness.staleRowIds],
    proposalRowsDropped: extras.proposalRowsDropped ?? 0,
    oldestLineAgeMinutes: boardFreshness.oldestLineAgeMinutes,
    newestLineAgeMinutes: boardFreshness.newestLineAgeMinutes,
    oldestEligibleLineAgeMinutes: boardFreshness.oldestEligibleLineAgeMinutes,
    newestEligibleLineAgeMinutes: boardFreshness.newestEligibleLineAgeMinutes,
    ageUnavailableRows: boardFreshness.ageUnavailableRowIds.length,
    steamCount: boardFreshness.steamRowIds.length,
    missingOpeningLineCount: boardFreshness.openingMissingRowIds.length,
  };
}

function steamUnavailableReasons(
  boardFreshness: ShadowBoardFreshness
): Array<{ rowId: string; reason: string }> {
  return boardFreshness.rowIds.flatMap((rowId) => {
    const reason = boardFreshness.movements.get(rowId)?.steamUnavailableReason;
    return reason ? [{ rowId, reason }] : [];
  });
}

export function runFreshnessSummary(boardFreshness: ShadowBoardFreshness): ShadowRunFreshnessSummary {
  const staleReasons = boardFreshness.staleRowIds.flatMap((rowId) => {
    const freshness = boardFreshness.rows.get(rowId);
    if (!freshness) return [];
    return [{ rowId, ageStatus: freshness.ageStatus, reason: freshness.reason }];
  });
  const unavailableSteam = steamUnavailableReasons(boardFreshness);
  return {
    thresholdMinutes: boardFreshness.thresholdMinutes,
    referenceTime: boardFreshness.referenceTime,
    rowsInBoard: boardFreshness.rowIds.length,
    droppedForFreshness: boardFreshness.staleRowIds.length,
    staleRowIds: [...boardFreshness.staleRowIds],
    ageUnavailableRowIds: [...boardFreshness.ageUnavailableRowIds],
    staleReasons,
    oldestLineAgeMinutes: boardFreshness.oldestLineAgeMinutes,
    newestLineAgeMinutes: boardFreshness.newestLineAgeMinutes,
    oldestEligibleLineAgeMinutes: boardFreshness.oldestEligibleLineAgeMinutes,
    newestEligibleLineAgeMinutes: boardFreshness.newestEligibleLineAgeMinutes,
    ageUnavailableRows: boardFreshness.ageUnavailableRowIds.length,
    steamCount: boardFreshness.steamRowIds.length,
    steamUnavailableCount: unavailableSteam.length,
    steamUnavailableReasons: unavailableSteam,
    missingOpeningLineCount: boardFreshness.openingMissingRowIds.length,
  };
}

export function runSteamSummary(boardFreshness: ShadowBoardFreshness): ShadowSteamSummary {
  const unavailableSteam = steamUnavailableReasons(boardFreshness);
  return {
    thresholdPoints: SHADOW_STEAM_MOVE_THRESHOLD_POINTS,
    thresholdMoneyline: SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE,
    windowMinutes: SHADOW_STEAM_WINDOW_MINUTES,
    rowsInBoard: boardFreshness.rowIds.length,
    steamCount: boardFreshness.steamRowIds.length,
    steamRowIds: [...boardFreshness.steamRowIds],
    steamForLegCount: boardFreshness.steamForLegRowIds.length,
    steamForLegRowIds: [...boardFreshness.steamForLegRowIds],
    steamAgainstLegCount: boardFreshness.steamAgainstLegRowIds.length,
    steamAgainstLegRowIds: [...boardFreshness.steamAgainstLegRowIds],
    steamUnavailableCount: unavailableSteam.length,
    steamUnavailableRowIds: unavailableSteam.map((entry) => entry.rowId),
    steamUnavailableReasons: unavailableSteam,
    missingOpeningLineCount: boardFreshness.openingMissingRowIds.length,
    missingOpeningLineRowIds: [...boardFreshness.openingMissingRowIds],
  };
}
