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

function teamAliases(team: string): string[] {
  const words = clean(team)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return [];
  const aliases = new Set<string>([words.join(' ')]);
  if (words.length > 1) {
    aliases.add(words.map((word) => word[0] || '').join(''));
    aliases.add((words[0] || '').slice(0, 3));
    aliases.add(words[words.length - 1] || '');
  }
  if (words.length === 1) {
    aliases.add((words[0] || '').slice(0, 3));
  }
  return Array.from(aliases).filter((alias) => alias.length >= 2);
}

function sideMatchesTeam(team: string | undefined, sideText: string): boolean {
  if (!team || !sideText) return false;
  const haystack = ` ${clean(sideText).toLowerCase().replace(/[^a-z0-9\s]/g, ' ')} `;
  return teamAliases(team).some((alias) => haystack.includes(` ${alias} `));
}

function inferPickRole(params: {
  marketKind: string;
  side: string;
  label: string;
  header?: GameHeader;
}): 'home' | 'away' | 'over' | 'under' | undefined {
  const { marketKind, side, label, header } = params;
  const text = `${side} ${label}`;
  if (marketKind === 'total' || /\bTOT\b/i.test(label) || /\b(?:over|under)\b/i.test(side)) {
    if (/\b(?:over)\b/i.test(text) || /\bTOT\s*O\b/i.test(label)) return 'over';
    if (/\b(?:under)\b/i.test(text) || /\bTOT\s*U\b/i.test(label)) return 'under';
    if (/^\s*O\b/i.test(side) || /^\s*O\b/i.test(label.replace(/^\s*R\d+\s*:?\s*/i, '').replace(/^TOT\s*/i, ''))) return 'over';
    if (/^\s*U\b/i.test(side) || /^\s*U\b/i.test(label.replace(/^\s*R\d+\s*:?\s*/i, '').replace(/^TOT\s*/i, ''))) return 'under';
    return undefined;
  }
  if (!header) return undefined;
  const withoutNumber = text.replace(/[+-]?\d+(?:\.\d+)?/g, ' ');
  const homeMatch = sideMatchesTeam(header.home, withoutNumber);
  const awayMatch = sideMatchesTeam(header.away, withoutNumber);
  if (homeMatch && !awayMatch) return 'home';
  if (awayMatch && !homeMatch) return 'away';
  return undefined;
}

function inferSteamMovement(params: {
  market: string;
  marketKind: string;
  side: string;
  label: string;
  header?: GameHeader;
}): 'none' | 'for' | 'against' | 'unknown' {
  const { market, marketKind, side, label, header } = params;
  const steam = clean(market.match(/\bSteam:\s*([^|\n]+)/i)?.[1] || '');
  if (!steam) return 'unknown';
  if (/^(?:neutral|none|n\/a)\b/i.test(steam) || /\bno movement data\b/i.test(market)) {
    return 'none';
  }
  const toward = steam.match(/\bTOWARD\s+(home|away|over|under)\b/i);
  const against = steam.match(/\bAGAINST\s+(home|away|over|under)\b/i);
  let steamRole: 'home' | 'away' | 'over' | 'under' | undefined;
  if (toward?.[1]) {
    steamRole = toward[1].toLowerCase() as 'home' | 'away' | 'over' | 'under';
  } else if (against?.[1]) {
    const role = against[1].toLowerCase();
    steamRole =
      role === 'home' ? 'away' : role === 'away' ? 'home' : role === 'over' ? 'under' : 'over';
  }
  if (!steamRole) return 'unknown';
  const pickRole = inferPickRole({ marketKind, side, label, header });
  if (!pickRole) return 'unknown';
  const samePair =
    (pickRole === 'over' || pickRole === 'under') === (steamRole === 'over' || steamRole === 'under');
  if (!samePair) return 'unknown';
  return pickRole === steamRole ? 'for' : 'against';
}


/**
 * Binds one cited row to the snapshot market source. The row label is the line
 * the pick would be placed at; the snapshot dossier Market is the source it was
 * built from. Only matching, fresh sources can support a line-movement claim.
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
  const rawMovement = inferSteamMovement({ market, marketKind, side, label, header });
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
  const movement = movementInfo.steam
    ? movementInfo.steamForLeg
      ? 'for'
      : rawMovement === 'unknown'
        ? 'unknown'
        : rawMovement
    : rawMovement === 'unknown'
      ? 'unknown'
      : rawMovement;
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
        : movement === 'against'
          ? 'fresh source movement is against pick'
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
