import type { GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from '../../src/swarm/engine/unifiedDossier.ts';
import type { RowLineFreshness, RowOptionEntry } from '../../src/swarm/tools/marketRowBinding.ts';
import type { ShadowCriticLineCheck } from './types.ts';
import {
  buildBoardFreshness,
  buildRowLineFreshness,
  extractMarketAsOf,
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
} from './lineFreshness.ts';
import {
  buildRowLineMovement,
  SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE,
  SHADOW_STEAM_MOVE_THRESHOLD_POINTS,
  SHADOW_STEAM_WINDOW_MINUTES,
} from './lineMovement.ts';

export {
  SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
  SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE,
  SHADOW_STEAM_MOVE_THRESHOLD_POINTS,
  SHADOW_STEAM_WINDOW_MINUTES,
};

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}


function isMarketAvailable(market: string | undefined): boolean {
  const text = clean(market);
  return Boolean(text) && !/^(?:unavailable|none|n\/a|na|no data|unknown)$/i.test(text);
}

/**
 * Numeric tokens that bind a row label to the snapshot market source. Prefer the
 * line/spread/total number; moneyline labels with no outside number use the price.
 */
export function extractRowLineTokens(label: string): string[] {
  const text = clean(label);
  const mainTokens = new Set<string>();
  const withoutParens = text
    .replace(/\([^)]*\)/g, ' ')
    .replace(/^\s*R\d+\s*:?/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  for (const match of withoutParens.matchAll(/(?:^|\s)([+-]?\d+(?:\.\d+)?)(?=\s|$)/g)) {
    const token = match[1];
    if (token) mainTokens.add(token);
  }
  if (mainTokens.size > 0) return Array.from(mainTokens);
  const priceTokens = new Set<string>();
  for (const match of text.matchAll(/\(([+-]?\d{2,4})\)/g)) {
    const token = match[1];
    if (token) priceTokens.add(token);
  }
  return Array.from(priceTokens);
}

function marketHasTokens(market: string, tokens: string[]): boolean {
  if (tokens.length === 0) return false;
  const haystack = clean(market);
  return tokens.every((token) => {
    const rx = new RegExp(`(^|[^0-9.])${escapeRegex(token)}(?=$|[^0-9.])`);
    return rx.test(haystack);
  });
}

function selectSourceLine(market: string, tokens: string[]): string | null {
  const segments = clean(market).split(/\s*\|\s*/).filter(Boolean);
  const matching = segments.find((segment) => marketHasTokens(segment, tokens));
  if (matching) return matching;
  return segments.find((segment) => !/^(?:Steam|Divergence|Line history|as of|STALE)\b/i.test(segment)) || null;
}

function steamTextIsNeutral(market: string): boolean {
  const steam = clean(market.match(/\bSteam:\s*([^|\n]+)/i)?.[1] || '');
  if (!steam) return false;
  return /^(?:neutral|none|n\/a)\b/i.test(steam) || /\bno movement data\b/i.test(market);
}


/**
 * Binds one cited row to the snapshot market source. The row label is the line
 * the pick would be placed at; the snapshot dossier Market is the source it was
 * built from. Only matching, fresh sources can support a line-movement claim.
 * Steam direction comes only from the computed fresh line movement; dossier
 * Steam text alone is never reported as movement against a leg.
 */
export function buildCriticLineCheck(params: {
  row: string;
  label: string;
  marketKind: string;
  side: string;
  rowEntry?: RowOptionEntry;
  header?: GameHeader;
  entry?: UnifiedGameDossierEntry;
  freshness?: RowLineFreshness | null;
  referenceTimeMs?: number | null;
  slateDate?: string | null;
}): ShadowCriticLineCheck {
  const { label, marketKind, side, header, entry, rowEntry } = params;
  void params.row;
  void marketKind;
  const market = clean(entry?.market);
  const asOf = clean(entry?.asOf) || extractMarketAsOf(market) || null;
  const freshness =
    params.freshness ||
    rowEntry?.lineFreshness ||
    buildRowLineFreshness({
      placedLine: label,
      market,
      asOf,
      header,
      slateDate: params.slateDate,
      referenceTimeMs: params.referenceTimeMs,
      thresholdMinutes: SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES,
    });
  const tokens = extractRowLineTokens(label);
  const missingSource = !isMarketAvailable(market);
  const missingSourceCheck: ShadowCriticLineCheck = {
    status: 'stale_line_missing',
    movement: 'unknown',
    rowLine: label,
    sourceLine: null,
    sourceAsOf: asOf,
    reason: 'no snapshot Market source; named stale_line_missing; do not cite movement',
  };
  if (freshness.ageStatus === 'age_unavailable') {
    if (missingSource) return missingSourceCheck;
    const ageText = 'line age age_unavailable';
    return {
      status: 'stale_line_age_unavailable',
      movement: 'unknown',
      rowLine: label,
      sourceLine: null,
      sourceAsOf: asOf,
      reason: `${freshness.reason} (${ageText}); named stale_line_age_unavailable (age_unavailable), not movement`,
    };
  }
  if (freshness.stale) {
    const ageText = freshness.ageMinutes !== null ? `line age ${freshness.ageMinutes}m` : `line age ${freshness.ageStatus}`;
    return {
      status: 'stale_line_date',
      movement: 'unknown',
      rowLine: label,
      sourceLine: null,
      sourceAsOf: asOf,
      reason: `${freshness.reason} (${ageText}); named stale_line_date (${freshness.ageStatus}), not movement`,
    };
  }
  if (missingSource) return missingSourceCheck;
  if (!marketHasTokens(market, tokens)) {
    return {
      status: 'stale_line_mismatch',
      movement: 'unknown',
      rowLine: label,
      sourceLine: null,
      sourceAsOf: asOf,
      reason: 'row line is not in snapshot Market source; named stale_line_mismatch, not movement',
    };
  }
  const sourceLine = selectSourceLine(market, tokens);
  const movementInfo =
    rowEntry?.lineMovement ||
    buildRowLineMovement({
      placedLine: label,
      market,
      header,
      freshness,
    });
  const asOfLabel = asOf ? `as of ${asOf}` : 'as-of not recorded';
  const fmt = (value: number | null) =>
    value === null ? 'opening_missing' : value > 0 ? `+${value}` : `${value}`;
  if (movementInfo.steam && movementInfo.steamAgainstLeg) {
    return {
      status: 'steam_against_leg',
      movement: 'against',
      rowLine: label,
      sourceLine,
      sourceAsOf: asOf,
      reason:
        `steam_against_leg: ${movementInfo.steamReason}; opening ${fmt(movementInfo.opening.value)} ` +
        `current ${fmt(movementInfo.current.value)} delta ${fmt(movementInfo.delta)} against ${side} leg ` +
        `(threshold ${movementInfo.steamThreshold} in ${SHADOW_STEAM_WINDOW_MINUTES}m)`,
    };
  }
  const movement: ShadowCriticLineCheck['movement'] = movementInfo.steam
    ? movementInfo.steamForLeg
      ? 'for'
      : 'unknown'
    : steamTextIsNeutral(market)
      ? 'none'
      : 'unknown';
  if (movementInfo.steam) {
    return {
      status: 'matched',
      movement,
      rowLine: label,
      sourceLine,
      sourceAsOf: asOf,
      reason:
        `row line matches snapshot source; ${asOfLabel}; steam ${movement === 'for' ? 'for' : 'not against'} pick side ` +
        `(opening ${fmt(movementInfo.opening.value)} current ${fmt(movementInfo.current.value)} ` +
        `delta ${fmt(movementInfo.delta)} threshold ${movementInfo.steamThreshold} within ${SHADOW_STEAM_WINDOW_MINUTES}m)`,
    };
  }
  const movementNote =
    movement === 'none'
      ? 'no movement against pick'
      : movement === 'for'
        ? 'source movement favors pick side'
        : 'movement unknown; do not infer outside lines';
  return {
    status: 'matched',
    movement,
    rowLine: label,
    sourceLine,
    sourceAsOf: asOf,
    reason: `row line matches snapshot source; ${asOfLabel}; ${movementNote}`,
  };
}

export function buildCriticRowLineChecks(params: {
  citedRows: string[];
  rowMap: Map<string, RowOptionEntry>;
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  marketByRow: Map<string, string>;
  sideByRow: Map<string, string>;
  referenceTimeMs?: number | null;
  slateDate?: string | null;
}): Map<string, ShadowCriticLineCheck> {
  const headerById = new Map(
    (params.headers || []).map((header) => [String(header.eventId || '').toLowerCase(), header])
  );
  const entryById = new Map(
    (params.entries || []).map((entry) => [String(entry.eventId || '').toLowerCase(), entry])
  );
  const boardFreshness = buildBoardFreshness({
    headers: params.headers,
    entries: params.entries,
    rowMap: params.rowMap,
    referenceTimeMs: params.referenceTimeMs,
    slateDate: params.slateDate,
  });
  const checks = new Map<string, ShadowCriticLineCheck>();
  for (const rawRow of params.citedRows || []) {
    const row = String(rawRow || '').trim().toUpperCase();
    if (!row) continue;
    const rowEntry = params.rowMap.get(row);
    const eventId = String(rowEntry?.eventId || '').toLowerCase();
    const header = eventId ? headerById.get(eventId) : undefined;
    const entry = eventId ? entryById.get(eventId) : undefined;
    checks.set(
      row,
      buildCriticLineCheck({
        row,
        label: clean(rowEntry?.text || row),
        marketKind: clean(params.marketByRow.get(row) || '').toLowerCase(),
        side: clean(params.sideByRow.get(row) || ''),
        rowEntry,
        header,
        entry,
        freshness: rowEntry?.lineFreshness || boardFreshness.rows.get(row),
        referenceTimeMs: boardFreshness.referenceTimeMs,
        slateDate: params.slateDate,
      })
    );
  }
  return checks;
}
