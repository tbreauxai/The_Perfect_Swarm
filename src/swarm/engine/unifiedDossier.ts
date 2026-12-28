import type { SwarmContext } from '../context.ts';
import type { GameHeader } from '../context/gameHeaders.ts';
import type { GameQueryCache } from '../cache/gameQueryCache.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import { executeToolWithCacheAndTimeout, TOOL_EXECUTION_TIMEOUT_MS } from './triageExecutor.ts';
import type { ToolEvidenceItem } from './seatToolLoop.ts';
import type { MarketToolRecord } from '../tools/marketRowBinding.ts';
import { isEmptyToolSummary, type ToolCallTraceEntry } from '../tools/pullBeforePass.ts';
import { isIndoorLeagueGame } from '../tools/duelodds/environmentWeather.ts';
import { HOP1_RPC_RETRY_TIMEOUT_MS, HOP1_RPC_TIMEOUT_MS } from '../tools/duelodds/rpcClient.ts';
import { americanOddsToImpliedPct } from '../math/probabilityMath.ts';
import {
  extractInjuryUnknownReason,
  formatInjuryUnknown,
  isInjuryUnknownOrUnavailable,
  normalizeInjurySummary,
  type InjuryDataState,
} from '../injuryState.ts';

const TWO_HOP_DOSSIER_TOOLS = [
  'get_matchup_fundamentals',
  'get_injury_and_roster_delta',
  'get_market_movement',
] as const;

/** P7: outdoor physics only. Never fetched for a roofed game or an indoor league. */
export const OUTDOOR_WEATHER_TOOL = 'get_environment_and_weather';

export interface UnifiedDossierSection {
  tool: string;
  event_id: string;
  status: 'ok' | 'empty' | 'error';
  summary: string;
  tokenCost: number;
}

export interface UnifiedDossierTraceEntry {
  tool: string;
  eventId: string;
  status: 'data' | 'empty' | 'error';
  tokenCost: number;
  sectionIndex: number | null;
  durationMs?: number;
  cached?: boolean;
}

export type DossierGapPillar = 'fundamentals' | 'market';

export interface DossierDataGap {
  eventId: string;
  gaps: DossierGapPillar[];
}

export interface DossierCoverageSummary {
  coveredEventIds: string[];
  gapEventIds: string[];
  fundamentalsGapEventIds: string[];
  marketGapEventIds: string[];
  dataGaps: DossierDataGap[];
}

export interface UnifiedGameDossierEntry {
  eventId: string;
  matchup: string;
  sport: string;
  rows?: string;
  modelSignal?: string;
  fundamentals?: string;
  /** Why fundamentals stayed unavailable after the tool/RPC retry. */
  fundamentalsUnavailableReason?: string;
  injuries?: string;
  /** Named state of the injury read; unknown/unavailable when missing or failed. */
  injuryStatus?: InjuryDataState;
  injuryStatusReason?: string;
  market?: string;
  /** Outdoor-only weather line. Absent for indoor leagues and roofed games. */
  weather?: string;
  /** Venue line parsed from a snapshot dossier; absent for live tool-fetched dossiers. */
  venue?: string;
  /** Market snapshot timestamp ("as of ...") parsed from a snapshot dossier. */
  asOf?: string;
  /** Missing or unusable core dossier pillars for this game. */
  dataGaps?: DossierGapPillar[];
  /** Per-side/partial data gap notes parsed from a snapshot dossier; absent for live entries. */
  gapNotes?: string[];
  hasDirectionalSteam: boolean;
  outCountDiff: number;
  netMarginGap: number;
}

/** Extracts the last valid American odds price from a row or option text. */
export function extractAmericanOddsFromText(text: unknown): number | undefined {
  const raw = String(text ?? '');
  const matches = [...raw.matchAll(/(?:^|[^\d.])([+-]\d{3,4})(?![\d.])/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && Math.abs(n) >= 100);
  return matches.length > 0 ? matches[matches.length - 1] : undefined;
}

interface RowMarketSeed {
  id: string;
  text: string;
  odds?: number;
  groupKey: string;
}

const TOTAL_MARKET_LABEL_RE = /\b(?:tot|totals?|o\/u|over\/under|over|under)\b/i;
const TOTAL_SIDE_LINE_RE = /(?:^|\s)(?:o|u)\s*[+-]?\d+(?:\.\d+)?(?:\s|\(|$)/i;
const TOTAL_SHORT_LINE_RE = /(?:^|\s)ou\s*[+-]?\d+/i;
const TOTAL_LINE_VALUE_RE = /\b(?:totals?|tot|o\/u|ou|over\/under|over|under|o|u)\b\s*[:=]?\s*([+-]?\d+(?:\.\d+)?)/i;
const MONEYLINE_LABEL_RE = /\b(?:ml|moneyline|h2h)\b/i;
const SPREAD_LABEL_RE = /\b(?:spr|spread|runline|puckline|handicap)\b/i;
const loggedVigFreeSkipMessages = new Set<string>();

function logVigFreeSkip(message: string): void {
  if (loggedVigFreeSkipMessages.has(message)) return;
  loggedVigFreeSkipMessages.add(message);
  console.debug(message);
}

/**
 * Market pool key for vig-free normalization. Totals (TOT/TOTAL/O/U/Over/Under),
 * spreads (line-scoped), and moneylines must never share a pool. Returns
 * `unclassified` when the label is unknown; callers keep that row out of groups.
 */
function rowMarketGroupKey(text: string): string {
  const cleaned = String(text || '')
    .replace(/\bmkt\s*=\s*\d+(?:\.\d+)?%?/gi, ' ')
    .replace(/[+-]\d{3,4}/g, ' ');
  const isTotal = TOTAL_MARKET_LABEL_RE.test(cleaned)
    || TOTAL_SIDE_LINE_RE.test(cleaned)
    || TOTAL_SHORT_LINE_RE.test(cleaned);
  if (isTotal) {
    const line = cleaned.match(TOTAL_LINE_VALUE_RE)?.[1]
      ?? cleaned.match(/\d+(?:\.\d+)?/)?.[0];
    const normalizedLine = line !== undefined ? Math.abs(Number(line)) : undefined;
    return `total:${normalizedLine !== undefined && Number.isFinite(normalizedLine) ? normalizedLine : 'x'}`;
  }
  if (MONEYLINE_LABEL_RE.test(cleaned)) return 'ml';
  const signedLine = cleaned.match(/[+-]\d+(?:\.\d+)?/)?.[0];
  if (SPREAD_LABEL_RE.test(cleaned) || signedLine) {
    const line = signedLine ?? cleaned.match(/\d+(?:\.\d+)?/)?.[0];
    const normalizedLine = line !== undefined ? Math.abs(Number(line)) : undefined;
    return `spread:${normalizedLine !== undefined && Number.isFinite(normalizedLine) ? normalizedLine : 'x'}`;
  }
  return 'unclassified';
}

function computeVigFreePctByRowId(options: Array<{ id?: string; text: string }>): Map<string, number> {
  const seeds: RowMarketSeed[] = [];
  for (const opt of options) {
    const id = String(opt?.id || '').trim().toUpperCase();
    const text = String(opt?.text || '').trim();
    if (!id || !text) continue;
    const odds = extractAmericanOddsFromText(text);
    const baseKey = rowMarketGroupKey(text);
    const groupKey = baseKey === 'unclassified' ? `unclassified:${id}` : baseKey;
    seeds.push({ id, text, ...(odds !== undefined ? { odds } : {}), groupKey });
  }
  const groups = new Map<string, RowMarketSeed[]>();
  for (const seed of seeds) {
    if (seed.odds === undefined) continue;
    const list = groups.get(seed.groupKey) || [];
    list.push(seed);
    groups.set(seed.groupKey, list);
  }
  const fairById = new Map<string, number>();
  for (const [groupKey, group] of groups) {
    if (group.length === 1) {
      const seed = group[0]!;
      const impliedPct = americanOddsToImpliedPct(seed.odds as number);
      if (impliedPct !== undefined && impliedPct > 0 && impliedPct < 100) {
        fairById.set(seed.id, impliedPct);
      }
      continue;
    }
    if (group.length !== 2) {
      const kind = groupKey.startsWith('unclassified') ? 'unclassified row' : 'market pool';
      logVigFreeSkip(
        `[VigFree] Skipping ${kind} ${groupKey}: expected exactly 2 priced rows, got ${group.length} (${group.map((seed) => seed.id).join(', ')}). Market pct left unset.`,
      );
      continue;
    }
    const implied = group.map((seed) => (americanOddsToImpliedPct(seed.odds as number) ?? 0) / 100);
    const overround = implied.reduce((sum, p) => sum + p, 0);
    if (!(overround > 0)) {
      logVigFreeSkip(`[VigFree] Skipping market pool ${groupKey}: non-positive implied total for rows ${group.map((seed) => seed.id).join(', ')}. Market pct left unset.`);
      continue;
    }
    group.forEach((seed, index) => {
      const p = implied[index] || 0;
      const fair = (p / overround) * 100;
      if (fair > 0 && fair < 100) fairById.set(seed.id, fair);
    });
  }
  return fairById;
}

/** Vig-free market probability (%) for every priced row option in a game header. */
export function getVigFreeMarketProbabilitiesByRow(header: GameHeader): Map<string, number> {
  return computeVigFreePctByRowId((header?.options || []).map((opt) => ({ id: opt.id, text: opt.text })));
}

/** Appends vig-free `mkt=XX.X%` to each priced R# row in a pipe-delimited row string. */
export function annotateRowsWithVigFreeMarketProbability(rowsText: unknown): string {
  const raw = String(rowsText ?? '').trim();
  if (!raw) return '';
  const segments = raw.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return raw;
  const parsed = segments.map((segment) => {
    const match = segment.match(/^(R\d+)\s*[:|\s-]\s*(.*)$/i);
    const id = match?.[1]?.toUpperCase() || '';
    const text = match?.[2] || segment;
    return { segment, id, text };
  });
  const fair = computeVigFreePctByRowId(parsed.map((p) => ({ id: p.id, text: p.text })));
  return parsed.map((p) => {
    if (!p.id || /\bmkt\s*=/i.test(p.segment)) return p.segment;
    const pct = fair.get(p.id);
    if (pct === undefined) return p.segment;
    return `${p.segment} mkt=${pct.toFixed(1)}%`;
  }).join(' | ');
}

/**
 * Formats compact R# row mappings for inline display directly beneath each game's
 * unified dossier header. Odds prices are omitted; each priced row carries its
 * vig-free market probability as `mkt=XX.X%`.
 */
export function formatCompactDossierRows(header: GameHeader): string {
  if (!header || !Array.isArray(header.options) || header.options.length === 0) {
    return '';
  }
  const fairByRow = computeVigFreePctByRowId(header.options.map((opt) => ({ id: opt.id, text: opt.text })));
  return header.options
    .map((opt) => {
      const id = String(opt?.id || '').trim().toUpperCase();
      const rawText = String(opt?.text || '').trim();
      if (!id || !rawText) return '';
      const cleanedText = rawText
        .replace(/\s*\(\s*[+-]\d{3,4}\s*\)\s*/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!cleanedText) return '';
      const fair = fairByRow.get(id);
      return fair !== undefined ? `${id}:${cleanedText} mkt=${fair.toFixed(1)}%` : `${id}:${cleanedText}`;
    })
    .filter(Boolean)
    .join(' | ');
}

export interface UnifiedRowMarketMetric {
  fairProbability?: number;
  impliedProbability?: number;
  americanOdds?: number;
  decimalOdds?: number;
}

/** Row-id market metrics (vig-free fair probability, implied probability, odds) for code edge math. */
export function buildMarketMetricsByRow(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[] | null,
): Map<string, UnifiedRowMarketMetric> {
  const out = new Map<string, UnifiedRowMarketMetric>();
  const entryRowsByEvent = new Map<string, Map<string, string>>();
  for (const entry of entries || []) {
    if (!entry?.eventId) continue;
    const rowsById = new Map<string, string>();
    for (const segment of String(entry.rows || '').split(/\s*\|\s*/)) {
      const match = segment.match(/^(R\d+)\b/i);
      if (match) rowsById.set(match[1]!.toUpperCase(), segment);
    }
    entryRowsByEvent.set(entry.eventId, rowsById);
  }
  for (const header of headers || []) {
    const fairByRow = computeVigFreePctByRowId((header.options || []).map((opt) => ({ id: opt.id, text: opt.text })));
    const entryRows = entryRowsByEvent.get(header.eventId);
    for (const opt of header.options || []) {
      const rowId = String(opt?.id || '').trim().toUpperCase();
      if (!rowId) continue;
      const entryRowText = entryRows?.get(rowId) || '';
      const sourceText = `${String(opt.text || '')} ${entryRowText}`;
      const odds = extractAmericanOddsFromText(sourceText);
      const mktMatch = sourceText.match(/\bmkt\s*=\s*(\d+(?:\.\d+)?)%/i);
      const fairPct = fairByRow.get(rowId) ?? (mktMatch ? Number(mktMatch[1]) : undefined);
      const impliedPct = odds !== undefined ? americanOddsToImpliedPct(odds) : undefined;
      const decimalOdds = odds !== undefined
        ? (odds < 0 ? 1 + 100 / -odds : 1 + odds / 100)
        : (fairPct !== undefined && fairPct > 0 ? 100 / fairPct : undefined);
      if (fairPct === undefined && impliedPct === undefined && odds === undefined) continue;
      out.set(rowId, {
        ...(fairPct !== undefined ? { fairProbability: fairPct / 100 } : {}),
        ...(impliedPct !== undefined ? { impliedProbability: impliedPct / 100 } : {}),
        ...(odds !== undefined ? { americanOdds: odds } : {}),
        ...(decimalOdds !== undefined ? { decimalOdds } : {}),
      });
    }
  }
  return out;
}

export type PreGateDisqualificationReason =
  | 'no_priced_rows'
  | 'stale_only_lines'
  | 'all_rows_blocked_or_taxed';

export interface PreGateDisqualifiedGame {
  eventId: string;
  matchup: string;
  reason: PreGateDisqualificationReason;
}

export interface SlatePreGateResult {
  playableHeaders: GameHeader[];
  disqualified: PreGateDisqualifiedGame[];
  excludedEventIds: string[];
  footer: string;
}

const BLOCKED_OR_QUARANTINED_ROW_RE = /\[?(?:BLOCKED TRAP[^\]]*|DO NOT BET|QUARANTINED[^\]]*|QUARANTINED_ARCHETYPE|BLOCKED_ROW)\]?/i;
const STALE_ROW_RE = /\b(?:stale(?:[_-]?only|[_-]?line)?|line[_-]?stale)\b/i;

function normalizePreGateRows(header: GameHeader, entry?: UnifiedGameDossierEntry | null): string[] {
  const entryRows = String(entry?.rows || '').split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  const entryById = new Map<string, string>();
  for (const seg of entryRows) {
    const m = seg.match(/^(R\d+)\b/i);
    if (m) entryById.set(m[1]!.toUpperCase(), seg);
  }
  const options = header.options || [];
  if (options.length > 0) {
    return options.map((opt) => {
      const id = String(opt?.id || '').trim().toUpperCase();
      const entrySeg = id ? entryById.get(id) || '' : '';
      return `${id}: ${String(opt?.text || '').trim()} ${entrySeg}`.trim();
    }).filter(Boolean);
  }
  return entryRows;
}

/** Deterministically classifies one game as playable or disqualified for model calls. */
export function evaluateGamePreGate(
  header: GameHeader,
  entry?: UnifiedGameDossierEntry | null,
  options?: { blockedTrapText?: string },
): PreGateDisqualificationReason | null {
  const rows = normalizePreGateRows(header, entry);
  const pricedRows = rows.filter((row) =>
    extractAmericanOddsFromText(row) !== undefined || /\bprice\s*=\s*(?:value|fair|taxed)\b/i.test(row)
  );
  if (rows.length === 0 || pricedRows.length === 0) return 'no_priced_rows';
  const source = [header.away, header.home, header.eventId, entry?.rows, entry?.market, entry?.fundamentals]
    .filter(Boolean)
    .join('\n');
  const marketStaleOnly = /\bstale[-_ ]?only\b|\bno fresh lines?\b/i.test(source) &&
    !/\bfresh line\b/i.test(source);
  if (marketStaleOnly || pricedRows.every((row) => STALE_ROW_RE.test(row))) {
    return 'stale_only_lines';
  }
  const trapText = String(options?.blockedTrapText || '');
  const matchupNames = [header.eventId, header.away, header.home]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 3);
  const gameBlockedByCaller = Boolean(trapText) &&
    /\[BLOCKED TRAP\s*-\s*DO NOT BET\]|\bQUARANTINED\b|\bDO NOT BET\b/i.test(trapText) &&
    matchupNames.some((name) => trapText.toLowerCase().includes(name.toLowerCase()));
  const rowBlocked = (row: string): boolean =>
    gameBlockedByCaller || BLOCKED_OR_QUARANTINED_ROW_RE.test(row);
  if (rows.every((row) => /\bprice\s*=\s*taxed\b/i.test(row) || rowBlocked(row))) {
    return 'all_rows_blocked_or_taxed';
  }
  return null;
}

/** Splits a slate into playable games and a one-line read-only pre-gate footer. */
export function partitionSlatePreGate(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[] | null,
  options?: { blockedTrapText?: string },
): SlatePreGateResult {
  const entryById = new Map<string, UnifiedGameDossierEntry>();
  for (const entry of entries || []) {
    if (entry?.eventId && !entryById.has(entry.eventId)) entryById.set(entry.eventId, entry);
  }
  const playableHeaders: GameHeader[] = [];
  const disqualified: PreGateDisqualifiedGame[] = [];
  for (const header of headers || []) {
    const reason = evaluateGamePreGate(header, entryById.get(header.eventId), options);
    if (!reason) {
      playableHeaders.push(header);
      continue;
    }
    disqualified.push({
      eventId: header.eventId,
      matchup: `${header.away || 'Away'} @ ${header.home || 'Home'}`,
      reason,
    });
  }
  const excludedEventIds = disqualified.map((d) => d.eventId);
  const footer = disqualified.length > 0
    ? `Pre-gate footer (read-only): ${disqualified.length} disqualified game(s) not analyzed: ${disqualified.map((d) => `${d.eventId} (${d.reason})`).join(', ')}.`
    : '';
  return { playableHeaders, disqualified, excludedEventIds, footer };
}

export interface UnifiedSlateDossier {
  mode: 'two-hop-slate';
  active_event_ids: string[];
  sections: UnifiedDossierSection[];
  tool_call_trace: UnifiedDossierTraceEntry[];
  entries: UnifiedGameDossierEntry[];
  toolEvidenceItems: ToolEvidenceItem[];
  marketToolRecords: MarketToolRecord[];
  rawToolCallTrace: ToolCallTraceEntry[];
  coveredEventIds: string[];
  gapEventIds?: string[];
  fundamentalsGapEventIds?: string[];
  marketGapEventIds?: string[];
  dataGaps?: DossierDataGap[];
  tokenEstimate: number;
  totalDurationMs: number;
}

const MISSING_DOSSIER_VALUE_RE = /^(?:unavailable|n\/a|na|not available|no data|missing|unknown|error|failed|not fetched|none)$/i;

/**
 * L28: a dossier pillar counts as real data only when the value is not a missing/empty placeholder.
 * Empty tool summaries, failed calls, and literal "Unavailable" values are gaps, not coverage.
 */
export function isUsableDossierPillarText(value: unknown): boolean {
  const raw = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  const withoutLabel = raw
    .replace(/^(?:fundamentals?|market(?:\s+movement)?|injuries|injury(?:\s*&\s*roster\s+delta)?)\s*:\s*/i, '')
    .trim();
  if (!withoutLabel) return false;
  if (MISSING_DOSSIER_VALUE_RE.test(withoutLabel)) return false;
  if (isEmptyToolSummary(withoutLabel)) return false;
  if (/^(?:\[?TOOL_(?:ERROR|TIMEOUT)\b|Error\b)/i.test(withoutLabel)) return false;
  if (/\b(?:no canonical game for|no FanDuel snapshots? tracked|no (?:market\s+)?snapshots? tracked|no game logs available)\b/i.test(withoutLabel)) return false;
  if (/\b(?:fundamentals?|market(?:\s+movement)?|matchup)\s+(?:data\s+)?(?:is\s+)?(?:unavailable|not available|missing)\b/i.test(withoutLabel) && withoutLabel.length <= 160) return false;
  return true;
}

/** Returns the core pillars that are empty or unusable for one game. */
export function getDossierEntryGaps(entry?: UnifiedGameDossierEntry | null): DossierGapPillar[] {
  if (!entry) return ['fundamentals', 'market'];
  const gaps: DossierGapPillar[] = [];
  if (!isUsableDossierPillarText(entry.fundamentals)) gaps.push('fundamentals');
  if (!isUsableDossierPillarText(entry.market)) gaps.push('market');
  return gaps;
}

/** Formats core pillar gaps plus optional per-side snapshot gap notes as one line. */
export function formatDossierGapLine(
  gaps: string[],
  gapNotes?: string[],
  fundamentalsUnavailableReason?: string,
): string {
  const notes = (gapNotes || [])
    .map((note) => String(note || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (gaps.length === 0 && notes.length === 0) return '';
  const reason = String(fundamentalsUnavailableReason || '').replace(/\s+/g, ' ').trim();
  const parts: string[] = [];
  if (gaps.length > 0) parts.push(gaps.join(', '));
  if (reason && gaps.includes('fundamentals')) parts.push(`fundamentals unavailable: ${reason}`);
  if (notes.length > 0) parts.push(notes.join('; '));
  return `Gaps: ${parts.join('; ')}`;
}

/** True only when a game has real fundamentals and market data backing. */
export function hasRealDossierBacking(entry?: UnifiedGameDossierEntry | null): boolean {
  return getDossierEntryGaps(entry).length === 0;
}

export function summarizeDossierCoverage(
  entries?: UnifiedGameDossierEntry[] | null,
): DossierCoverageSummary {
  const summary: DossierCoverageSummary = {
    coveredEventIds: [],
    gapEventIds: [],
    fundamentalsGapEventIds: [],
    marketGapEventIds: [],
    dataGaps: [],
  };
  const seen = new Set<string>();
  for (const entry of entries || []) {
    if (!entry || typeof entry !== 'object') continue;
    const eventId = String(entry.eventId || '').trim();
    if (!eventId || seen.has(eventId)) continue;
    seen.add(eventId);
    const gaps = getDossierEntryGaps(entry);
    if (gaps.length === 0) {
      summary.coveredEventIds.push(eventId);
      continue;
    }
    summary.gapEventIds.push(eventId);
    if (gaps.includes('fundamentals')) summary.fundamentalsGapEventIds.push(eventId);
    if (gaps.includes('market')) summary.marketGapEventIds.push(eventId);
    summary.dataGaps.push({ eventId, gaps });
  }
  return summary;
}

export interface FormattedUnifiedDossier {
  text: string;
  sectionsIncluded: number;
  fullSectionsIncluded?: number;
  compactSectionsIncluded?: number;
  truncated: boolean;
}

const TOOL_BANNER_ANYWHERE_RE =
  /\[(?:MATCHUP FUNDAMENTALS|INJURY\s*&\s*ROSTER DELTA|MARKET MOVEMENT)[^\]]*\]:?\s*/gi;

/**
 * Strips repeated per-tool header banners and normalizes empty injury boilerplate
 * so per-game dossiers remain compact (~30-40% fewer tokens) without losing facts,
 * while strictly preserving Health Balance and two-sided Steam tags.
 */
export function compressDossierPillarSummary(tool: string, summary: string): string {
  const normTool = tool.replace(/_v1$/i, '').trim();
  const lines = String(summary || '')
    .split(/\r?\n/)
    .map((l) => {
      let cleaned = l.trim().replace(TOOL_BANNER_ANYWHERE_RE, '').trim();
      if (/\bL5:\s*\d+-\d+/i.test(cleaned)) {
        cleaned = cleaned.replace(/\s*\|\s*Recent\s+[WL,\s]+(?=\s*\||$)/gi, '');
      }
      return cleaned.replace(/\bBooks\s+Tracked:\s*/gi, 'Books: ').trim();
    })
    .filter(Boolean);

  if (lines.length === 0) {
    return normTool === 'get_injury_and_roster_delta'
      ? formatInjuryUnknown('empty_tool_summary: injury tool returned an empty summary')
      : 'Unavailable';
  }

  const joined = lines.join(' | ').replace(/\s+/g, ' ').trim();
  if (normTool === 'get_injury_and_roster_delta') {
    if (isEmptyToolSummary(summary)) {
      return formatInjuryUnknown('empty_tool_summary: injury tool returned no injury rows');
    }
    const normalized = normalizeInjurySummary(joined, 'injury_feed_unavailable: injury tool returned no injury data');
    if (normalized.state !== 'available') return normalized.text;
  }
  return joined;
}

export interface QualitativePillarEvaluation {
  pillarCount: number;
  alignedPillarCount: number;
  /** Total (over/under) lean from the dossier text, or null when nothing speaks to the total. */
  totalLeanSide?: 'over' | 'under' | null;
  /** 0..4 total-side signals that agree with `totalLeanSide`. */
  totalAlignedPillarCount?: number;
  winningSide?: 'home' | 'away' | null;
  winningTeam?: string;
  homePillarCount?: number;
  awayPillarCount?: number;
  totalSteamTag?: string;
  tags: string[];
  hasDirectionalSteam: boolean;
  isUncertainQuestionable: boolean;
  outCountDiff: number;
  netMarginGap: number;
  weightedMarginRank: number;
  contraSteamRiskSide?: 'home' | 'away' | null;
  contraSteamTag?: string;
  winningSideHasBoardRow?: boolean;
  restTrapSide?: 'home' | 'away' | null;
  formSide?: 'home' | 'away' | null;
  healthSide?: 'home' | 'away' | null;
  steamSide?: 'home' | 'away' | null;
}

function extractSharpSteamMetrics(rawText: string): { impliedShiftPp: number; spreadMovePts: number } {
  if (!rawText) return { impliedShiftPp: 0, spreadMovePts: 0 };
  let impliedShiftPp = 0;
  let spreadMovePts = 0;

  const ppMatches = rawText.matchAll(/([+-]?\d+(?:\.\d+)?)\s*(?:pp\s*imp(?:lied)?|%\s*imp(?:lied)?|pp\b)/gi);
  for (const m of ppMatches) {
    const ppGroup = m[1];
    if (ppGroup === undefined) continue;
    const v = Math.abs(parseFloat(ppGroup));
    if (Number.isFinite(v) && v > impliedShiftPp) impliedShiftPp = v;
  }

  const arrowMatches = rawText.matchAll(/([+-]?\d+(?:\.\d+)?)\s*(?:->|→)\s*([+-]?\d+(?:\.\d+)?)/g);
  for (const m of arrowMatches) {
    const arrowFrom = m[1];
    const arrowTo = m[2];
    if (arrowFrom === undefined || arrowTo === undefined) continue;
    const a = parseFloat(arrowFrom);
    const b = parseFloat(arrowTo);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    if (Math.abs(a) >= 100 || Math.abs(b) >= 100) {
      const pA = americanOddsToImpliedPct(a);
      const pB = americanOddsToImpliedPct(b);
      if (pA !== undefined && pB !== undefined) {
        const delta = Math.abs(pB - pA);
        if (delta > impliedShiftPp) impliedShiftPp = Math.round(delta * 10) / 10;
      }
    } else if (Math.abs(a) < 50 && Math.abs(b) < 50) {
      const pts = Math.abs(b - a);
      if (pts > spreadMovePts) spreadMovePts = Math.round(pts * 10) / 10;
    }
  }

  const ptsMatch = rawText.match(/([+-]?\d+(?:\.\d+)?)\s*pts?\b/i);
  if (ptsMatch) {
    const pts = Math.abs(parseFloat(ptsMatch[1] ?? ''));
    if (Number.isFinite(pts) && pts > spreadMovePts) spreadMovePts = pts;
  }

  return { impliedShiftPp, spreadMovePts };
}

interface ParsedTeamLine {
  abbr: string;
  wins: number;
  losses: number;
  pfAvg: number | null;
  netMargin: number | null;
  l5Wins: number | null;
  l5Losses: number | null;
}

function parseSideLineFromFundamentals(text: string, prefix: 'Home' | 'Away'): ParsedTeamLine | null {
  const re = new RegExp(
    `${prefix}\\s*\\(([^)]+)\\)\\s*:\\s*(?:W-L\\s*)?(\\d+)-(\\d+)` +
      `(?:[^|\\n]*\\|\\s*PF\\/PA\\s*([\\d.]+)\\s*\\/\\s*[\\d.]+)?` +
      `[^\\n]*?(?:Net\\s*Margin|Net|Diff)\\s*:?\\s*([+-]?\\d+(?:\\.\\d+)?)` +
      `(?:[^\\n]*?\\bL5:\\s*(\\d+)-(\\d+))?`,
    'i',
  );
  const m = text.match(re);
  if (!m) return null;
  const abbr = m[1];
  if (abbr === undefined) return null;
  const wins = Number(m[2]);
  const losses = Number(m[3]);
  const pfAvg = m[4] !== undefined ? Number(m[4]) : null;
  const netMargin = m[5] !== undefined ? Number(m[5]) : null;
  const l5Wins = m[6] !== undefined ? Number(m[6]) : null;
  const l5Losses = m[7] !== undefined ? Number(m[7]) : null;
  return {
    abbr: abbr.trim(),
    wins,
    losses,
    pfAvg: Number.isFinite(pfAvg) ? pfAvg : null,
    netMargin: Number.isFinite(netMargin) ? netMargin : null,
    l5Wins: Number.isFinite(l5Wins) ? l5Wins : null,
    l5Losses: Number.isFinite(l5Losses) ? l5Losses : null,
  };
}

function teamNameMatchesLabel(label: string, abbr: string, matchupPart: string): boolean {
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const nl = norm(label);
  if (!nl) return false;
  const na = norm(abbr);
  if (na && (nl === na || nl.split(' ').includes(na))) return true;
  const tokens = norm(matchupPart)
    .split(' ')
    .filter((t) => t.length >= 3);
  return tokens.some((tok) => nl === tok || nl.includes(tok));
}

function hasBoardRowForSide(
  rowsText: string | undefined,
  side: 'home' | 'away' | null,
  homeAbbr: string,
  homeMatchupName: string,
  awayAbbr: string,
  awayMatchupName: string,
): boolean {
  if (!side) return true;
  if (!rowsText || !/\bR\d+:/i.test(rowsText)) return true;

  const segments = rowsText.split(/\s*\|\s*|\r?\n/).map((s) => s.trim()).filter(Boolean);
  let sawSideRow = false;
  for (const seg of segments) {
    const rowMatch = seg.match(/^R\d+:\s*(.+)$/i);
    const bodyGroup = rowMatch?.[1];
    if (bodyGroup === undefined) continue;
    const body = bodyGroup.trim();
    if (/^(?:Total|Over|Under)\b/i.test(body)) continue;
    sawSideRow = true;
    const cleaned = body
      .replace(/^(?:ML|Moneyline|Spread|Puckline|Runline)\s*[:\-]?\s*/i, '')
      .replace(/\s*[+-]?\d+(?:\.\d+)?(?:\s*\([^)]*\))?\s*$/g, '')
      .trim();
    if (!cleaned) continue;
    const matchesHome = teamNameMatchesLabel(cleaned, homeAbbr, homeMatchupName) || /\bhome\b/i.test(cleaned);
    const matchesAway = teamNameMatchesLabel(cleaned, awayAbbr, awayMatchupName) || /\baway\b/i.test(cleaned);
    if (side === 'home' && matchesHome && !matchesAway) return true;
    if (side === 'away' && matchesAway && !matchesHome) return true;
  }
  return !sawSideRow;
}

function allSideRowsTaxed(
  rowsText: string | undefined,
  side: 'home' | 'away' | null,
  homeAbbr: string,
  homeMatchupName: string,
  awayAbbr: string,
  awayMatchupName: string,
): boolean {
  if (!side || !rowsText) return false;
  const segments = rowsText.split(/\s*\|\s*|\r?\n/).map((s) => s.trim()).filter(Boolean);
  let matchedCount = 0;
  let taxedCount = 0;
  for (const seg of segments) {
    if (/^(?:R\d+:)?\s*(?:Total|Over|Under)\b/i.test(seg)) continue;
    const cleaned = seg
      .replace(/^R\d+:\s*/i, '')
      .replace(/^(?:ML|Moneyline|Spread|Puckline|Runline)\s*[:\-]?\s*/i, '')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\bprice\s*=\s*\w+\b/gi, ' ')
      .replace(/\s*[+-]?\d+(?:\.\d+)?(?:\s*\([^)]*\))?\s*$/g, '')
      .trim();
    if (!cleaned) continue;
    const matchesHome = teamNameMatchesLabel(cleaned, homeAbbr, homeMatchupName) || /\bhome\b/i.test(cleaned);
    const matchesAway = teamNameMatchesLabel(cleaned, awayAbbr, awayMatchupName) || /\baway\b/i.test(cleaned);
    const matchesTarget =
      (side === 'home' && matchesHome && !matchesAway) ||
      (side === 'away' && matchesAway && !matchesHome);
    if (!matchesTarget) continue;
    matchedCount++;
    if (/\bprice\s*=\s*taxed\b/i.test(seg)) {
      taxedCount++;
    }
  }
  return matchedCount > 0 && taxedCount === matchedCount;
}

function detectRestTrapSide(fundamentals: string, market: string, injuries: string): 'home' | 'away' | null {
  const combined = `${fundamentals}\n${market}\n${injuries}`;
  const hvMatch = combined.match(/Rest:\s*Home\s+(\d+)d\s+vs\s+Away\s+(\d+)d/i);
  if (hvMatch) {
    const homeDays = Number(hvMatch[1]);
    const awayDays = Number(hvMatch[2]);
    if (homeDays === 0 && awayDays >= 2) return 'home';
    if (awayDays === 0 && homeDays >= 2) return 'away';
    if (homeDays === 0 && awayDays >= 1 && /\(\s*Home\s+B2B\b/i.test(combined)) return 'home';
    if (awayDays === 0 && homeDays >= 1 && /\(\s*Away\s+B2B\b/i.test(combined)) return 'away';
    return null;
  }
  const avMatch = combined.match(/Rest:\s*Away\s+(\d+)d\s+vs\s+Home\s+(\d+)d/i);
  if (avMatch) {
    const awayDays = Number(avMatch[1]);
    const homeDays = Number(avMatch[2]);
    if (homeDays === 0 && awayDays >= 2) return 'home';
    if (awayDays === 0 && homeDays >= 2) return 'away';
    if (homeDays === 0 && awayDays >= 1 && /\(\s*Home\s+B2B\b/i.test(combined)) return 'home';
    if (awayDays === 0 && homeDays >= 1 && /\(\s*Away\s+B2B\b/i.test(combined)) return 'away';
    return null;
  }
  if (/Rest:[^|\n]*\(\s*Home\s+B2B\b/i.test(combined)) return 'home';
  if (/Rest:[^|\n]*\(\s*Away\s+B2B\b/i.test(combined)) return 'away';
  return null;
}

function isBlockedTrapCandidate(
  entry: UnifiedGameDossierEntry,
  evalInfo: QualitativePillarEvaluation,
  blockedTrapText?: string,
): boolean {
  const source = [blockedTrapText, entry.fundamentals, entry.market, entry.rows].filter(Boolean).join('\n');
  if (!source || !/\[BLOCKED TRAP\s*-\s*DO NOT BET\]/i.test(source)) return false;
  const trapLines = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /\[BLOCKED TRAP\s*-\s*DO NOT BET\]/i.test(l));
  if (trapLines.length === 0) return false;

  const matchupParts = String(entry.matchup || '').split('@');
  const awayName = (matchupParts[0] || '').trim();
  const homeName = (matchupParts[1] || '').trim();
  const targetName = evalInfo.winningSide === 'home' ? homeName : evalInfo.winningSide === 'away' ? awayName : '';
  const targetAbbr = evalInfo.winningTeam || '';

  return trapLines.some((line) => {
    if (entry.eventId && line.toLowerCase().includes(entry.eventId.toLowerCase())) return true;
    if ((targetAbbr || targetName) && teamNameMatchesLabel(line, targetAbbr, targetName)) return true;
    return false;
  });
}

/**
 * Evaluates purely qualitative matchup strength across 3 independent pillars
 * (form_edge, steam_edge, health_edge) without computing EV or implied probability.
 */
export function evaluateQualitativePillars(entry: UnifiedGameDossierEntry): QualitativePillarEvaluation {
  const fund = String(entry.fundamentals || '');
  const inj = String(entry.injuries || '');
  const mkt = String(entry.market || '');
  const matchupParts = String(entry.matchup || '').split('@');
  const awayMatchupName = (matchupParts[0] || '').trim();
  const homeMatchupName = (matchupParts[1] || '').trim();

  const homeSide = parseSideLineFromFundamentals(fund, 'Home');
  const awaySide = parseSideLineFromFundamentals(fund, 'Away');
  const rawMargins = extractNumericMargins(fund);

  const avgPf =
    homeSide?.pfAvg != null && awaySide?.pfAvg != null
      ? (homeSide.pfAvg + awaySide.pfAvg) / 2
      : homeSide?.pfAvg ?? awaySide?.pfAvg ?? null;
  const isLowScoringSport =
    /^(?:nhl|mlb)-/i.test(entry.eventId) ||
    /\b(?:nhl|icehockey_nhl|mlb|baseball_mlb)\b/i.test(entry.sport) ||
    (avgPf !== null && avgPf > 0 && avgPf < 12);

  let formSide: 'home' | 'away' | null = null;
  let formTeam = '';
  let netMarginGap = entry.netMarginGap || 0;

  if (homeSide && awaySide) {
    const hNet = homeSide.netMargin ?? 0;
    const aNet = awaySide.netMargin ?? 0;
    netMarginGap = Math.abs(hNet - aNet);
    const hGp = homeSide.wins + homeSide.losses;
    const aGp = awaySide.wins + awaySide.losses;
    const winPctGap =
      hGp > 0 && aGp > 0 ? Math.abs(homeSide.wins / hGp - awaySide.wins / aGp) : 0;
    const l5WinGap =
      homeSide.l5Wins !== null && awaySide.l5Wins !== null
        ? Math.abs(homeSide.l5Wins - awaySide.l5Wins)
        : 0;
    const clearMargin = isLowScoringSport ? netMarginGap >= 0.7 : netMarginGap >= 2.5;
    if (clearMargin || l5WinGap >= 2 || winPctGap >= 0.25) {
      if (hNet !== aNet) {
        formSide = hNet > aNet ? 'home' : 'away';
      } else if (homeSide.l5Wins !== null && awaySide.l5Wins !== null && homeSide.l5Wins !== awaySide.l5Wins) {
        formSide = homeSide.l5Wins > awaySide.l5Wins ? 'home' : 'away';
      } else {
        formSide = homeSide.wins / Math.max(1, hGp) >= awaySide.wins / Math.max(1, aGp) ? 'home' : 'away';
      }
      formTeam = formSide === 'home' ? homeSide.abbr : awaySide.abbr;
    }
  } else {
    const homeMarginMatch = fund.match(/Home\s*(?:\(([^)]+)\))?\s*:[^|\n]*?(?:Net\s*Margin|Net|Diff)\s*:?\s*([+-]?\d+(?:\.\d+)?)/i);
    const awayMarginMatch = fund.match(/Away\s*(?:\(([^)]+)\))?\s*:[^|\n]*?(?:Net\s*Margin|Net|Diff)\s*:?\s*([+-]?\d+(?:\.\d+)?)/i);
    if (homeMarginMatch && awayMarginMatch) {
      const hVal = Number(homeMarginMatch[2]);
      const aVal = Number(awayMarginMatch[2]);
      netMarginGap = Math.abs(hVal - aVal);
      const clearMargin = isLowScoringSport ? netMarginGap >= 0.7 : netMarginGap >= 2.5;
      if (clearMargin) {
        formSide = hVal >= aVal ? 'home' : 'away';
        formTeam =
          formSide === 'home'
            ? (homeMarginMatch[1]?.trim() || homeMatchupName.split(/\s+/).pop() || 'Home')
            : (awayMarginMatch[1]?.trim() || awayMatchupName.split(/\s+/).pop() || 'Away');
      }
    } else if (rawMargins.length >= 2) {
      netMarginGap = Math.abs((rawMargins[0] ?? 0) - (rawMargins[1] ?? 0));
      const clearMargin = isLowScoringSport ? netMarginGap >= 0.7 : netMarginGap >= 2.5;
      if (clearMargin) {
        const awayIdx = fund.search(/\bAway\b/i);
        const homeIdx = fund.search(/\bHome\b/i);
        const awayFirst = awayIdx !== -1 && (homeIdx === -1 || awayIdx < homeIdx);
        const hVal = (awayFirst ? rawMargins[1] : rawMargins[0]) ?? 0;
        const aVal = (awayFirst ? rawMargins[0] : rawMargins[1]) ?? 0;
        formSide = hVal >= aVal ? 'home' : 'away';
        formTeam =
          formSide === 'home'
            ? (homeMatchupName.split(/\s+/).pop() || 'Home')
            : (awayMatchupName.split(/\s+/).pop() || 'Away');
      }
    }
  }

  let steamSide: 'home' | 'away' | null = null;
  let steamTarget = '';
  let totalSteamTag = '';

  const sideSteamExplicit = mkt.match(/Side\s+Steam:\s*TOWARD\s+([^|\n;]+)/i);
  const totalSteamExplicit = mkt.match(/Total\s+Steam:\s*TOWARD\s+([^|\n;]+)/i);
  const genericSteamMatch = !sideSteamExplicit ? mkt.match(/(?:^|[|\n;]\s*)Steam:\s*TOWARD\s+([^|\n;]+)/i) : null;

  const parseSteamCandidate = (raw: string): void => {
    const cleaned = raw.replace(/\s*\([^)]*\)\s*$/g, '').trim();
    if (!cleaned || /^(?:NEUTRAL|NONE|MIXED|N\/A)$/i.test(cleaned)) return;
    if (/^(?:total\s+)?(?:over|under)\b/i.test(cleaned)) {
      if (!totalSteamTag) totalSteamTag = `TOWARD ${cleaned}`;
      return;
    }
    const strippedDir = cleaned.replace(/^(?:home|away)\s+/i, '').trim();
    const explicitHome = /^home\b/i.test(cleaned);
    const explicitAway = /^away\b/i.test(cleaned);
    const matchesHome = explicitHome || teamNameMatchesLabel(strippedDir, homeSide?.abbr || '', homeMatchupName);
    const matchesAway = explicitAway || teamNameMatchesLabel(strippedDir, awaySide?.abbr || '', awayMatchupName);
    if (matchesHome && !matchesAway) {
      steamSide = 'home';
      steamTarget = cleaned;
    } else if (matchesAway && !matchesHome) {
      steamSide = 'away';
      steamTarget = cleaned;
    } else if (/over|under|total/i.test(cleaned)) {
      if (!totalSteamTag) totalSteamTag = `TOWARD ${cleaned}`;
    }
  };

  const sideSteamCandidate = sideSteamExplicit?.[1];
  if (sideSteamCandidate !== undefined) parseSteamCandidate(sideSteamCandidate);
  const totalSteamCandidate = totalSteamExplicit?.[1];
  if (totalSteamCandidate !== undefined) {
    const cleanedTotal = totalSteamCandidate.replace(/\s*\([^)]*\)\s*$/g, '').trim();
    if (cleanedTotal && !/^(?:NEUTRAL|NONE|MIXED|N\/A)$/i.test(cleanedTotal)) {
      totalSteamTag = `TOWARD ${cleanedTotal}`;
    }
  }
  const genericSteamCandidate = genericSteamMatch?.[1];
  if (genericSteamCandidate !== undefined) parseSteamCandidate(genericSteamCandidate);

  const rawModelSig = String(
    entry.modelSignal ||
    `${entry.rows || ''} ${fund} ${mkt}`.match(/\bmodel_signal\s*=\s*(lean_home|lean_away|neutral|none)\b/i)?.[1] ||
    ''
  ).trim().toLowerCase();

  let suppressedTaxedSteamModelSide: 'home' | 'away' | null = null;
  if (steamSide) {
    const steamSegMatch = mkt.match(/(?:Side\s+)?Steam:\s*[^\n;]+/i);
    const steamMetrics = extractSharpSteamMetrics(steamSegMatch ? steamSegMatch[0] : mkt);
    const isCompletedMove = steamMetrics.spreadMovePts >= 1.0;
    const isTaxedSide = allSideRowsTaxed(
      entry.rows,
      steamSide,
      homeSide?.abbr || '',
      homeMatchupName,
      awaySide?.abbr || '',
      awayMatchupName,
    );
    if (isCompletedMove && isTaxedSide) {
      const alignedModelSig =
        (steamSide === 'home' && rawModelSig === 'lean_home') ||
        (steamSide === 'away' && rawModelSig === 'lean_away');
      if (alignedModelSig) {
        suppressedTaxedSteamModelSide = steamSide;
      }
      steamSide = null;
      steamTarget = '';
    }
  }

  const isUncertainQuestionable = /Health\s*Balance:\s*uncertain_questionable\b/i.test(inj);
  let healthSide: 'home' | 'away' | null = null;
  let healthLabel = '';
  if (!isUncertainQuestionable) {
    const healthMatch = inj.match(/Health\s*Balance:\s*(home_advantage|away_advantage)(?:\s*\(([^)]+)\))?/i);
    const healthClass = healthMatch?.[1];
    if (healthClass !== undefined) {
      const cls = healthClass.toLowerCase();
      healthSide = cls === 'home_advantage' ? 'home' : 'away';
      healthLabel = cls;
    }
  }

  // S1.1 (wf-1795638625511): Detect sharp contra-steam (`AGAINST <side>` with >=2.5pp ML implied shift
  // or >=1.0 pt spread move) and penalize that side unless `model_signal` explicitly favors it.
  let contraSteamRiskSide: 'home' | 'away' | null = null;
  let contraSteamTag = '';
  const againstMatch = mkt.match(/\bAGAINST\s+(home|away)\s+([^|\n;]+)/i);
  const againstRoleRaw = againstMatch?.[1];
  const againstRawGroup = againstMatch?.[2];
  if (againstRoleRaw !== undefined && againstRawGroup !== undefined) {
    const againstRole = againstRoleRaw.toLowerCase() as 'home' | 'away';
    const againstRaw = againstRawGroup.trim();
    const againstTeamClean = againstRaw.replace(/\s*\([^)]*\)\s*/g, '').replace(/\s+(?:ML|moneyline|spread)\s*$/i, '').trim();
    // Measure move across the full Steam segment (covers both TOWARD (...) and AGAINST (...))
    const steamSegMatch = mkt.match(/(?:Side\s+)?Steam:\s*[^\n;]+/i);
    const metrics = extractSharpSteamMetrics(steamSegMatch ? steamSegMatch[0] : mkt);
    const isSharpContra = metrics.impliedShiftPp >= 2.5 || metrics.spreadMovePts >= 1.0;

    const rawModelSig = String(
      entry.modelSignal ||
      `${entry.rows || ''} ${fund} ${mkt}`.match(/\bmodel_signal\s*=\s*(lean_home|lean_away|neutral|none)\b/i)?.[1] ||
      ''
    ).trim().toLowerCase();
    const modelFavorsAgainst =
      (againstRole === 'home' && rawModelSig === 'lean_home') ||
      (againstRole === 'away' && rawModelSig === 'lean_away');

    if (isSharpContra && !modelFavorsAgainst) {
      contraSteamRiskSide = againstRole;
      const shiftLabel = metrics.impliedShiftPp >= 2.5
        ? ` +${metrics.impliedShiftPp.toFixed(1)}pp`
        : (metrics.spreadMovePts >= 1.0 ? ` ${metrics.spreadMovePts.toFixed(1)}pt` : '');
      contraSteamTag = `[contra_steam_risk: AGAINST ${againstRole}${againstTeamClean ? ` ${againstTeamClean}` : ''}${shiftLabel}]`;
    }
  }

  // S5: Score pillars independently per side (home vs away). Never sum opposing sides or count Total steam as a side pillar.
  const homeTags: string[] = [];
  const awayTags: string[] = [];

  if (formSide === 'home' && formTeam) homeTags.push(`form=${formTeam}`);
  else if (formSide === 'away' && formTeam) awayTags.push(`form=${formTeam}`);

  if (steamSide === 'home' && steamTarget) homeTags.push(`steam=TOWARD ${steamTarget}`);
  else if (steamSide === 'away' && steamTarget) awayTags.push(`steam=TOWARD ${steamTarget}`);
  else if (suppressedTaxedSteamModelSide === 'home') homeTags.push(`model_signal=${rawModelSig}`);
  else if (suppressedTaxedSteamModelSide === 'away') awayTags.push(`model_signal=${rawModelSig}`);

  if (healthSide === 'home' && healthLabel) homeTags.push(`health=${healthLabel}`);
  else if (healthSide === 'away' && healthLabel) awayTags.push(`health=${healthLabel}`);

  // Subtract 1 pillar from a side facing sharp contra-steam without model_signal override
  const homeCount = Math.max(0, homeTags.length - (contraSteamRiskSide === 'home' ? 1 : 0));
  const awayCount = Math.max(0, awayTags.length - (contraSteamRiskSide === 'away' ? 1 : 0));

  let winningSide: 'home' | 'away' | null = null;
  if (homeCount > awayCount) {
    winningSide = 'home';
  } else if (awayCount > homeCount) {
    winningSide = 'away';
  } else if (homeCount > 0) {
    // Tie-break: prefer side NOT facing sharp contra-steam, then directional side steam, then health, then home
    if (contraSteamRiskSide === 'away' && homeCount > 0) winningSide = 'home';
    else if (contraSteamRiskSide === 'home' && awayCount > 0) winningSide = 'away';
    else if (steamSide === 'away') winningSide = 'away';
    else if (steamSide === 'home') winningSide = 'home';
    else if (healthSide === 'away') winningSide = 'away';
    else winningSide = 'home';
  }

  const winningTags = winningSide === 'home'
    ? [...homeTags, ...(contraSteamRiskSide === 'home' && contraSteamTag ? [contraSteamTag] : [])]
    : winningSide === 'away'
      ? [...awayTags, ...(contraSteamRiskSide === 'away' && contraSteamTag ? [contraSteamTag] : [])]
      : [];
  const alignedPillarCount = winningSide === 'home' ? homeCount : winningSide === 'away' ? awayCount : 0;
  const resolveTeamLabel = (side: 'home' | 'away' | null): string => {
    if (side === 'home') {
      return homeSide?.abbr || homeMatchupName.split(/\s+/).pop() || 'HOME';
    }
    if (side === 'away') {
      return awaySide?.abbr || awayMatchupName.split(/\s+/).pop() || 'AWAY';
    }
    return '';
  };
  const winningTeam = resolveTeamLabel(winningSide);

  const hasDirectionalSteam = entry.hasDirectionalSteam || steamSide !== null;
  const outCountDiff = isUncertainQuestionable ? 0 : Math.max(entry.outCountDiff || 0, computeOutCountDiff(inj));
  const weightedMarginRank = isLowScoringSport ? netMarginGap * 4 : netMarginGap;
  const winningSideHasBoardRow = hasBoardRowForSide(
    entry.rows,
    winningSide,
    homeSide?.abbr || '',
    homeMatchupName,
    awaySide?.abbr || '',
    awayMatchupName,
  );
  const restTrapSide = detectRestTrapSide(fund, mkt, inj);

  // P7: total-side pillars. Only signals that are actually in the dossier count, so a
  // missing weather line or a missing total never fabricates a lean.
  const totalVotes: Array<'over' | 'under'> = [];
  const totalSteamDirection = /\bover\b/i.test(totalSteamTag)
    ? 'over'
    : /\bunder\b/i.test(totalSteamTag)
      ? 'under'
      : null;
  if (totalSteamDirection) totalVotes.push(totalSteamDirection);

  const totalLineMatch = `${mkt} ${fund}`.match(/\b(?:total|o\/u)\s*[:=]?\s*(\d{2,3}(?:\.\d)?)/i);
  const totalLine = totalLineMatch ? Number(totalLineMatch[1]) : null;
  if (totalLine !== null && avgPf !== null) {
    // Two teams at their average scoring pace against the posted total: a 4-point gap is a real lean.
    const paceGap = avgPf * 2 - totalLine;
    if (Math.abs(paceGap) >= 4) totalVotes.push(paceGap > 0 ? 'over' : 'under');
  }

  if (!isUncertainQuestionable && outCountDiff >= 2) {
    // A cluster of outs on one side removes scoring, so the total leans under.
    totalVotes.push('under');
  }

  const weatherLean = weatherTotalVote(entry.weather);
  if (weatherLean) totalVotes.push(weatherLean);

  const totalLeanSide: 'over' | 'under' | null =
    totalVotes.length === 0
      ? null
      : totalVotes.filter((v) => v === 'over').length >= totalVotes.filter((v) => v === 'under').length
        ? 'over'
        : 'under';
  const totalAlignedPillarCount = totalLeanSide
    ? Math.min(4, totalVotes.filter((v) => v === totalLeanSide).length)
    : 0;

  return {
    pillarCount: alignedPillarCount,
    alignedPillarCount,
    totalLeanSide,
    totalAlignedPillarCount,
    winningSide,
    winningTeam,
    homePillarCount: homeCount,
    awayPillarCount: awayCount,
    ...(totalSteamTag ? { totalSteamTag } : {}),
    ...(contraSteamRiskSide ? { contraSteamRiskSide } : {}),
    ...(contraSteamTag ? { contraSteamTag } : {}),
    winningSideHasBoardRow,
    restTrapSide,
    tags: winningTags,
    hasDirectionalSteam,
    isUncertainQuestionable,
    outCountDiff,
    netMarginGap,
    weightedMarginRank,
    formSide,
    healthSide,
    steamSide,
  };
}

/**
 * P7: one total-side vote from an outdoor weather line. A dome, a roofed venue or a missing
 * line returns null, so weather never fabricates a lean. Wind, rain and cold all suppress scoring.
 */
export function weatherTotalVote(weather?: string): 'under' | null {
  const text = String(weather || '');
  if (!text || text === 'Unavailable') return null;
  if (/\b(?:indoor|dome|climate-controlled|not applicable)\b/i.test(text)) return null;
  const windMatch = text.match(/Wind:\s*(\d+)\s*mph/i);
  const precipMatch = text.match(/Precip:\s*(\d+)\s*%/i);
  const tempMatch = text.match(/Temp:\s*(-?\d+)\s*°F/i);
  const windMph = windMatch?.[1] !== undefined ? Number(windMatch[1]) : null;
  const precipPct = precipMatch?.[1] !== undefined ? Number(precipMatch[1]) : null;
  const tempF = tempMatch?.[1] !== undefined ? Number(tempMatch[1]) : null;
  const isSevereWind = windMph !== null && Number.isFinite(windMph) && windMph >= 15;
  const isWet = precipPct !== null && Number.isFinite(precipPct) && precipPct >= 50;
  const isCold = tempF !== null && Number.isFinite(tempF) && tempF <= 32;
  return isSevereWind || isWet || isCold ? 'under' : null;
}

/** One short weather line for the dossier text; drops the per-tool banner. */
export function compactWeatherSummary(summary?: string): string {
  const text = String(summary || '')
    .replace(/\[ENVIRONMENT & WEATHER:[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text || 'Unavailable';
}

function extractNumericMargins(text?: string): number[] {
  if (!text) return [];
  const matches = text.matchAll(/(?:Net\s*Margin|Diff)\s*:?\s*([+-]?\d+(?:\.\d+)?)/gi);
  const out: number[] = [];
  for (const m of matches) {
    const val = Number(m[1]);
    if (Number.isFinite(val)) out.push(val);
  }
  return out;
}

export function computeOutCountDiff(injuriesText?: string): number {
  if (!injuriesText || injuriesText === 'None' || isInjuryUnknownOrUnavailable(injuriesText)) return 0;
  const summaryMatch = injuriesText.match(
    /Summary:\s*[^(]+\((\d+)\s+OUT(?:\s*\[impact\s+(\d+(?:\.\d+)?)[^\]]*\]|\s*\[[^\]]*\])?,\s*\d+\s+Q\)\s+vs\s+[^(]+\((\d+)\s+OUT(?:\s*\[impact\s+(\d+(?:\.\d+)?)[^\]]*\]|\s*\[[^\]]*\])?,\s*\d+\s+Q\)/i
  );
  if (summaryMatch) {
    const rawDiff = Math.abs(Number(summaryMatch[1]) - Number(summaryMatch[3]));
    if (summaryMatch[2] !== undefined && summaryMatch[4] !== undefined) {
      const impactDiff = Math.abs(Number(summaryMatch[2]) - Number(summaryMatch[4]));
      if (Number.isFinite(impactDiff)) {
        return Math.max(rawDiff, Math.round(impactDiff * 10) / 10);
      }
    }
    return rawDiff;
  }
  const parts = injuriesText.split('|').map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const counts = parts.map((p) => (p.match(/\bOUT\b/gi) || []).length);
    return Math.abs((counts[0] ?? 0) - (counts[1] ?? 0));
  }
  return (injuriesText.match(/\bOUT\b/gi) || []).length;
}

async function runWithConcurrencyLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item === undefined) continue;
      results[idx] = await worker(item, idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Extra room over the RPC attempt timers so the tool timer never wins the race. */
export const HOP1_TOOL_BUDGET_SLACK_MS = 5_000;
/** Covers one 15s RPC attempt plus one longer 30s 57014 retry plus slack; seat deadlines stay separate. */
export const HOP1_TOOL_EXECUTION_TIMEOUT_MS =
  HOP1_RPC_TIMEOUT_MS + HOP1_RPC_RETRY_TIMEOUT_MS + HOP1_TOOL_BUDGET_SLACK_MS;
export const HOP1_MAX_CONCURRENCY = 6;
const HOP1_HARD_MAX_CONCURRENCY = 8;

function isHop1TimeoutError(error?: string): boolean {
  return /\b(?:timeout|timed\s+out|exceeded\s+\d+ms|AbortError)\b/i.test(String(error || ''));
}

function buildFundamentalsUnavailableReason(
  res: { success?: boolean; error?: string; empty?: boolean; summary?: string; data?: any },
  rawSummary: string,
): string {
  const missing = res?.data?.missingInput;
  const missingReason = typeof missing?.reason === 'string'
    ? missing.reason.replace(/\s+/g, ' ').trim()
    : '';
  const errorMessage = String(res?.data?.message || '').replace(/\s+/g, ' ').trim();
  const haystack = [missingReason, errorMessage, res?.error, rawSummary].filter(Boolean).join(' ');
  if (/\b57014\b|canceling statement due to statement timeout|statement timeout/i.test(haystack)) {
    const detail = missingReason || errorMessage || rawSummary;
    return `statement_timeout_57014${detail ? `: ${detail}` : ''}`.slice(0, 240);
  }
  if (!res.success) {
    const base = res.error || errorMessage || 'fundamentals_unavailable';
    return `tool_error: ${base}${missingReason ? `: ${missingReason}` : ''}`.slice(0, 240);
  }
  if (res.empty === true) return 'empty_fundamentals: fundamentals tool returned an empty result';
  if (rawSummary) return `unusable_fundamentals_summary: ${rawSummary}`.slice(0, 240);
  return 'empty_tool_summary: fundamentals tool returned no summary';
}

/**
 * Hop 1 Unified 3-Tool Dossier Fetcher:
 * Concurrently executes get_matchup_fundamentals, get_injury_and_roster_delta,
 * and get_market_movement across all active slate games before Hop 2 debate begins.
 */
export async function fetchTwoHopSlateDossier(
  activeHeaders: GameHeader[],
  toolRegistry: ToolRegistry,
  cache: GameQueryCache,
  context?: SwarmContext,
  options?: {
    env?: Record<string, string | undefined>;
    fetchFn?: typeof fetch;
    qdrantClient?: any;
    timeoutMs?: number;
    maxConcurrency?: number;
  },
): Promise<UnifiedSlateDossier> {
  const startTime = Date.now();
  const availableTools = TWO_HOP_DOSSIER_TOOLS.filter((t) => toolRegistry.has(t));
  const hasWeatherTool = toolRegistry.has(OUTDOOR_WEATHER_TOOL);
  const activeEventIds = activeHeaders.map((h) => h.eventId).filter(Boolean);
  const timeoutMs = options?.timeoutMs ?? HOP1_TOOL_EXECUTION_TIMEOUT_MS;
  const maxConcurrency = Math.max(
    1,
    Math.min(options?.maxConcurrency ?? HOP1_MAX_CONCURRENCY, HOP1_HARD_MAX_CONCURRENCY)
  );

  if (activeHeaders.length === 0 || availableTools.length === 0) {
    const missingInjuryReason = 'tool_not_called: injury tool is not registered';
    const entries: UnifiedGameDossierEntry[] = activeHeaders.map((h) => {
      const compactRows = formatCompactDossierRows(h);
      return {
        eventId: h.eventId,
        matchup: `${h.away} @ ${h.home}`,
        sport: h.sport,
        ...(compactRows ? { rows: compactRows } : {}),
        ...(h.modelSignal ? { modelSignal: h.modelSignal } : {}),
        injuries: formatInjuryUnknown(missingInjuryReason),
        injuryStatus: 'unknown' as const,
        injuryStatusReason: missingInjuryReason,
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0,
      };
    }).map((entry) => ({ ...entry, dataGaps: getDossierEntryGaps(entry) }));
    const coverage = summarizeDossierCoverage(entries);
    return {
      mode: 'two-hop-slate',
      active_event_ids: activeEventIds,
      sections: [],
      tool_call_trace: [],
      entries,
      toolEvidenceItems: [],
      marketToolRecords: [],
      rawToolCallTrace: [],
      ...coverage,
      tokenEstimate: 0,
      totalDurationMs: 0,
    };
  }

  interface PendingCall {
    header: GameHeader;
    tool: string;
    parameters: Record<string, unknown>;
  }

  const calls: PendingCall[] = [];
  for (const h of activeHeaders) {
    for (const tool of availableTools) {
      calls.push({
        header: h,
        tool,
        parameters:
          tool === 'get_market_movement'
            ? { game_id: h.eventId, market_type: 'all' }
            : { game_id: h.eventId },
      });
    }
    // P7: the weather call is outdoor-only. A roofed game or an indoor league never spends it.
    if (hasWeatherTool && h.eventId && !isIndoorLeagueGame(h.eventId, h.sport)) {
      calls.push({ header: h, tool: OUTDOOR_WEATHER_TOOL, parameters: { game_id: h.eventId } });
    }
  }

  const runPlayerLogsCache = new Map<string, Promise<any[]>>();
  const executed = await runWithConcurrencyLimit(calls, maxConcurrency, async (c) => {
    const execOpts = {
      env: options?.env,
      fetchFn: options?.fetchFn,
      qdrantClient: options?.qdrantClient,
      playerLogsCache: runPlayerLogsCache,
      game: {
        event_id: c.header.eventId,
        sport: c.header.sport,
        home_team: c.header.home,
        away_team: c.header.away,
        home_team_abbr: c.header.home,
        away_team_abbr: c.header.away,
        ...(Array.isArray(c.header.options) && c.header.options.length > 0 ? { options: c.header.options } : {}),
      },
    };

    let res = await executeToolWithCacheAndTimeout(
      { tool: c.tool, parameters: c.parameters },
      { game_id: c.header.eventId },
      toolRegistry,
      cache,
      timeoutMs,
      execOpts,
    );

    // L71: failed or empty responses must not stay in the 10-minute cache.
    // Clear any stale entry so the next call retries instead of replaying the failure.
    const rawSummaryForCache = typeof res.summary === 'string' ? res.summary.trim() : '';
    const cacheable =
      res.success &&
      res.empty !== true &&
      !(rawSummaryForCache && isEmptyToolSummary(rawSummaryForCache));
    if (!cacheable) {
      cache.delete(c.header.eventId, c.tool, c.parameters);
    }

    // P0-5: Retry once automatically on timeout before recording status: "error".
    if (!res.success && isHop1TimeoutError(res.error)) {
      const retryRes = await executeToolWithCacheAndTimeout(
        { tool: c.tool, parameters: c.parameters },
        { game_id: c.header.eventId },
        toolRegistry,
        cache,
        timeoutMs,
        execOpts,
      );
      res = {
        ...retryRes,
        durationMs: (res.durationMs ?? 0) + (retryRes.durationMs ?? 0),
      };
    }

    if (context?.addEvent) {
      context.addEvent({
        agentRole: 'Hop 1 Dossier Fetch',
        action: `Executed Tool: ${c.tool}`,
        modelName: 'Local/UnifiedHop1',
        prompt: JSON.stringify(c.parameters),
        tool: c.tool,
        output: res.success ? (res.data ?? res.summary) : { error: res.error },
        durationMs: res.durationMs ?? 0,
      });
    }

    return { call: c, res };
  });

  const sections: UnifiedDossierSection[] = [];
  const tool_call_trace: UnifiedDossierTraceEntry[] = [];
  const rawToolCallTrace: ToolCallTraceEntry[] = [];
  const toolEvidenceItems: ToolEvidenceItem[] = [];
  const marketToolRecords: MarketToolRecord[] = [];
  const entryById = new Map<string, UnifiedGameDossierEntry>();

  const injuryToolAvailable = availableTools.includes('get_injury_and_roster_delta');
  const missingInjuryReason = 'tool_not_called: injury tool is not registered';
  for (const h of activeHeaders) {
    const compactRows = formatCompactDossierRows(h);
    entryById.set(h.eventId, {
      eventId: h.eventId,
      matchup: `${h.away} @ ${h.home}`,
      sport: h.sport,
      ...(compactRows ? { rows: compactRows } : {}),
      ...(h.modelSignal ? { modelSignal: h.modelSignal } : {}),
      ...(injuryToolAvailable
        ? {}
        : {
            injuries: formatInjuryUnknown(missingInjuryReason),
            injuryStatus: 'unknown' as const,
            injuryStatusReason: missingInjuryReason,
          }),
      hasDirectionalSteam: false,
      outCountDiff: 0,
      netMarginGap: 0,
    });
  }

  for (const { call, res } of executed) {
    const eventId = call.header.eventId;
    const rawSummary = typeof res.summary === 'string' ? res.summary.trim() : '';
    const isEmpty = !res.success || res.empty === true || isEmptyToolSummary(rawSummary);
    const traceStatus: 'data' | 'empty' | 'error' = !res.success ? 'error' : isEmpty ? 'empty' : 'data';
    const sectionStatus: 'ok' | 'empty' | 'error' = !res.success ? 'error' : isEmpty ? 'empty' : 'ok';

    rawToolCallTrace.push({
      tool: call.tool,
      eventId,
      status: traceStatus,
      ...(rawSummary ? { summary: rawSummary } : {}),
    });

    let sectionIndex: number | null = null;
    const tokenCost = rawSummary ? Math.ceil(rawSummary.length / 4) : 0;

    if (res.success && rawSummary) {
      sectionIndex = sections.length;
      sections.push({
        tool: call.tool,
        event_id: eventId,
        status: sectionStatus,
        summary: rawSummary,
        tokenCost,
      });
      if (sectionStatus === 'ok') {
        toolEvidenceItems.push({
          tool: call.tool,
          eventId,
          summary: rawSummary,
        });
      }
      if (call.tool === 'get_market_movement') {
        marketToolRecords.push({
          tool: call.tool,
          eventId,
          summary: rawSummary,
          ...(res.data !== undefined ? { data: res.data } : {}),
          ...(Array.isArray(res.markets_covered) ? { markets_covered: res.markets_covered } : {}),
          ...(typeof (res as any).line_stale === 'boolean' ? { line_stale: (res as any).line_stale } : {}),
          ...(typeof (res as any).consensus_stale === 'boolean' ? { consensus_stale: (res as any).consensus_stale } : {}),
        });
      }
    }

    tool_call_trace.push({
      tool: call.tool,
      eventId,
      status: traceStatus,
      tokenCost,
      sectionIndex,
      durationMs: res.durationMs,
      cached: res.cached,
    });

    const entry = entryById.get(eventId);
    if (entry) {
      const compact = sectionStatus === 'ok' && rawSummary
        ? compressDossierPillarSummary(call.tool, rawSummary)
        : undefined;
      if (call.tool === 'get_matchup_fundamentals') {
        const usable = Boolean(compact && isUsableDossierPillarText(compact));
        entry.fundamentals = usable ? compact : 'Unavailable';
        if (usable) {
          delete entry.fundamentalsUnavailableReason;
        } else {
          entry.fundamentalsUnavailableReason = buildFundamentalsUnavailableReason(res, rawSummary);
        }
        const margins = extractNumericMargins(entry.fundamentals);
        if (margins.length >= 2) {
          entry.netMarginGap = Math.abs((margins[0] ?? 0) - (margins[1] ?? 0));
        }
      } else if (call.tool === 'get_injury_and_roster_delta') {
        if (sectionStatus === 'ok' && compact) {
          entry.injuries = compact;
          if (isInjuryUnknownOrUnavailable(compact)) {
            entry.injuryStatus = 'unknown';
            entry.injuryStatusReason = extractInjuryUnknownReason(
              compact,
              'injury_feed_unavailable: injury tool returned no usable injury data',
            );
          } else {
            entry.injuryStatus = 'available';
            delete entry.injuryStatusReason;
          }
        } else {
          const reason = !res.success
            ? `feed_error: ${res.error || (res as any).message || rawSummary || 'injury tool failed'}`
            : res.empty === true
              ? 'empty_feed: injury tool returned an empty result'
              : rawSummary
                ? `empty_tool_summary: ${rawSummary}`
                : 'empty_tool_summary: injury tool returned no summary';
          entry.injuries = formatInjuryUnknown(reason);
          entry.injuryStatus = 'unknown';
          entry.injuryStatusReason = reason;
        }
        entry.outCountDiff = /Health\s*Balance:\s*uncertain_questionable\b/i.test(entry.injuries)
          ? 0
          : computeOutCountDiff(entry.injuries);
      } else if (call.tool === 'get_market_movement') {
        entry.market = compact && isUsableDossierPillarText(compact) ? compact : 'Unavailable';
        entry.hasDirectionalSteam = /\bSteam:\s*(?!neutral\b|N\/A\b)/i.test(entry.market);
      } else if (call.tool === OUTDOOR_WEATHER_TOOL) {
        entry.weather = sectionStatus === 'ok' && rawSummary ? compactWeatherSummary(rawSummary) : 'Unavailable';
      }
    }
  }

  const entries = Array.from(entryById.values()).map((entry) => ({
    ...entry,
    dataGaps: getDossierEntryGaps(entry),
  }));
  const coverage = summarizeDossierCoverage(entries);
  const totalSummaryChars = sections.reduce((sum, s) => sum + s.summary.length, 0);
  return {
    mode: 'two-hop-slate',
    active_event_ids: activeEventIds,
    sections,
    tool_call_trace,
    entries,
    toolEvidenceItems,
    marketToolRecords,
    rawToolCallTrace,
    ...coverage,
    tokenEstimate: Math.ceil(totalSummaryChars / 4),
    totalDurationMs: Date.now() - startTime,
  };
}

type SignalFieldKind = 'fund' | 'injury' | 'market' | 'generic';

function hardTruncateSignal(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return text.slice(0, 1);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function signalSegmentVariants(seg: string): string[] {
  const variants = [seg];
  const add = (value: string) => {
    if (value && !variants.includes(value)) variants.push(value);
  };
  if (/^Health\s*Balance:/i.test(seg)) {
    const value = seg.replace(/^Health\s*Balance:\s*/i, '').trim();
    const shortValue = value.replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim() || value;
    if (shortValue !== value) add(`Health Balance: ${shortValue}`);
    const token = shortValue.split(/\s+/)[0] || shortValue;
    if (token !== shortValue) add(`Health Balance: ${token}`);
  } else if (/^Divergence:/i.test(seg)) {
    add(seg.replace(/\s*\[[^\]]*\]\s*$/g, ' ').trim());
  } else if (/^(?:Open|Current|Spread|Line):/i.test(seg)) {
    const short = seg.replace(/\b(home|away)\s+[^\d+-]*?(?=\s*[+-]?\d)/gi, '$1 ').replace(/\s+/g, ' ').trim();
    add(short);
    add(short
      .replace(/\b(?:Spread|Open|Current|Latest|Line|home|away)\b:?/gi, ' ')
      .replace(/\s*->\s*/g, ' -> ')
      .replace(/\s+/g, ' ')
      .trim());
  } else if (/^Steam:/i.test(seg)) {
    const noParens = seg.replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    add(noParens);
    if (/neutral/i.test(seg)) {
      add('Steam: neutral');
    } else {
      const direction = seg.match(/\b(TOWARD|AGAINST)\b/i)?.[1];
      const side = seg.match(/\b(home|away)\b/i)?.[1];
      if (direction) add(`Steam: ${direction.toUpperCase()}${side ? ` ${side.toLowerCase()}` : ''}`);
    }
  }
  return variants;
}

function compactMarketWhitespace(value: unknown): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function compactMarketPriceVariant(segment: string): string {
  const normalized = compactMarketWhitespace(segment);
  if (!normalized) return '';
  const short = compactMarketWhitespace(
    normalized.replace(/\b(home|away)\s+[^\d+-]*?(?=\s*[+-]?\d)/gi, '$1 ')
  );
  const ultra = compactMarketWhitespace(
    short
      .replace(/\b(?:Spread|Open|Current|Latest|Line|home|away)\b:?/gi, ' ')
      .replace(/\s*->\s*/g, '->')
  );
  return ultra
    .replace(/^(-?\d+(?:\.\d+)?)->\1(?=\s|\()/, '$1')
    .replace(/\(([+-]?\d+)\/\1\)/g, '($1)')
    .replace(/^(-?\d+(?:\.\d+)?)\s*(\([^)]*\))->(-?\d+(?:\.\d+)?)\s*\2$/, '$1->$3 $2');
}

/**
 * L27c: builds the smallest Market line that still carries compact prices, Steam
 * direction, and Divergence (or "Divergence: none" when the data has no tag).
 */
function compactMarketSignalText(raw: string, maxChars?: number): string {
  const compressed = compressDossierPillarSummary('get_market_movement', raw || '');
  const usable = Boolean(compressed) && !/^(?:unavailable|none|n\/a|no data|unknown)$/i.test(compressed);
  if (!usable) return compressed || 'Unavailable';
  const segments = compressed.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  const priceSegment =
    segments.find(s => /^(?:Open|Current|Spread|Line):/i.test(s)) ||
    segments.find(s => /\b(?:Open|Current|Spread|Line)\s*:.*[+-]?\d/i.test(s)) ||
    '';
  const price = compactMarketPriceVariant(priceSegment);
  const steamSegment = segments.find(s => /^(?:Side\s+|Total\s+)?Steam:/i.test(s)) || segments.find(s => /\bSteam:/i.test(s)) || '';
  let steamText = compactMarketWhitespace(steamSegment.replace(/\s*\([^)]*\)/g, ' ')) || compactMarketWhitespace(steamSegment);
  const steamAt = steamText.search(/\bSteam:/i);
  if (steamAt > 0) steamText = steamText.slice(steamAt);
  if (steamText.length > 30) {
    const compactDirection = steamText.match(/^(Steam:\s*(?:TOWARD|AGAINST)\s+(?:home|away))/i)?.[1];
    if (compactDirection) steamText = compactDirection;
  }
  if (!steamText) steamText = 'Steam: none';
  const divergenceSegment = segments.find(s => /^Divergence:/i.test(s)) || segments.find(s => /\bDivergence:/i.test(s)) || '';
  let divergenceText = compactMarketWhitespace(divergenceSegment.replace(/\s*\[[^\]]*\]\s*$/g, ' ')) || compactMarketWhitespace(divergenceSegment);
  const divergenceAt = divergenceText.search(/\bDivergence:/i);
  if (divergenceAt > 0) divergenceText = divergenceText.slice(divergenceAt);
  if (!divergenceText) divergenceText = 'Divergence: none';
  const againstSegment = segments.find(s => /^AGAINST\b:?/i.test(s)) || '';
  const againstText = compactMarketWhitespace(againstSegment.replace(/\s*\([^)]*\)/g, ' ')) || compactMarketWhitespace(againstSegment);
  const required = [price, steamText, divergenceText].filter(Boolean).join(' ');
  if (againstText && steamText && maxChars !== undefined) {
    const withAgainst = [price, steamText, againstText, divergenceText].filter(Boolean).join(' ');
    if (withAgainst.length <= maxChars) return withAgainst;
  }
  return required;
}

function trimFieldPreservingSignal(
  value: string,
  maxChars: number,
  kind: SignalFieldKind = 'generic',
): string {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  if (kind === 'market') {
    const compactMarket = compactMarketSignalText(text, maxChars);
    if (compactMarket.length <= maxChars) return compactMarket;
  }
  const segments = text.split(/\s*\|\s*/).filter(Boolean);
  const priority = (seg: string): number => {
    if (/^Health\s*Balance:/i.test(seg)) return 100;
    if (/^Divergence:/i.test(seg)) return 95;
    if (/^(?:Open|Current|Spread|Line):/i.test(seg)) return 90;
    if (/^Steam:/i.test(seg)) return 85;
    if (/^AGAINST\b:?/i.test(seg)) return 80;
    if (/^Summary:/i.test(seg)) return 70;
    if (/^Goalies:/i.test(seg)) return 67;
    if (/^Rest:/i.test(seg)) return 66;
    if (/^(?:Home\s*\(|Away\s*\(|L5:)/i.test(seg)) return 60;
    return 0;
  };
  if (segments.length > 1) {
    const ordered = segments
      .map((seg, idx) => ({ seg, idx, score: priority(seg) }))
      .sort((a, b) => b.score - a.score || a.idx - b.idx);
    const kept: string[] = [];
    for (const item of ordered) {
      const variants = signalSegmentVariants(item.seg);
      let added = false;
      for (const variant of variants) {
        if (variant.length > maxChars) continue;
        const candidate = kept.length > 0 ? `${kept.join(' | ')} | ${variant}` : variant;
        if (candidate.length <= maxChars) {
          kept.push(variant);
          added = true;
          break;
        }
      }
      if (!added && kept.length === 0) {
        return hardTruncateSignal(variants[0] || item.seg, maxChars);
      }
    }
    if (kept.length > 0) return kept.join(' | ');
  }
  const variants = signalSegmentVariants(text);
  for (const variant of variants) {
    if (variant.length <= maxChars) return variant;
  }
  return hardTruncateSignal(variants[0] || text, maxChars);
}

function resolveEntryInjury(entry: UnifiedGameDossierEntry): ReturnType<typeof normalizeInjurySummary> {
  const fallbackReason =
    entry.injuryStatusReason ||
    (entry.injuryStatus ? 'injury_data_unavailable: injury read did not return usable data' : 'missing_injury_data: no injury read carried for this game');
  const normalized = normalizeInjurySummary(entry.injuries, fallbackReason);
  if (normalized.state !== 'available') return normalized;
  return {
    ...normalized,
    text: compressDossierPillarSummary('get_injury_and_roster_delta', normalized.text),
  };
}

function compactInjuryForTightBudget(injRaw: string): string {
  const segments = injRaw.split(/\s*\|\s*/).filter(Boolean);
  const summaryAndBalance = segments.filter((s) =>
    /^(?:Summary:|Health\s*Balance:)/i.test(s.trim()),
  );
  return summaryAndBalance.length > 0 ? summaryAndBalance.join(' | ') : injRaw;
}

function formatSingleGameEntry(
  entry: UnifiedGameDossierEntry,
  caps?: { fund: number; inj: number; mkt: number },
  entryOpts?: { compactInjuries?: boolean; omitRows?: boolean },
): string {
  const fundRaw = compressDossierPillarSummary('get_matchup_fundamentals', entry.fundamentals || 'Unavailable');
  const injuryResolved = resolveEntryInjury(entry);
  const useTightInjury = entryOpts?.compactInjuries === true && injuryResolved.state === 'available';
  const injRaw = useTightInjury ? compactInjuryForTightBudget(injuryResolved.text) : injuryResolved.text;
  const mktRaw = compressDossierPillarSummary('get_market_movement', entry.market || 'Unavailable');

  const fund = caps ? trimFieldPreservingSignal(fundRaw, caps.fund, 'fund') : fundRaw;
  // Keep the full injury payload and full unknown marker outside the marked tight-budget fallback.
  const inj = caps && useTightInjury ? trimFieldPreservingSignal(injRaw, caps.inj, 'injury') : injRaw;
  const mkt = caps ? trimFieldPreservingSignal(mktRaw, caps.mkt, 'market') : mktRaw;

  const lines = [`=== GAME DOSSIER: ${entry.eventId} ===`];
  if (!entryOpts?.omitRows && entry.rows && entry.rows.trim()) {
    lines.push(`Rows: ${annotateRowsWithVigFreeMarketProbability(entry.rows.trim())}`);
  }
  if (entry.venue && entry.venue.trim()) {
    lines.push(`Venue: ${entry.venue.trim()}`);
  }
  lines.push(`Fundamentals: ${fund}`, `Injuries: ${inj}`, `Market: ${mkt}`);
  if (entry.asOf && entry.asOf.trim()) {
    lines.push(`As of: ${entry.asOf.trim()}`);
  }
  const gapLine = formatDossierGapLine(
    getDossierEntryGaps(entry),
    entry.gapNotes,
    entry.fundamentalsUnavailableReason,
  );
  if (gapLine) {
    lines.push(gapLine);
  }
  if (entry.weather && entry.weather !== 'Unavailable') {
    lines.push(`Weather: ${entry.weather}`);
  }
  return lines.join('\n');
}

export interface FormatUnifiedDossierOptions {
  preserveOrder?: boolean;
  omitIndexHeader?: boolean;
  compactInjuriesOnTightBudget?: boolean;
  /** L27: keep each game's Rows mapping even in the tightest compact pass (split full-slate pages). */
  keepRowsOnTightBudget?: boolean;
  maxFullSections?: number;
  blockedTrapText?: string;
}

function compactSignalMinimumCaps(entries: UnifiedGameDossierEntry[]): { inj: number; mkt: number } {
  let inj = 0;
  let mkt = 0;
  for (const entry of entries) {
    const injRaw = String(entry.injuries || '');
    if (injRaw && injRaw !== 'None') {
      const healthRaw = injRaw.match(/Health\s*Balance:\s*([^|\n]+)/i)?.[1]?.trim() || '';
      if (healthRaw) {
        const short = healthRaw.replace(/\s*\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim() || healthRaw;
        const tag = short.split(/\s+/)[0] || short;
        inj = Math.max(inj, `Health Balance: ${tag}`.length);
      }
    }
    const compactMarket = compactMarketSignalText(String(entry.market || ''));
    if (compactMarket && compactMarket !== 'Unavailable' && compactMarket !== 'None') {
      mkt = Math.max(mkt, compactMarket.length);
    }
  }
  return { inj, mkt };
}

function formatCompactOneLineEntry(
  entry: UnifiedGameDossierEntry,
  evalInfo: QualitativePillarEvaluation,
  maxLineChars: number = 125,
): string {
  const injuryResolved = resolveEntryInjury(entry);
  const healthMatch = injuryResolved.state === 'available'
    ? injuryResolved.text.match(/Health\s*Balance:\s*([^|\n]+)/i)
    : null;
  const healthText = healthMatch?.[1];
  const healthPart = healthText !== undefined
    ? `Health: ${healthText.trim()}`
    : 'Health: Unknown (injury data unavailable)';
  const steamMatch = String(entry.market || '').match(/Steam:\s*([^|\n]+)/i);
  const steamText = steamMatch?.[1];
  const steamPart = steamText !== undefined ? `Steam: ${steamText.trim()}` : 'Steam: NEUTRAL';
  const tagsPart = evalInfo.tags.length > 0 ? evalInfo.tags.join(', ') : `MarginGap ${evalInfo.netMarginGap.toFixed(1)}`;
  const gapLine = formatDossierGapLine(
    getDossierEntryGaps(entry),
    entry.gapNotes,
    entry.fundamentalsUnavailableReason,
  );
  const gapPart = gapLine ? `${gapLine} | ` : '';
  const raw = `- ${entry.eventId} (${entry.matchup}): ${gapPart}${tagsPart} | ${healthPart} | ${steamPart}`;
  if (raw.length <= maxLineChars) return raw;
  return `${raw.slice(0, Math.max(24, maxLineChars - 1)).trimEnd()}…`;
}

/**
 * Formats per-game merged dossiers ordered by descending qualitative pillar alignment/count,
 * prepending a compact TOP PILLAR CANDIDATES (QUALITATIVE) index and dynamically fitting full slates
 * inside provider budgets when possible without emitting numeric EV/probabilities.
 */
export function formatUnifiedPerGameDossier(
  entries: UnifiedGameDossierEntry[],
  maxChars?: number,
  options?: FormatUnifiedDossierOptions,
): FormattedUnifiedDossier {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { text: '', sectionsIncluded: 0, fullSectionsIncluded: 0, compactSectionsIncluded: 0, truncated: false };
  }

  const evaluated = entries.map((entry, idx) => ({
    entry,
    idx,
    eval: evaluateQualitativePillars(entry),
  }));

  const priorityTier = (ev: QualitativePillarEvaluation): number => {
    if (ev.alignedPillarCount >= 2 && !ev.isUncertainQuestionable) return 3;
    if (ev.alignedPillarCount >= 2 && ev.isUncertainQuestionable) return 2;
    if (ev.alignedPillarCount === 1 && !ev.isUncertainQuestionable) return 1;
    return 0;
  };

  const sorted = options?.preserveOrder
    ? evaluated
    : [...evaluated].sort((a, b) => {
        const tierDiff = priorityTier(b.eval) - priorityTier(a.eval);
        if (tierDiff !== 0) return tierDiff;
        if (b.eval.alignedPillarCount !== a.eval.alignedPillarCount) {
          return b.eval.alignedPillarCount - a.eval.alignedPillarCount;
        }
        const qA = a.eval.isUncertainQuestionable ? 1 : 0;
        const qB = b.eval.isUncertainQuestionable ? 1 : 0;
        if (qA !== qB) return qA - qB;
        if (b.eval.pillarCount !== a.eval.pillarCount) {
          return b.eval.pillarCount - a.eval.pillarCount;
        }
        const steamA = a.eval.hasDirectionalSteam ? 1 : 0;
        const steamB = b.eval.hasDirectionalSteam ? 1 : 0;
        if (steamB !== steamA) return steamB - steamA;
        if (b.eval.outCountDiff !== a.eval.outCountDiff) {
          return b.eval.outCountDiff - a.eval.outCountDiff;
        }
        if (b.eval.weightedMarginRank !== a.eval.weightedMarginRank) {
          return b.eval.weightedMarginRank - a.eval.weightedMarginRank;
        }
        return a.idx - b.idx;
      });

  let indexHeader = '';
  if (!options?.omitIndexHeader) {
    const isEligibleTopCandidate = (item: (typeof sorted)[number]): boolean => {
      if (item.eval.winningSide && item.eval.winningSideHasBoardRow === false) return false;
      if (item.eval.winningSide && item.eval.restTrapSide === item.eval.winningSide) return false;
      if (isBlockedTrapCandidate(item.entry, item.eval, options?.blockedTrapText)) return false;
      return true;
    };
    const strongCandidates = sorted.filter(
      (item) =>
        isEligibleTopCandidate(item) &&
        item.eval.pillarCount >= 2 &&
        !(item.eval.contraSteamRiskSide && item.eval.winningSide === item.eval.contraSteamRiskSide),
    );
    const headerPool =
      strongCandidates.length > 0
        ? strongCandidates.slice(0, 8)
        : sorted.filter((item) => isEligibleTopCandidate(item) && item.eval.pillarCount >= 1).slice(0, 5);
    if (headerPool.length > 0 && (typeof maxChars !== 'number' || maxChars >= 600)) {
      const headerLines = [
        '=== TOP PILLAR CANDIDATES (QUALITATIVE) ===',
        ...headerPool.map((item) => {
          const count = item.eval.pillarCount;
          const sideLabel = item.eval.winningSide
            ? ` (${item.eval.winningSide}${item.eval.winningTeam ? ` ${item.eval.winningTeam}` : ''})`
            : '';
          const totalNote = item.eval.totalSteamTag ? ` | total_steam=${item.eval.totalSteamTag}` : '';
          const contraNote =
            item.eval.contraSteamTag && !item.eval.tags.includes(item.eval.contraSteamTag)
              ? ` | ${item.eval.contraSteamTag}`
              : '';
          return `- ${item.entry.eventId} [${count} pillar${count === 1 ? '' : 's'}${sideLabel}: ${item.eval.tags.join(', ')}]${totalNote}${contraNote}`;
        }),
      ];
      const candidateHeader = headerLines.join('\n');
      if (typeof maxChars !== 'number' || candidateHeader.length + 220 <= maxChars) {
        indexHeader = candidateHeader;
      }
    }
  }

  const compactSignalCaps = options?.compactInjuriesOnTightBudget
    ? compactSignalMinimumCaps(sorted.map(item => item.entry))
    : { inj: 0, mkt: 0 };
  const isHeavySlate = sorted.length >= 12 && !options?.preserveOrder;
  if (isHeavySlate) {
    const requestedFullLimit = Math.min(options?.maxFullSections ?? 10, 10, sorted.length);

    const assembleHeavySlate = (
      fullLimit: number,
      caps?: { fund: number; inj: number; mkt: number },
      entryOpts?: { compactInjuries?: boolean; omitRows?: boolean },
      compactLineCap: number = 125,
    ): FormattedUnifiedDossier => {
      const fullItems = sorted.slice(0, fullLimit);
      const compactItems = sorted.slice(fullLimit);
      const parts: string[] = indexHeader ? [indexHeader] : [];
      let used = indexHeader ? indexHeader.length : 0;
      let fullIncluded = 0;
      let compactIncluded = 0;
      let truncated = false;

      for (const item of fullItems) {
        const block = formatSingleGameEntry(item.entry, caps, entryOpts);
        const sep = parts.length > 0 ? 2 : 0;
        if (typeof maxChars === 'number' && maxChars > 0 && used + sep + block.length > maxChars) {
          truncated = true;
          break;
        }
        used += sep + block.length;
        parts.push(block);
        fullIncluded++;
      }

      if (compactItems.length > 0) {
        const compactHeader = '=== REMAINING SLATE (COMPACT SUMMARIES) ===';
        const compactLines: string[] = [];
        for (const item of compactItems) {
          const line = formatCompactOneLineEntry(item.entry, item.eval, compactLineCap);
          const candidateBody = [compactHeader, ...compactLines, line].join('\n');
          const sep = parts.length > 0 ? 2 : 0;
          if (typeof maxChars === 'number' && maxChars > 0 && used + sep + candidateBody.length > maxChars) {
            truncated = true;
            break;
          }
          compactLines.push(line);
          compactIncluded++;
        }
        if (compactLines.length > 0) {
          const compactSection = [compactHeader, ...compactLines].join('\n');
          parts.push(compactSection);
        } else if (typeof maxChars === 'number' && maxChars > 0) {
          truncated = true;
        }
      }

      return {
        text: parts.join('\n\n'),
        sectionsIncluded: fullIncluded + compactIncluded,
        fullSectionsIncluded: fullIncluded,
        compactSectionsIncluded: compactIncluded,
        truncated,
      };
    };

    const pass1 = assembleHeavySlate(
      requestedFullLimit,
      { fund: 220, inj: 155, mkt: 160 },
      undefined,
      125,
    );
    if (!pass1.truncated || typeof maxChars !== 'number') {
      return pass1;
    }

    const tighterFull = Math.min(requestedFullLimit, 8);
    const pass2 = assembleHeavySlate(
      tighterFull,
      { fund: 185, inj: 130, mkt: 145 },
      { compactInjuries: true },
      105,
    );
    if (!pass2.truncated) {
      return pass2;
    }

    const compactHeaderLen = '=== REMAINING SLATE (COMPACT SUMMARIES) ==='.length + 2;
    const estCompactCost = compactHeaderLen + Math.max(0, sorted.length - tighterFull) * 96;
    const headerCost = indexHeader ? indexHeader.length + 2 : 0;
    const bodyBudget = maxChars - headerCost - estCompactCost - tighterFull * 95;
    const perGameBody = Math.max(60, Math.floor(bodyBudget / Math.max(1, tighterFull)));
    const fundCap = Math.max(30, Math.floor(perGameBody * 0.42));
    const injCap = Math.max(25, Math.floor(perGameBody * 0.28));
    const mktCap = Math.max(25, perGameBody - fundCap - injCap);
    const pass3 = assembleHeavySlate(
      tighterFull,
      { fund: fundCap, inj: injCap, mkt: mktCap },
      { compactInjuries: true, omitRows: true },
      95,
    );
    if (!pass3.truncated) {
      return pass3;
    }

    for (const fallbackFull of [6, 4, 2]) {
      if (fallbackFull >= tighterFull) continue;
      const fbCompactCost = compactHeaderLen + Math.max(0, sorted.length - fallbackFull) * 90;
      const fbPerGame = Math.max(50, Math.floor((maxChars - headerCost - fbCompactCost - fallbackFull * 95) / fallbackFull));
      const fbPass = assembleHeavySlate(
        fallbackFull,
        {
          fund: Math.max(25, Math.floor(fbPerGame * 0.42)),
          inj: Math.max(20, Math.floor(fbPerGame * 0.28)),
          mkt: Math.max(20, fbPerGame - Math.floor(fbPerGame * 0.70)),
        },
        { compactInjuries: true, omitRows: true },
        88,
      );
      if (!fbPass.truncated || fbPass.sectionsIncluded > pass3.sectionsIncluded) {
        return fbPass;
      }
    }

    return pass3.sectionsIncluded >= pass1.sectionsIncluded ? pass3 : pass1;
  }

  const assemble = (
    caps?: { fund: number; inj: number; mkt: number },
    entryOpts?: { compactInjuries?: boolean; omitRows?: boolean },
  ): FormattedUnifiedDossier => {
    const parts: string[] = indexHeader ? [indexHeader] : [];
    let used = indexHeader ? indexHeader.length : 0;
    let gameBlocksIncluded = 0;
    let truncated = false;

    for (const item of sorted) {
      const block = formatSingleGameEntry(item.entry, caps, entryOpts);
      const sep = parts.length > 0 ? 2 : 0;
      if (typeof maxChars === 'number' && maxChars > 0 && used + sep + block.length > maxChars) {
        truncated = true;
        break;
      }
      used += sep + block.length;
      parts.push(block);
      gameBlocksIncluded++;
    }

    return {
      text: parts.join('\n\n'),
      sectionsIncluded: gameBlocksIncluded,
      fullSectionsIncluded: gameBlocksIncluded,
      compactSectionsIncluded: 0,
      truncated,
    };
  };

  const pass1 = assemble(
    sorted.length >= 8 ? { fund: 290, inj: 215, mkt: 195 } : undefined,
  );
  if (!pass1.truncated || typeof maxChars !== 'number' || sorted.length <= 1) {
    return pass1;
  }

  if (options?.compactInjuriesOnTightBudget) {
    const compactInjPass = assemble(undefined, { compactInjuries: true });
    if (!compactInjPass.truncated) {
      return compactInjPass;
    }
  }

  const measureFixedOverhead = (omitRows: boolean): number => {
    const sepOverhead = Math.max(0, sorted.length - 1) * 2;
    const perEntries = sorted.reduce((sum, item) => {
      const hdrLen = `=== GAME DOSSIER: ${item.entry.eventId} ===`.length;
      const rowsLen = !omitRows && item.entry.rows && item.entry.rows.trim()
        ? 1 + `Rows: ${item.entry.rows.trim()}`.length
        : 0;
      const venueLen = item.entry.venue && item.entry.venue.trim()
        ? 1 + `Venue: ${item.entry.venue.trim()}`.length
        : 0;
      const asOfLen = item.entry.asOf && item.entry.asOf.trim()
        ? 1 + `As of: ${item.entry.asOf.trim()}`.length
        : 0;
      const gapLine = formatDossierGapLine(
        getDossierEntryGaps(item.entry),
        item.entry.gapNotes,
        item.entry.fundamentalsUnavailableReason,
      );
      const gapLen = gapLine ? 1 + gapLine.length : 0;
      // \nFundamentals: \nInjuries: \nMarket:  => 37 chars
      return sum + hdrLen + rowsLen + venueLen + asOfLen + gapLen + 37;
    }, 0);
    return perEntries + sepOverhead;
  };

  const headerCost = indexHeader ? indexHeader.length + 2 : 0;
  const totalBodyBudget = maxChars - headerCost - measureFixedOverhead(false);
  const perGameBody = Math.floor(totalBodyBudget / sorted.length);
  const minPerGameBody = options?.compactInjuriesOnTightBudget ? 90 : 160;
  if (perGameBody >= minPerGameBody) {
    let fundCap = Math.max(options?.compactInjuriesOnTightBudget ? 30 : 70, Math.floor(perGameBody * 0.42));
    let injCap = Math.max(options?.compactInjuriesOnTightBudget ? 30 : 60, Math.floor(perGameBody * 0.30));
    let mktCap = Math.max(options?.compactInjuriesOnTightBudget ? 25 : 55, perGameBody - fundCap - injCap);
    if (compactSignalCaps.inj > injCap || compactSignalCaps.mkt > mktCap) {
      injCap = Math.max(injCap, compactSignalCaps.inj);
      mktCap = Math.max(mktCap, compactSignalCaps.mkt);
      const fundFloor = options?.compactInjuriesOnTightBudget ? 12 : 20;
      fundCap = Math.max(fundFloor, Math.min(fundCap, perGameBody - injCap - mktCap));
    }
    const pass2 = assemble(
      { fund: fundCap, inj: injCap, mkt: mktCap },
      options?.compactInjuriesOnTightBudget ? { compactInjuries: true } : undefined,
    );
    if (!pass2.truncated) {
      return pass2;
    }
    if (!options?.compactInjuriesOnTightBudget && pass2.sectionsIncluded >= pass1.sectionsIncluded) {
      return pass2;
    }
  }

  if (options?.compactInjuriesOnTightBudget) {
    const keepRows = options.keepRowsOnTightBudget === true;
    const tightBodyBudget = maxChars - headerCost - measureFixedOverhead(!keepRows);
    const tightPerGameBody = Math.max(keepRows ? 16 : 45, Math.floor(tightBodyBudget / sorted.length));
    let fundCap = keepRows
      ? Math.max(12, Math.floor(tightPerGameBody * 0.38))
      : Math.max(15, Math.floor(tightPerGameBody * 0.40));
    let injCap = keepRows
      ? Math.max(12, Math.floor(tightPerGameBody * 0.34))
      : Math.max(15, Math.floor(tightPerGameBody * 0.30));
    let mktCap = keepRows
      ? Math.max(12, tightPerGameBody - fundCap - injCap)
      : Math.max(15, tightPerGameBody - fundCap - injCap);
    if (compactSignalCaps.inj > injCap || compactSignalCaps.mkt > mktCap) {
      injCap = Math.max(injCap, compactSignalCaps.inj);
      mktCap = Math.max(mktCap, compactSignalCaps.mkt);
      const fundFloor = keepRows ? 12 : 15;
      fundCap = Math.max(fundFloor, Math.min(fundCap, tightPerGameBody - injCap - mktCap));
    }
    const pass3 = assemble(
      { fund: fundCap, inj: injCap, mkt: mktCap },
      { compactInjuries: true, omitRows: !keepRows },
    );
    if (!pass3.truncated || pass3.sectionsIncluded >= pass1.sectionsIncluded) {
      return pass3;
    }
  }

  return pass1;
}

/**
 * Builds a scoped merged dossier containing only the specified target event IDs
 * (in exact targetEventIds order), fitting <= 4 proposed games within tight Critic budgets.
 */
export function buildScopedUnifiedDossier(
  entries: UnifiedGameDossierEntry[],
  targetEventIds: string[],
  maxChars?: number,
): FormattedUnifiedDossier {
  if (!Array.isArray(entries) || entries.length === 0 || !Array.isArray(targetEventIds) || targetEventIds.length === 0) {
    return { text: '', sectionsIncluded: 0, truncated: false };
  }
  const byId = new Map<string, UnifiedGameDossierEntry>();
  for (const e of entries) {
    if (e?.eventId && !byId.has(e.eventId)) {
      byId.set(e.eventId, e);
    }
  }
  const seen = new Set<string>();
  const scoped: UnifiedGameDossierEntry[] = [];
  for (const rawId of targetEventIds) {
    const id = String(rawId || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const entry = byId.get(id);
    if (entry) scoped.push(entry);
  }
  if (scoped.length === 0) {
    return { text: '', sectionsIncluded: 0, truncated: false };
  }
  return formatUnifiedPerGameDossier(scoped, maxChars, {
    preserveOrder: true,
    omitIndexHeader: true,
    compactInjuriesOnTightBudget: true,
  });
}

/**
 * When proposers return 0 picks, deterministically picks the top games with directional steam
 * or strongest form/health asymmetry for Risk Critic pass verification.
 */
export function selectTopPassAuditEventIds(
  entries: UnifiedGameDossierEntry[],
  fallbackHeaders: GameHeader[],
  limit: number = 4,
): string[] {
  if (entries.length > 0) {
    const ranked = [...entries].sort((a, b) => {
      const scoreA = (a.hasDirectionalSteam ? 10 : 0) + a.outCountDiff * 2 + Math.min(10, a.netMarginGap);
      const scoreB = (b.hasDirectionalSteam ? 10 : 0) + b.outCountDiff * 2 + Math.min(10, b.netMarginGap);
      return scoreB - scoreA;
    });
    return ranked.slice(0, limit).map((e) => e.eventId);
  }
  return fallbackHeaders.slice(0, limit).map((h) => h.eventId).filter(Boolean);
}

/**
 * Produces the serializable curatedDossier object stored on SwarmWorkflowResult and emitted on SSE
 * without redundant markdown or duplicate trace summaries.
 */
export function toSerializableCuratedDossier(
  dossier: UnifiedSlateDossier,
  seatVisibility: Array<Record<string, any>> = [],
) {
  const hasEntries = Array.isArray(dossier.entries) && dossier.entries.length > 0;
  const coverage = hasEntries ? summarizeDossierCoverage(dossier.entries) : undefined;
  return {
    mode: dossier.mode,
    active_event_ids: dossier.active_event_ids,
    sections: dossier.sections,
    tool_call_trace: dossier.tool_call_trace,
    seat_visibility: seatVisibility,
    coveredEventIds: coverage ? coverage.coveredEventIds : (dossier.coveredEventIds || []),
    gapEventIds: coverage ? coverage.gapEventIds : (dossier.gapEventIds || []),
    fundamentalsGapEventIds: coverage ? coverage.fundamentalsGapEventIds : (dossier.fundamentalsGapEventIds || []),
    marketGapEventIds: coverage ? coverage.marketGapEventIds : (dossier.marketGapEventIds || []),
    dataGaps: coverage ? coverage.dataGaps : (dossier.dataGaps || []),
    tokenEstimate: dossier.tokenEstimate,
    totalDurationMs: dossier.totalDurationMs,
  };
}
