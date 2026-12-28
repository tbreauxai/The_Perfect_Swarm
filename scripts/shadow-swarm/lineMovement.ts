import type { GameHeader } from '../../src/swarm/context/gameHeaders.ts';
import type {
  RowLineFreshness,
  RowLineMovement,
  RowLineMovementKind,
  RowLineMovementQuote,
} from '../../src/swarm/tools/marketRowBinding.ts';

/**
 * Shared steam constants. Proposer prompts, Critic line checks, and report
 * summaries all read these values; no other module keeps a numeric copy.
 */
export const SHADOW_STEAM_MOVE_THRESHOLD_POINTS = 1.0;
export const SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE = 20;
export const SHADOW_STEAM_WINDOW_MINUTES = 30;
export const SHADOW_STEAM_SPREAD_THRESHOLD_POINTS = SHADOW_STEAM_MOVE_THRESHOLD_POINTS;
export const SHADOW_STEAM_TOTAL_THRESHOLD_POINTS = SHADOW_STEAM_MOVE_THRESHOLD_POINTS;
export const SHADOW_STEAM_ML_THRESHOLD_AMERICAN = SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE;
export const SHADOW_STEAM_THRESHOLD_POINTS = SHADOW_STEAM_MOVE_THRESHOLD_POINTS;
export const SHADOW_STEAM_THRESHOLD_MONEYLINE = SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE;

export const SHADOW_OPENING_LINE_MISSING = 'opening_missing' as const;
export const SHADOW_OPENING_AS_OF_MISSING = 'opening_as_of_missing' as const;
export const SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME = 'steam_unavailable_missing_opening_time' as const;
export const SHADOW_STEAM_UNAVAILABLE_UNUSABLE_OPENING_TIME = 'steam_unavailable_unusable_opening_time' as const;
export const SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME = 'steam_unavailable_stale_opening_time' as const;
export const SHADOW_STEAM_UNAVAILABLE_MISSING_CURRENT_TIME = 'steam_unavailable_missing_current_time' as const;

const ISO_RX = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})/i;

function clean(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** Timestamp parser only; line age always comes from RowLineFreshness. */
function parseTimestampMs(value: unknown): number | null {
  const match = clean(value).match(ISO_RX);
  if (!match) return null;
  const ms = Date.parse(match[0]);
  return Number.isFinite(ms) ? ms : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function approx(a: number | null, b: number | null): boolean {
  return a !== null && b !== null && Math.abs(a - b) < 0.005;
}

function normalizeTeamWords(team: string): string[] {
  return clean(team)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

function teamAliases(team: string | undefined): string[] {
  const words = normalizeTeamWords(team || '');
  if (words.length === 0) return [];
  const aliases = new Set<string>([words.join(' ')]);
  if (words.length > 1) {
    aliases.add(words.map((word) => word[0] || '').join(''));
    aliases.add((words[0] || '').slice(0, 3));
    aliases.add(words[words.length - 1] || '');
  } else {
    aliases.add((words[0] || '').slice(0, 3));
  }
  return Array.from(aliases).filter((alias) => alias.length >= 2);
}

function textMatchesTeam(team: string | undefined, text: string): boolean {
  if (!team || !text) return false;
  const haystack = ` ${clean(text).toLowerCase().replace(/[^a-z0-9\s]/g, ' ')} `;
  return teamAliases(team).some((alias) => haystack.includes(` ${alias} `));
}

export function marketKindFromLabel(label: string): RowLineMovementKind {
  const text = clean(label).replace(/^R\d+\s*:?\s*/i, '');
  if (/^(?:TOT|TOTAL|O\/U|OVER|UNDER)\b/i.test(text) || /\bTOT\s*[OU]\b/i.test(text)) return 'total';
  if (/^(?:ML|MONEYLINE|H2H)\b/i.test(text) || /\bML\b/i.test(text)) return 'moneyline';
  if (/^(?:SPR|SPREAD)\b/i.test(text) || /\b(?:SPR|SPREAD)\b/i.test(text)) return 'spread';
  return 'unknown';
}

export function steamThresholdForKind(kind: RowLineMovementKind): number {
  if (kind === 'moneyline') return SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE;
  return SHADOW_STEAM_MOVE_THRESHOLD_POINTS;
}

export function buildMovementRuleText(): string {
  return (
    `Steam rule: |delta| > ${SHADOW_STEAM_MOVE_THRESHOLD_POINTS} points ` +
    `(> ${SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE} ML) within ${SHADOW_STEAM_WINDOW_MINUTES} minutes => steam; ` +
    `opening_missing = named missing (never zero or current); steam_against_leg must be vetoed.`
  );
}

function stripQuoteMeta(text: string): string {
  return clean(
    text
      .replace(/^Open\s*:\s*/i, '')
      .replace(/^Current\s*:\s*/i, '')
      .replace(/^Line\s*:\s*/i, '')
      .replace(/\bas of\s+[^|,;)]*(?:\([^)]*\))?/gi, ' ')
      .replace(/\b(?:source|book)\s*[:=]\s*[^|,;)]+/gi, ' ')
      .replace(/\bSTALE:[^|]+/gi, ' ')
  )
    .replace(/^[,;|\s]+|[,;|\s]+$/g, '')
    .trim();
}

function extractQuoteMeta(text: string): { asOf: string | null; source: string | null; cleanText: string } {
  const raw = clean(text);
  const asOfMatch = raw.match(new RegExp(`\\bas of\\s+(${ISO_RX.source})`, 'i')) || raw.match(ISO_RX);
  const asOf = asOfMatch?.[1] || asOfMatch?.[0] || null;
  const sourceMatch = raw.match(/\b(?:source|book)\s*[:=]\s*([^|,;)]+)/i);
  const source = sourceMatch ? clean(sourceMatch[1]) : null;
  return { asOf, source, cleanText: stripQuoteMeta(raw) };
}

interface RowIdentity {
  marketKind: RowLineMovementKind;
  side: 'home' | 'away' | 'over' | 'under' | 'unknown';
  team?: string;
  currentValue: number | null;
  label: string;
}

function numericTokensOutsideParens(text: string): number[] {
  const withoutParens = text.replace(/\([^)]*\)/g, ' ');
  const out: number[] = [];
  for (const match of withoutParens.matchAll(/[+-]?\d+(?:\.\d+)?/g)) {
    const n = Number(match[0]);
    if (Number.isFinite(n)) out.push(n);
  }
  return out;
}

function extractPlacedValue(label: string, kind: RowLineMovementKind): number | null {
  const text = clean(label).replace(/^R\d+\s*:?\s*/i, '');
  if (kind === 'moneyline') {
    const paren = text.match(/\(\s*([+-]?\d{2,4})\s*\)/);
    if (paren) {
      const n = Number(paren[1]);
      if (Number.isFinite(n)) return n;
    }
    const signed = Array.from(text.matchAll(/(?:^|\s)([+-]\d{2,4})(?=\s|$)/g))
      .map((match) => Number(match[1]))
      .filter((n) => Number.isFinite(n));
    return signed.length > 0 ? signed[signed.length - 1]! : null;
  }
  if (kind === 'total') {
    const body = text.replace(/^.*?\b(?:TOT|TOTAL|O\/U)\s*/i, '');
    const overUnder = body.match(/^(?:O|U|OVER|UNDER)\s*([+-]?\d+(?:\.\d+)?)/i);
    if (overUnder) {
      const n = Number(overUnder[1]);
      if (Number.isFinite(n)) return n;
    }
    const nums = numericTokensOutsideParens(body);
    return nums.length > 0 ? nums[nums.length - 1]! : null;
  }
  if (kind === 'spread') {
    const body = text.replace(/^(?:SPR|SPREAD)\s*/i, '');
    const nums = numericTokensOutsideParens(body);
    return nums.length > 0 ? nums[nums.length - 1]! : null;
  }
  return null;
}

function buildRowIdentity(label: string, header?: GameHeader): RowIdentity {
  const text = clean(label);
  const kind = marketKindFromLabel(text);
  const currentValue = extractPlacedValue(text, kind);
  if (kind === 'total') {
    const overUnder =
      /\bTOT\s*O\b/i.test(text) ||
      /\bOVER\b/i.test(text) ||
      /\b(?:TOT|TOTAL|O\/U)\s+O\b/i.test(text)
        ? 'over'
        : /\bTOT\s*U\b/i.test(text) ||
            /\bUNDER\b/i.test(text) ||
            /\b(?:TOT|TOTAL|O\/U)\s+U\b/i.test(text)
          ? 'under'
          : 'unknown';
    return { marketKind: kind, side: overUnder, currentValue, label: text };
  }
  let side: RowIdentity['side'] = 'unknown';
  let team: string | undefined;
  const sansNumbers = text
    .replace(/^R\d+\s*:?\s*/i, '')
    .replace(/^(?:SPR|SPREAD|ML|MONEYLINE|H2H|TOT|TOTAL)\s*/i, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[+-]?\d+(?:\.\d+)?/g, ' ')
    .trim();
  if (header) {
    const homeMatch = textMatchesTeam(header.home, sansNumbers);
    const awayMatch = textMatchesTeam(header.away, sansNumbers);
    if (homeMatch && !awayMatch) {
      side = 'home';
      team = header.home;
    } else if (awayMatch && !homeMatch) {
      side = 'away';
      team = header.away;
    }
  }
  if (side === 'unknown') {
    if (/\bhome\b/i.test(sansNumbers)) side = 'home';
    else if (/\baway\b/i.test(sansNumbers)) side = 'away';
  }
  if (side === 'home') team = team || header?.home;
  if (side === 'away') team = team || header?.away;
  return { marketKind: kind, side, team, currentValue, label: text };
}

function chunkMatchesIdentity(chunk: string, identity: RowIdentity, header?: GameHeader): boolean {
  const text = clean(chunk);
  if (identity.marketKind === 'total') {
    if (identity.side === 'over') return /\b(?:O|OVER|TOT\s*O)\b/i.test(text);
    if (identity.side === 'under') return /\b(?:U|UNDER|TOT\s*U)\b/i.test(text);
    return true;
  }
  if (identity.side === 'home') {
    if (/\bhome\b/i.test(text)) return true;
    if (header && textMatchesTeam(header.home, text)) return true;
  }
  if (identity.side === 'away') {
    if (/\baway\b/i.test(text)) return true;
    if (header && textMatchesTeam(header.away, text)) return true;
  }
  if (identity.team && textMatchesTeam(identity.team, text)) return true;
  return false;
}

function extractSideChunk(text: string, identity: RowIdentity, header?: GameHeader): string | null {
  const cleaned = clean(text);
  if (!cleaned) return null;
  const chunks = cleaned.split(/\s*\/\s*/).map((chunk) => chunk.trim()).filter(Boolean);
  if (chunks.length === 0) return null;
  const matched = chunks.find((chunk) => chunkMatchesIdentity(chunk, identity, header));
  if (matched) return matched;
  if (chunks.length === 1) return chunks[0]!;
  return null;
}

function extractQuoteValue(
  text: string,
  identity: RowIdentity,
  header?: GameHeader
): { value: number | null; line: string | null } {
  const raw = clean(text);
  if (!raw) return { value: null, line: null };
  const rawChunks = raw.split(/\s*\/\s*/).map((chunk) => chunk.trim()).filter(Boolean);
  const sideChunk = extractSideChunk(raw, identity, header);
  if (!sideChunk && rawChunks.length > 1) return { value: null, line: null };
  const sourceText = sideChunk || raw;
  const line = stripQuoteMeta(sourceText) || null;
  if (identity.marketKind === 'moneyline') {
    const mlHome = raw.match(/\bml_home\b[^/|]*?([+-]\d{2,4})/i);
    const mlAway = raw.match(/\bml_away\b[^/|]*?([+-]\d{2,4})/i);
    if (identity.side === 'home' && mlHome) {
      const n = Number(mlHome[1]);
      return { value: Number.isFinite(n) ? n : null, line: line || stripQuoteMeta(mlHome[0]) || null };
    }
    if (identity.side === 'away' && mlAway) {
      const n = Number(mlAway[1]);
      return { value: Number.isFinite(n) ? n : null, line: line || stripQuoteMeta(mlAway[0]) || null };
    }
    const paren = sourceText.match(/\(\s*([+-]?\d{2,4})\s*\)/);
    if (paren) {
      const n = Number(paren[1]);
      if (Number.isFinite(n)) return { value: n, line };
    }
    const signed = Array.from(sourceText.matchAll(/(?:^|\s)([+-]\d{2,4})(?=\s|$)/g))
      .map((match) => Number(match[1]))
      .filter((n) => Number.isFinite(n));
    if (signed.length > 0) return { value: signed[signed.length - 1]!, line };
    return { value: null, line };
  }
  if (identity.marketKind === 'total') {
    const withoutParens = sourceText.replace(/\([^)]*\)/g, ' ');
    const marked = withoutParens.match(/\b(?:O|U|OVER|UNDER|TOTAL)\s*([+-]?\d+(?:\.\d+)?)/i);
    if (marked) {
      const n = Number(marked[1]);
      if (Number.isFinite(n)) return { value: n, line };
    }
    const nums = numericTokensOutsideParens(withoutParens);
    return { value: nums.length > 0 ? nums[nums.length - 1]! : null, line };
  }
  if (identity.marketKind === 'spread') {
    const withoutParens = sourceText.replace(/\([^)]*\)/g, ' ').trim();
    const nums = numericTokensOutsideParens(withoutParens);
    if (nums.length > 0) return { value: nums[nums.length - 1]!, line };
    return { value: null, line };
  }
  return { value: null, line };
}

function segmentMarketKind(text: string): RowLineMovementKind | null {
  const value = clean(text);
  if (/^(?:ML|MONEYLINE|H2H)\b/i.test(value) || /\bML\b/i.test(value)) return 'moneyline';
  if (/^(?:TOT|TOTAL|O\/U)\b/i.test(value) || /\bTOT\b/i.test(value)) return 'total';
  if (/^(?:SPR|SPREAD)\b/i.test(value) || /\b(?:SPR|SPREAD)\b/i.test(value)) return 'spread';
  return null;
}

function isPlausibleOpeningValue(
  kind: RowLineMovementKind,
  open: number,
  current: number | null
): boolean {
  if (!Number.isFinite(open)) return false;
  if (kind === 'total') {
    if (open <= 0) return false;
    if (current !== null && Math.abs(open - current) > 150) return false;
    return true;
  }
  if (kind === 'moneyline') {
    return Math.abs(open) >= 100 && Math.abs(open) <= 2000;
  }
  if (kind === 'spread') {
    if (Math.abs(open) > 100) return false;
    if (current !== null && Math.abs(open - current) > 100) return false;
    return true;
  }
  return false;
}

function inferSideHint(text: string, header?: GameHeader): 'home' | 'away' | 'over' | 'under' | null {
  const value = clean(text);
  if (!value) return null;
  const hasHomeWord = /\bhome\b/i.test(value);
  const hasAwayWord = /\baway\b/i.test(value);
  if (hasHomeWord && !hasAwayWord) return 'home';
  if (hasAwayWord && !hasHomeWord) return 'away';
  const hasOver = /\b(?:over|O\/U\s*O|TOT\s*O)\b/i.test(value);
  const hasUnder = /\b(?:under|O\/U\s*U|TOT\s*U)\b/i.test(value);
  if (hasOver && !hasUnder) return 'over';
  if (hasUnder && !hasOver) return 'under';
  if (header) {
    const homeMatch = textMatchesTeam(header.home, value);
    const awayMatch = textMatchesTeam(header.away, value);
    if (homeMatch && !awayMatch) return 'home';
    if (awayMatch && !homeMatch) return 'away';
  }
  return null;
}

function extractOpenAndCurrentSegments(market: string): {
  openText: string | null;
  currentText: string | null;
  plainSegments: string[];
} {
  const text = clean(market);
  const plainSegments = text.split(/\s*\|\s*/).map((segment) => segment.trim()).filter(Boolean);
  const arrow = text.match(/\bOpen\s*:\s*([\s\S]*?)\s*->\s*Current\s*:\s*([\s\S]*?)(?=\s*\||$)/i);
  if (arrow) {
    return {
      openText: clean(arrow[1]),
      currentText: clean(arrow[2]),
      plainSegments,
    };
  }
  const openSegment = plainSegments.find((segment) => /^Open\s*:/i.test(segment)) || null;
  const currentSegment =
    plainSegments.find((segment) => /^Current\s*:/i.test(segment)) ||
    plainSegments.find((segment) => /^Line\s*:/i.test(segment)) ||
    null;
  if (openSegment && /\bCurrent\s*:/i.test(openSegment)) {
    const split = openSegment.match(/^Open\s*:\s*([\s\S]*?)\s*->\s*Current\s*:\s*([\s\S]*)$/i);
    if (split) {
      return { openText: clean(split[1]), currentText: clean(split[2]), plainSegments };
    }
  }
  if (openSegment) {
    return {
      openText: clean(openSegment.replace(/^Open\s*:\s*/i, '')),
      currentText: currentSegment ? clean(currentSegment.replace(/^(?:Current|Line)\s*:\s*/i, '')) : null,
      plainSegments,
    };
  }
  return {
    openText: null,
    currentText: currentSegment ? clean(currentSegment.replace(/^(?:Current|Line)\s*:\s*/i, '')) : null,
    plainSegments,
  };
}

function chooseOpeningFromPair(
  open: number,
  current: number,
  identity: RowIdentity,
  currentValue: number | null
): number | null {
  const kind = identity.marketKind;
  if (approx(current, currentValue)) return open;
  if (kind === 'spread' && currentValue !== null && approx(-current, currentValue)) {
    return open === 0 ? 0 : -open;
  }
  if (kind === 'moneyline' && currentValue !== null && approx(current, currentValue)) return open;
  if (currentValue === null) return open;
  if (kind === 'total' && approx(current, currentValue)) return open;
  return null;
}

function extractFallbackOpening(
  market: string,
  identity: RowIdentity,
  header?: GameHeader
): { value: number | null; line: string | null; asOf: string | null; source: string | null } | null {
  const text = clean(market);
  if (!text) return null;
  const pairs = Array.from(
    text.matchAll(
      /([+-]?\d+(?:\.\d+)?)\s*->\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([+-]?\d+(?:\.\d+)?)\s*(?:pts?|pt|pp|implied))?/gi
    )
  );
  for (const pair of pairs) {
    const open = Number(pair[1]);
    const current = Number(pair[2]);
    if (!Number.isFinite(open) || !Number.isFinite(current)) continue;
    if (identity.marketKind === 'spread' && (Math.abs(open) >= 100 || Math.abs(current) >= 100)) continue;
    const chosen = chooseOpeningFromPair(open, current, identity, identity.currentValue);
    if (chosen !== null) {
      return {
        value: chosen,
        line: `${chosen}`,
        asOf: null,
        source: 'snapshot_market_open_from_steam',
      };
    }
  }
  const moved = Array.from(
    text.matchAll(/\bmoved\s+from\s+([+-]?\d+(?:\.\d+)?)\s+to\s+([+-]?\d+(?:\.\d+)?)/gi)
  );
  for (const pair of moved) {
    const open = Number(pair[1]);
    const current = Number(pair[2]);
    if (!Number.isFinite(open) || !Number.isFinite(current)) continue;
    const chosen = chooseOpeningFromPair(open, current, identity, identity.currentValue);
    if (chosen !== null) {
      return {
        value: chosen,
        line: stripQuoteMeta(pair[0]) || `${chosen}`,
        asOf: null,
        source: 'snapshot_market_open_from_move_text',
      };
    }
  }
  void header;
  return null;
}

function missingOpeningQuote(): RowLineMovementQuote {
  return {
    line: null,
    value: null,
    asOf: null,
    asOfStatus: SHADOW_OPENING_LINE_MISSING,
    source: null,
    status: SHADOW_OPENING_LINE_MISSING,
    missing: SHADOW_OPENING_LINE_MISSING,
  };
}

function extractExplicitOpeningAsOf(market: string): string | null {
  const text = clean(market);
  const match =
    text.match(new RegExp(`\\bopen(?:ing)?(?:\\s+line)?\\s+as\\s+of\\s+(${ISO_RX.source})`, 'i')) ||
    text.match(new RegExp(`\\bopen(?:ing)?[^|]{0,80}\\(\\s*as\\s+of\\s+(${ISO_RX.source})\\s*\\)`, 'i'));
  return match?.[1] || null;
}

export function buildRowLineMovement(params: {
  placedLine: string;
  market?: string | null;
  header?: GameHeader;
  freshness: RowLineFreshness;
}): RowLineMovement {
  const placedLine = clean(params.placedLine);
  const market = clean(params.market);
  const freshness = params.freshness;
  const identity = buildRowIdentity(placedLine, params.header);
  const marketAvailable = Boolean(market) && !/^(?:unavailable|none|n\/a|na|no data|unknown)$/i.test(market);
  const { openText, currentText, plainSegments } = extractOpenAndCurrentSegments(market);
  const currentQuoteText =
    currentText ||
    plainSegments.find((segment) => {
      if (/^(?:Steam|Divergence|Line history|as of|STALE|Open)\b/i.test(segment)) return false;
      if (!/\b(?:SPR|ML|TOT|SPREAD|MONEYLINE|TOTAL|Open|Current|Line)\b/i.test(segment)) return false;
      return Boolean(extractSideChunk(segment, identity, params.header));
    }) ||
    null;
  const currentFromMarket = currentQuoteText
    ? extractQuoteValue(currentQuoteText, identity, params.header)
    : { value: null, line: null };
  const currentValue = identity.currentValue ?? currentFromMarket.value ?? null;
  const currentSource = marketAvailable && currentQuoteText
    ? extractQuoteMeta(currentQuoteText).source || 'snapshot_market_current'
    : 'row_placed_line';
  const currentQuote: RowLineMovementQuote = {
    line: placedLine || currentFromMarket.line,
    value: currentValue,
    asOf: freshness.asOf,
    asOfStatus: freshness.asOf ? 'present' : 'age_unavailable',
    source: currentSource,
    status: currentValue === null && !placedLine ? 'current_missing' : 'present',
    missing: null,
  };
  if (currentQuote.status === 'current_missing') {
    currentQuote.asOfStatus = 'age_unavailable';
  }

  let openingQuote = missingOpeningQuote();
  if (marketAvailable) {
    if (openText) {
      const openMeta = extractQuoteMeta(openText);
      const openKind = segmentMarketKind(openMeta.cleanText);
      const kindMatches = openKind === null || openKind === identity.marketKind;
      const openParsed = kindMatches
        ? extractQuoteValue(openText, identity, params.header)
        : { value: null, line: null };
      let openValue = openParsed.value;
      const openSideHint = inferSideHint(openMeta.cleanText, params.header);
      if (identity.marketKind === 'moneyline' && openSideHint && identity.side !== 'unknown' && openSideHint !== identity.side) {
        openValue = null;
      }
      if (
        identity.marketKind === 'spread' &&
        openValue !== null &&
        currentValue !== null &&
        openValue !== 0 &&
        currentValue !== 0 &&
        Math.sign(openValue) !== Math.sign(currentValue)
      ) {
        // Mirror only when the opening quote names the opposite side or is a bare
        // one-sided home line copied onto the away row. An explicit same-side spread
        // that crosses zero (for example home -1.5 -> +0.5) already uses the row sign.
        const openSideHint = inferSideHint(openMeta.cleanText, params.header);
        const explicitOppositeSide =
          (openSideHint === 'home' || openSideHint === 'away') && openSideHint !== identity.side;
        const bareOneSidedHome =
          openSideHint === null &&
          identity.side === 'away' &&
          !chunkMatchesIdentity(openMeta.cleanText, identity, params.header);
        if (explicitOppositeSide || bareOneSidedHome) {
          openValue = -openValue;
        }
      }
      if (
        openValue !== null &&
        isPlausibleOpeningValue(identity.marketKind, openValue, currentValue)
      ) {
        const openAsOf = openMeta.asOf || extractExplicitOpeningAsOf(market) || null;
        openingQuote = {
          line: openParsed.line || openMeta.cleanText || `${openValue}`,
          value: openValue,
          asOf: openAsOf,
          asOfStatus: openAsOf ? 'present' : SHADOW_OPENING_AS_OF_MISSING,
          source: openMeta.source || 'snapshot_market_open',
          status: 'present',
          missing: null,
        };
      }
    }
    if (openingQuote.status === SHADOW_OPENING_LINE_MISSING) {
      const fallbackOpen = extractFallbackOpening(market, identity, params.header);
      if (fallbackOpen && fallbackOpen.value !== null) {
        const openAsOf = extractExplicitOpeningAsOf(market) || fallbackOpen.asOf || null;
        openingQuote = {
          line: fallbackOpen.line || `${fallbackOpen.value}`,
          value: fallbackOpen.value,
          asOf: openAsOf,
          asOfStatus: openAsOf ? 'present' : SHADOW_OPENING_AS_OF_MISSING,
          source: fallbackOpen.source || 'snapshot_market_open',
          status: 'present',
          missing: null,
        };
      }
    }
  }
  const openingMissing = openingQuote.status === SHADOW_OPENING_LINE_MISSING;
  const delta =
    !openingMissing && openingQuote.value !== null && currentValue !== null
      ? round2(currentValue - openingQuote.value)
      : null;
  const deltaStatus = openingMissing
    ? 'opening_missing'
    : delta === null
      ? 'current_missing'
      : 'available';
  const direction =
    delta === null ? 'unknown' : delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';

  const openingMs = parseTimestampMs(openingQuote.asOf);
  const currentMs = parseTimestampMs(freshness.asOf);
  let windowMinutes: number | null = null;
  let windowBasis: RowLineMovement['windowBasis'] = 'unavailable';
  let withinSteamWindow = false;
  let windowAvailable = false;
  let steamUnavailableReason: string | null = null;
  if (!openingMissing && openingQuote.value !== null && currentValue !== null && delta !== null) {
    if (openingMs === null) {
      steamUnavailableReason = SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME;
    } else if (currentMs === null) {
      steamUnavailableReason = SHADOW_STEAM_UNAVAILABLE_MISSING_CURRENT_TIME;
    } else if (currentMs < openingMs) {
      steamUnavailableReason = SHADOW_STEAM_UNAVAILABLE_UNUSABLE_OPENING_TIME;
    } else {
      const diff = Math.round((currentMs - openingMs) / 60000);
      windowMinutes = diff;
      windowBasis = 'open_to_current_asof';
      if (diff > freshness.thresholdMinutes) {
        steamUnavailableReason = SHADOW_STEAM_UNAVAILABLE_STALE_OPENING_TIME;
      } else {
        withinSteamWindow = diff <= SHADOW_STEAM_WINDOW_MINUTES;
        windowAvailable = true;
      }
    }
  }
  const threshold = steamThresholdForKind(identity.marketKind);
  let steam = false;
  let steamStatus: RowLineMovement['steamStatus'] = 'not_steam';
  let steamReason: string;
  if (openingMissing) {
    steamStatus = 'opening_missing';
    steamReason = `${SHADOW_OPENING_LINE_MISSING}: opening line is missing; steam cannot be computed`;
  } else if (currentValue === null || openingQuote.value === null || delta === null) {
    steamStatus = 'window_unavailable';
    steamReason = 'current line is missing; steam cannot be computed';
  } else if (steamUnavailableReason) {
    steamStatus = 'window_unavailable';
    if (steamUnavailableReason === SHADOW_STEAM_UNAVAILABLE_MISSING_OPENING_TIME) {
      steamReason = `${steamUnavailableReason}: opening quote has no usable as-of timestamp; steam cannot be computed`;
    } else if (steamUnavailableReason === SHADOW_STEAM_UNAVAILABLE_MISSING_CURRENT_TIME) {
      steamReason = `${steamUnavailableReason}: current quote has no usable as-of timestamp; steam cannot be computed`;
    } else if (steamUnavailableReason === SHADOW_STEAM_UNAVAILABLE_UNUSABLE_OPENING_TIME) {
      steamReason = `${steamUnavailableReason}: opening as-of is after current line as-of; steam cannot be computed`;
    } else {
      steamReason = `${steamUnavailableReason}: opening timestamp is ${windowMinutes}m old and exceeds the ${freshness.thresholdMinutes}m freshness limit; steam cannot be computed`;
    }
  } else if (!windowAvailable) {
    steamStatus = 'window_unavailable';
    steamReason = `steam window unavailable (opening asOf status ${openingQuote.asOfStatus}; current age ${freshness.ageStatus})`;
  } else if (Math.abs(delta) <= threshold) {
    steamStatus = 'not_steam';
    steamReason = `delta ${delta} does not exceed ${threshold} threshold`;
  } else if (!withinSteamWindow) {
    steamStatus = 'not_steam';
    steamReason = `delta ${delta} exceeds ${threshold} threshold but window ${windowMinutes}m exceeds ${SHADOW_STEAM_WINDOW_MINUTES}m`;
  } else {
    steam = true;
    steamStatus = 'steam';
    steamReason = `delta ${delta} (${direction}) exceeds ${threshold} threshold within ${windowMinutes}m (window ${SHADOW_STEAM_WINDOW_MINUTES}m)`;
  }
  let steamForLeg: boolean | null = null;
  let steamAgainstLeg = false;
  if (steam && delta !== null) {
    if (identity.marketKind === 'total') {
      if (identity.side === 'over') steamForLeg = delta > 0;
      else if (identity.side === 'under') steamForLeg = delta < 0;
    } else if (identity.marketKind === 'spread' || identity.marketKind === 'moneyline') {
      steamForLeg = delta < 0;
    }
    if (steamForLeg !== null) steamAgainstLeg = !steamForLeg;
  }
  return {
    marketKind: identity.marketKind,
    opening: openingQuote,
    current: currentQuote,
    delta,
    deltaStatus,
    direction,
    currentAgeMinutes: freshness.ageMinutes,
    currentAgeStatus: freshness.ageStatus,
    steam,
    steamStatus,
    steamReason,
    steamUnavailableReason,
    steamThreshold: threshold,
    windowMinutes,
    windowBasis,
    withinSteamWindow,
    steamForLeg,
    steamAgainstLeg,
  };
}

/**
 * Single rule for a fresh contra-steam veto: movement must be computed steam
 * against the leg with a usable, fresh opening/current timestamp. Dossier
 * Steam text alone never satisfies this rule.
 */
export function isFreshContraSteamMovement(movement: RowLineMovement | null | undefined): boolean {
  return Boolean(
    movement &&
      movement.steam === true &&
      movement.steamAgainstLeg === true &&
      !movement.steamUnavailableReason
  );
}

function formatSignedNumber(value: number | null): string {
  if (value === null) return 'unavailable';
  return value > 0 ? `+${value}` : `${value}`;
}

export function formatMovementFields(movement: RowLineMovement): string {
  const opening = movement.opening;
  if (opening.status === SHADOW_OPENING_LINE_MISSING) {
    return (
      `opening=${SHADOW_OPENING_LINE_MISSING} current=${formatSignedNumber(movement.current.value)} ` +
      `delta=missing direction=unknown steam=false`
    );
  }
  return (
    `opening=${formatSignedNumber(opening.value)} openingAsOf=${opening.asOf || SHADOW_OPENING_AS_OF_MISSING} ` +
    `openingSource=${opening.source || 'unavailable'} current=${formatSignedNumber(movement.current.value)} ` +
    `currentAsOf=${movement.current.asOf || 'age_unavailable'} currentSource=${movement.current.source || 'unavailable'} ` +
    `delta=${formatSignedNumber(movement.delta)} direction=${movement.direction} ` +
    `currentAgeMinutes=${movement.currentAgeMinutes !== null ? movement.currentAgeMinutes : 'age_unavailable'} ` +
    `steam=${movement.steam}` +
    `${movement.steam ? ` steamDirection=${movement.steamAgainstLeg ? 'steam_against_leg' : movement.steamForLeg ? 'steam_for_leg' : 'steam_side_unknown'}` : ''}` +
    `${movement.steamUnavailableReason ? ` steamUnavailableReason=${movement.steamUnavailableReason}` : ''}`
  );
}

export function formatMovementPromptCompact(movement: RowLineMovement): string {
  if (movement.opening.status === SHADOW_OPENING_LINE_MISSING) {
    return `opening_missing delta=missing steam=false`;
  }
  return (
    `open=${formatSignedNumber(movement.opening.value)} cur=${formatSignedNumber(movement.current.value)} ` +
    `delta=${formatSignedNumber(movement.delta)} ${movement.direction} ` +
    `steam=${movement.steam ? (movement.steamAgainstLeg ? 'STEAM_AGAINST_LEG' : 'STEAM') : 'false'}` +
    `${movement.steam ? ` window=${movement.windowMinutes}m` : ''}` +
    `${movement.steamUnavailableReason ? ` ${movement.steamUnavailableReason}` : ''}`
  );
}
