/**
 * @file callerScorecards.ts
 * @description Structured Caller Scorecards & Domain Guardrails API.
 * Parses both strongly-typed CallerScorecardPayload objects and compact inline
 * === ... === text headers into canonical rulesets enforced across Stage 1/2 prompts
 * and Stage 3 deterministic verification.
 * Node 22 strip-only TypeScript compatible (zero runtime enums/namespaces).
 */

import { parseGameHeaders, type GameHeader } from '../context/gameHeaders.ts';
import { matchTeamByLabel } from '../tools/injuryAttribution.ts';
import { extractRowOptions, hydratePicksFromBoundRows, type RowOptionEntry } from '../tools/marketRowBinding.ts';
import {
  normalizePassIfAllLegsVetoed,
  type VetoedLegTarget
} from '../tools/claimGrounding.ts';
import { syncCompilerProseWithFinalPicks } from '../tools/compilerProseSync.ts';

export type CallerConfluenceTier = 'VERIFIED_ANCHOR' | 'BLOCKED_TRAP' | 'NEUTRAL';
export type CallerArchetypeStatus = 'PROVEN' | 'ACTIVE' | 'QUARANTINED';
export type CallerColdSpotRule = 'COLD_SPOT' | 'PARLAY_COLD_SPOT';

export interface CallerConfluenceEntry {
  rowId?: string;
  eventId?: string;
  sport?: string;
  market?: string;
  selection: string;
  tier: CallerConfluenceTier;
  confluenceScore?: number;
  clvDelta?: number;
  reason?: string;
}

export interface CallerArchetypeEntry {
  sport?: string;
  marketType: string;
  description: string;
  winRatePct?: number;
  sampleSize?: number;
  status: CallerArchetypeStatus;
}

export interface CallerColdSpotEntry {
  sport?: string;
  marketType?: string;
  rule: CallerColdSpotRule;
  description: string;
  maxLegs?: number;
  record?: string;
}

export interface CallerScorecardPayload {
  version?: string;
  confluenceEntries?: CallerConfluenceEntry[];
  archetypeEntries?: CallerArchetypeEntry[];
  coldSpotGuardrails?: CallerColdSpotEntry[];
}

export interface CallerScorecardRuleset {
  hasScorecards: boolean;
  confluenceEntries: CallerConfluenceEntry[];
  archetypeEntries: CallerArchetypeEntry[];
  coldSpotGuardrails: CallerColdSpotEntry[];
  verifiedAnchorRowIds: string[];
  verifiedAnchorEventIds: string[];
  blockedTrapRowIds: string[];
  blockedTrapEventIds: string[];
  blockedTrapEntries: CallerConfluenceEntry[];
  quarantinedArchetypes: CallerArchetypeEntry[];
  parlayColdSpots: CallerColdSpotEntry[];
  compactBlock: string;
}

export interface ScorecardAuditViolation {
  code: 'CALLER_TRAP_BLOCKED' | 'CALLER_ARCHETYPE_QUARANTINED' | 'PARLAY_COLD_SPOT_BLOCKED';
  severity: 'block' | 'downgrade';
  rowId?: string;
  eventId?: string;
  selection?: string;
  rule: string;
  message: string;
}

export interface ScorecardAuditResult {
  applied: boolean;
  passed: boolean;
  outcome: 'unchanged' | 'pruned_partial' | 'downgraded_to_single' | 'failed_closed_pass';
  violations: ScorecardAuditViolation[];
  droppedLegs: VetoedLegTarget[];
  blockedCount: number;
  anchorAlignedCount: number;
  summary: string;
}

const HEADER_PRE_SWARM = '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===';
const HEADER_EMPIRICAL = '=== EMPIRICAL ARCHETYPE SCORECARD ===';
const HEADER_LEDGER = '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===';

const CALLER_SCORECARD_SECTIONS: Array<{
  key: 'confluence' | 'archetype' | 'ledger';
  headerRe: RegExp;
  headerLabel: string;
  lineRe: RegExp;
}> = [
  {
    key: 'confluence',
    headerRe: /^===\s*PRE-SWARM CONFLUENCE\s*&\s*TRAP SCORECARD\s*===/i,
    headerLabel: HEADER_PRE_SWARM,
    lineRe: /\[(?:VERIFIED ANCHOR|BLOCKED TRAP\s*-\s*DO NOT BET)\]/i
  },
  {
    key: 'archetype',
    headerRe: /^===\s*EMPIRICAL ARCHETYPE SCORECARD\s*===/i,
    headerLabel: HEADER_EMPIRICAL,
    lineRe: /\[(?:PROVEN\s*>=?\s*75%\s*ARCHETYPE|QUARANTINED\s*<\s*55%\s*ARCHETYPE\s*-\s*BLOCKED)\]/i
  },
  {
    key: 'ledger',
    headerRe: /^===\s*LEDGER LOSS GUARDRAILS\s*&\s*COLD SPOTS\s*===/i,
    headerLabel: HEADER_LEDGER,
    lineRe: /\[(?:PARLAY\s+)?COLD SPOT\]/i
  }
];

function trimAtBoundary(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return '';
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const minCut = Math.floor(maxChars * 0.35);
  const candidates = [
    trimmed.lastIndexOf('\n\n', maxChars),
    trimmed.lastIndexOf('\n', maxChars),
    trimmed.lastIndexOf(' | ', maxChars),
    trimmed.lastIndexOf('; ', maxChars),
    trimmed.lastIndexOf('. ', maxChars)
  ];
  for (const idx of candidates) {
    if (idx >= minCut) {
      return trimmed.slice(0, idx).trimEnd();
    }
  }
  const spaceIdx = trimmed.lastIndexOf(' ', maxChars);
  if (spaceIdx >= minCut) {
    return trimmed.slice(0, spaceIdx).trimEnd();
  }
  return trimmed.slice(0, maxChars).trimEnd();
}

function normalizeRowId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const m = raw.trim().match(/\b(R\d+)\b/i);
  const rowGroup = m?.[1];
  return rowGroup ? rowGroup.toUpperCase() : undefined;
}

function normalizeEventId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function extractSelectionTeamTokens(raw: string): { canonicalName?: string; aliases: string[] } {
  const cleaned = String(raw || '')
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\bR\d+(?::[A-Z]+)?\b/gi, ' ')
    .replace(/\b(?:ML|SPR|TOT|SPREAD|MONEYLINE|OVER|UNDER)\b/gi, ' ')
    .replace(/\((?:[^)]*)\)/g, ' ')
    .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
    .replace(/[^a-zA-Z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const aliases = new Set<string>();
  const matched = matchTeamByLabel(raw) || (cleaned ? matchTeamByLabel(cleaned) : null);
  if (matched) {
    aliases.add(matched.name.toLowerCase());
    if (matched.abbr && matched.abbr.length >= 2) aliases.add(matched.abbr.toLowerCase());
    const words = matched.name.toLowerCase().split(/\s+/).filter((w) => w.length >= 4);
    const mascot = words[words.length - 1];
    if (mascot) aliases.add(mascot);
  }
  if (cleaned.length >= 4) {
    aliases.add(cleaned.toLowerCase());
    const words = cleaned.toLowerCase().split(/\s+/).filter((w) => w.length >= 4);
    const tail = words[words.length - 1];
    if (tail) aliases.add(tail);
  }
  return {
    canonicalName: matched?.name || (cleaned || undefined),
    aliases: Array.from(aliases)
  };
}

function parseConfluenceLine(line: string): CallerConfluenceEntry | null {
  const isAnchor = /\[VERIFIED ANCHOR\]/i.test(line);
  const isTrap = /\[BLOCKED TRAP\s*-\s*DO NOT BET\]/i.test(line);
  if (!isAnchor && !isTrap) return null;

  const body = line
    .replace(/^[-•*]\s*/, '')
    .replace(/\[(?:VERIFIED ANCHOR|BLOCKED TRAP\s*-\s*DO NOT BET)\]/gi, '')
    .replace(/^[-•*:]+\s*/, '')
    .trim();
  if (!body) return null;

  const eventMatch = body.match(/\b((?:nba|nfl|nhl|mlb|ncaab|ncaaf|wnba|mls|epl|soccer|mma|ufc)-[a-z0-9_-]+)\b/i);
  const eventId = eventMatch ? eventMatch[1] : undefined;
  const rowMarketMatch = body.match(/\b(R\d+)(?::([A-Z]+))?\b/i);
  const rowIdGroup = rowMarketMatch?.[1];
  const rowId = rowIdGroup ? rowIdGroup.toUpperCase() : undefined;
  const market = rowMarketMatch?.[2]?.toUpperCase();

  const reasonMatch = body.match(/\(([^()]+)\)\s*$/);
  const parenGroup = reasonMatch?.[1];
  const maybeParen = parenGroup !== undefined ? parenGroup.trim() : undefined;
  const isOddsOnly = maybeParen ? /^[+-]\d{3,4}$/.test(maybeParen) : false;
  const reason = maybeParen && !isOddsOnly ? maybeParen : undefined;

  let selection = body;
  if (eventId) selection = selection.replace(eventId, ' ');
  if (rowMarketMatch) selection = selection.replace(rowMarketMatch[0], ' ');
  if (reason) selection = selection.replace(`(${reason})`, ' ');
  selection = selection
    .replace(/\(\s*\d+(?:\.\d+)?%\s*\)\s*:.*$/i, '')
    .replace(/\s*:\s+.*$/, '')
    .replace(/^[-•*:]+\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();

  let inferredMarket = market;
  if (isAnchor && !inferredMarket) {
    if (/\b(?:over|under)\s+\d+(?:\.\d+)?\b/i.test(selection)) {
      inferredMarket = 'TOT';
    } else if (/[+-]\d+(?:\.\d+)?\b/.test(selection)) {
      inferredMarket = 'SPR';
    } else {
      inferredMarket = 'ML';
    }
  }

  return {
    ...(rowId ? { rowId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(inferredMarket ? { market: inferredMarket } : {}),
    selection: selection || rowId || eventId || body,
    tier: isAnchor ? 'VERIFIED_ANCHOR' : 'BLOCKED_TRAP',
    ...(reason ? { reason } : {})
  };
}

function parseArchetypeLine(line: string): CallerArchetypeEntry | null {
  const isProven = /\[PROVEN\s*>=?\s*75%\s*ARCHETYPE\]/i.test(line);
  const isQuarantined = /\[QUARANTINED\s*<\s*55%\s*ARCHETYPE\s*-\s*BLOCKED\]/i.test(line);
  if (!isProven && !isQuarantined) return null;

  const body = line
    .replace(/\[(?:PROVEN\s*>=?\s*75%\s*ARCHETYPE|QUARANTINED\s*<\s*55%\s*ARCHETYPE\s*-\s*BLOCKED)\]/gi, '')
    .trim();
  if (!body) return null;

  const sportMatch = body.match(/\b(NHL|NBA|NFL|MLB|NCAAB|NCAAF|WNBA|MLS|SOCCER|MMA|UFC)\b/i);
  const pctMatch = body.match(/(\d+(?:\.\d+)?)\s*%/);
  const marketMatch = body.match(/\b(moneyline|ML|spread|SPR|puckline|runline|total|TOT|over|under|favorite|underdog)\b/i);

  const sportLabel = sportMatch?.[1];
  const marketLabel = marketMatch?.[1];
  return {
    ...(sportLabel ? { sport: sportLabel.toLowerCase() } : {}),
    marketType: marketLabel ? marketLabel.toLowerCase() : 'general',
    description: body,
    ...(pctMatch ? { winRatePct: Number(pctMatch[1]) } : {}),
    status: isProven ? 'PROVEN' : 'QUARANTINED'
  };
}

function parseColdSpotLine(line: string): CallerColdSpotEntry | null {
  const isParlay = /\[PARLAY\s+COLD SPOT\]/i.test(line);
  const isSingleCold = !isParlay && /\[COLD SPOT\]/i.test(line);
  if (!isParlay && !isSingleCold) return null;

  const body = line.replace(/\[(?:PARLAY\s+)?COLD SPOT\]/gi, '').trim();
  if (!body) return null;

  const sportMatch = body.match(/\b(NHL|NBA|NFL|MLB|NCAAB|NCAAF|WNBA|MLS|SOCCER|MMA|UFC)\b/i);
  const recMatch = body.match(/\(([^)]*\d+-\d+[^)]*)\)/);
  const explicitCapMatch = body.match(/\bcap[^.\n]*?\bat\s+(\d+)\s*-?\s*leg/i);
  const legThresholdMatch = body.match(/(\d+)\s*\+?\s*-?\s*leg/i);
  const resolvedMaxLegs = explicitCapMatch
    ? Math.max(1, Number(explicitCapMatch[1]))
    : (legThresholdMatch ? Math.max(1, Number(legThresholdMatch[1]) - 1) : 1);

  const sportLabel = sportMatch?.[1];
  const recordGroup = recMatch?.[1];
  return {
    ...(sportLabel ? { sport: sportLabel.toLowerCase() } : {}),
    rule: isParlay ? 'PARLAY_COLD_SPOT' : 'COLD_SPOT',
    description: body,
    ...(isParlay ? { maxLegs: resolvedMaxLegs } : {}),
    ...(recordGroup ? { record: recordGroup.trim() } : {})
  };
}

/**
 * Formats a structured CallerScorecardPayload into the canonical 3-section compact prompt block.
 */
export function formatCallerScorecardBlock(
  payload?: CallerScorecardPayload,
  maxChars?: number
): string {
  if (!payload || typeof payload !== 'object') return '';

  const preLines: string[] = [];
  for (const e of payload.confluenceEntries || []) {
    if (!e || typeof e !== 'object') continue;
    const tag =
      e.tier === 'VERIFIED_ANCHOR'
        ? '[VERIFIED ANCHOR]'
        : e.tier === 'BLOCKED_TRAP'
          ? '[BLOCKED TRAP - DO NOT BET]'
          : '';
    if (!tag) continue;
    const rowPart = e.rowId
      ? `${normalizeRowId(e.rowId) || e.rowId}${e.market ? `:${String(e.market).toUpperCase()}` : ''}`
      : '';
    const metaBits: string[] = [];
    if (typeof e.confluenceScore === 'number' && Number.isFinite(e.confluenceScore)) {
      metaBits.push(`score=${e.confluenceScore}`);
    }
    if (typeof e.clvDelta === 'number' && Number.isFinite(e.clvDelta)) {
      metaBits.push(`clv=${e.clvDelta >= 0 ? '+' : ''}${e.clvDelta}`);
    }
    if (e.reason) metaBits.push(e.reason);
    const metaSuffix = metaBits.length > 0 ? ` (${metaBits.join('; ')})` : '';
    const parts = [tag, e.eventId, rowPart, e.selection].filter(Boolean);
    preLines.push(`${parts.join(' ')}${metaSuffix}`.trim());
  }

  const empLines: string[] = [];
  for (const a of payload.archetypeEntries || []) {
    if (!a || typeof a !== 'object') continue;
    if (a.status !== 'PROVEN' && a.status !== 'QUARANTINED') continue;
    const tag =
      a.status === 'PROVEN'
        ? '[PROVEN >=75% ARCHETYPE]'
        : '[QUARANTINED <55% ARCHETYPE - BLOCKED]';
    const pctPart =
      typeof a.winRatePct === 'number' && Number.isFinite(a.winRatePct)
        ? ` (${a.winRatePct}%${typeof a.sampleSize === 'number' ? `, n=${a.sampleSize}` : ''})`
        : '';
    const desc = a.description || [a.sport?.toUpperCase(), a.marketType].filter(Boolean).join(' ');
    empLines.push(`${tag} ${desc}${pctPart}`.trim());
  }

  const ledLines: string[] = [];
  for (const c of payload.coldSpotGuardrails || []) {
    if (!c || typeof c !== 'object') continue;
    const tag = c.rule === 'PARLAY_COLD_SPOT' ? '[PARLAY COLD SPOT]' : '[COLD SPOT]';
    const recSuffix = c.record && !(c.description || '').includes(c.record) ? ` (${c.record})` : '';
    const desc = c.description || [c.sport?.toUpperCase(), c.marketType].filter(Boolean).join(' ');
    ledLines.push(`${tag} ${desc}${recSuffix}`.trim());
  }

  const sections: string[] = [];
  if (preLines.length > 0) sections.push(`${HEADER_PRE_SWARM}\n${preLines.join('\n')}`);
  if (empLines.length > 0) sections.push(`${HEADER_EMPIRICAL}\n${empLines.join('\n')}`);
  if (ledLines.length > 0) sections.push(`${HEADER_LEDGER}\n${ledLines.join('\n')}`);

  const combined = sections.join('\n\n').trim();
  if (!combined) return '';
  if (typeof maxChars === 'number' && maxChars > 0 && combined.length > maxChars) {
    return trimAtBoundary(combined, maxChars);
  }
  return combined;
}

/**
 * Parses either structured CallerScorecardPayload, raw inline text blocks, or both into
 * a unified CallerScorecardRuleset with O(1)-style lookup lists and normalized compactBlock.
 */
export function parseCallerScorecardRuleset(input?: {
  payload?: CallerScorecardPayload;
  rawText?: string;
  maxChars?: number;
}): CallerScorecardRuleset {
  const confluenceEntries: CallerConfluenceEntry[] = [];
  const archetypeEntries: CallerArchetypeEntry[] = [];
  const coldSpotGuardrails: CallerColdSpotEntry[] = [];

  if (input?.payload && typeof input.payload === 'object') {
    for (const c of input.payload.confluenceEntries || []) {
      if (!c || typeof c !== 'object') continue;
      confluenceEntries.push({
        ...c,
        ...(c.rowId ? { rowId: normalizeRowId(c.rowId) || c.rowId } : {}),
        ...(c.eventId ? { eventId: normalizeEventId(c.eventId) } : {})
      });
    }
    for (const a of input.payload.archetypeEntries || []) {
      if (!a || typeof a !== 'object') continue;
      archetypeEntries.push({ ...a });
    }
    for (const cs of input.payload.coldSpotGuardrails || []) {
      if (!cs || typeof cs !== 'object') continue;
      coldSpotGuardrails.push({ ...cs });
    }
  }

  const rawText = typeof input?.rawText === 'string' ? input.rawText : '';
  if (rawText) {
    const lines = rawText.split(/\r?\n/);
    let currentKey: 'confluence' | 'archetype' | 'ledger' | null = null;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^===\s*.+?===\s*$/.test(line)) {
        const matchedSection = CALLER_SCORECARD_SECTIONS.find((s) => s.headerRe.test(line));
        currentKey = matchedSection ? matchedSection.key : null;
        continue;
      }
      if (currentKey === 'confluence' || (!currentKey && /\[(?:VERIFIED ANCHOR|BLOCKED TRAP\s*-\s*DO NOT BET)\]/i.test(line))) {
        const parsed = parseConfluenceLine(line);
        if (parsed) confluenceEntries.push(parsed);
      } else if (currentKey === 'archetype' || (!currentKey && /\[(?:PROVEN\s*>=?\s*75%\s*ARCHETYPE|QUARANTINED\s*<\s*55%\s*ARCHETYPE\s*-\s*BLOCKED)\]/i.test(line))) {
        const parsed = parseArchetypeLine(line);
        if (parsed) archetypeEntries.push(parsed);
      } else if (currentKey === 'ledger' || (!currentKey && /\[(?:PARLAY\s+)?COLD SPOT\]/i.test(line))) {
        const parsed = parseColdSpotLine(line);
        if (parsed) coldSpotGuardrails.push(parsed);
      }
    }
  }

  // Deduplicate structured entries by key
  const dedupConfluence: CallerConfluenceEntry[] = [];
  const seenConfluence = new Set<string>();
  for (const c of confluenceEntries) {
    const k = `${c.tier}|${c.eventId || ''}|${c.rowId || ''}|${(c.selection || '').toLowerCase()}`;
    if (seenConfluence.has(k)) continue;
    seenConfluence.add(k);
    dedupConfluence.push(c);
  }

  const dedupArchetypes: CallerArchetypeEntry[] = [];
  const seenArchetypes = new Set<string>();
  for (const a of archetypeEntries) {
    const k = `${a.status}|${(a.description || '').toLowerCase()}`;
    if (seenArchetypes.has(k)) continue;
    seenArchetypes.add(k);
    dedupArchetypes.push(a);
  }

  const dedupColdSpots: CallerColdSpotEntry[] = [];
  const seenColdSpots = new Set<string>();
  for (const cs of coldSpotGuardrails) {
    const k = `${cs.rule}|${(cs.description || '').toLowerCase()}`;
    if (seenColdSpots.has(k)) continue;
    seenColdSpots.add(k);
    dedupColdSpots.push(cs);
  }

  const verifiedAnchorRowIds = Array.from(
    new Set(
      dedupConfluence
        .flatMap((e) => (e.tier === 'VERIFIED_ANCHOR' && e.rowId ? [e.rowId] : []))
    )
  );
  const verifiedAnchorEventIds = Array.from(
    new Set(
      dedupConfluence
        .flatMap((e) => (e.tier === 'VERIFIED_ANCHOR' && e.eventId ? [e.eventId] : []))
    )
  );
  const blockedTrapEntries = dedupConfluence.filter((e) => e.tier === 'BLOCKED_TRAP');
  const blockedTrapRowIds = Array.from(
    new Set(blockedTrapEntries.map((e) => e.rowId).filter((v): v is string => Boolean(v)))
  );
  const blockedTrapEventIds = Array.from(
    new Set(blockedTrapEntries.map((e) => e.eventId).filter((v): v is string => Boolean(v)))
  );
  const quarantinedArchetypes = dedupArchetypes.filter((a) => a.status === 'QUARANTINED');
  const parlayColdSpots = dedupColdSpots.filter((c) => c.rule === 'PARLAY_COLD_SPOT');

  const hasScorecards =
    dedupConfluence.length > 0 || dedupArchetypes.length > 0 || dedupColdSpots.length > 0;

  const compactBlock = hasScorecards
    ? formatCallerScorecardBlock(
        {
          confluenceEntries: dedupConfluence,
          archetypeEntries: dedupArchetypes,
          coldSpotGuardrails: dedupColdSpots
        },
        input?.maxChars
      )
    : '';

  return {
    hasScorecards,
    confluenceEntries: dedupConfluence,
    archetypeEntries: dedupArchetypes,
    coldSpotGuardrails: dedupColdSpots,
    verifiedAnchorRowIds,
    verifiedAnchorEventIds,
    blockedTrapRowIds,
    blockedTrapEventIds,
    blockedTrapEntries,
    quarantinedArchetypes,
    parlayColdSpots,
    compactBlock
  };
}

function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolvePickDetails(
  pk: any,
  rowMap: Map<string, RowOptionEntry>,
  headers: GameHeader[]
): {
  rowId?: string;
  eventId?: string;
  sport?: string;
  selection: string;
  market?: string;
  aliases: string[];
  isUnderdog: boolean;
  contextText: string;
} {
  const rawSide =
    typeof pk === 'string'
      ? pk.trim()
      : String(pk?.side || pk?.pick || pk?.selection || pk?.team || '').trim();
  const rowId = normalizeRowId(typeof pk === 'object' ? pk?.row || pk?.id : rawSide);
  const rowEntry = rowId ? rowMap.get(rowId) : undefined;
  const eventId =
    (typeof pk === 'object' ? normalizeEventId(pk?.eventId || pk?.event_id || pk?.gameId) : undefined) ||
    rowEntry?.eventId;
  const header = eventId ? headers.find((h) => h.eventId === eventId) : undefined;
  const sportPrefix = eventId?.match(/^([a-z0-9]+)-/i)?.[1]?.toLowerCase();
  const sport =
    (typeof pk === 'object' && typeof pk?.sport === 'string' ? pk.sport.toLowerCase() : undefined) ||
    header?.sport?.toLowerCase() ||
    sportPrefix;
  const selection = rawSide || rowEntry?.text || rowId || '';
  const market =
    (typeof pk === 'object' && typeof pk?.market === 'string' ? pk.market.toLowerCase() : undefined) ||
    (/\b(?:ML|moneyline)\b/i.test(rowEntry?.text || '') ? 'moneyline' : /\b(?:over|under)\b/i.test(selection) ? 'total' : 'spread');

  const combinedText = [
    selection,
    rowEntry?.text,
    typeof pk === 'object' ? pk?.reason : '',
    typeof pk === 'object' ? pk?.archetype : '',
    header?.away,
    header?.home,
    (header as any)?.raw
  ]
    .filter(Boolean)
    .join(' ');

  const { aliases } = extractSelectionTeamTokens(selection);
  const oddsMatch = `${selection} ${rowEntry?.text || ''}`.match(/\(\s*\+\d{3,4}\s*\)/);
  const isUnderdog = Boolean(oddsMatch) || /\bunderdog\b/i.test(combinedText);

  return {
    ...(rowId ? { rowId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(sport ? { sport } : {}),
    selection,
    market,
    aliases,
    isUnderdog,
    contextText: combinedText
  };
}

function normalizeConfluenceMarket(m?: string): 'moneyline' | 'spread' | 'total' | undefined {
  const low = String(m || '').trim().toLowerCase();
  if (!low) return undefined;
  if (low === 'ml' || low === 'moneyline' || low === 'h2h') return 'moneyline';
  if (low === 'spr' || low === 'spread' || low === 'spreads' || low === 'puckline' || low === 'runline') return 'spread';
  if (low === 'tot' || low === 'total' || low === 'totals') return 'total';
  return undefined;
}

function selectionMatchesEntry(
  pickInfo: ReturnType<typeof resolvePickDetails>,
  entry: CallerConfluenceEntry
): boolean {
  if (entry.rowId && pickInfo.rowId && entry.rowId.toUpperCase() === pickInfo.rowId.toUpperCase()) {
    return true;
  }
  const sameEvent =
    !entry.eventId || !pickInfo.eventId || entry.eventId.toLowerCase() === pickInfo.eventId.toLowerCase();
  if (!sameEvent) return false;

  if (entry.tier === 'VERIFIED_ANCHOR') {
    const entryLineMatch = String(entry.selection || '').match(/([+-]\d+(?:\.\d+)?)\b/);
    const entryTotalMatch = String(entry.selection || '').match(/\b(over|under)\s+(\d+(?:\.\d+)?)\b/i);
    const entryMarket = normalizeConfluenceMarket(entry.market)
      || (entryTotalMatch ? 'total' : (entryLineMatch ? 'spread' : 'moneyline'));
    if (pickInfo.market && pickInfo.market !== 'unknown' && entryMarket !== pickInfo.market) {
      return false;
    }
    if (entryLineMatch) {
      const targetLine = entryLineMatch[1] ?? '';
      const pickHasLine = `${pickInfo.selection} ${pickInfo.contextText}`.includes(targetLine);
      if (!pickHasLine) return false;
    }
    if (entryTotalMatch) {
      const sideWord = (entryTotalMatch[1] ?? '').toLowerCase();
      const totalNum = entryTotalMatch[2] ?? '';
      const hay = `${pickInfo.selection} ${pickInfo.contextText}`.toLowerCase();
      if (!hay.includes(sideWord) || !hay.includes(totalNum)) return false;
    }
  }

  const entryTokens = extractSelectionTeamTokens(entry.selection);
  // If trap explicitly names an eventId and gives no distinct team/row target, treat event as blocked
  if (entry.eventId && !entry.rowId && entryTokens.aliases.length === 0) {
    return true;
  }
  if (entryTokens.aliases.length === 0 || pickInfo.aliases.length === 0) {
    return false;
  }
  return entryTokens.aliases.some((a) =>
    pickInfo.aliases.includes(a) ||
    (a.length >= 4 && new RegExp(`\\b${escapeRx(a)}\\b`, 'i').test(pickInfo.selection))
  );
}

function pickMatchesQuarantinedArchetype(
  pickInfo: ReturnType<typeof resolvePickDetails>,
  archetype: CallerArchetypeEntry,
  slateText: string
): boolean {
  if (archetype.sport && pickInfo.sport && !pickInfo.sport.includes(archetype.sport.toLowerCase())) {
    return false;
  }
  const desc = String(archetype.description || '').toLowerCase();
  if (!desc) return false;

  const combined = `${pickInfo.contextText} ${pickInfo.rowId ? '' : ''}`.toLowerCase();
  // Exact explicit archetype tag match on pick
  if (combined.includes(desc)) return true;

  const requiresUnderdog = /\bunderdog|dog\b/i.test(desc);
  if (requiresUnderdog && !pickInfo.isUnderdog) return false;

  const requiresB2B = /\bb2b|back[-\s]?to[-\s]?back|0d\b/i.test(desc);
  if (requiresB2B) {
    const pickMentionsB2B = /\bb2b|back[-\s]?to[-\s]?back|0d\b/i.test(pickInfo.contextText);
    const slateHasEventB2B = Boolean(
      pickInfo.eventId &&
      new RegExp(`${escapeRx(pickInfo.eventId)}[^\\n]*\\b(?:B2B|0d)\\b`, 'i').test(slateText)
    );
    if (!pickMentionsB2B && !slateHasEventB2B) return false;
  }

  const requiresTotal = /\b(?:total|over|under)\b/i.test(desc);
  if (requiresTotal && pickInfo.market !== 'total') return false;

  // Need either B2B/specific tag or >=2 meaningful descriptor tokens matching context
  const meaningfulTokens = desc
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'with', 'for', 'blocked', 'archetype'].includes(w));
  const hitCount = meaningfulTokens.filter((tok) => combined.includes(tok)).length;
  return (requiresB2B && (requiresUnderdog ? pickInfo.isUnderdog : true)) || hitCount >= Math.min(3, meaningfulTokens.length);
}

function pickMatchesParlayColdSpot(
  picksInfo: Array<ReturnType<typeof resolvePickDetails>>,
  coldSpot: CallerColdSpotEntry
): boolean {
  const cap = typeof coldSpot.maxLegs === 'number' && coldSpot.maxLegs >= 1 ? coldSpot.maxLegs : 1;
  if (picksInfo.length <= cap) return false;

  const desc = String(coldSpot.description || '').toLowerCase();
  const sports = new Set(picksInfo.map((p) => p.sport).filter((s): s is string => Boolean(s)));

  if (/\bcross[-\s]?sport\b/i.test(desc) && sports.size >= 2) {
    return true;
  }
  const coldSpotSport = coldSpot.sport;
  if (coldSpotSport) {
    const coldSpotSportLower = coldSpotSport.toLowerCase();
    return picksInfo.some((p) => p.sport?.includes(coldSpotSportLower));
  }
  return true;
}

/**
 * Deterministic Stage 3 enforcer for caller-supplied scorecards and guardrails.
 * Strips picks hitting BLOCKED_TRAP or QUARANTINED_ARCHETYPE rules and downgrades
 * multi-leg parlays violating PARLAY_COLD_SPOT rules.
 */
export function enforceCallerScorecardGuardrails<T extends Record<string, any>>(
  report: T,
  ruleset: CallerScorecardRuleset,
  options?: {
    headers?: GameHeader[];
    rowMap?: Map<string, RowOptionEntry>;
    slateText?: string;
    seatScorecards?: any[];
    vetoTexts?: string[];
  }
): { report: T; audit: ScorecardAuditResult } {
  const emptyAudit: ScorecardAuditResult = {
    applied: false,
    passed: true,
    outcome: 'unchanged',
    violations: [],
    droppedLegs: [],
    blockedCount: 0,
    anchorAlignedCount: 0,
    summary: ruleset.hasScorecards
      ? 'No caller scorecard guardrail violations detected.'
      : 'No caller scorecards supplied.'
  };

  if (!ruleset.hasScorecards || !report || typeof report !== 'object' || !Array.isArray(report.picks) || report.picks.length === 0) {
    return { report, audit: emptyAudit };
  }

  const slateText = options?.slateText || '';
  const headers = options?.headers && options.headers.length > 0 ? options.headers : parseGameHeaders(slateText);
  const rowMap = options?.rowMap ?? extractRowOptions([slateText], headers);
  if (rowMap.size > 0) {
    hydratePicksFromBoundRows(report.picks, rowMap, headers);
  }
  const initialPicks = [...report.picks];

  const violations: ScorecardAuditViolation[] = [];
  const droppedLegs: VetoedLegTarget[] = [];
  const cleanPicks: any[] = [];
  let anchorAlignedCount = 0;

  for (const pk of initialPicks) {
    const info = resolvePickDetails(pk, rowMap, headers);
    const isAnchor = ruleset.confluenceEntries.some(
      (e) => e.tier === 'VERIFIED_ANCHOR' && selectionMatchesEntry(info, e)
    );
    if (isAnchor) anchorAlignedCount++;

    const hitTrap = ruleset.blockedTrapEntries.find((e) => selectionMatchesEntry(info, e));
    if (hitTrap) {
      const msg = `Blocked by caller scorecard [BLOCKED TRAP - DO NOT BET]: ${info.rowId || info.selection}${hitTrap.reason ? ` (${hitTrap.reason})` : ''}`;
      violations.push({
        code: 'CALLER_TRAP_BLOCKED',
        severity: 'block',
        ...(info.rowId ? { rowId: info.rowId } : {}),
        ...(info.eventId ? { eventId: info.eventId } : {}),
        selection: info.selection,
        rule: hitTrap.reason || hitTrap.selection,
        message: msg
      });
      droppedLegs.push({
        ...(info.rowId ? { rowId: info.rowId } : {}),
        ...(info.eventId ? { eventId: info.eventId } : {}),
        teamLabel: info.selection,
        teamAliases: info.aliases.length > 0 ? info.aliases : [info.selection.toLowerCase()],
        reason: msg
      });
      continue;
    }

    const hitQuarantine = ruleset.quarantinedArchetypes.find((a) =>
      pickMatchesQuarantinedArchetype(info, a, slateText)
    );
    if (hitQuarantine) {
      const msg = `Blocked by caller scorecard [QUARANTINED <55% ARCHETYPE - BLOCKED]: ${info.rowId || info.selection} matches "${hitQuarantine.description}"`;
      violations.push({
        code: 'CALLER_ARCHETYPE_QUARANTINED',
        severity: 'block',
        ...(info.rowId ? { rowId: info.rowId } : {}),
        ...(info.eventId ? { eventId: info.eventId } : {}),
        selection: info.selection,
        rule: hitQuarantine.description,
        message: msg
      });
      droppedLegs.push({
        ...(info.rowId ? { rowId: info.rowId } : {}),
        ...(info.eventId ? { eventId: info.eventId } : {}),
        teamLabel: info.selection,
        teamAliases: info.aliases.length > 0 ? info.aliases : [info.selection.toLowerCase()],
        reason: msg
      });
      continue;
    }

    cleanPicks.push(pk);
  }

  let downgradedByParlayRule = false;
  if (cleanPicks.length >= 2 && ruleset.parlayColdSpots.length > 0) {
    const cleanInfos = cleanPicks.map((pk) => resolvePickDetails(pk, rowMap, headers));
    const triggeredParlayRule = ruleset.parlayColdSpots.find((cs) =>
      pickMatchesParlayColdSpot(cleanInfos, cs)
    );
    if (triggeredParlayRule) {
      downgradedByParlayRule = true;
      // Score clean picks: VERIFIED_ANCHOR wins first, then confidence
      // cleanInfos is built by mapping cleanPicks with the same callback signature, so every
      // pick has a resolved info entry; skip the pair if that ever stops holding.
      const ranked = cleanPicks.flatMap((pk, idx) => {
        const info = cleanInfos[idx];
        if (!info) return [];
        const anchorBonus = ruleset.confluenceEntries.some(
          (e) => e.tier === 'VERIFIED_ANCHOR' && selectionMatchesEntry(info, e)
        )
          ? 100
          : 0;
        const conf = typeof pk?.confidence === 'number' && Number.isFinite(pk.confidence) ? pk.confidence : 0;
        return [{ pk, idx, info, score: anchorBonus + conf }];
      });
      ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx));
      const maxAllowed = Math.max(1, triggeredParlayRule.maxLegs ?? 1);
      const keepers = ranked.slice(0, maxAllowed);
      const demoted = ranked.slice(maxAllowed);
      cleanPicks.splice(0, cleanPicks.length, ...keepers.map((k) => k.pk));

      const parlayMsg = `Downgraded multi-leg parlay under [PARLAY COLD SPOT]: ${triggeredParlayRule.description}`;
      violations.push({
        code: 'PARLAY_COLD_SPOT_BLOCKED',
        severity: 'downgrade',
        rule: triggeredParlayRule.description,
        message: parlayMsg
      });
      for (const d of demoted) {
        droppedLegs.push({
          ...(d.info.rowId ? { rowId: d.info.rowId } : {}),
          ...(d.info.eventId ? { eventId: d.info.eventId } : {}),
          teamLabel: d.info.selection,
          teamAliases: d.info.aliases.length > 0 ? d.info.aliases : [d.info.selection.toLowerCase()],
          reason: parlayMsg
        });
      }
    }
  }

  if (violations.length === 0) {
    const audit: ScorecardAuditResult = {
      applied: false,
      passed: true,
      outcome: 'unchanged',
      violations: [],
      droppedLegs: [],
      blockedCount: 0,
      anchorAlignedCount,
      summary: `Passed caller scorecard audit (${anchorAlignedCount} anchor-aligned leg${anchorAlignedCount === 1 ? '' : 's'}).`
    };
    (report as Record<string, any>).scorecardAudit = audit;
    return { report, audit };
  }

  const rep = report as Record<string, any>;
  if (cleanPicks.length === 0) {
    rep.picks = [];
    rep.pass = true;
    rep.wageringPass = true;
    rep.criticApproved = false;
    rep.status = 'no_play';
    normalizePassIfAllLegsVetoed(rep, initialPicks.length, true, {
      vetoTexts: [...(options?.vetoTexts || []), ...violations.map((v) => v.message)],
      vetoedLegs: droppedLegs,
      seatScorecards: options?.seatScorecards,
      criticApproved: false
    });
    const audit: ScorecardAuditResult = {
      applied: true,
      passed: false,
      outcome: 'failed_closed_pass',
      violations,
      droppedLegs,
      blockedCount: droppedLegs.length,
      anchorAlignedCount,
      summary: violations.map((v) => v.message).join(' | ')
    };
    rep.scorecardAudit = audit;
    return { report, audit };
  }

  rep.picks = cleanPicks;
  rep.wageringPass = false;
  rep.pass = rep.criticApproved !== false;
  if (rep.status === 'no_play') delete rep.status;

  syncCompilerProseWithFinalPicks(rep, {
    initialPicks,
    headers,
    slateText,
    vetoedLegs: droppedLegs,
    ...(options?.seatScorecards ? { seatScorecards: options.seatScorecards } : {})
  });

  const outcome = cleanPicks.length === 1 ? 'downgraded_to_single' : 'pruned_partial';
  const audit: ScorecardAuditResult = {
    applied: true,
    passed: true,
    outcome,
    violations,
    droppedLegs,
    blockedCount: droppedLegs.length,
    anchorAlignedCount,
    summary: violations.map((v) => v.message).join(' | ')
  };
  rep.scorecardAudit = audit;
  return { report, audit };
}
