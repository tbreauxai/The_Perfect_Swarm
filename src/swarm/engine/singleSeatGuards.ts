/**
 * Deterministic guards for the test-only single-seat profile.
 *
 * These guards run after the single model pass and before the result is returned:
 *  - missing-data pass gate (0-0 / N/A side stats)
 *  - PR #385 side-signal + injury-premise audit (no bare exceptions / uncertain health edge)
 *  - confirmed-OUT priced-in guard
 *  - dossier record-fact guard (rewrite unsupported overall/home/away split claims)
 *  - compact consistency verifier (side vs market, ML vs spread, summary vs rows)
 *
 * No extra model call is made. Every guard is local, deterministic and fast.
 */

import { getEventIdForPick, type GameHeader } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { extractRowOptions } from '../tools/marketRowBinding.ts';
import { extractAuthoritativeInjuries } from '../tools/injuryAttribution.ts';
import { auditReportSideSignalContradictions } from '../tools/claimGrounding/sideSignalGuard.ts';
import { auditCriticPremiseContradictions } from '../tools/claimGrounding/criticPremiseContradictions.ts';
import { parseInjuryBalanceFromEvidence } from '../tools/claimGrounding/injuryBalance.ts';
import { buildTeamDescriptors } from '../tools/claimGrounding/teamDescriptors.ts';
import {
  HEALTH_ADVANTAGE_CLAIM_REGEX,
  HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX,
  inferPickedRoleAndTeam
} from '../tools/claimGrounding/steamParsing.ts';

function escapeRegex(value: string): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeWhitespace(value: string): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeTeamToken(value: string): string {
  return normalizeWhitespace(value).toLowerCase();
}

// ---------------------------------------------------------------------------
// Record facts
// ---------------------------------------------------------------------------

export interface SingleSeatTeamRecordFact {
  eventId?: string;
  side: 'home' | 'away';
  team: string;
  code?: string;
  aliases: string[];
  overall?: string;
  homeSplit?: string;
  awaySplit?: string;
}

function buildTeamAliases(team: string, code?: string): string[] {
  const aliases = new Set<string>();
  const name = normalizeTeamToken(team);
  if (name) {
    aliases.add(name);
    const words = name.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const withoutLast = words.slice(0, -1).join(' ');
      if (withoutLast.length >= 3) aliases.add(withoutLast);
      const last = words[words.length - 1] || '';
      if (last.length >= 4 && !/^(?:state|tech|university|college|team)$/.test(last)) aliases.add(last);
    }
  }
  const normalizedCode = code ? normalizeTeamToken(code.replace(/_/g, ' ')) : '';
  if (normalizedCode && normalizedCode.length >= 2) {
    aliases.add(normalizedCode);
    const codeWords = normalizedCode.split(/\s+/).filter(Boolean);
    if (codeWords.length > 1) {
      const last = codeWords[codeWords.length - 1] || '';
      if (last.length >= 4) aliases.add(last);
    }
  }
  return Array.from(aliases).filter((a) => a.length >= 2).sort((a, b) => b.length - a.length);
}

/**
 * Parses raw or already-formatted single-seat fundamentals into per-team facts.
 * Supports both:
 *   Home (TEAM): W-L 8-2 | Season 8-2 (0-2 Away, Diff +11.7)
 *   Home team (TEAM) overall W-L 8-2 | Season 8-2 (Away split 0-2, Diff +11.7)
 */
export function parseSingleSeatTeamRecordFacts(
  raw: string,
  context?: { eventId?: string; homeName?: string; awayName?: string }
): SingleSeatTeamRecordFact[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  const segments = text.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
  const bySide: Record<'home' | 'away', SingleSeatTeamRecordFact> = {
    home: { eventId: context?.eventId, side: 'home', team: context?.homeName || '', aliases: [] },
    away: { eventId: context?.eventId, side: 'away', team: context?.awayName || '', aliases: [] }
  };
  let currentSide: 'home' | 'away' | undefined;

  for (const seg of segments) {
    const sideMatch = seg.match(/^(Home|Away)(?:\s+team)?\s*\(([^)]+)\):?\s*(?:overall\s+)?W-L\s*(\d+-\d+)/i);
    if (sideMatch) {
      const side = (sideMatch[1] || '').toLowerCase() === 'home' ? 'home' : 'away';
      const code = (sideMatch[2] || '').trim();
      currentSide = side;
      const target = bySide[side];
      if (!target) continue;
      target.code = code;
      target.overall = sideMatch[3] || '';
      if (!target.team) target.team = code.replace(/_/g, ' ');
      continue;
    }

    const splitPatterns: Array<{ rx: RegExp; kind: 'home' | 'away' }> = [
      { rx: /(\d{1,2}-\d{1,2})\s+Home\b/gi, kind: 'home' },
      { rx: /(\d{1,2}-\d{1,2})\s+Away\b/gi, kind: 'away' },
      { rx: /Home\s+split\s+(\d{1,2}-\d{1,2})\b/gi, kind: 'home' },
      { rx: /Away\s+split\s+(\d{1,2}-\d{1,2})\b/gi, kind: 'away' }
    ];
    if (!currentSide) continue;
    for (const { rx, kind } of splitPatterns) {
      let m: RegExpExecArray | null;
      while ((m = rx.exec(seg)) !== null) {
        // In a team's Season line, the venue split belongs to the side named in the line.
        if (kind === 'home') bySide.home.homeSplit = m[1];
        else bySide.away.awaySplit = m[1];
      }
    }
  }

  const facts: SingleSeatTeamRecordFact[] = [];
  for (const side of ['home', 'away'] as const) {
    const fact = bySide[side];
    if (!fact.team && !fact.code) continue;
    fact.team = fact.team || fact.code || side;
    fact.aliases = buildTeamAliases(fact.team, fact.code);
    facts.push(fact);
  }
  addUniqueLeadingAliases(facts);
  return facts;
}

/**
 * Three-word team names often get shortened to the city in model prose
 * ("Portland is 5-5 overall" for Portland Trail Blazers). Add those leading
 * tokens when they are unique on the game so claims bind to the right team.
 */
function addUniqueLeadingAliases(facts: SingleSeatTeamRecordFact[]): void {
  if (facts.length < 2) return;
  const candidates = facts.map((fact) => {
    const words = normalizeTeamToken(fact.team).split(/\s+/).filter(Boolean);
    if (words.length < 3) return [] as string[];
    const leads: string[] = [];
    const first = words[0] || '';
    if (first.length >= 4 && !/^(?:state|tech|university|college|team)$/.test(first)) leads.push(first);
    const two = words.slice(0, 2).join(' ');
    if (two.length >= 4) leads.push(two);
    return leads;
  });
  const owners = new Map<string, Set<number>>();
  candidates.forEach((aliases, idx) => {
    for (const alias of aliases) {
      if (!owners.has(alias)) owners.set(alias, new Set());
      owners.get(alias)!.add(idx);
    }
  });
  candidates.forEach((aliases, idx) => {
    for (const alias of aliases) {
      if ((owners.get(alias)?.size || 0) !== 1) continue;
      if (!facts[idx]?.aliases.includes(alias)) facts[idx]?.aliases.push(alias);
    }
    facts[idx]?.aliases.sort((a, b) => b.length - a.length);
  });
}

export function buildSingleSeatRecordFactMap(
  headers: GameHeader[],
  entries?: UnifiedGameDossierEntry[]
): Map<string, SingleSeatTeamRecordFact[]> {
  const out = new Map<string, SingleSeatTeamRecordFact[]>();
  const headerById = new Map(headers.map((h) => [h.eventId, h]));
  for (const entry of entries || []) {
    const header = headerById.get(entry.eventId);
    const facts = parseSingleSeatTeamRecordFacts(entry.fundamentals || '', {
      eventId: entry.eventId,
      homeName: header?.home,
      awayName: header?.away
    });
    if (facts.length > 0) out.set(entry.eventId, facts);
  }
  return out;
}

interface TeamMention {
  start: number;
  end: number;
  fact: SingleSeatTeamRecordFact;
}

function findTeamMentions(sentence: string, facts: SingleSeatTeamRecordFact[]): TeamMention[] {
  const mentions: TeamMention[] = [];
  const lower = sentence.toLowerCase();
  for (const fact of facts) {
    for (const alias of fact.aliases) {
      if (!alias) continue;
      const rx = new RegExp(`\\b${escapeRegex(alias)}\\b`, 'gi');
      let m: RegExpExecArray | null;
      while ((m = rx.exec(lower)) !== null) {
        const start = m.index;
        const end = start + m[0].length;
        if (mentions.some((x) => start < x.end && end > x.start)) continue;
        mentions.push({ start, end, fact });
      }
    }
  }
  return mentions.sort((a, b) => a.start - b.start || b.end - a.end);
}

function pickMentionForClaim(mentions: TeamMention[], claimStart: number, sentenceLength: number): TeamMention | undefined {
  if (mentions.length === 0) return undefined;
  const before = mentions.filter((m) => m.end <= claimStart);
  if (before.length > 0) return before[before.length - 1];
  return mentions[0];
}

interface RecordClaim {
  start: number;
  end: number;
  field: 'overall' | 'home' | 'away';
  claimed: string;
  raw: string;
}

const RECORD_CLAIM_PATTERNS: Array<{ field: 'overall' | 'home' | 'away'; rx: RegExp }> = [
  { field: 'overall', rx: /(\d{1,2}-\d{1,2})\s+overall\b/gi },
  { field: 'home', rx: /(\d{1,2}-\d{1,2})\s+(?:at\s+home|home)\b/gi },
  { field: 'away', rx: /(\d{1,2}-\d{1,2})\s+(?:on\s+the\s+road|away|road)\b/gi },
  { field: 'overall', rx: /\b(?:(?:overall(?:\s+W-L)?|overall\s+record)\s*(?:of|:|is)?\s*)(\d{1,2}-\d{1,2})\b/gi },
  { field: 'home', rx: /\b(?:home\s+(?:split|record)|at\s+home\s+record)\s*(?:of|:|is)?\s*(\d{1,2}-\d{1,2})\b/gi },
  { field: 'away', rx: /\b(?:away\s+(?:split|record)|road\s+record|on\s+the\s+road\s+record)\s*(?:of|:|is)?\s*(\d{1,2}-\d{1,2})\b/gi }
];

function findRecordClaims(sentence: string): RecordClaim[] {
  const claims: RecordClaim[] = [];
  for (const { field, rx } of RECORD_CLAIM_PATTERNS) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(sentence)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (claims.some((c) => start < c.end && end > c.start)) continue;
      claims.push({ start, end, field, claimed: m[1] || '', raw: m[0] });
    }
  }
  // Prefer the more specific claim when spans overlap, then process right-to-left.
  return claims.sort((a, b) => b.start - a.start);
}

export interface RecordFactRewrite {
  team: string;
  field: 'overall' | 'home' | 'away';
  claimed: string;
  expected: string;
  before: string;
  after: string;
}

/**
 * Rewrites any team record/split claim the dossier does not support.
 * Correct claims are left untouched. Claims attributed to a team with no such
 * split are rewritten to a supported fact (for example UC Irvine's unsupported
 * "0-2 away" becomes its supported "6-2 home").
 */
export function rewriteUnsupportedRecordSplits(
  text: string,
  facts: SingleSeatTeamRecordFact[]
): { text: string; rewrites: RecordFactRewrite[] } {
  if (!text || !facts.length) return { text: String(text || ''), rewrites: [] };
  const rewrites: RecordFactRewrite[] = [];
  const parts = String(text).split(/((?<=[.!?])\s+|\n+)/);
  for (let p = 0; p < parts.length; p += 2) {
    let sentence = parts[p];
    if (!sentence || !sentence.trim()) continue;
    // Matchup walk-through headers ("Team A @ Team B: ...") often use short codes
    // that are ambiguous for nearest-team attribution; do not rewrite them.
    if (/(?:\s@\s|\bvs\.?\b)/i.test(sentence)) continue;
    const mentions = findTeamMentions(sentence, facts);
    if (mentions.length === 0) continue;
    const claims = findRecordClaims(sentence);
    for (const claim of claims) {
      const mention = pickMentionForClaim(mentions, claim.start, sentence.length);
      if (!mention) continue;
      const fact = mention.fact;
      let replacement: string | undefined;
      let expected = '';
      if (claim.field === 'overall') {
        if (!fact.overall) continue;
        expected = fact.overall;
        if (claim.claimed !== expected) replacement = `${expected} overall`;
      } else if (claim.field === 'home') {
        if (fact.homeSplit) {
          expected = fact.homeSplit;
          if (claim.claimed !== expected) replacement = `${expected} home`;
        } else if (fact.awaySplit && claim.claimed === fact.awaySplit) {
          expected = `${fact.awaySplit} away`;
          replacement = `${fact.awaySplit} away`;
        } else if (fact.overall) {
          expected = `${fact.overall} overall`;
          replacement = `${fact.overall} overall`;
        }
      } else {
        if (fact.awaySplit) {
          expected = fact.awaySplit;
          if (claim.claimed !== expected) {
            replacement = claim.claimed === fact.overall
              ? `overall ${fact.overall}, ${fact.awaySplit} away`
              : `${fact.awaySplit} away`;
          }
        } else if (fact.homeSplit) {
          expected = `${fact.homeSplit} home`;
          replacement = `${fact.homeSplit} home`;
        } else if (fact.overall) {
          expected = `${fact.overall} overall`;
          replacement = `${fact.overall} overall`;
        }
      }
      if (!replacement) continue;
      const before = sentence.slice(claim.start, claim.end);
      sentence = sentence.slice(0, claim.start) + replacement + sentence.slice(claim.end);
      rewrites.push({
        team: fact.team,
        field: claim.field,
        claimed: claim.claimed,
        expected,
        before,
        after: replacement
      });
    }
    parts[p] = sentence;
  }
  return { text: parts.join(''), rewrites };
}

type RecordFactRewriteLog = Omit<RecordFactRewrite, 'field'> & { field: string; row?: string };

function rewriteTextFieldsWithFacts(
  analysis: any,
  factMap: Map<string, SingleSeatTeamRecordFact[]>,
  rewriteLog: RecordFactRewriteLog[]
): void {
  if (!analysis || factMap.size === 0) return;
  const allFacts = Array.from(factMap.values()).flat();
  const rewriteField = (value: unknown, field: string, row?: string): unknown => {
    if (typeof value !== 'string' || !value.trim()) return value;
    const result = rewriteUnsupportedRecordSplits(value, allFacts);
    if (result.rewrites.length === 0) return value;
    for (const r of result.rewrites) rewriteLog.push({ ...r, field, ...(row ? { row } : {}) });
    return result.text;
  };
  analysis.summary = rewriteField(analysis.summary, 'summary');
  analysis.analysis = rewriteField(analysis.analysis, 'analysis');
  if (Array.isArray(analysis.picks)) {
    for (const pick of analysis.picks) {
      if (!pick || typeof pick !== 'object') continue;
      const row = typeof pick.row === 'string' ? pick.row : undefined;
      pick.reason = rewriteField(pick.reason, 'pick.reason', row);
      if (Array.isArray(pick.reasons)) {
        pick.reasons = pick.reasons.map((r: unknown) => rewriteField(r, 'pick.reasons', row));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Missing-data pass gate
// ---------------------------------------------------------------------------

export function getSingleSeatMissingDataReason(entry?: UnifiedGameDossierEntry): string | null {
  if (!entry) return null;
  const raw = String(entry.fundamentals || '').trim();
  if (!raw || /^unavailable$/i.test(raw) || /\bunavailable\b/i.test(raw)) {
    return 'fundamentals unavailable';
  }
  if (/\bW-L\s+0-0\b/i.test(raw)) return 'one side has 0-0 record';
  if (/\bN\/A\b/i.test(raw)) return 'one side has N/A stats';
  return null;
}

// ---------------------------------------------------------------------------
// Compact second-pass consistency verifier
// ---------------------------------------------------------------------------

type MarketKind = 'moneyline' | 'spread' | 'total';

interface ParsedRowOption {
  market: MarketKind;
  team?: string;
  line?: string;
  price?: string;
  overUnder?: 'over' | 'under';
}

function normalizeMarketKind(value: unknown): MarketKind | undefined {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return undefined;
  if (/^(?:ml|moneyline|h2h)$/.test(v)) return 'moneyline';
  if (/^(?:spr|spread|runline|puckline|handicap)$/.test(v)) return 'spread';
  if (/^(?:tot|total|o\/u|ou|over\/under)$/.test(v)) return 'total';
  return undefined;
}

function parseRowOptionText(rawText: string): ParsedRowOption | null {
  let body = String(rawText || '').trim();
  if (!body) return null;
  let price: string | undefined;
  const priceMatch = body.match(/^(.*?)\s*\(([+-]?\d+)\)\s*$/);
  if (priceMatch) {
    body = (priceMatch[1] || '').trim();
    price = priceMatch[2];
  }
  const kindMatch = body.match(/^(ML|SPR|TOT)\s+(.+)$/i);
  if (!kindMatch) return null;
  const tag = (kindMatch[1] || '').toUpperCase();
  const rest = (kindMatch[2] || '').trim();
  if (tag === 'ML') return { market: 'moneyline', team: rest, price };
  if (tag === 'SPR') {
    const lineMatch = rest.match(/^(.*?)\s+([+-]?\d+(?:\.\d+)?)$/);
    if (!lineMatch) return { market: 'spread', team: rest, price };
    return { market: 'spread', team: (lineMatch[1] || '').trim(), line: lineMatch[2], price };
  }
  const totalMatch = rest.match(/^(O|U|Over|Under)\s+([+-]?\d+(?:\.\d+)?)$/i);
  if (!totalMatch) return null;
  return {
    market: 'total',
    overUnder: /^o/i.test(totalMatch[1] || '') ? 'over' : 'under',
    line: totalMatch[2],
    price
  };
}

function stripOddsParens(text: string): string {
  return String(text || '')
    .replace(/\(\s*[+-]?\d+\s*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function inferMarketFromLabel(label: string): MarketKind | undefined {
  const cleaned = stripOddsParens(label);
  if (!cleaned) return undefined;
  if (/\b(?:ML|moneyline|h2h)\b/i.test(cleaned)) return 'moneyline';
  if (/\b(?:over|under)\b/i.test(cleaned) || /(?:^|\s)[OU]\s+\d+(?:\.\d+)?\b/i.test(cleaned)) return 'total';
  if (/[+-]\d+(?:\.\d+)?/.test(cleaned)) return 'spread';
  return undefined;
}

function extractSignedLineFromLabel(label: string): number | undefined {
  const cleaned = stripOddsParens(label);
  const m = cleaned.match(/(?<![\w.])([+-]\d+(?:\.\d+)?)\b/);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

function buildHeaderTeamAliases(teamName: string): string[] {
  const aliases = new Set<string>();
  const base = normalizeTeamToken(teamName);
  if (!base) return [];
  aliases.add(base);
  const words = base.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    aliases.add(words.slice(0, -1).join(' '));
    const last = words[words.length - 1] || '';
    if (last.length >= 4) aliases.add(last);
  }
  return Array.from(aliases).filter(Boolean).sort((a, b) => b.length - a.length);
}

function resolveHeaderTeam(header: GameHeader | undefined, rowTeam: string | undefined): string {
  const row = normalizeTeamToken(rowTeam || '');
  if (!header) return rowTeam || '';
  if (row && normalizeTeamToken(header.home) === row) return header.home;
  if (row && normalizeTeamToken(header.away) === row) return header.away;
  if (row && normalizeTeamToken(header.home).includes(row)) return header.home;
  if (row && normalizeTeamToken(header.away).includes(row)) return header.away;
  return rowTeam || '';
}

function canonicalRowLabel(row: ParsedRowOption, header?: GameHeader): string {
  const team = resolveHeaderTeam(header, row.team);
  const priceSuffix = row.price ? ` (${row.price})` : '';
  if (row.market === 'moneyline') return `${team} ML${priceSuffix}`;
  if (row.market === 'spread') return `${team} ${row.line || ''}${priceSuffix}`.trim();
  const ou = row.overUnder === 'under' ? 'Under' : 'Over';
  return `${ou} ${row.line || ''}${priceSuffix}`.trim();
}

function pickLabels(pick: any): string[] {
  return [pick?.side, pick?.pick, pick?.selection, pick?.team]
    .filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

function pickText(pick: any): string {
  return pickLabels(pick).join(' ');
}

function pickMentionsOpponentOnly(label: string, row: ParsedRowOption, header?: GameHeader): boolean {
  if (!header || !row.team || row.market === 'total') return false;
  const team = resolveHeaderTeam(header, row.team);
  const teamAliases = buildHeaderTeamAliases(team);
  const other = normalizeTeamToken(team) === normalizeTeamToken(header.home) ? header.away : header.home;
  const otherAliases = buildHeaderTeamAliases(other);
  const lower = label.toLowerCase();
  const mentionsRow = teamAliases.some((a) => lower.includes(a));
  const mentionsOther = otherAliases.some((a) => lower.includes(a));
  return mentionsOther && !mentionsRow;
}

function checkPickRowConsistency(
  pick: any,
  row: ParsedRowOption,
  header?: GameHeader
): string | null {
  const declaredMarket = normalizeMarketKind(pick?.market);
  const labels = pickLabels(pick);
  const labelMarkets = Array.from(
    new Set(labels.map(inferMarketFromLabel).filter((m): m is MarketKind => Boolean(m)))
  );
  if (labelMarkets.length > 1) {
    return `side vs pick type contradiction: labels mix ${labelMarkets.join(' and ')}.`;
  }
  const labelMarket = labelMarkets[0];
  if (declaredMarket && labelMarket && declaredMarket !== labelMarket) {
    const pair = new Set([declaredMarket, labelMarket]);
    if (pair.has('moneyline') && pair.has('spread')) {
      return `ML vs spread contradiction: market=${declaredMarket} but label says ${labelMarket}.`;
    }
    return `side vs pick type contradiction: market=${declaredMarket} but label says ${labelMarket}.`;
  }
  const effectiveMarket = declaredMarket || labelMarket;
  if (effectiveMarket && effectiveMarket !== row.market) {
    return `ML vs spread contradiction: pick says ${effectiveMarket} but row is ${row.market}.`;
  }
  if (row.market === 'moneyline' && labelMarket === 'spread') {
    return 'ML vs spread contradiction: row is moneyline but pick label uses a spread line.';
  }
  if (row.market === 'spread') {
    if (labelMarkets.includes('moneyline')) {
      return 'ML vs spread contradiction: row is a spread but pick label says ML.';
    }
    const labelLine = extractSignedLineFromLabel(pickText(pick));
    if (labelLine !== undefined && row.line !== undefined && Math.abs(labelLine - Number(row.line)) > 1e-9) {
      return `spread line contradiction: pick label says ${labelLine} but row is ${row.line}.`;
    }
  }
  if (row.market === 'total') {
    const cleaned = stripOddsParens(pickText(pick)).toLowerCase();
    const wantsOver = /\bover\b|(?:^|\s)o\s+\d/.test(cleaned);
    const wantsUnder = /\bunder\b|(?:^|\s)u\s+\d/.test(cleaned);
    if (row.overUnder === 'over' && wantsUnder && !wantsOver) {
      return 'side vs pick type contradiction: row is Over but pick label says Under.';
    }
    if (row.overUnder === 'under' && wantsOver && !wantsUnder) {
      return 'side vs pick type contradiction: row is Under but pick label says Over.';
    }
  }
  if (pickMentionsOpponentOnly(pickText(pick), row, header)) {
    return `side vs row contradiction: pick names the opponent of row side ${row.team}.`;
  }
  return null;
}

function rewriteSummaryMarketMismatches(
  summary: string,
  picks: any[],
  rowMap: ReturnType<typeof extractRowOptions>,
  headers: GameHeader[]
): { summary: string; rewrites: Array<{ row: string; from: string; to: string }> } {
  let out = String(summary || '');
  const rewrites: Array<{ row: string; from: string; to: string }> = [];
  if (!out.trim()) return { summary: out, rewrites };
  const headerById = new Map(headers.map((h) => [h.eventId, h]));

  for (const pick of picks) {
    if (!pick || typeof pick !== 'object') continue;
    const rowId = String(pick.row || '').trim().toUpperCase();
    const rowEntry = rowMap.get(rowId);
    if (!rowEntry) continue;
    const parsed = parseRowOptionText(rowEntry.text);
    if (!parsed) continue;
    const header = headerById.get(rowEntry.eventId || pick.eventId || '');
    const canonical = canonicalRowLabel(parsed, header);
    let aliases: string[] = [];
    if (parsed.market === 'total') {
      aliases = [];
    } else {
      const team = resolveHeaderTeam(header, parsed.team);
      aliases = Array.from(new Set([...buildHeaderTeamAliases(team), ...buildHeaderTeamAliases(parsed.team || '')]));
    }
    if (aliases.length === 0) continue;

    let guard = 0;
    let changed = true;
    while (changed && guard < 6) {
      changed = false;
      guard += 1;
      for (const alias of aliases) {
        const rx = new RegExp(
          `(${escapeRegex(alias)})(\\s*)(moneyline|ML|(?<![\\w-])[+-]?\\d+(?:\\.\\d+)?(?![\\d-]))(\\s*\\([+-]?\\d+\\))?(?!(?:\\s+)(?:health|impact|net|margin|points?|edge|OUT|Q|rebounds?|assists?|overall|record|form|split|L5)\\b)`,
          'ig'
        );
        let m: RegExpExecArray | null;
        while ((m = rx.exec(out)) !== null) {
          const token = String(m[3] || '').trim();
          const normalizedToken = token.toLowerCase();
          let matchesRow = false;
          if (parsed.market === 'moneyline') {
            matchesRow = normalizedToken === 'ml' || normalizedToken === 'moneyline';
          } else if (parsed.market === 'spread') {
            const asNum = Number(token);
            matchesRow = token.includes('.') || token.startsWith('+') || token.startsWith('-')
              ? Number.isFinite(asNum) && parsed.line !== undefined && Math.abs(asNum - Number(parsed.line)) < 1e-9
              : false;
          }
          if (matchesRow) continue;
          const span = m[0];
          // Do not rewrite non-market record phrases like "New Mexico 8-2 overall":
          // the token regex already rejects "8" in "8-2", and a spaced "8 - 2" is guarded here.
          if (/^\d{1,2}-\d{1,2}$/.test(token)) continue;
          const start = m.index;
          const end = start + span.length;
          const replacement = canonical;
          out = out.slice(0, start) + replacement + out.slice(end);
          rewrites.push({ row: rowId, from: span.trim(), to: replacement });
          changed = true;
          break;
        }
        if (changed) break;
      }
    }
  }
  return { summary: out, rewrites };
}

// ---------------------------------------------------------------------------
// Guard orchestration
// ---------------------------------------------------------------------------

export interface SingleSeatGuardFinding {
  row: string;
  eventId?: string;
  guard: string;
  flags: string[];
  message: string;
}

export interface SingleSeatGuardReport {
  missingDataGate: {
    applied: boolean;
    gatedEventIds: string[];
    droppedRows: string[];
    reasons: Record<string, string>;
  };
  sideSignalGuard: {
    applied: boolean;
    flags: string[];
    violations: string[];
    droppedRows: string[];
  };
  injuryGuard: {
    applied: boolean;
    flags: string[];
    violations: string[];
    droppedRows: string[];
  };
  pricedInOutGuard: {
    applied: boolean;
    droppedRows: string[];
    findings: SingleSeatGuardFinding[];
  };
  factGuard: {
    applied: boolean;
    rewrites: Array<Omit<RecordFactRewrite, 'field'> & { field: string; row?: string }>;
  };
  consistencyVerifier: {
    applied: boolean;
    droppedRows: string[];
    contradictions: SingleSeatGuardFinding[];
    summaryRewritten: boolean;
    summaryRewrites: Array<{ row: string; from: string; to: string }>;
  };
  droppedPicks: SingleSeatGuardFinding[];
  picksBeforeGuards: number;
  picksAfterGuards: number;
}

function resolvePickEventId(
  pick: any,
  rowMap: ReturnType<typeof extractRowOptions>,
  headers: GameHeader[]
): string | undefined {
  if (typeof pick?.eventId === 'string' && pick.eventId.trim()) return pick.eventId.trim();
  if (typeof pick?.event_id === 'string' && pick.event_id.trim()) return pick.event_id.trim();
  const rowId = String(pick?.row || '').trim().toUpperCase();
  const fromRow = rowId ? rowMap.get(rowId)?.eventId : undefined;
  if (fromRow) return fromRow;
  try {
    return getEventIdForPick(pick, headers);
  } catch {
    return undefined;
  }
}

export function applySingleSeatGuards(input: {
  analysis: any;
  headers: GameHeader[];
  entries?: UnifiedGameDossierEntry[];
  data: string;
  evidenceText: string;
}): { analysis: any; report: SingleSeatGuardReport } {
  const { headers, entries, data, evidenceText } = input;
  const analysis = input.analysis || {};
  const allEntries = entries || [];
  const entriesById = new Map(allEntries.map((e) => [e.eventId, e]));
  const rowMap = extractRowOptions([data, evidenceText], headers);
  const headerById = new Map(headers.map((h) => [h.eventId, h]));

  const droppedRows: string[] = [];
  const droppedPicks: SingleSeatGuardFinding[] = [];
  const droppedPickLabels: Array<{ row: string; label: string }> = [];
  const dropPicks = (
    predicate: (pick: any, eventId?: string) => { guard: string; flags: string[]; message: string } | null
  ) => {
    const before = Array.isArray(analysis.picks) ? analysis.picks : [];
    const kept: any[] = [];
    for (const pick of before) {
      const eventId = resolvePickEventId(pick, rowMap, headers);
      const hit = predicate(pick, eventId);
      if (hit) {
        const row = String(pick?.row || '').trim().toUpperCase();
        if (row) droppedRows.push(row);
        const label = String(pick?.pick || pick?.side || '').trim();
        if (row || label) droppedPickLabels.push({ row, label });
        droppedPicks.push({
          row,
          ...(eventId ? { eventId } : {}),
          guard: hit.guard,
          flags: hit.flags,
          message: hit.message
        });
        continue;
      }
      kept.push(pick);
    }
    analysis.picks = kept;
  };

  const picksBeforeGuards = Array.isArray(analysis.picks) ? analysis.picks.length : 0;

  // 1. Missing-data pass gate.
  const reasons: Record<string, string> = {};
  for (const entry of allEntries) {
    const reason = getSingleSeatMissingDataReason(entry);
    if (reason) reasons[entry.eventId] = reason;
  }
  const missingDroppedRows: string[] = [];
  if (Object.keys(reasons).length > 0) {
    dropPicks((pick, eventId) => {
      if (!eventId || !reasons[eventId]) return null;
      const row = String(pick?.row || '').toUpperCase();
      if (row) missingDroppedRows.push(row);
      return {
        guard: 'missing_data_gate',
        flags: ['missing_data_pass'],
        message: `Missing-data pass gate: ${eventId} has ${reasons[eventId]}; the single seat must pass on this game.`
      };
    });
  }
  const missingDataGate = {
    applied: missingDroppedRows.length > 0,
    gatedEventIds: Object.keys(reasons),
    droppedRows: missingDroppedRows,
    reasons
  };

  // 2. PR #385 side-signal guard.
  const sideAudit = auditReportSideSignalContradictions(analysis, evidenceText, data, { headers, rowMap });
  const sideRows = new Set<string>();
  for (const leg of sideAudit.vetoedLegs || []) {
    const rowId = String((leg as any)?.rowId || '').trim().toUpperCase();
    if (rowId) sideRows.add(rowId);
  }
  if (!sideAudit.pass && sideRows.size > 0) {
    dropPicks((pick) => {
      const row = String(pick?.row || '').toUpperCase();
      if (!sideRows.has(row)) return null;
      return {
        guard: 'side_signal_guard',
        flags: [...(sideAudit.flags || [])],
        message: sideAudit.violations.join(' ')
      };
    });
  }
  const sideSignalGuard = {
    applied: sideRows.size > 0,
    flags: sideAudit.flags || [],
    violations: sideAudit.violations || [],
    droppedRows: Array.from(sideRows)
  };

  // 3. Injury premise guard (uncertain_questionable / symmetric / disadvantaged).
  const premiseAudit = auditCriticPremiseContradictions(analysis, evidenceText, data, {
    headers,
    skipRowSideCheck: true
  });
  const premiseRows = new Set<string>();
  for (const leg of premiseAudit.vetoedLegs || []) {
    const rowId = String((leg as any)?.rowId || '').trim().toUpperCase();
    if (rowId) premiseRows.add(rowId);
  }
  if (!premiseAudit.pass && premiseRows.size > 0) {
    dropPicks((pick) => {
      const row = String(pick?.row || '').toUpperCase();
      if (!premiseRows.has(row)) return null;
      return {
        guard: 'injury_guard',
        flags: [...(premiseAudit.flags || [])],
        message: premiseAudit.violations.join(' ')
      };
    });
  }
  const injuryGuard = {
    applied: premiseRows.size > 0,
    flags: premiseAudit.flags || [],
    violations: premiseAudit.violations || [],
    droppedRows: Array.from(premiseRows)
  };

  // 4. Confirmed-OUT priced-in guard + explicit uncertain_questionable fallback.
  const allInjuries = extractAuthoritativeInjuries(evidenceText, data);
  const outInjuries = allInjuries.filter((inj) =>
    /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status)
  );
  const candidates = buildTeamDescriptors(headers, outInjuries, true);
  const injuryBalances = parseInjuryBalanceFromEvidence(evidenceText, headers, allInjuries, candidates);
  const pricedFindings: SingleSeatGuardFinding[] = [];
  if (injuryBalances.size > 0) {
    dropPicks((pick, eventId) => {
      if (!eventId) return null;
      const bal = injuryBalances.get(eventId);
      if (!bal) return null;
      const header = headerById.get(eventId);
      const rowId = String(pick?.row || '').toUpperCase();
      const rowText = rowMap.get(rowId)?.text || '';
      const fullPickText = [rowId, rowText, pick?.side, pick?.pick, pick?.selection, pick?.team]
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .join(' ');
      const eventCands = candidates.filter((c) => c.eventIds.length === 0 || c.eventIds.includes(eventId));
      const pool = eventCands.length > 0 ? eventCands : candidates;
      let pickedRole: 'home' | 'away' | 'over' | 'under' | undefined;
      try {
        pickedRole = inferPickedRoleAndTeam(fullPickText, header, pool, candidates).pickedRole;
      } catch {
        pickedRole = undefined;
      }
      const reasonsList = [
        pick?.reason,
        ...(Array.isArray(pick?.reasons) ? pick.reasons : [])
      ].filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0);
      const combinedReason = reasonsList.join('. ');
      if (!combinedReason) return null;
      const clauses = combinedReason
        .split(/(?<=[.!?])\s+|\n+|;\s*|\s+\|\s+/)
        .map((c) => c.trim())
        .filter(Boolean);
      const healthClaimRx = /\b(?:(?:health|injury)[- ]impact\s+(?:edge|advantage)|health\s+edge|injury\s+edge|health\s+advantage|injury\s+advantage|health\s+balance\s+(?:home|away|conditional)_?advantage)\b/i;
      const healthClause = clauses.find(
        (c) =>
          (HEALTH_ADVANTAGE_CLAIM_REGEX.test(c) || healthClaimRx.test(c)) &&
          !HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(c) &&
          !/\bpriced\s+in\b/i.test(c)
      );
      if (!healthClause) return null;

      if (bal.healthBalance === 'uncertain_questionable') {
        const finding: SingleSeatGuardFinding = {
          row: rowId,
          eventId,
          guard: 'injury_guard',
          flags: ['uncertain_questionable_health_edge'],
          message: `Injury guard: pick "${rowId}" claims a health edge when Health Balance is uncertain_questionable.`
        };
        pricedFindings.push(finding);
        return finding;
      }

      const pickedHealthyRole =
        (pickedRole === 'home' &&
          (bal.healthBalance === 'home_advantage' || bal.healthBalance === 'conditional_home_advantage')) ||
        (pickedRole === 'away' &&
          (bal.healthBalance === 'away_advantage' || bal.healthBalance === 'conditional_away_advantage'));
      const pickedOut = pickedRole === 'home' ? bal.homeOut : pickedRole === 'away' ? bal.awayOut : 0;
      const oppOut = pickedRole === 'home' ? bal.awayOut : pickedRole === 'away' ? bal.homeOut : 0;
      const confirmedOutBased = oppOut - pickedOut >= 2;
      if (pickedHealthyRole && confirmedOutBased) {
        const finding: SingleSeatGuardFinding = {
          row: rowId,
          eventId,
          guard: 'priced_in_out_guard',
          flags: ['priced_in_out_edge'],
          message:
            'Confirmed-OUT guard: confirmed OUTs are already priced into the line; they count as priced in, not as a new health edge.'
        };
        pricedFindings.push(finding);
        return finding;
      }
      return null;
    });
  }
  const pricedInOutGuard = {
    applied: pricedFindings.length > 0,
    droppedRows: pricedFindings.map((f) => f.row).filter(Boolean),
    findings: pricedFindings
  };

  // 5. Fact guard: rewrite unsupported overall/home/away split claims.
  const factMap = buildSingleSeatRecordFactMap(headers, allEntries);
  const factRewrites: Array<Omit<RecordFactRewrite, 'field'> & { field: string; row?: string }> = [];
  rewriteTextFieldsWithFacts(analysis, factMap, factRewrites);
  const factGuard = { applied: factRewrites.length > 0, rewrites: factRewrites };

  // 6. Compact consistency verifier (side vs pick type, ML vs spread, summary vs rows).
  const contradictions: SingleSeatGuardFinding[] = [];
  const verifierDroppedRows: string[] = [];
  const currentPicks = Array.isArray(analysis.picks) ? analysis.picks : [];
  const verifierKept: any[] = [];
  for (const pick of currentPicks) {
    const rowId = String(pick?.row || '').trim().toUpperCase();
    const rowEntry = rowMap.get(rowId);
    if (!rowEntry) {
      contradictions.push({
        row: rowId,
        guard: 'consistency_verifier',
        flags: ['row_missing'],
        message: `Consistency verifier: row ${rowId || '(none)'} is not on the board.`
      });
      verifierDroppedRows.push(rowId);
      continue;
    }
    const parsed = parseRowOptionText(rowEntry.text);
    if (!parsed) {
      verifierKept.push(pick);
      continue;
    }
    const header = headerById.get(rowEntry.eventId || '');
    const declaredEvent = resolvePickEventId(pick, rowMap, headers);
    if (declaredEvent && rowEntry.eventId && declaredEvent !== rowEntry.eventId) {
      const message = `Consistency verifier: pick row ${rowId} belongs to ${rowEntry.eventId}, not ${declaredEvent}.`;
      contradictions.push({
        row: rowId,
        ...(rowEntry.eventId ? { eventId: rowEntry.eventId } : {}),
        guard: 'consistency_verifier',
        flags: ['event_row_mismatch'],
        message
      });
      verifierDroppedRows.push(rowId);
      continue;
    }
    const contradiction = checkPickRowConsistency(pick, parsed, header);
    if (contradiction) {
      contradictions.push({
        row: rowId,
        ...(rowEntry.eventId ? { eventId: rowEntry.eventId } : {}),
        guard: 'consistency_verifier',
        flags: [
          /ML vs spread/i.test(contradiction) ||
          (/moneyline/i.test(contradiction) && /spread/i.test(contradiction))
            ? 'ml_spread_contradiction'
            : /summary/i.test(contradiction)
              ? 'summary_row_contradiction'
              : 'side_pick_type_contradiction'
        ],
        message: `Consistency verifier: ${contradiction}`
      });
      verifierDroppedRows.push(rowId);
      continue;
    }
    verifierKept.push(pick);
  }
  analysis.picks = verifierKept;

  const summaryResult = rewriteSummaryMarketMismatches(
    typeof analysis.summary === 'string' ? analysis.summary : '',
    analysis.picks,
    rowMap,
    headers
  );
  if (summaryResult.rewrites.length > 0) {
    analysis.summary = summaryResult.summary;
    for (const r of summaryResult.rewrites) {
      contradictions.push({
        row: r.row,
        guard: 'consistency_verifier',
        flags: ['summary_row_contradiction'],
        message: `Consistency verifier: summary said "${r.from}" for ${r.row} but row says "${r.to}".`
      });
    }
  }
  const consistencyVerifier = {
    applied: verifierDroppedRows.length > 0 || summaryResult.rewrites.length > 0,
    droppedRows: verifierDroppedRows,
    contradictions,
    summaryRewritten: summaryResult.rewrites.length > 0,
    summaryRewrites: summaryResult.rewrites
  };

  // If a guard dropped a pick, do not leave a summary that still recommends it.
  const finalPicks = Array.isArray(analysis.picks) ? analysis.picks : [];
  const currentSummary = typeof analysis.summary === 'string' ? analysis.summary.trim() : '';
  if (droppedPickLabels.length > 0 && currentSummary) {
    const lowerSummary = currentSummary.toLowerCase();
    const mentionsDropped = droppedPickLabels.some(({ row, label }) => {
      if (row && new RegExp(`\\b${escapeRegex(row)}\\b`, 'i').test(currentSummary)) return true;
      if (!label) return false;
      const lowerLabel = label.toLowerCase();
      if (lowerSummary.includes(lowerLabel)) return true;
      const teamText = label
        .replace(/\s+(?:ML|moneyline|spread|total)\b.*$/i, '')
        .replace(/\s*\([^)]*\)/g, '')
        .replace(/\s+[+-]?\d+(?:\.\d+)?$/i, '')
        .trim();
      const words = teamText.split(/\s+/).filter(Boolean);
      const tokens = new Set<string>();
      if (teamText) tokens.add(teamText);
      if (words.length >= 2) tokens.add(words.slice(0, 2).join(' '));
      if (words[0] && words[0].length >= 5) tokens.add(words[0]);
      return Array.from(tokens).some((token) => {
        const escaped = escapeRegex(token.toLowerCase());
        return new RegExp(`\\b${escaped}\\b`, 'i').test(lowerSummary);
      });
    });
    if (mentionsDropped) {
      const droppedDesc = droppedPickLabels
        .map(({ row, label }) => [row, label].filter(Boolean).join(' '))
        .join('; ');
      if (finalPicks.length === 0) {
        analysis.summary = `No pick after deterministic guards. Dropped: ${droppedDesc}.`;
      } else {
        const keptDesc = finalPicks
          .map((pick: any) => {
            const firstSentence =
              String(pick?.reason || '').split(/(?<=[.!?])\s+/)[0]?.trim() ||
              String(pick?.side || pick?.pick || '').trim();
            const rowTag = pick?.row ? ` (${pick.row})` : '';
            return `${pick?.pick || pick?.side || pick?.row}${rowTag}${firstSentence ? `: ${firstSentence}` : ''}`;
          })
          .join(' ');
        analysis.summary = `Guarded picks: ${keptDesc} Dropped by deterministic guards: ${droppedDesc}.`;
      }
      consistencyVerifier.applied = true;
      consistencyVerifier.summaryRewritten = true;
      consistencyVerifier.summaryRewrites.push({
        row: droppedPickLabels.map((d) => d.row).filter(Boolean).join(','),
        from: 'summary recommended a guard-dropped pick',
        to: analysis.summary
      });
    }
  }

  const picksAfterGuards = Array.isArray(analysis.picks) ? analysis.picks.length : 0;
  const report: SingleSeatGuardReport = {
    missingDataGate,
    sideSignalGuard,
    injuryGuard,
    pricedInOutGuard,
    factGuard,
    consistencyVerifier,
    droppedPicks,
    picksBeforeGuards,
    picksAfterGuards
  };
  return { analysis, report };
}
