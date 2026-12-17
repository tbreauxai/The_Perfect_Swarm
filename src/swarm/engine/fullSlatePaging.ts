import { renderHeaders, type GameHeader } from '../context/gameHeaders.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import {
  compressDossierPillarSummary,
  formatCompactDossierRows,
  formatUnifiedPerGameDossier,
  getDossierEntryGaps,
  summarizeDossierCoverage,
  type DossierDataGap,
  type UnifiedGameDossierEntry
} from './unifiedDossier.ts';
import type { AnalystScorecard } from '../types.ts';
import type { ScorecardSeatResult } from './scorecard.ts';

/**
 * L27: a tight provider (Groq) cannot hold 20 game headers plus 20 per-game
 * dossier blocks in one 5,600-char prompt. Split the same full slate into a
 * bounded number of consecutive pages. Each page repeats the task, rules and
 * scorecard contract, and carries the full headers + full per-game dossier
 * blocks for only its own games. All pages are merged back into one seat report.
 */
export const FULL_SLATE_PAGE_MAX_CALLS = 4;

export interface FullSlatePagePlan {
  index: number;
  total: number;
  eventIds: string[];
  headersText: string;
  dossierText: string;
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
  maxPromptChars: number;
  maxInputTokens?: number;
  /** Total estimated input tokens across all pages (TPM budget), checked after packing. */
  maxTotalInputTokens?: number;
  /** Text appended after `prompt` at execution time (scorecard instruction), checked against budget. */
  reservedSuffix?: string;
  /** Empty tool registry JSON (`[]`) reserve used by assertPromptFits. */
  toolSchemaChars?: number;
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
  return parts.length > 0 ? parts.join(' | ') : compressed;
}

interface CompactInjuryFields {
  compressed: string;
  healthCore: string;
  healthShort: string;
  summaryShort: string;
  summaryCompressed: string;
  summaryUltra: string;
}

function compactInjuryFields(entry: UnifiedGameDossierEntry): CompactInjuryFields {
  if (!entry.injuries || entry.injuries === 'None') {
    return { compressed: 'None', healthCore: '', healthShort: '', summaryShort: '', summaryCompressed: '', summaryUltra: '' };
  }
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_injury_and_roster_delta', entry.injuries || 'None')
  );
  const healthRaw = compressed.match(/Health\s*Balance:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const healthShort = healthRaw.replace(/\s*\([^)]*\)\s*$/, '').trim() || healthRaw;
  const summaryRaw = compressed.match(/Summary:\s*([^|\n]+)/i)?.[1]?.trim() || '';
  const summaryShort = compactWhitespace(summaryRaw
    .replace(/\bHome\b[^()|]*\(([^)]*)\)/i, 'H ($1)')
    .replace(/\bAway\b[^()|]*\(([^)]*)\)/i, 'A ($1)'));
  const summaryCompressed = compactWhitespace(summaryShort
    .replace(/\b(\d+)\s+OUT\b/g, '$1O')
    .replace(/\b(\d+)\s+Q\b/g, '$1Q'));
  const summaryUltra = compactWhitespace(summaryCompressed.replace(/[(),]/g, ' '));
  return { compressed, healthCore: healthRaw, healthShort, summaryShort, summaryCompressed, summaryUltra };
}

function formatInjuryForCap(fields: CompactInjuryFields, cap: number): string {
  if (!fields.healthCore && !fields.summaryShort) return trimCompactText(fields.compressed || 'None', cap);
  const healthFull = fields.healthCore ? `Health Balance: ${fields.healthCore}` : '';
  const healthShort = fields.healthShort ? `Health Balance: ${fields.healthShort}` : '';
  const summaryFull = fields.summaryShort ? `Summary: ${fields.summaryShort}` : '';
  if (healthFull && summaryFull) {
    const full = `${summaryFull} | ${healthFull}`;
    if (full.length <= cap) return full;
    const healthFirst = `${healthFull} | ${summaryFull}`;
    if (healthFirst.length <= cap) return healthFirst;
    const noLabel = fields.summaryShort ? `${healthFull} | ${fields.summaryShort}` : healthFull;
    if (noLabel.length <= cap) return noLabel;
    const compressed = fields.summaryCompressed ? `${healthShort || healthFull} | ${fields.summaryCompressed}` : '';
    if (compressed && compressed.length <= cap) return compressed;
    const ultra = fields.summaryUltra ? `${healthShort || healthFull} | ${fields.summaryUltra}` : '';
    if (ultra && ultra.length <= cap) return ultra;
    const compactBoth = `${healthShort || healthFull} | ${fields.summaryShort}`;
    if (compactBoth.length <= cap) return compactBoth;
  }
  if (healthFull && fields.summaryShort) {
    return `${healthFull} | ${trimCompactText(fields.summaryShort, Math.max(0, cap - healthFull.length - 3))}`.trim();
  }
  const compactBoth = `${healthShort || healthFull} | ${fields.summaryShort}`.trim();
  if (compactBoth && compactBoth.length <= cap) return compactBoth;
  return trimCompactText(summaryFull || healthFull || fields.compressed || 'None', cap);
}

interface CompactMarketFields {
  compressed: string;
  steam: string;
  against: string;
  divergence: string;
  spread: string;
}

function compactMarketFields(entry: UnifiedGameDossierEntry): CompactMarketFields {
  const compressed = compactWhitespace(
    compressDossierPillarSummary('get_market_movement', entry.market || 'Unavailable')
  );
  const segments = compressed.split(/\s*\|\s*/).map(s => s.trim()).filter(Boolean);
  return {
    compressed,
    steam: segments.find(s => /^Steam:/i.test(s)) || '',
    against: segments.find(s => /^AGAINST:/i.test(s)) || '',
    divergence: segments.find(s => /^Divergence:/i.test(s)) || '',
    spread: segments.find(s => /^Spread:/i.test(s)) || ''
  };
}

function formatMarketForCap(fields: CompactMarketFields, cap: number): string {
  const parts = [fields.steam, fields.against, fields.divergence].filter(Boolean);
  const full = parts.join(' | ');
  if (full && full.length <= cap) return full;
  const steamDiv = [fields.steam, fields.divergence].filter(Boolean).join(' | ');
  if (steamDiv && steamDiv.length <= cap) return steamDiv;
  const steamAgainst = [fields.steam, fields.against].filter(Boolean).join(' | ');
  if (steamAgainst && steamAgainst.length <= cap) return steamAgainst;
  if (fields.steam) return trimCompactText(fields.steam, cap);
  if (fields.divergence) return trimCompactText(fields.divergence, cap);
  return trimCompactText(fields.spread || fields.compressed || 'Unavailable', cap);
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
  maxChars: number
): TightPageDossierResult | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (!Number.isFinite(maxChars) || maxChars <= 0) return null;
  const metas = entries.map(entry => {
    const header = `=== GAME DOSSIER: ${entry.eventId} ===`;
    const rowsText = compactWhitespace(entry.rows || '');
    const rowsLine = rowsText ? `Rows: ${rowsText}` : '';
    const gaps = getDossierEntryGaps(entry);
    const gapLine = gaps.length > 0 ? `Gaps: ${gaps.join(', ')}` : '';
    const fixedLen = header.length
      + (rowsLine ? 1 + rowsLine.length : 0)
      + (gapLine ? 1 + gapLine.length : 0)
      + 35;
    return {
      entry,
      header,
      rowsLine,
      gapLine,
      fixedLen,
      fundFull: compactFundamentalsText(entry),
      injury: compactInjuryFields(entry),
      market: compactMarketFields(entry)
    };
  });
  const fixedTotal = metas.reduce((sum, meta) => sum + meta.fixedLen, 0) + (metas.length - 1) * 2;
  const valueBudget = maxChars - fixedTotal;
  if (valueBudget < metas.length * 24) return null;
  const perGameBase = Math.floor(valueBudget / metas.length);
  let remainder = valueBudget - perGameBase * metas.length;
  const blocks = metas.map(meta => {
    const cap = perGameBase + (remainder > 0 ? (remainder--, 1) : 0);
    const fundCap = Math.max(8, Math.floor(cap * 0.29));
    const injCap = Math.max(8, Math.floor(cap * 0.38));
    const mktCap = Math.max(8, cap - fundCap - injCap);
    const fund = trimCompactText(meta.fundFull, fundCap);
    const inj = formatInjuryForCap(meta.injury, injCap);
    const mkt = formatMarketForCap(meta.market, mktCap);
    const lines = [meta.header];
    if (meta.rowsLine) lines.push(meta.rowsLine);
    lines.push(`Fundamentals: ${fund}`, `Injuries: ${inj}`, `Market: ${mkt}`);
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
  const rows = formatCompactDossierRows(header);
  return {
    eventId: header.eventId,
    matchup: `${header.away} @ ${header.home}`,
    sport: header.sport,
    ...(rows ? { rows } : {}),
    ...(header.modelSignal ? { modelSignal: header.modelSignal } : {}),
    fundamentals: 'Unavailable',
    injuries: 'None',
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
    maxPromptChars,
    maxInputTokens,
    reservedSuffix = '',
    toolSchemaChars = 2,
    composePrompt
  } = input;

  if (!Array.isArray(headers) || headers.length === 0) return null;
  if (!systemInstruction || !Number.isFinite(maxPromptChars) || maxPromptChars <= 0) return null;

  const maxPages = Math.max(1, Math.min(input.maxPages ?? FULL_SLATE_PAGE_MAX_CALLS, FULL_SLATE_PAGE_MAX_CALLS));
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
      const commence = h.commence ? ` | ${h.commence}` : '';
      const signal = h.modelSignal && (h.modelSignal === 'lean_home' || h.modelSignal === 'lean_away')
        ? ` | model_signal=${h.modelSignal}`
        : '';
      return `event_id=${h.eventId} | ${h.sport} | ${h.away} @ ${h.home}${commence}${signal}`;
    }).join('\n');
  };

  const formatPageCandidate = (start: number, end: number, index: number, total: number, charBudget: number): FullSlatePagePlan | null => {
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

    const emptyPrompt = composePrompt({ headersText: '', dossierText: '', eventIds: [], index, total });
    const dossierMarkerPrompt = composePrompt({ headersText: '', dossierText: 'x', eventIds: [], index, total });
    const dossierWrapperOverhead = Math.max(0, dossierMarkerPrompt.length - emptyPrompt.length - 1);
    const dossierRoom = charBudget
      - systemInstruction.length
      - toolSchemaChars
      - reservedSuffix.length
      - emptyPrompt.length
      - headersText.length
      - dossierWrapperOverhead;
    if (dossierRoom < 60) return null;

    const formatted = formatTightFullSlateDossier(pageEntries, dossierRoom)
      || formatUnifiedPerGameDossier(pageEntries, dossierRoom, {
          preserveOrder: true,
          omitIndexHeader: true,
          compactInjuriesOnTightBudget: true,
          keepRowsOnTightBudget: true,
          ...(input.blockedTrapText ? { blockedTrapText: input.blockedTrapText } : {})
        });
    if (!formatted.text || formatted.truncated || formatted.sectionsIncluded < pageEntries.length) return null;
    const pageCoverage = summarizeDossierCoverage(pageEntries);
    const dossierText = formatted.text;
    const prompt = composePrompt({ headersText, dossierText, eventIds, index, total });
    const totalChars = systemInstruction.length + toolSchemaChars + reservedSuffix.length + prompt.length;
    if (totalChars > charBudget) return null;
    if (typeof maxInputTokens === 'number' && maxInputTokens > 0) {
      const estimatedTokens = TokenEstimator.estimatePayloadTokens(
        `${systemInstruction}\n${prompt}${reservedSuffix}`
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
  const packAtBudget = (charBudget: number): { pages: FullSlatePagePlan[]; totalEstimatedTokens: number } | null => {
    const ranges: Array<{ start: number; end: number }> = [];
    let start = 0;
    while (start < headers.length) {
      if (ranges.length >= maxPages) return null;
      let bestEnd = -1;
      const pageEndLimit = Math.min(headers.length, start + maxGamesPerPage);
      for (let end = start + 1; end <= pageEndLimit; end++) {
        // The part label uses 1-digit index/total (max 4 pages), so total=1 has the same width here.
        const candidate = formatPageCandidate(start, end, ranges.length, 1, charBudget);
        if (!candidate) break;
        bestEnd = end;
      }
      if (bestEnd < 0) return null;
      ranges.push({ start, end: bestEnd });
      start = bestEnd;
    }

    const total = ranges.length;
    const pages: FullSlatePagePlan[] = [];
    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i]!;
      const page = formatPageCandidate(range.start, range.end, i, total, charBudget);
      if (!page) return null;
      pages.push(page);
    }
    const totalEstimatedTokens = pages.reduce(
      (sum, page) =>
        sum + TokenEstimator.estimatePayloadTokens(`${systemInstruction}\n${page.prompt}${reservedSuffix}`),
      0
    );
    return { pages, totalEstimatedTokens };
  };

  const totalLimit = typeof input.maxTotalInputTokens === 'number' && input.maxTotalInputTokens > 0
    ? input.maxTotalInputTokens
    : undefined;
  let charBudget = maxPromptChars;
  for (let attempt = 0; attempt < 4; attempt++) {
    const packed = packAtBudget(charBudget);
    if (!packed) return null;
    if (!totalLimit || packed.totalEstimatedTokens <= totalLimit) {
      return {
        pages: packed.pages,
        fullHeadersText,
        allEventIds: headers.map(h => h.eventId),
        coveredEventIds: Array.from(new Set(packed.pages.flatMap(p => p.coveredEventIds))),
        gapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.gapEventIds))),
        fundamentalsGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.fundamentalsGapEventIds))),
        marketGapEventIds: Array.from(new Set(packed.pages.flatMap(p => p.marketGapEventIds))),
        dataGaps: packed.pages.flatMap(p => p.dataGaps)
      };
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
