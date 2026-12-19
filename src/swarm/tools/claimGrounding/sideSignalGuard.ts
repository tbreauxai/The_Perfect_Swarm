/**
 * Same-game side/signal guard.
 *
 * A pick on the side the line moved against, or on the less-healthy team, needs
 * an explicit concrete counter-reason. This generalizes the shadow-analyst rules:
 * read both sides, follow the aligned market/injury signal, and never accept a bare
 * "exception" approval.
 */

import { getEventIdForPick, parseGameHeaders, type GameHeader } from '../../context/gameHeaders.ts';
import { extractAuthoritativeInjuries } from '../injuryAttribution.ts';
import { extractRowOptions, type RowOptionEntry } from '../marketRowBinding.ts';
import { extractSuccessfulEvidenceText } from './evidenceNumeric.ts';
import { escapeRegex } from './groundingRules.ts';
import type { GroundingAuditResult, TeamDescriptor, VetoedLegTarget } from './groundingRules.ts';
import { parseInjuryBalanceFromEvidence, parseSteamEntriesFromEvidence } from './injuryBalance.ts';
import {
  DEPLETION_MENTION_REGEX,
  inferPickedRoleAndTeam,
  type ParsedInjuryBalanceEntry,
  type ParsedSteamEntry,
} from './steamParsing.ts';
import { buildTeamDescriptors, findTeamMentionsInText } from './teamDescriptors.ts';
import { buildVetoTargetFromPick } from './vetoRewrites.ts';
import { mergeVetoedLegTargets } from './vetoTargets.ts';

const MARKET_SIGNAL_ACK_RX =
  /\b(?:despite\s+(?:the\s+)?(?:line|steam|market|move|movement|odds|spread)|line\s*(?:move(?:ment)?|moving|moved|shift|still|is\s+short|short|value)|steam(?:ing)?|market\s*(?:move(?:ment)?|signal|fade|backing|price|odds|action|overreact\w*|wrong|mispric\w*)|spread\s*(?:move(?:ment)?|shift)|odds\s*(?:move(?:ment)?|shift|drop)|reverse\s+line\s+movement|RLM|contrarian|counter[- ]?steam|fade|fading|against\s+(?:the\s+)?(?:line|market|steam|spread|public)|sharp\s+(?:money|action|steam))\b/i;

const INJURY_SIGNAL_ACK_RX =
  /\b(?:injur(?:y|ies|ed)|health(?:\s+balance|\s+edge)?|OUT|out\s+players?|missing|roster|availability|questionable|depleted|short[- ]?handed|return(?:s|ing)?|available|cleared|key\s+player)\b/i;

const RECORD_RX = /\b(\d{1,2})\s*[-–]\s*(\d{1,2})\b/g;
const MARGIN_RX = /\b(?:net\s+)?margin\s*([+-]?)\s*(\d+(?:\.\d+)?)/gi;
const AVG_MARGIN_RX = /([+-]?\d+(?:\.\d+)?)\s*(?:points?|pts?)?\s*(?:average\s+)?(?:net\s+)?margin\b/gi;
const STAT_RX = /\b(\d+(?:\.\d+)?)\s*(?:ppg|points?|pts?|rebounds?|assists?|percent|%)\b/gi;
const MODEL_DIR_RX = /\blean_(home|away)\b/gi;
const MODEL_SIGNAL_RX = /\bmodel[_ -]?signal\b/i;
const MODEL_NEGATED_OR_NEUTRAL_RX = /\b(?:model[_ -]?signal\s*(?:=|:)?\s*(?:none|neutral)|no\s+model[_ -]?signal)\b/i;
const REST_OR_SCHEDULE_RX =
  /\b(?:rest(?:ed)?(?:\s+(?:advantage|edge))?|back[- ]to[- ]back|b2b|schedule\s+(?:edge|advantage)|home\s+court|road\s+trip|travel\s+edge)\b/i;
const RETURN_RX = /\b(?:returns?|returning|available|cleared|active|back\s+in\s+the\s+lineup)\b/i;

const STOP_TOKENS = new Set([
  'state', 'tech', 'university', 'college', 'north', 'south', 'east', 'west',
  'central', 'western', 'eastern', 'northern', 'southern', 'golden', 'blue',
  'red', 'green', 'black', 'white', 'crimson', 'city', 'team', 'new', 'san',
  'saint', 'santa', 'los', 'las', 'el', 'de', 'of', 'the', 'at', 'vs',
]);

function normalizeWhitespace(value: string): string {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function normalizeRowId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = value.match(/\b(R\d+)\b/i);
  return match?.[1]?.toUpperCase();
}

function splitSentences(text: string): string[] {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+|;\s*|\s+\|\s+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function buildAliases(desc: TeamDescriptor | undefined, fallbackName: string | undefined, extra: Array<string | undefined>): string[] {
  const set = new Set<string>();
  for (const alias of desc?.allAliases || []) {
    const cleaned = normalizeWhitespace(String(alias || '')).toLowerCase();
    if (cleaned.length >= 3) set.add(cleaned);
  }
  if (desc?.label) set.add(normalizeWhitespace(desc.label).toLowerCase());
  const name = normalizeWhitespace(String(fallbackName || '')).toLowerCase();
  if (name) {
    set.add(name);
    for (const token of name.split(/[^a-z0-9]+/i)) {
      if (token.length >= 3 && !STOP_TOKENS.has(token)) set.add(token);
    }
  }
  for (const item of extra) {
    const cleaned = normalizeWhitespace(String(item || '')).toLowerCase();
    if (cleaned.length >= 3) set.add(cleaned);
  }
  return Array.from(set).filter(Boolean);
}

function mentionsAny(text: string, aliases: string[]): boolean {
  if (!text) return false;
  return aliases.some(alias => {
    if (!alias) return false;
    return new RegExp(`\\b${escapeRegex(alias)}\\b`, 'i').test(text);
  });
}

function nearestAliasDistance(sentence: string, aliases: string[], start: number, end: number): number | null {
  const lower = sentence.toLowerCase();
  let best: number | null = null;
  for (const alias of aliases) {
    if (!alias || alias.length < 3) continue;
    const rx = new RegExp(`\\b${escapeRegex(alias)}\\b`, 'gi');
    let match: RegExpExecArray | null;
    while ((match = rx.exec(lower)) !== null) {
      const idx = match.index;
      const aliasEnd = idx + match[0].length;
      let dist = 0;
      if (aliasEnd <= start) dist = start - aliasEnd;
      else if (idx >= end) dist = idx - end;
      if (best === null || dist < best) best = dist;
    }
  }
  return best;
}

function attributeMatch(
  sentence: string,
  start: number,
  end: number,
  pickedAliases: string[],
  oppAliases: string[],
): 'picked' | 'opp' | 'none' {
  const pickedDist = nearestAliasDistance(sentence, pickedAliases, start, end);
  const oppDist = nearestAliasDistance(sentence, oppAliases, start, end);
  if (pickedDist === null && oppDist === null) return 'none';
  if (pickedDist === null) return 'opp';
  if (oppDist === null) return 'picked';
  if (pickedDist < oppDist) return 'picked';
  if (oppDist < pickedDist) return 'opp';
  return 'none';
}

function hasConcretePickSupport(
  text: string,
  opts: {
    pickedAliases: string[];
    oppAliases: string[];
    pickedRole?: 'home' | 'away' | 'over' | 'under';
  },
): boolean {
  if (!text) return false;
  const sentences = splitSentences(text);
  for (const sentence of sentences) {
    const sentenceHasPicked = mentionsAny(sentence, opts.pickedAliases);
    const sentenceHasOpp = mentionsAny(sentence, opts.oppAliases);

    for (const m of sentence.matchAll(MODEL_DIR_RX)) {
      const dir = (m[1] || '').toLowerCase();
      const start = m.index ?? 0;
      const attr = attributeMatch(sentence, start, start + m[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') continue;
      if (opts.pickedRole === 'home' && dir !== 'home') continue;
      if (opts.pickedRole === 'away' && dir !== 'away') continue;
      return true;
    }
    if (MODEL_SIGNAL_RX.test(sentence) && !MODEL_NEGATED_OR_NEUTRAL_RX.test(sentence)) {
      return true;
    }

    for (const m of sentence.matchAll(RECORD_RX)) {
      const wins = Number(m[1]);
      const losses = Number(m[2]);
      if (!Number.isFinite(wins) || !Number.isFinite(losses) || wins <= losses) continue;
      const start = m.index ?? 0;
      const attr = attributeMatch(sentence, start, start + m[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') continue;
      if (attr === 'none' && sentenceHasOpp) continue;
      return true;
    }

    for (const m of sentence.matchAll(MARGIN_RX)) {
      const sign = m[1] || '';
      const val = Number(m[2]);
      if (!Number.isFinite(val) || val <= 0 || sign === '-') continue;
      const start = m.index ?? 0;
      const attr = attributeMatch(sentence, start, start + m[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') continue;
      if (attr === 'none' && sentenceHasOpp) continue;
      return true;
    }
    for (const m of sentence.matchAll(AVG_MARGIN_RX)) {
      const raw = m[1] || '';
      const val = Number(raw);
      if (!Number.isFinite(val) || val <= 0 || raw.trim().startsWith('-')) continue;
      const start = m.index ?? 0;
      const attr = attributeMatch(sentence, start, start + m[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') continue;
      if (attr === 'none' && sentenceHasOpp) continue;
      return true;
    }

    for (const m of sentence.matchAll(STAT_RX)) {
      const val = Number(m[1]);
      if (!Number.isFinite(val) || val <= 0) continue;
      const start = m.index ?? 0;
      const attr = attributeMatch(sentence, start, start + m[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') continue;
      if (attr === 'none' && sentenceHasOpp) continue;
      return true;
    }

    if (REST_OR_SCHEDULE_RX.test(sentence)) {
      const m = sentence.match(REST_OR_SCHEDULE_RX);
      if (m && m.index !== undefined) {
        const attr = attributeMatch(sentence, m.index, m.index + m[0].length, opts.pickedAliases, opts.oppAliases);
        if (attr !== 'opp') return true;
      }
    }

    if (RETURN_RX.test(sentence)) {
      const m = sentence.match(RETURN_RX);
      if (m && m.index !== undefined) {
        const attr = attributeMatch(sentence, m.index, m.index + m[0].length, opts.pickedAliases, opts.oppAliases);
        if (attr === 'picked' || (attr === 'none' && (!sentenceHasOpp || sentenceHasPicked))) return true;
      }
    }

    const depletionRx = new RegExp(DEPLETION_MENTION_REGEX.source, 'gi');
    let depletion: RegExpExecArray | null;
    while ((depletion = depletionRx.exec(sentence)) !== null) {
      const start = depletion.index;
      const attr = attributeMatch(sentence, start, start + depletion[0].length, opts.pickedAliases, opts.oppAliases);
      if (attr === 'opp') return true;
      if (attr === 'none' && sentenceHasOpp && !sentenceHasPicked) return true;
    }
  }
  return false;
}

function filterTargetedSeatContext(
  seatContextTexts: string[],
  opts: { pickedAliases: string[]; oppAliases: string[]; rowId?: string; eventId?: string },
): string[] {
  if (!seatContextTexts.length) return [];
  const out: string[] = [];
  for (const raw of seatContextTexts) {
    for (const sentence of splitSentences(raw)) {
      const targeted =
        (opts.rowId && new RegExp(`\\b${escapeRegex(opts.rowId)}\\b`, 'i').test(sentence)) ||
        (opts.eventId && sentence.toLowerCase().includes(opts.eventId.toLowerCase())) ||
        mentionsAny(sentence, opts.pickedAliases) ||
        mentionsAny(sentence, opts.oppAliases);
      if (targeted) out.push(sentence);
    }
  }
  return out;
}

export function filterRelevantSteamForSide(
  steamEntries: ParsedSteamEntry[],
  params: { eventId?: string; isTotal: boolean; fullPickText: string },
): ParsedSteamEntry[] {
  return steamEntries.filter(se => {
    if (params.eventId && se.eventId && se.eventId !== params.eventId) return false;
    if (se.genericNeutral) return true;
    if (params.isTotal) return se.marketKind === 'total';
    if (se.marketKind === 'total') return false;
    if (/\bML\b/i.test(params.fullPickText) && steamEntries.some(x => x.eventId === se.eventId && x.marketKind === 'moneyline')) {
      return se.marketKind === 'moneyline';
    }
    if (/[+-]\d+(?:\.\d+)?/.test(params.fullPickText) && !/\bML\b/i.test(params.fullPickText) && steamEntries.some(x => x.eventId === se.eventId && x.marketKind === 'spread')) {
      return se.marketKind === 'spread';
    }
    return true;
  });
}

export interface SideSignalFinding {
  flag: string;
  message: string;
  vetoedLeg?: VetoedLegTarget;
}

export interface SideSignalConflict {
  flags: string[];
  messages: string[];
  vetoedLegs: VetoedLegTarget[];
  findings: SideSignalFinding[];
}

export function evaluateSideSignalConflict(input: {
  pick: any;
  rowId?: string;
  eventId?: string;
  header?: GameHeader;
  fullPickText: string;
  pickedRole?: 'home' | 'away' | 'over' | 'under';
  pickedDesc?: TeamDescriptor;
  pickedTeamLabel?: string;
  isTotal: boolean;
  steamEntries: ParsedSteamEntry[];
  injuryBalance?: ParsedInjuryBalanceEntry;
  reasonTexts: string[];
  seatContextTexts?: string[];
  headers: GameHeader[];
  rowMap: Map<string, RowOptionEntry>;
  candidates: TeamDescriptor[];
}): SideSignalConflict {
  const {
    pick,
    rowId,
    eventId,
    header,
    fullPickText,
    pickedRole,
    pickedDesc,
    pickedTeamLabel,
    isTotal,
    steamEntries,
    injuryBalance,
    reasonTexts,
    seatContextTexts = [],
    headers,
    rowMap,
    candidates,
  } = input;

  const relevantSteam = filterRelevantSteamForSide(steamEntries, {
    eventId,
    isTotal,
    fullPickText,
  });

  const isPickingAgainstSteam = (se: ParsedSteamEntry): boolean => {
    if (se.isNeutral || se.genericNeutral) return false;
    return isTotal
      ? (pickedRole === 'over' || pickedRole === 'under') && Boolean(se.againstRole) && pickedRole === se.againstRole
      : Boolean(
          (pickedRole && se.againstRole && pickedRole === se.againstRole) ||
          (pickedDesc && se.againstDesc && pickedDesc.key === se.againstDesc.key)
        );
  };
  const againstSteam = relevantSteam.find(isPickingAgainstSteam);

  const healthierRole: 'home' | 'away' | undefined =
    injuryBalance?.healthBalance === 'home_advantage' ||
    injuryBalance?.healthBalance === 'conditional_home_advantage'
      ? 'home'
      : injuryBalance?.healthBalance === 'away_advantage' ||
          injuryBalance?.healthBalance === 'conditional_away_advantage'
        ? 'away'
        : undefined;
  const againstInjury = Boolean(
    healthierRole &&
      pickedRole &&
      (pickedRole === 'home' || pickedRole === 'away') &&
      pickedRole !== healthierRole
  );

  if (!againstSteam && !againstInjury) return { flags: [], messages: [], vetoedLegs: [], findings: [] };

  const oppRole: 'home' | 'away' | undefined =
    pickedRole === 'home' ? 'away' : pickedRole === 'away' ? 'home' : undefined;
  const oppName = oppRole ? header?.[oppRole] : undefined;
  const oppDesc = oppName ? findTeamMentionsInText(oppName, candidates)[0]?.team : undefined;
  const pickedAliases = buildAliases(pickedDesc, pickedTeamLabel || header?.[pickedRole as 'home' | 'away'], [rowId]);
  const oppAliases = buildAliases(oppDesc, oppName, []);

  const localReasons = normalizeWhitespace(reasonTexts.filter(Boolean).join('. '));
  const targetedSeat = filterTargetedSeatContext(seatContextTexts, {
    pickedAliases,
    oppAliases,
    rowId,
    eventId,
  });
  const reasoningText = normalizeWhitespace([localReasons, ...targetedSeat].filter(Boolean).join('. '));

  const supportOpts = { pickedAliases, oppAliases, pickedRole };
  const hasConcreteSupport = hasConcretePickSupport(reasoningText, supportOpts);
  const display = pickedTeamLabel || rowId || fullPickText || 'pick';
  const flags: string[] = [];
  const messages: string[] = [];
  const vetoedLegs: VetoedLegTarget[] = [];
  const findings: SideSignalFinding[] = [];

  if (againstSteam) {
    const hasMarketCounterReason = MARKET_SIGNAL_ACK_RX.test(reasoningText) && hasConcreteSupport;
    if (!hasMarketCounterReason) {
      const toward = againstSteam.towardTeam || againstSteam.towardRole || 'the other side';
      const msg = `contra_market_signal: Pick "${display}"${rowId ? ` (${rowId})` : ''} is on the side the line/steam moved against (toward ${toward}) without a stated concrete counter-reason.`;
      const target = buildVetoTargetFromPick(pick, headers, rowMap, candidates, msg) || undefined;
      flags.push('contra_market_signal');
      messages.push(msg);
      findings.push({ flag: 'contra_market_signal', message: msg, ...(target ? { vetoedLeg: target } : {}) });
      if (target) vetoedLegs.push(target);
    }
  }

  if (againstInjury) {
    const hasInjuryCounterReason = INJURY_SIGNAL_ACK_RX.test(reasoningText) && hasConcreteSupport;
    if (!hasInjuryCounterReason) {
      const healthierName = healthierRole === 'home' ? (header?.home || injuryBalance?.homeTeam || 'home team') : (header?.away || injuryBalance?.awayTeam || 'away team');
      const msg = `contra_injury_signal: Pick "${display}"${rowId ? ` (${rowId})` : ''} is on the less-healthy side (${injuryBalance?.healthBalance}; ${healthierName} healthier) without a stated concrete counter-reason.`;
      const target = buildVetoTargetFromPick(pick, headers, rowMap, candidates, msg) || undefined;
      flags.push('contra_injury_signal');
      messages.push(msg);
      findings.push({ flag: 'contra_injury_signal', message: msg, ...(target ? { vetoedLeg: target } : {}) });
      if (target) vetoedLegs.push(target);
    }
  }

  return { flags, messages, vetoedLegs, findings };
}

export interface SideSignalReportOptions {
  headers?: GameHeader[];
  rowMap?: Map<string, RowOptionEntry>;
}

/**
 * Audits a classic manager/proposal report against full-board signal evidence.
 * Uses the same counter-reason standard as the early/lifecycle critic premise audit.
 */
export function auditReportSideSignalContradictions(
  report: any,
  evidenceText: string,
  slateText: string = '',
  options?: SideSignalReportOptions,
): GroundingAuditResult {
  if (!report || typeof report !== 'object' || !Array.isArray(report.picks) || report.picks.length === 0) {
    return { pass: true, violations: [], flags: [] };
  }
  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(slateText || evidenceText);
  const rowMap = options?.rowMap ?? extractRowOptions([slateText, evidenceText], headers);
  const successfulEvidence = extractSuccessfulEvidenceText(evidenceText);
  const signalEvidence = [successfulEvidence, slateText].filter(Boolean).join('\n');
  if (!signalEvidence || headers.length === 0) return { pass: true, violations: [], flags: [] };

  const allInjuries = extractAuthoritativeInjuries(signalEvidence, slateText);
  const outInjuries = allInjuries.filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status));
  const candidates = buildTeamDescriptors(headers, outInjuries, true);
  const steamEntries = parseSteamEntriesFromEvidence(signalEvidence, headers, candidates);
  const injuryBalances = parseInjuryBalanceFromEvidence(signalEvidence, headers, allInjuries, candidates);
  if (steamEntries.length === 0 && injuryBalances.size === 0) {
    return { pass: true, violations: [], flags: [] };
  }

  const violations: string[] = [];
  const flags: string[] = [];
  const vetoedLegs: VetoedLegTarget[] = [];
  const addFinding = (flag: string, msg: string, target?: VetoedLegTarget | null) => {
    if (!flags.includes(flag)) flags.push(flag);
    if (!violations.includes(msg)) violations.push(msg);
    if (target) vetoedLegs.push(target);
  };
  const topSeatContext = [report.summary, report.analysis, report.verdict, report.key_risk]
    .filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0);

  for (const pk of report.picks) {
    if (!pk) continue;
    const pickObj = typeof pk === 'object' ? pk : { row: String(pk) };
    const rowId = normalizeRowId(pickObj.row ?? pickObj.rowId ?? pickObj.id);
    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    const sideText = [pickObj.row, pickObj.id, pickObj.side, pickObj.pick, pickObj.selection, pickObj.team, pickObj.matchup]
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .join(' ');
    const fullPickText = [sideText, rowEntry?.text].filter(Boolean).join(' ');
    let eventId =
      (typeof pickObj === 'object' ? getEventIdForPick(pickObj, headers) : undefined) ||
      rowEntry?.eventId;
    if (!eventId) {
      const mention = findTeamMentionsInText(fullPickText, candidates)[0]?.team;
      if (mention && mention.eventIds.length === 1) eventId = mention.eventIds[0];
    }
    if (!eventId && headers.length === 1) eventId = headers[0]?.eventId;
    const header = eventId ? headers.find(h => h.eventId === eventId) : undefined;
    const eventCands = eventId
      ? candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(eventId))
      : candidates;
    const pool = eventCands.length > 0 ? eventCands : candidates;
    const { pickedRole, pickedDesc, pickedTeamLabel, isTotal } = inferPickedRoleAndTeam(
      fullPickText,
      header,
      eventCands,
      candidates,
    );
    const reasonTexts = [
      pickObj.reason,
      pickObj.rationale,
      pickObj.edge,
      pickObj.note,
      pickObj.description,
      pickObj.claim,
      pickObj.summary,
      ...(Array.isArray(pickObj.reasons) ? pickObj.reasons : []),
    ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
    const injuryBalance = eventId ? injuryBalances.get(eventId) : undefined;

    const conflict = evaluateSideSignalConflict({
      pick: pickObj,
      rowId,
      eventId,
      header,
      fullPickText,
      pickedRole,
      pickedDesc,
      pickedTeamLabel,
      isTotal,
      steamEntries,
      injuryBalance,
      reasonTexts,
      seatContextTexts: topSeatContext,
      headers,
      rowMap,
      candidates: pool,
    });
    for (const finding of conflict.findings) {
      addFinding(finding.flag, finding.message, finding.vetoedLeg);
    }
  }

  const mergedLegs = mergeVetoedLegTargets(vetoedLegs);
  if (violations.length === 0) return { pass: true, violations: [], flags: [] };
  return {
    pass: false,
    violations,
    flags,
    feedback: `Veto (SIGNAL): ${violations.join(' ')}`,
    ...(mergedLegs.length > 0 ? { vetoedLegs: mergedLegs } : {}),
  };
}

export interface CriticScorecardSideSignalFilterResult<T = any> {
  scorecard: T;
  applied: boolean;
  removedRows: string[];
  flags: string[];
  violations: string[];
  vetoedLegs: VetoedLegTarget[];
}

/**
 * Removes critic-approved rows that contradict the same-game signal without a
 * concrete counter-reason in the critic's own note/key_risk. If no approved rows
 * remain, the scorecard becomes a no-play veto instead of a bare exception approval.
 */
export function filterCriticScorecardBySideSignals<T extends Record<string, any>>(
  scorecard: T,
  boardText: string,
  options?: SideSignalReportOptions,
): CriticScorecardSideSignalFilterResult<T> {
  if (!scorecard || typeof scorecard !== 'object' || scorecard.unstructured || !Array.isArray(scorecard.picks)) {
    return { scorecard, applied: false, removedRows: [], flags: [], violations: [], vetoedLegs: [] };
  }
  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(boardText || '');
  const rowMap = options?.rowMap ?? extractRowOptions([boardText], headers);
  const rowRisksByRow = new Map<string, string[]>();
  for (const risk of Array.isArray(scorecard.row_risks) ? scorecard.row_risks : []) {
    const rid = normalizeRowId(risk?.row);
    if (!rid) continue;
    const text = typeof risk?.key_risk === 'string' ? risk.key_risk.trim() : '';
    if (!text) continue;
    const arr = rowRisksByRow.get(rid) || [];
    arr.push(text);
    rowRisksByRow.set(rid, arr);
  }
  const pseudoPicks = scorecard.picks.map((pk: any) => {
    if (typeof pk === 'string') {
      const rid = normalizeRowId(pk);
      return { row: rid || pk, side: rid ? rowMap.get(rid)?.text : undefined };
    }
    const rid = normalizeRowId(pk?.row ?? pk?.rowId ?? pk?.id);
    const entry = rid ? rowMap.get(rid) : undefined;
    return {
      ...pk,
      row: rid || pk?.row,
      side: pk?.side || pk?.pick || pk?.selection || pk?.team || entry?.text,
      eventId: pk?.eventId || pk?.event_id || entry?.eventId,
      reasons: [
        pk?.note,
        pk?.reason,
        ...(rowRisksByRow.get(rid || '') || []),
        ...(Array.isArray(pk?.reasons) ? pk.reasons : []),
      ].filter((v: unknown): v is string => typeof v === 'string' && v.trim().length > 0),
    };
  });
  const audit = auditReportSideSignalContradictions(
    {
      picks: pseudoPicks,
      summary: scorecard.key_risk,
      analysis: scorecard.summary || scorecard.notes,
    },
    boardText,
    boardText,
    { headers, rowMap },
  );
  if (audit.pass) {
    return { scorecard, applied: false, removedRows: [], flags: [], violations: [], vetoedLegs: [] };
  }

  const removedRows = Array.from(
    new Set(
      (audit.vetoedLegs || [])
        .map(v => normalizeRowId(v.rowId))
        .filter((r): r is string => Boolean(r)),
    ),
  );
  const isRejectedPick = (pk: any): boolean => {
    const rid = typeof pk === 'string' ? normalizeRowId(pk) : normalizeRowId(pk?.row ?? pk?.rowId ?? pk?.id);
    return Boolean(rid && removedRows.includes(rid));
  };
  const nextPicks = scorecard.picks.filter((pk: any) => !isRejectedPick(pk));
  const nextScorecard: any = { ...scorecard, picks: nextPicks };
  if (nextPicks.length === 0) {
    nextScorecard.status = 'no_play';
    nextScorecard.key_risk = 'Signal guard veto: no approved pick matches the same-game line/injury signal with a concrete counter-reason.'.slice(0, 120);
  }
  if (scorecard.parlay && Array.isArray(scorecard.parlay.rows)) {
    const rows = scorecard.parlay.rows
      .map((row: any) => normalizeRowId(row) || String(row || '').toUpperCase())
      .filter((row: string) => !removedRows.includes(row));
    if (rows.length === 0) delete nextScorecard.parlay;
    else nextScorecard.parlay = { ...scorecard.parlay, rows };
  }
  return {
    scorecard: nextScorecard as T,
    applied: true,
    removedRows,
    flags: audit.flags,
    violations: audit.violations,
    vetoedLegs: audit.vetoedLegs || [],
  };
}
