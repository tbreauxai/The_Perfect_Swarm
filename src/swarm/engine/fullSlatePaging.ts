import { renderHeaders, type GameHeader } from '../context/gameHeaders.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';
import {
  compressDossierPillarSummary,
  formatCompactDossierRows,
  formatDossierGapLine,
  formatUnifiedPerGameDossier,
  getDossierEntryGaps,
  summarizeDossierCoverage,
  type DossierDataGap,
  type UnifiedGameDossierEntry
} from './unifiedDossier.ts';
import type { AnalystScorecard, CriticScorecard } from '../types.ts';
import { formatInjuryUnknown, normalizeInjurySummary } from '../injuryState.ts';
import type { ScorecardSeatResult } from './scorecard.ts';

/**
 * L27: a tight provider (Groq) cannot hold game headers plus per-game dossier
 * blocks in one 5,600-char prompt. Split the same full slate into consecutive
 * pages. L87: cover the full `MAX_SLATE_EVENTS` (64) root slate at 7 games per
 * page -> 10 pages maximum. Each page repeats the task, rules and scorecard
 * contract for its own games; all pages are merged back into one seat report.
 */
export const FULL_SLATE_PAGE_MAX_CALLS = Math.ceil(MAX_SLATE_EVENTS / 7);

export interface FullSlatePagePlan {
  index: number;
  total: number;
  eventIds: string[];
  headersText: string;
  dossierText: string;
  /** Page-local manager context frame when the shared frame is split across pages. */
  frameText?: string;
  prompt: string;
  dossierSectionsIncluded: number;
  dossierFullSectionsIncluded: number;
  dossierTruncated: boolean;
  rIdCount: number;
  coveredEventIds: string[];
  gapEventIds: string[];
  fundamentalsGapEventIds: string[];
  marketGapEventIds: string[];
  dataGaps: DossierDataGap[];
}

export interface FullSlatePlanInput {
  headers: GameHeader[];
  entries: UnifiedGameDossierEntry[];
  systemInstruction: string;
  /** L59: optional different system instruction for the first page (e.g. persona block). */
  firstPageSystemInstruction?: string;
  maxPromptChars: number;
  maxInputTokens?: number;
  /** Total estimated input tokens across all pages (TPM budget), checked after packing. */
  maxTotalInputTokens?: number;
  /** Text appended after `prompt` at execution time (scorecard instruction), checked against budget. */
  reservedSuffix?: string;
  /** Empty tool registry JSON (`[]`) reserve used by assertPromptFits. */
  toolSchemaChars?: number;
  /** L77: keep wrapper compaction savings out of the dossier room so field caps stay stable. */
  dossierCharReserve?: number;
  /** Reject pages that would shrink compact dossier fields; forces smaller pages instead of dropping data. */
  preserveFullFields?: boolean;
  maxPages?: number;
  /** Cap games per page so every page keeps useful dossier detail instead of one-page stuffing. */
  maxGamesPerPage?: number;
  /** Cap options shown in each page header; the per-game dossier Rows line still carries all rows. */
  headerOptionsLimit?: number;
  blockedTrapText?: string;
  composePrompt: (page: {
    headersText: string;
    dossierText: string;
    eventIds: string[];
    index: number;
    total: number;
  }) => string;
}

export interface FullSlatePlanResult {
  pages: FullSlatePagePlan[];
  fullHeadersText: string;
  allEventIds: string[];
  coveredEventIds: string[];
  gapEventIds: string[];
  fundamentalsGapEventIds: string[];
  marketGapEventIds: string[];
  dataGaps: DossierDataGap[];
}

export function countDistinctRowIds(text: string): number {
  const matches = String(text || '').match(/\bR\d+\b/g);
  return matches ? new Set(matches).size : 0;
}

function compactWhitespace(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

/** L27c/L77: keep every R# row and fact but drop punctuation-only separators on tight pages. */
function compactRowsText(value: unknown): string {
  const compact = compactWhitespace(value).replace(/\s*\|\s*/g, '|');
  return compact
    .replace(/\bR(\d+)\s*:\s*/g, 'R$1 ')
    .replace(/\|\s*(?=R\d+\b)/g, '  ')
    .replace(/\|/g, ' ');
}

/**
 * Full-board rows: keep every board option (id, market, line, and price) from the
 * game header, and append any dossier row ids the header does not carry. Used on
 * every seat's paged prompt so prices and lines never disappear behind a page split.
 */
export function rowsWithBoardPrices(header: GameHeader, fallbackRows?: string): string {
  const opts = (header?.options || [])
    .map(opt => {
      const id = String(opt?.id || '').trim();
      const text = compactWhitespace(opt?.text || '');
      if (!id && !text) return '';
      if (!id) return text;
      if (!text || text.toUpperCase() === id.toUpperCase()) return id;
      return new RegExp(`^${id}(?:\\b|\\s|[:|])`, 'i').test(text) ? text : `${id} ${text}`;
    })
    .filter(Boolean);
  if (opts.length === 0) return String(fallbackRows || '').trim();
  const optionIds = new Set<string>();
  for (const row of opts) {
    const m = row.match(/\bR\d+\b/i);
    if (m) optionIds.add(m[0].toUpperCase());
  }
  const extras = String(fallbackRows || '')
    .split(/\s*\|\s*/)
    .map(part => part.trim())
    .filter(Boolean)
    .filter(part => {
      const m = part.match(/\bR\d+\b/i);
      return !m || !optionIds.has(m[0].toUpperCase());
    });
  return [...opts, ...extras].join(' | ');
}

/** Ensures every header on the full board has one enriched entry with all board rows and prices. */
export function buildFullBoardEntries(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[]
): UnifiedGameDossierEntry[] {
  const entryById = new Map<string, UnifiedGameDossierEntry>();
  for (const entry of entries || []) {
    if (entry?.eventId && !entryById.has(entry.eventId)) entryById.set(entry.eventId, entry);
  }
  const fullHeaders = (headers || []).slice(0, MAX_SLATE_EVENTS);
  return fullHeaders.map(header => {
    const base = entryById.get(header.eventId) || buildFallbackEntry(header);
    const rows = rowsWithBoardPrices(header, base.rows);
    return rows === (base.rows || '') ? base : { ...base, rows };
  });
}

function trimCompactText(value: string, maxChars: number): string {
  const text = compactWhitespace(value);
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  const hard = text.slice(0, maxChars - 1);
  const cut = Math.max(
    hard.lastIndexOf(' | '),
    hard.lastIndexOf('; '),
    hard.lastIndexOf(', '),
    hard.lastIndexOf(' ')
  );
  const base = cut >= Math.floor(maxChars * 0.5) ? hard.slice(0, cut) : hard;
  return `${base.trimEnd()}…`;
}

function compactFundamentalsText(entry: UnifiedGameDossierEntry): string {
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_matchup_fundamentals', entry.fundamentals || 'Unavailable')
  );
  if (!compressed || /^unavailable$/i.test(compressed)) return 'Unavailable';
  const records = Array.from(compressed.matchAll(/W-L\s*([0-9]+-[0-9]+)/gi)).map(m => m[1]);
  const l5 = Array.from(compressed.matchAll(/L5:\s*([0-9]+-[0-9]+)/gi)).map(m => m[1]);
  const net = Array.from(compressed.matchAll(/Net Margin\s*([+-]?[0-9.]+)/gi)).map(m => m[1]);
  const parts: string[] = [];
  if (records.length > 0) parts.push(`W-L ${records.join('/')}`);
  if (l5.length > 0) parts.push(`L5 ${l5.join('/')}`);
  if (net.length > 0) parts.push(`Net Margin ${net.join('/')}`);
  return parts.length > 0 ? parts.join(' ') : compressed;
}

interface CompactInjuryFields {
  compressed: string;
  healthCore: string;
  healthShort: string;
  healthTag: string;
  summaryShort: string;
  summaryCompressed: string;
  summaryUltra: string;
}

const INJURY_UNKNOWN_REASON_WORDS: Record<string, string> = {
  feed_reported_no_injuries: 'feed reported no injuries',
  feed_reported_zero_injury_counts: 'feed reported zero injury counts',
  feed_reported_no_injury_report: 'feed reported no injury report',
  feed_reported_no_injury_rows: 'feed reported no injury rows',
  missing_injury_data: 'missing injury data',
  empty_feed: 'empty feed',
  injury_data_unavailable: 'injury data unavailable',
};

/** Short readable words for the normalized unknown-injury reason code. */
function readableInjuryUnknownReason(reason: unknown): string {
  const raw = compactWhitespace(reason);
  if (!raw) return '';
  const primary = raw.split(':')[0]!.trim().toLowerCase();
  if (INJURY_UNKNOWN_REASON_WORDS[primary]) return INJURY_UNKNOWN_REASON_WORDS[primary]!;
  const words = primary.replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (words) return words;
  return raw.replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function compactInjuryFields(entry: UnifiedGameDossierEntry): CompactInjuryFields {
  const normalized = normalizeInjurySummary(
    entry.injuries,
    entry.injuryStatusReason || 'missing_injury_data: no injury read carried for this game'
  );
  const hasPresentInjuryStatus =
    normalized.state === 'available' ||
    /\b(?:OUT|DOUBTFUL|QUESTIONABLE|PROBABLE|IR|INJURED\s+RESERVE|SUSPENDED)\b/i.test(normalized.text);
  const unknownReason = readableInjuryUnknownReason(normalized.reason || entry.injuryStatusReason);
  const unknownLine = unknownReason
    ? `Injury status: unknown (${unknownReason})`
    : 'Injury status: unknown';
  const compressed = hasPresentInjuryStatus
    ? compactWhitespace(compressDossierPillarSummary('get_injury_and_roster_delta', normalized.text))
    : unknownLine;
  const healthRaw = compressed.match(/Health\s*Balance:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const healthShort = compactWhitespace(healthRaw.replace(/\s*\([^)]*\)/g, ' ')) || healthRaw;
  const healthTag = compactWhitespace(healthShort.split(/\s+/)[0] || healthShort);
  const summaryRaw = compressed.match(/Summary:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const summaryShort = compactWhitespace(summaryRaw
    .replace(/\bHome\b[^()|]*\(([^)]*)\)/i, 'H ($1)')
    .replace(/\bAway\b[^()|]*\(([^)]*)\)/i, 'A ($1)'));
  const summaryCompressed = compactWhitespace(summaryShort
    .replace(/\b(\d+)\s+OUT\b/g, '$1O')
    .replace(/\b(\d+)\s+Q\b/g, '$1Q'));
  const summaryCounts = Array.from(summaryRaw.matchAll(/\(([^)]*)\)/g))
    .map(m => compactWhitespace((m[1] || '')
      .replace(/\b(\d+)\s+OUT\b/gi, '$1O')
      .replace(/\b(\d+)\s+Q\b/gi, '$1Q')
      .replace(/,\s*/g, ' ')
      .replace(/\s+/g, ' ')))
    .map(s => s.replace(/\b(\d+O)\s+(\d+Q)\b/g, '$1$2'))
    .filter(Boolean);
  const summaryUltra = summaryCounts.length >= 2
    ? summaryCounts.slice(0, 2).join(' vs ')
    : compactWhitespace(summaryCompressed.replace(/[(),]/g, ' '));
  return { compressed, healthCore: healthRaw, healthShort, healthTag, summaryShort, summaryCompressed, summaryUltra };
}

function minimumInjuryText(fields: CompactInjuryFields): string {
  if (fields.healthCore) {
    return `Health Balance: ${fields.healthTag || fields.healthShort || fields.healthCore}`;
  }
  if (fields.summaryShort) {
    const summary = fields.summaryUltra || fields.summaryCompressed || fields.summaryShort;
    return `Summary: ${summary}`;
  }
  return fields.compressed || formatInjuryUnknown('missing_injury_data: no injury read carried for this game');
}

function formatInjuryForCap(fields: CompactInjuryFields, cap: number): string {
  const safeCap = Math.max(1, Math.floor(cap));
  if (!fields.healthCore && !fields.summaryShort) {
    return trimCompactText(fields.compressed || formatInjuryUnknown('missing_injury_data: no injury read carried for this game'), safeCap);
  }
  const healthVariants: string[] = [];
  const addHealth = (value: string) => {
    if (!value) return;
    const label = `Health Balance: ${value}`;
    if (!healthVariants.includes(label)) healthVariants.push(label);
  };
  if (fields.healthCore) {
    addHealth(fields.healthCore);
    if (fields.healthShort) addHealth(fields.healthShort);
    if (fields.healthTag) addHealth(fields.healthTag);
  }
  const summaryVariants = [fields.summaryShort, fields.summaryCompressed, fields.summaryUltra].filter(Boolean);
  const summaryFull = fields.summaryShort ? `Summary: ${fields.summaryShort}` : '';
  if (healthVariants[0] && summaryFull) {
    const full = `${summaryFull} ${healthVariants[0]}`;
    if (full.length <= safeCap) return full;
    const healthFirst = `${healthVariants[0]} ${summaryFull}`;
    if (healthFirst.length <= safeCap) return healthFirst;
  }
  for (const health of healthVariants) {
    if (health.length > safeCap) continue;
    for (const summary of summaryVariants) {
      const candidate = `${health} Summary: ${summary}`;
      if (candidate.length <= safeCap) return candidate;
    }
  }
  const health = [...healthVariants].reverse().find(h => h.length <= safeCap);
  if (health) return health;
  if (healthVariants.length > 0) {
    // Even the shortest health label does not fit: keep its label/prefix, never Summary-only.
    const shortest = healthVariants[healthVariants.length - 1] || healthVariants[0]!;
    return trimCompactText(shortest, safeCap);
  }
  for (const summary of summaryVariants) {
    const candidate = `Summary: ${summary}`;
    if (candidate.length <= safeCap) return candidate;
  }
  return trimCompactText(fields.compressed || (fields.summaryShort ? `Summary: ${fields.summaryShort}` : formatInjuryUnknown('missing_injury_data: no injury read carried for this game')), safeCap);
}

interface CompactMarketFields {
  compressed: string;
  priceFull: string;
  priceShort: string;
  priceUltra: string;
  steamFull: string;
  steamShort: string;
  steamUltra: string;
  againstFull: string;
  againstShort: string;
  divergenceFull: string;
  divergenceShort: string;
}

function compactMarketPrice(raw: string): { short: string; ultra: string } {
  const normalized = compactWhitespace(raw);
  if (!normalized) return { short: '', ultra: '' };
  const short = compactWhitespace(normalized.replace(/\b(home|away)\s+[^\d+-]*?(?=\s*[+-]?\d)/gi, '$1 '));
  const ultraRaw = compactWhitespace(short
    .replace(/\b(?:Spread|Open|Current|Latest|Line|home|away)\b:?/gi, ' ')
    .replace(/\s*->\s*/g, '->'));
  // Collapse an unchanged open/current line (e.g. "-1.5 -> -1.5 (-110/-110)").
  const ultra = ultraRaw
    .replace(/^(-?\d+(?:\.\d+)?)->\1(?=\s|\()/, '$1')
    .replace(/\(([+-]?\d+)\/\1\)/g, '($1)')
    .replace(/^(-?\d+(?:\.\d+)?)\s*(\([^)]*\))->(-?\d+(?:\.\d+)?)\s*\2$/, '$1->$3 $2');
  return { short: short || normalized, ultra: ultra || short || normalized };
}

function compactMarketFields(entry: UnifiedGameDossierEntry, includeAllPriceSegments: boolean = false): CompactMarketFields {
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_market_movement', entry.market || 'Unavailable')
  );
  const usable = Boolean(compressed) && !/^(?:unavailable|none|n\/a|no data|unknown)$/i.test(compressed);
  const segments = compressed.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  const isPriceSegment = (segment: string): boolean =>
    /^(?:Open|Spread|Current|Line|Latest):/i.test(segment) ||
    /^(?:ML|SPR|TOT|Moneyline|Spread|Total)\b/i.test(segment) ||
    /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(segment);
  const priceSegments = includeAllPriceSegments ? segments.filter(isPriceSegment) : [];
  const compactExtraPriceSegment = (segment: string): string => {
    const tagMatch = segment.match(/^(ML|SPR|TOT|Moneyline|Spread|Total|Open|Current|Line|Latest)\b:?/i);
    const rawTag = tagMatch?.[1] || '';
    const tag = /^(?:Moneyline)$/i.test(rawTag)
      ? 'ML'
      : /^(?:Total)$/i.test(rawTag)
        ? 'TOT'
        : /^(?:Spread)$/i.test(rawTag)
          ? 'SPR'
          : rawTag;
    let tail = tagMatch ? segment.slice(tagMatch[0].length) : segment;
    tail = tail
      .replace(/\b(?:ml_home|ml_away|home|away)\b/gi, ' ')
      .replace(/\([^)]*\)/g, '')
      .replace(/[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*)*/g, (words) => {
        const clean = words.trim();
        return /^(?:O|U|Over|Under)$/i.test(clean) ? clean : '';
      })
      .replace(/\s+/g, ' ')
      .replace(/\s*([/()])\s*/g, '$1')
      .replace(/\s*([+-]\d)/g, ' $1')
      .trim();
    return `${tag ? `${tag} ` : ''}${tail}`.trim();
  };
  // Full-board critics can request every snapshot price line (ML, SPR, TOT, and
  // Open/Current movement pairs). Picking only one segment made spread/total rows
  // compare against the moneyline or an open line, which reads as line movement on
  // every row. Extra price lines are compacted (no team names) and opt-in so tight
  // proposer pages keep their existing budget.
  const primaryPriceSegment = includeAllPriceSegments && priceSegments.length > 0
    ? priceSegments[0]!
    : (segments.find(s => /^Open:/i.test(s)) ||
      segments.find(s => /^Spread:/i.test(s)) ||
      segments.find(s => /^Current:/i.test(s)) ||
      segments.find(s => /^Line:/i.test(s)) ||
      segments.find(s => /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(s)) ||
      '');
  const extraPriceText = includeAllPriceSegments
    ? priceSegments.slice(1).map(compactExtraPriceSegment).filter(Boolean).join(' | ')
    : '';
  const priceSegment = [primaryPriceSegment, extraPriceText].filter(Boolean).join(' | ');
  const price = compactMarketPrice(priceSegment);
  const steamSegment = segments.find(s => /^Steam:/i.test(s)) || segments.find(s => /\bSteam:/i.test(s)) || '';
  const steamAt = steamSegment.search(/\bSteam:/i);
  const steamFull = steamAt > 0 ? steamSegment.slice(steamAt).trim() : steamSegment;
  let steamShort = compactWhitespace(steamFull.replace(/\s*\([^)]*\)/g, ' ')) || steamFull;
  if (steamShort.length > 30) {
    // Directional steam with long team names: keep direction + side, drop the prose.
    const compactDirection = steamShort.match(/^(Steam:\s*(?:TOWARD|AGAINST)\s+(?:home|away))/i)?.[1];
    if (compactDirection) steamShort = compactDirection;
  }
  const directionMatch = steamFull.match(/\b(TOWARD|AGAINST)\b/i);
  const sideMatch = steamFull.match(/\b(home|away)\b/i);
  const neutralMatch = steamFull.match(/\bSteam:\s*(neutral)\b/i);
  const steamUltra = !steamFull
    ? ''
    : neutralMatch
      ? `Steam: ${neutralMatch[1]}`
      : directionMatch
        ? `Steam: ${directionMatch[1]!.toUpperCase()}${sideMatch ? ` ${sideMatch[1]!.toLowerCase()}` : ''}`
        : steamShort;
  const againstFull = segments.find(s => /^AGAINST\b:?/i.test(s)) || '';
  const againstShort = compactWhitespace(againstFull.replace(/\s*\([^)]*\)/g, ' ')) || againstFull;
  const divergenceSegment = segments.find(s => /^Divergence:/i.test(s)) || segments.find(s => /\bDivergence:/i.test(s)) || '';
  const divergenceAt = divergenceSegment.search(/\bDivergence:/i);
  const rawDivergenceFull = divergenceAt > 0 ? divergenceSegment.slice(divergenceAt).trim() : divergenceSegment;
  const divergenceFallback = usable ? 'Divergence: none' : '';
  const divergenceFull = rawDivergenceFull || divergenceFallback;
  const divergenceShort = rawDivergenceFull
    ? (compactWhitespace(rawDivergenceFull.replace(/\s*\[[^\]]*\]\s*$/g, ' ')) || rawDivergenceFull)
    : divergenceFallback;
  const steamFallback = usable && !steamFull ? 'Steam: none' : '';
  return {
    compressed,
    priceFull: priceSegment,
    priceShort: price.short,
    priceUltra: price.ultra,
    steamFull: steamFull || steamFallback,
    steamShort: steamShort || steamFallback,
    steamUltra: steamUltra || steamShort || steamFallback,
    againstFull,
    againstShort,
    divergenceFull,
    divergenceShort
  };
}

function minimumMarketText(fields: CompactMarketFields): string {
  const price = fields.priceUltra || fields.priceShort || fields.priceFull;
  const steam = fields.steamShort || fields.steamUltra || fields.steamFull;
  const divergence = fields.divergenceShort || fields.divergenceFull;
  const parts = [price, steam, divergence].filter(Boolean);
  if (parts.length > 0) return parts.join(' ');
  return trimCompactText(fields.compressed || 'Unavailable', 32);
}

function formatMarketForCap(fields: CompactMarketFields, cap: number): string {
  const safeCap = Math.max(1, Math.floor(cap));
  const dedupe = (values: string[]): string[] => values.filter((v, i, arr) => Boolean(v) && arr.indexOf(v) === i);
  // Compact variants come first so every mandatory Market signal fits before richer prose.
  const priceVariants = dedupe([fields.priceUltra, fields.priceShort, fields.priceFull]);
  const steamVariants = dedupe([fields.steamShort, fields.steamUltra, fields.steamFull]);
  const divergenceVariants = dedupe([fields.divergenceShort, fields.divergenceFull]);
  const againstVariants = dedupe([fields.againstShort, fields.againstFull]);
  const groupChoices = [
    [{ v: '', rank: 0 }, ...priceVariants.map((v, i) => ({ v, rank: i + 1 }))],
    [{ v: '', rank: 0 }, ...steamVariants.map((v, i) => ({ v, rank: i + 1 }))],
    [{ v: '', rank: 0 }, ...divergenceVariants.map((v, i) => ({ v, rank: i + 1 }))]
  ];
  const againstChoices = [{ v: '', rank: 0 }, ...againstVariants.map((v, i) => ({ v, rank: i + 1 }))];
  const combos: Array<{ joined: string; signals: number; rank: number; hasAgainst: boolean }> = [];
  for (const price of groupChoices[0]!) {
    for (const steam of groupChoices[1]!) {
      for (const divergence of groupChoices[2]!) {
        for (const against of againstChoices) {
          if (against.v && !steam.v) continue;
          const parts = [price.v, steam.v, against.v, divergence.v].filter(Boolean);
          if (parts.length === 0) continue;
          const joined = parts.join(' ');
          if (joined.length > safeCap) continue;
          combos.push({
            joined,
            signals: (price.v ? 1 : 0) + (steam.v ? 1 : 0) + (divergence.v ? 1 : 0),
            rank: price.rank + steam.rank + divergence.rank,
            hasAgainst: Boolean(against.v)
          });
        }
      }
    }
  }
  combos.sort((a, b) =>
    b.signals - a.signals ||
    a.rank - b.rank ||
    Number(b.hasAgainst) - Number(a.hasAgainst) ||
    a.joined.length - b.joined.length
  );
  if (combos.length > 0) return combos[0]!.joined;
  const minimal = minimumMarketText(fields);
  if (minimal.length <= safeCap) return minimal;
  const fallbackCandidates = [
    fields.priceUltra,
    fields.priceShort,
    fields.priceFull,
    fields.steamShort,
    fields.steamUltra,
    fields.steamFull,
    fields.divergenceShort,
    fields.divergenceFull,
    fields.compressed || 'Unavailable'
  ].filter(Boolean);
  for (const candidate of fallbackCandidates) {
    if (candidate.length <= safeCap) return candidate;
  }
  return trimCompactText(fields.priceUltra || fields.priceShort || fields.priceFull || fields.steamShort || fields.divergenceShort || fields.compressed || 'Unavailable', safeCap);
}

export interface TightPageDossierResult {
  text: string;
  sectionsIncluded: number;
  fullSectionsIncluded: number;
  truncated: boolean;
}

/**
 * L27 compact page dossier: keeps every game's section, Rows mapping, health balance,
 * and steam/divergence signals while dropping long prose so a tight provider can
 * cover 5-7 games per call. Used only for split pages; single-prompt seats keep the
 * full dossier formatter.
 */
export function formatTightFullSlateDossier(
  entries: UnifiedGameDossierEntry[],
  maxChars: number,
  options?: { includeAllPriceSegments?: boolean; allowShrink?: boolean }
): TightPageDossierResult | null {
  const allowShrink = options?.allowShrink !== false;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  const metas = entries.map(entry => {
    const header = `=== GAME DOSSIER: ${entry.eventId} ===`;
    const rowsText = compactWhitespace(entry.rows || '');
    const rowsLine = rowsText ? `Rows: ${rowsText}` : '';
    const venueText = compactWhitespace(entry.venue || '');
    const venueLine = venueText ? `Venue: ${venueText}` : '';
    const asOfText = compactWhitespace(entry.asOf || '');
    const asOfLine = asOfText ? `As of: ${asOfText}` : '';
    const gapLine = formatDossierGapLine(getDossierEntryGaps(entry), entry.gapNotes);
    const fixedLen = header.length
      + (rowsLine ? 1 + rowsLine.length : 0)
      + (venueLine ? 1 + venueLine.length : 0)
      + (asOfLine ? 1 + asOfLine.length : 0)
      + (gapLine ? 1 + gapLine.length : 0)
      + 35;
    return {
      entry,
      header,
      rowsLine,
      venueLine,
      asOfLine,
      gapLine,
      fixedLen,
      fundFull: compactFundamentalsText(entry),
      injury: compactInjuryFields(entry),
      market: compactMarketFields(entry, options?.includeAllPriceSegments === true)
    };
  });
  const fixedTotal = metas.reduce((sum, meta) => sum + meta.fixedLen, 0) + (metas.length - 1) * 2;
  const valueBudget = maxChars - fixedTotal;
  const injuryFields = metas.map(meta => meta.injury);
  const marketFields = metas.map(meta => meta.market);
  const caps = metas.map((meta, i) => ({
    fund: allowShrink ? Math.min(meta.fundFull.length, 240) : meta.fundFull.length,
    inj: allowShrink
      ? Math.max(1, minimumInjuryText(injuryFields[i]!).length)
      : Math.max(1, injuryFields[i]!.summaryUltra?.length ? (`Health Balance: ${injuryFields[i]!.healthShort || injuryFields[i]!.healthCore || ''} Summary: ${injuryFields[i]!.summaryUltra}`).length : minimumInjuryText(injuryFields[i]!).length),
    mkt: allowShrink
      ? Math.max(1, minimumMarketText(marketFields[i]!).length)
      : Math.max(1, [marketFields[i]!.priceUltra || marketFields[i]!.priceShort || marketFields[i]!.priceFull, marketFields[i]!.steamShort || marketFields[i]!.steamUltra || marketFields[i]!.steamFull, marketFields[i]!.divergenceShort || marketFields[i]!.divergenceFull].filter(Boolean).join(' ').length)
  }));
  const totalCaps = () => caps.reduce((sum, cap) => sum + cap.fund + cap.inj + cap.mkt, 0);
  let assigned = totalCaps();
  if (assigned > valueBudget) {
    if (!allowShrink) return null;
    // Mandatory signals are fixed; shrink fundamentals first so Health Balance, prices,
    // and Divergence survive instead of triggering the matchup-header fallback.
    let excess = assigned - valueBudget;
    for (const floor of [48, 32, 20, 12, 8, 4, 0]) {
      let changed = true;
      while (excess > 0 && changed) {
        changed = false;
        for (const cap of caps) {
          if (cap.fund > floor && excess > 0) {
            const take = Math.min(cap.fund - floor, excess, Math.max(1, Math.ceil(excess / caps.length)));
            cap.fund -= take;
            excess -= take;
            changed = true;
          }
        }
      }
      if (excess <= 0) break;
    }
    if (excess > 0) return null;
    assigned = totalCaps();
  }
  let spare = Math.max(0, valueBudget - assigned);
  const raiseCaps = (targets: number[], key: 'fund' | 'inj' | 'mkt') => {
    if (spare <= 0) return;
    let active = targets
      .map((target, i) => ({ i, target }))
      .filter(item => item.target > caps[item.i]![key]);
    while (spare > 0 && active.length > 0) {
      const share = Math.max(1, Math.floor(spare / active.length));
      const nextActive: typeof active = [];
      for (const item of active) {
        if (spare <= 0) break;
        const cap = caps[item.i]!;
        const delta = Math.max(0, item.target - cap[key]);
        if (delta <= 0) continue;
        const add = Math.min(delta, share, spare);
        cap[key] += add;
        spare -= add;
        if (cap[key] < item.target) nextActive.push(item);
      }
      if (nextActive.length === 0) break;
      active = nextActive;
    }
  };
  // 1) Compact prices + Steam + Divergence on every Market line.
  raiseCaps(metas.map((meta, i) => {
    const market = marketFields[i]!;
    const price = market.priceUltra || market.priceShort || market.priceFull;
    const steam = market.steamShort || market.steamUltra || market.steamFull;
    const divergence = market.divergenceShort || market.divergenceFull;
    const parts = [price, steam, divergence].filter(Boolean);
    return Math.max(minimumMarketText(market).length, parts.join(' ').length);
  }), 'mkt');
  // 2) Ultra-compact injury Summary counts alongside the mandatory Health Balance tag.
  // Keep this bounded so all 20 games stay within the 6,600-token Groq TPM total.
  raiseCaps(metas.map((meta, i) => {
    const injury = injuryFields[i]!;
    const health = injury.healthCore ? `Health Balance: ${injury.healthShort || injury.healthCore}` : '';
    const summary = injury.summaryUltra || injury.summaryCompressed || injury.summaryShort;
    const parts = health && summary ? [health, `Summary: ${summary}`] : health ? [health] : summary ? [`Summary: ${summary}`] : [minimumInjuryText(injury)];
    return Math.max(minimumInjuryText(injury).length, parts.join(' ').length);
  }), 'inj');
  const blocks = metas.map((meta, i) => {
    const cap = caps[i]!;
    const fund = trimCompactText(meta.fundFull, cap.fund);
    const inj = formatInjuryForCap(meta.injury, cap.inj);
    const mkt = formatMarketForCap(meta.market, cap.mkt);
    const lines = [meta.header];
    if (meta.rowsLine) lines.push(meta.rowsLine);
    if (meta.venueLine) lines.push(meta.venueLine);
    // Keep unavailable placeholders to one word so readable injury reasons stay in budget.
    const fundText = /^unavailable$/i.test(fund) ? 'none' : fund;
    const marketText = /^unavailable$/i.test(mkt) ? 'none' : mkt;
    lines.push(`Fundamentals: ${fundText}`, `Injuries: ${inj}`, `Market: ${marketText}`);
    if (meta.asOfLine) lines.push(meta.asOfLine);
    if (meta.gapLine) lines.push(meta.gapLine);
    return lines.join('\n');
  });
  const text = blocks.join('\n\n');
  if (text.length > maxChars) return null;
  return {
    text,
    sectionsIncluded: entries.length,
    fullSectionsIncluded: entries.length,
    truncated: false
  };
}

function buildFallbackEntry(header: GameHeader): UnifiedGameDossierEntry {
  const rows = rowsWithBoardPrices(header, formatCompactDossierRows(header));
  const injuryReason = 'missing_injury_data: no dossier entry for this game';
  return {
    eventId: header.eventId,
    matchup: `${header.away} @ ${header.home}`,
    sport: header.sport,
    ...(rows ? { rows } : {}),
    ...(header.modelSignal ? { modelSignal: header.modelSignal } : {}),
    fundamentals: 'Unavailable',
    injuries: formatInjuryUnknown(injuryReason),
    injuryStatus: 'unknown',
    injuryStatusReason: injuryReason,
    market: 'Unavailable',
    hasDirectionalSteam: false,
    outCountDiff: 0,
    netMarginGap: 0
  };
}

export function planFullSlatePages(input: FullSlatePlanInput): FullSlatePlanResult | null {
  const {
    headers,
    entries,
    systemInstruction,
    firstPageSystemInstruction,
    maxPromptChars,
    maxInputTokens,
    reservedSuffix = '',
    toolSchemaChars = 2,
    composePrompt
  } = input;

  if (!Array.isArray(headers) || headers.length === 0) return null;
  if (!systemInstruction || !Number.isFinite(maxPromptChars) || maxPromptChars <= 0) return null;

  const maxPages = Math.max(1, Math.min(input.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS, MAX_SLATE_EVENTS));
  const maxGamesPerPage = Math.max(1, Math.floor(input.maxGamesPerPage ?? 7));
  const entryById = new Map<string, UnifiedGameDossierEntry>();
  for (const entry of entries || []) {
    if (entry?.eventId && !entryById.has(entry.eventId)) {
      entryById.set(entry.eventId, entry);
    }
  }
  const fallbackById = new Map<string, UnifiedGameDossierEntry>();
  const actualMaxOptions = Math.max(1, ...headers.map(h => (h.options || []).length));
  const requestedHeaderOptions = input.headerOptionsLimit === undefined
    ? actualMaxOptions
    : Math.max(0, Math.floor(input.headerOptionsLimit));
  const maxHeaderOptions = Math.min(actualMaxOptions, requestedHeaderOptions);
  const renderPageHeaders = (pageHeaders: GameHeader[]): string => {
    if (maxHeaderOptions > 0) {
      return renderHeaders(pageHeaders, 1_000_000, maxHeaderOptions);
    }
    return pageHeaders.map(h => {
      // L40: pipe separators without padding save 6-10 chars/game on paged Groq prompts.
      const commence = h.commence ? `|${h.commence}` : '';
      const signal = h.modelSignal && (h.modelSignal === 'lean_home' || h.modelSignal === 'lean_away')
        ? `|model_signal=${h.modelSignal}`
        : '';
      return `event_id=${h.eventId}|${h.sport}|${h.away} @ ${h.home}${commence}${signal}`;
    }).join('\n');
  };

  const formatPageCandidate = (start: number, end: number, index: number, total: number, charBudget: number, dossierTrimChars = 0): FullSlatePagePlan | null => {
    const pageHeaders = headers.slice(start, end);
    if (pageHeaders.length === 0) return null;
    const pageEntries = pageHeaders.map(h => {
      const existing = entryById.get(h.eventId);
      if (existing) return existing;
      let fallback = fallbackById.get(h.eventId);
      if (!fallback) {
        fallback = buildFallbackEntry(h);
        fallbackById.set(h.eventId, fallback);
      }
      return fallback;
    });
    const eventIds = pageHeaders.map(h => h.eventId);
    const headersText = renderPageHeaders(pageHeaders);
    if (!headersText) return null;

    const pageSystemInstruction = start === 0 && firstPageSystemInstruction
      ? firstPageSystemInstruction
      : systemInstruction;
    const emptyPrompt = composePrompt({ headersText: '', dossierText: '', eventIds: [], index, total });
    const headerMarkerPrompt = composePrompt({ headersText: 'x', dossierText: '', eventIds: [], index, total });
    const dossierMarkerPrompt = composePrompt({ headersText: '', dossierText: 'x', eventIds: [], index, total });
    const headerWrapperOverhead = Math.max(0, headerMarkerPrompt.length - emptyPrompt.length - 1);
    const dossierWrapperOverhead = Math.max(0, dossierMarkerPrompt.length - emptyPrompt.length - 1);
    const dossierRoom = charBudget
      - pageSystemInstruction.length
      - toolSchemaChars
      - reservedSuffix.length
      - emptyPrompt.length
      - headerWrapperOverhead
      - headersText.length
      - dossierWrapperOverhead
      - Math.max(0, dossierTrimChars)
      - Math.max(0, Math.floor(input.dossierCharReserve ?? 0));
    if (dossierRoom < 60) return null;

    const compactEntries = pageEntries.map((entry, i) => {
      const header = pageHeaders[i]!;
      const rows = rowsWithBoardPrices(header, entry.rows);
      return rows ? { ...entry, rows: compactRowsText(rows) } : entry;
    });
    const formatted = input.preserveFullFields
      ? formatTightFullSlateDossier(compactEntries, dossierRoom, { allowShrink: false })
      : (formatTightFullSlateDossier(compactEntries, dossierRoom)
        || formatUnifiedPerGameDossier(compactEntries, dossierRoom, {
          preserveOrder: true,
          omitIndexHeader: true,
          compactInjuriesOnTightBudget: true,
          keepRowsOnTightBudget: true,
          ...(input.blockedTrapText ? { blockedTrapText: input.blockedTrapText } : {})
        }));
    if (!formatted) return null;
    if (!formatted.text || formatted.truncated || formatted.sectionsIncluded < pageEntries.length) return null;
    const pageCoverage = summarizeDossierCoverage(pageEntries);
    const dossierText = formatted.text;
    const prompt = composePrompt({ headersText, dossierText, eventIds, index, total });
    const totalChars = pageSystemInstruction.length + toolSchemaChars + reservedSuffix.length + prompt.length;
    if (totalChars > charBudget) return null;
    if (typeof maxInputTokens === 'number' && maxInputTokens > 0) {
      const estimatedTokens = TokenEstimator.estimatePayloadTokens(
        `${pageSystemInstruction}\n${prompt}${reservedSuffix}`
      );
      if (estimatedTokens > maxInputTokens) return null;
    }
    return {
      index,
      total,
      eventIds,
      headersText,
      dossierText,
      prompt,
      dossierSectionsIncluded: formatted.sectionsIncluded,
      dossierFullSectionsIncluded: formatted.fullSectionsIncluded ?? formatted.sectionsIncluded,
      dossierTruncated: formatted.truncated,
      rIdCount: countDistinctRowIds(`${headersText}\n${dossierText}`),
      ...pageCoverage
    };
  };

  const fullHeadersText = renderPageHeaders(headers);
  const packAtBudget = (
    charBudget: number,
    dossierTrimChars = 0,
    fixedRanges?: Array<{ start: number; end: number }>
  ): { pages: FullSlatePagePlan[]; totalEstimatedTokens: number } | null => {
    const formatRanges = (
      ranges: Array<{ start: number; end: number }>
    ): FullSlatePagePlan[] | null => {
      const total = ranges.length;
      const pages: FullSlatePagePlan[] = [];
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i]!;
        const page = formatPageCandidate(range.start, range.end, i, total, charBudget, dossierTrimChars);
        if (!page) return null;
        pages.push(page);
      }
      return pages;
    };
    const searchRanges = (
      twoDigitLabel: boolean
    ): Array<{ start: number; end: number }> | undefined => {
      // L40: backtracking fit handles uneven live slates where greedy 7-game
      // pages strand a tail and force an extra call over the TPM ceiling.
      // L87: 10-page plans use a 2-digit label ("Full Slate Part 10/10"); validate
      // candidates with that width so the final page composition still fits.
      const fitIndex = twoDigitLabel ? 9 : 0;
      const fitTotal = twoDigitLabel ? 10 : 1;
      const candidateCache = new Map<string, FullSlatePagePlan | null>();
      const isValidPage = (start: number, end: number): boolean => {
        const key = `${start}:${end}`;
        if (candidateCache.has(key)) return Boolean(candidateCache.get(key));
        const candidate = formatPageCandidate(start, end, fitIndex, fitTotal, charBudget, dossierTrimChars);
        candidateCache.set(key, candidate);
        return Boolean(candidate);
      };
      const deadStates = new Set<string>();
      const findRanges = (
        start: number,
        used: number,
        acc: Array<{ start: number; end: number }>
      ): Array<{ start: number; end: number }> | null => {
        if (start === headers.length) return acc;
        if (used >= maxPages) return null;
        const pagesLeft = maxPages - used;
        if (headers.length - start > pagesLeft * maxGamesPerPage) return null;
        const stateKey = `${start}:${used}`;
        if (deadStates.has(stateKey)) return null;
        const maxEnd = Math.min(headers.length, start + maxGamesPerPage);
        for (let end = maxEnd; end > start; end--) {
          const remaining = headers.length - end;
          if (remaining > (pagesLeft - 1) * maxGamesPerPage) continue;
          if (!isValidPage(start, end)) continue;
          const found = findRanges(end, used + 1, [...acc, { start, end }]);
          if (found) return found;
        }
        deadStates.add(stateKey);
        return null;
      };
      return findRanges(0, 0, []) || undefined;
    };

    let ranges = fixedRanges;
    let pages: FullSlatePagePlan[] | null = null;
    if (ranges) {
      pages = formatRanges(ranges);
    } else {
      // Validate candidates with the widest 2-digit page label ("10/10") so a
      // valid plan can never fail final composition because the real total label is wider.
      ranges = searchRanges(true);
      if (ranges) pages = formatRanges(ranges);
    }
    if (!ranges || !pages || pages.length === 0) return null;

    const totalEstimatedTokens = pages.reduce(
      (sum, page) => {
        const pageSystemInstruction = page.index === 0 && firstPageSystemInstruction
          ? firstPageSystemInstruction
          : systemInstruction;
        return sum + TokenEstimator.estimatePayloadTokens(`${pageSystemInstruction}\n${page.prompt}${reservedSuffix}`);
      },
      0
    );
    return { pages, totalEstimatedTokens };
  };

  const totalLimit = typeof input.maxTotalInputTokens === 'number' && input.maxTotalInputTokens > 0
    ? input.maxTotalInputTokens
    : undefined;
  const buildPlanResult = (packed: { pages: FullSlatePagePlan[] }): FullSlatePlanResult => ({
    pages: packed.pages,
    fullHeadersText,
    allEventIds: headers.map(h => h.eventId),
    coveredEventIds: Array.from(new Set(packed.pages.flatMap(p => p.coveredEventIds))),
    gapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.gapEventIds))),
    fundamentalsGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.fundamentalsGapEventIds))),
    marketGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.marketGapEventIds))),
    dataGaps: packed.pages.flatMap(p => p.dataGaps)
  });

  let charBudget = maxPromptChars;
  for (let attempt = 0; attempt < 4; attempt++) {
    const packed = packAtBudget(charBudget);
    if (!packed) return null;
    if (!totalLimit || packed.totalEstimatedTokens <= totalLimit) {
      return buildPlanResult(packed);
    }
    // First trim optional compact-dossier detail on the same page ranges. Shrinking the
    // page charBudget can split a 3-page plan into 4 pages; the extra system/prompt
    // overhead then raises total TPM tokens and can make the plan impossible. Fixed
    // ranges + dossier trim reduce tokens while keeping every game, row, and signal.
    const ranges: Array<{ start: number; end: number }> = [];
    let cursor = 0;
    for (const page of packed.pages) {
      const count = page.eventIds.length;
      ranges.push({ start: cursor, end: cursor + count });
      cursor += count;
    }
    if (cursor === headers.length) {
      const trimSteps = [24, 48, 72, 96, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768];
      for (const trim of trimSteps) {
        const trimmed = packAtBudget(charBudget, trim, ranges);
        if (trimmed && trimmed.totalEstimatedTokens <= totalLimit) return buildPlanResult(trimmed);
        // L40b: uneven pages can require a different split even when the first ranges fail the cap.
        const alt = packAtBudget(charBudget, trim);
        if (alt && alt.totalEstimatedTokens <= totalLimit) return buildPlanResult(alt);
      }
    }
    const ratio = Math.min(0.95, Math.max(0.78, (totalLimit / packed.totalEstimatedTokens) * 0.98));
    const nextBudget = Math.floor(charBudget * ratio);
    if (nextBudget < 3000 || nextBudget >= charBudget) break;
    charBudget = nextBudget;
  }
  return null;
}

export interface ScorecardPageMergeInput {
  seat: string;
  results: Array<ScorecardSeatResult<AnalystScorecard>>;
  eventIdsByPage: string[][];
  /** L28: only games with real dossier backing count as covered. */
  coveredEventIdsByPage?: string[][];
}

function collectPageCoveredEventIds(
  results: Array<{ coveredEventIds?: string[] }>,
  coveredEventIdsByPage?: string[][],
): string[] {
  const covered = new Set<string>();
  results.forEach((result, index) => {
    const explicit = coveredEventIdsByPage?.[index];
    const ids = Array.isArray(explicit)
      ? explicit
      : (Array.isArray(result?.coveredEventIds) ? result.coveredEventIds : []);
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) covered.add(clean);
    }
  });
  return Array.from(covered);
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Merges per-page scorecards into one seat scorecard. At most 8 picks are kept:
 * when the pages return more than 8, picks are taken round-robin across pages
 * (highest-confidence page first) so no page is silently dropped.
 */
export function mergeScorecardSeatPages(input: ScorecardPageMergeInput): ScorecardSeatResult<AnalystScorecard> {
  const { seat, results, eventIdsByPage, coveredEventIdsByPage } = input;
  const coveredEventIds = collectPageCoveredEventIds(results, coveredEventIdsByPage);
  const toolEvidence = results
    .map(r => r.toolEvidence || '')
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
  const repaired = results.some(r => r.repaired === true);
  const pageRows = results.map((result, index) => ({
    index,
    result,
    scorecard: result.scorecard,
    eventIds: eventIdsByPage[index]?.length ? eventIdsByPage[index]! : (result.coveredEventIds || [])
  }));
  const validPages = pageRows.filter((p): p is typeof p & { scorecard: AnalystScorecard } => Boolean(p.scorecard));

  if (validPages.length === 0) {
    const unstructured = pageRows
      .map(p => p.result.unstructured || '')
      .filter(Boolean)
      .join(' ')
      .trim()
      .slice(0, 600);
    return {
      seat,
      unstructured: unstructured || 'No valid scorecard returned for the full slate.',
      repaired,
      coveredEventIds,
      toolEvidence
    };
  }

  const pageConfidence = (page: (typeof validPages)[number]): number => {
    const value = Number(page.scorecard.confidence);
    return Number.isFinite(value) ? clamp01(value) : 0;
  };
  const confidenceOrder = [...validPages].sort((a, b) =>
    pageConfidence(b) - pageConfidence(a) || a.index - b.index
  );
  const pageByIndex = new Map(validPages.map(p => [p.index, p] as const));

  type PickSelection = { pageIndex: number; pickIndex: number; pick: AnalystScorecard['picks'][number] };
  const totalPicks = validPages.reduce((sum, p) => sum + p.scorecard.picks.length, 0);
  let selected: PickSelection[] = [];
  if (totalPicks <= 8) {
    for (const page of validPages) {
      page.scorecard.picks.forEach((pick, pickIndex) => {
        selected.push({ pageIndex: page.index, pickIndex, pick });
      });
    }
  } else {
    let round = 0;
    while (selected.length < 8 && round < 8) {
      let added = false;
      for (const ordered of confidenceOrder) {
        const pick = ordered.scorecard.picks[round];
        if (!pick) continue;
        selected.push({ pageIndex: ordered.index, pickIndex: round, pick });
        added = true;
        if (selected.length >= 8) break;
      }
      if (!added) break;
      round++;
    }
    selected.sort((a, b) => a.pageIndex - b.pageIndex || a.pickIndex - b.pickIndex);
  }
  const seenRows = new Set<string>();
  const picks: AnalystScorecard['picks'] = [];
  for (const entry of selected) {
    const row = String(entry.pick?.row || '').toUpperCase();
    if (!row || seenRows.has(row)) continue;
    seenRows.add(row);
    picks.push(entry.pick);
    if (picks.length >= 8) break;
  }

  const keptRows = new Set(picks.map(p => String(p.row || '').toUpperCase()));
  let parlay: AnalystScorecard['parlay'] | undefined;
  for (const page of confidenceOrder) {
    const candidate = page.scorecard.parlay;
    if (!candidate || !Array.isArray(candidate.rows) || candidate.rows.length === 0) continue;
    const rows = candidate.rows.filter(row => keptRows.has(String(row || '').toUpperCase()));
    if (rows.length === 0) continue;
    if (candidate.rows.length >= 2 && rows.length < 2) continue;
    parlay = { rows, targetFit: candidate.targetFit };
    break;
  }

  const weightTotal = validPages.reduce((sum, p) => sum + Math.max(1, p.eventIds.length), 0);
  const confidence = clamp01(
    validPages.reduce((sum, p) => sum + pageConfidence(p) * Math.max(1, p.eventIds.length), 0) / Math.max(1, weightTotal)
  );
  const edgePages = validPages.filter(p => typeof (p.scorecard as any).edge === 'number' && Number.isFinite((p.scorecard as any).edge));
  const edgeWeight = edgePages.reduce((sum, p) => sum + Math.max(1, p.eventIds.length), 0);
  const edge = edgePages.length > 0
    ? roundTo(
        edgePages.reduce((sum, p) => sum + Number((p.scorecard as any).edge) * Math.max(1, p.eventIds.length), 0) /
          Math.max(1, edgeWeight),
        2
      )
    : undefined;

  const risks = validPages
    .map(p => String((p.scorecard as any).key_risk || '').trim())
    .filter(Boolean);
  const missingPages = pageRows.filter(p => !p.scorecard).map(p => `part ${p.index + 1}`);
  if (missingPages.length > 0) risks.push(`${missingPages.join(', ')} unparsed`);
  const keyRisk = (Array.from(new Set(risks)).join('; ') || 'Full-slate split review').slice(0, 120);
  const anyOkStatus = validPages.some(p => p.scorecard.status === 'ok');
  const status: AnalystScorecard['status'] = picks.length > 0 || anyOkStatus ? 'ok' : 'no_play';

  const mergedScorecard: any = {
    seat,
    picks,
    ...(parlay ? { parlay } : {}),
    ...(typeof edge === 'number' ? { edge } : {}),
    key_risk: keyRisk,
    confidence: roundTo(confidence, 3),
    status
  };
  return {
    seat,
    scorecard: mergedScorecard as AnalystScorecard,
    repaired,
    coveredEventIds,
    toolEvidence
  };
}

export interface ClassicPageMergeResult {
  report: string;
  coveredEventIds: string[];
  toolEvidence: string;
  toolEvidenceItems: any[];
  marketToolRecords: any[];
  toolCallTrace: any[];
  finalPromptSent: string;
  rounds: number;
  toolCallsExecuted: string[];
}

function parsePageReport(raw: unknown): any | null {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function uniqueStrings(values: unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function mergeClassicSeatPages(input: {
  results: any[];
  eventIdsByPage: string[][];
  prompts: string[];
  coveredEventIdsByPage?: string[][];
}): ClassicPageMergeResult {
  const { results, prompts, coveredEventIdsByPage } = input;
  const coveredEventIds = collectPageCoveredEventIds(results, coveredEventIdsByPage);
  const parsed = results.map(r => parsePageReport(r?.report));
  const objects = parsed.filter((p): p is Record<string, any> => Boolean(p));
  const toolEvidence = results
    .map(r => (typeof r?.toolEvidence === 'string' ? r.toolEvidence : ''))
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
  const toolEvidenceItems = results.flatMap(r => Array.isArray(r?.toolEvidenceItems) ? r.toolEvidenceItems : []);
  const marketToolRecords = results.flatMap(r => Array.isArray(r?.marketToolRecords) ? r.marketToolRecords : []);
  const toolCallTrace = results.flatMap(r => Array.isArray(r?.toolCallTrace) ? r.toolCallTrace : []);
  const toolCallsExecuted = uniqueStrings(results.flatMap(r => Array.isArray(r?.toolCallsExecuted) ? r.toolCallsExecuted : []));

  if (objects.length === 0) {
    const summary = results
      .map(r => String(r?.report || '').trim())
      .filter(Boolean)
      .join(' ')
      .slice(0, 2000);
    return {
      report: JSON.stringify({ insights: [], anomalies: [], summary: summary || 'Full-slate split analysis completed.' }),
      coveredEventIds,
      toolEvidence,
      toolEvidenceItems,
      marketToolRecords,
      toolCallTrace,
      finalPromptSent: prompts[0] || '',
      rounds: Math.max(1, ...results.map(r => Number(r?.rounds) || 1)),
      toolCallsExecuted
    };
  }

  const merged: Record<string, any> = {};
  const insights: unknown[] = [];
  const anomalies: unknown[] = [];
  const picks: unknown[] = [];
  const scorecards: unknown[] = [];
  const summaries: string[] = [];
  const analyses: string[] = [];
  for (const obj of objects) {
    if (Array.isArray(obj.insights)) insights.push(...obj.insights);
    if (Array.isArray(obj.anomalies)) anomalies.push(...obj.anomalies);
    if (Array.isArray(obj.picks)) picks.push(...obj.picks);
    if (Array.isArray(obj.scorecards)) scorecards.push(...obj.scorecards);
    if (typeof obj.summary === 'string' && obj.summary.trim()) summaries.push(obj.summary.trim());
    if (typeof obj.analysis === 'string' && obj.analysis.trim()) analyses.push(obj.analysis.trim());
    for (const [key, value] of Object.entries(obj)) {
      if (['insights', 'anomalies', 'picks', 'scorecards', 'summary', 'analysis'].includes(key)) continue;
      if (merged[key] === undefined) merged[key] = value;
    }
  }
  merged.insights = uniqueStrings(insights);
  merged.anomalies = uniqueStrings(anomalies);
  if (picks.length > 0) {
    const seen = new Set<string>();
    merged.picks = picks.filter((pick: any) => {
      const key = pick && typeof pick === 'object'
        ? String(pick.row || pick.eventId || pick.event_id || pick.pick || pick.side || pick.selection || '').toUpperCase()
        : String(pick || '').toUpperCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  if (scorecards.length > 0) merged.scorecards = scorecards;
  merged.summary = (summaries.join(' | ') || 'Full-slate split analysis completed.').slice(0, 4000);
  if (analyses.length > 0) merged.analysis = analyses.join('\n\n').slice(0, 6000);

  return {
    report: JSON.stringify(merged),
    coveredEventIds,
    toolEvidence,
    toolEvidenceItems,
    marketToolRecords,
    toolCallTrace,
    finalPromptSent: prompts[0] || '',
    rounds: Math.max(1, ...results.map(r => Number(r?.rounds) || 1)),
    toolCallsExecuted
  };
}
