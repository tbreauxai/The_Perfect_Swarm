import type { SlateGame } from './types.ts';
import type { GameHeader, GameHeaderOption } from '../context/gameHeaders.ts';
import { extractRowOptions, type RowOptionEntry } from '../tools/marketRowBinding.ts';
import {
  dedupeVetoMessages,
  escapeRegex,
  extractQuotedVetoedClaims,
  extractVetoedLegTargets,
  findRepeatedVetoedClaimInClause,
  mergeVetoedClaims,
  mergeVetoedLegTargets,
  textMatchesAliases,
  type VetoedLegTarget
} from '../tools/claimGrounding.ts';
import { detectUncitedBlanketCriticVeto } from '../tools/criticAudit.ts';

/** Default-off flag for binding morning judge output to cited stage-2 critic vetoes. */
export const MORNING_CRITIC_VETO_BINDING_ENV = 'MORNING_CRITIC_VETO_BINDING';

export function isMorningCriticVetoBindingEnabled(
  env?: Record<string, string | undefined>
): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.[MORNING_CRITIC_VETO_BINDING_ENV] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export interface MorningCriticVetoOutcome {
  status: 'clear' | 'partial' | 'binding' | 'resolved' | 'rejected';
  veto_text?: string;
  stripped_claims?: string[];
  reason?: string;
  attempts?: number;
}

export interface MorningCriticVetoBindingInput {
  judgment: Record<string, any>;
  game: SlateGame;
  v2?: boolean;
  criticVetoes?: string[];
  vetoedLegs?: VetoedLegTarget[];
  vetoedClaims?: string[];
  criticFlags?: string[];
  criticApproved?: boolean;
  criticAuditFailed?: boolean;
  headers?: GameHeader[];
  rowMap?: Map<string, RowOptionEntry>;
}

export type MorningCriticVetoBindingResult =
  | { status: 'none' }
  | { status: 'ignored_uncited'; reason?: string }
  | { status: 'clear'; vetoText: string; outcome: MorningCriticVetoOutcome }
  | {
      status: 'partial';
      judgment: Record<string, any>;
      vetoText: string;
      strippedClaims: string[];
      outcome: MorningCriticVetoOutcome;
    }
  | {
      status: 'binding';
      vetoText: string;
      reason: string;
      outcome: MorningCriticVetoOutcome;
    };

const WHOLE_JUDGMENT_REGEX =
  /\b(?:whole|entire|full)\s+judgment\b|\b(?:all|every)\s+(?:legs?|picks?|sides?|judgments?)\b|\bboth\s+sides\b|\bveto(?:es|ed)?\s+(?:the\s+)?(?:judgment|card|slate)\b|\breject(?:s|ed)?\s+(?:the\s+)?(?:judgment|card|slate)\b/i;

const NEUTRAL_REASON = 'Projection retained; vetoed claim removed.';

function normalizeTeamName(name: string): string {
  return String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function teamsEqual(a: string, b: string): boolean {
  const normA = normalizeTeamName(a);
  const normB = normalizeTeamName(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  return normA.length > 2 && (normA.includes(normB) || normB.includes(normA));
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function signedLine(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

function teamAliasesFor(teamName: string): string[] {
  const clean = String(teamName || '').trim();
  if (!clean) return [];
  const aliases = [clean];
  const parts = clean.split(/\s+/).filter(Boolean);
  const tail = parts[parts.length - 1];
  if (tail && tail.length >= 3 && !aliases.some((a) => a.toLowerCase() === tail.toLowerCase())) {
    aliases.push(tail);
  }
  return aliases;
}

function buildMorningHeaders(game: SlateGame): GameHeader[] {
  const options: GameHeaderOption[] = [];
  const o = game.oddsSnapshot;
  if (o?.spread != null && Number.isFinite(Number(o.spread))) {
    const spread = Number(o.spread);
    options.push({
      id: '',
      text: `${game.homeTeam} ${signedLine(spread)} / ${game.awayTeam} ${signedLine(-spread)}`
    });
  }
  if (o?.overUnder != null && Number.isFinite(Number(o.overUnder))) {
    options.push({ id: '', text: `O/U ${o.overUnder}` });
  }
  return [
    {
      eventId: game.eventId,
      sport: game.sport,
      away: game.awayTeam,
      home: game.homeTeam,
      commence: game.commenceTime,
      options
    }
  ];
}

function targetMatchesTeam(
  target: VetoedLegTarget,
  teamName: string,
  aliases: string[],
  rowText: string
): boolean {
  if (target.teamLabel && teamsEqual(target.teamLabel, teamName)) return true;
  if (Array.isArray(target.teamAliases) && target.teamAliases.some((a) => teamsEqual(a, teamName))) {
    return true;
  }
  const text = [target.reason, target.teamLabel, rowText].filter(Boolean).join(' ');
  return textMatchesAliases(text, aliases);
}

interface ClassifiedVetoedLeg {
  side?: 'home' | 'away';
  total?: 'over' | 'under';
  line?: number;
  whole: boolean;
  text: string;
}

function classifyVetoedLeg(
  target: VetoedLegTarget,
  game: SlateGame,
  rowMap: Map<string, RowOptionEntry>
): ClassifiedVetoedLeg {
  const rowText = target.rowId ? rowMap.get(target.rowId.toUpperCase())?.text || '' : '';
  const text = [target.rowId, rowText, target.teamLabel, target.reason].filter(Boolean).join(' ');
  const whole = WHOLE_JUDGMENT_REGEX.test(text);

  const homeAliases = teamAliasesFor(game.homeTeam);
  const awayAliases = teamAliasesFor(game.awayTeam);
  const homeMatch = targetMatchesTeam(target, game.homeTeam, homeAliases, rowText);
  const awayMatch = targetMatchesTeam(target, game.awayTeam, awayAliases, rowText);

  let side: 'home' | 'away' | undefined;
  if (homeMatch && !awayMatch) side = 'home';
  else if (awayMatch && !homeMatch) side = 'away';
  else if (!homeMatch && !awayMatch) {
    const mentionsHome = /\bhome\b/i.test(text);
    const mentionsAway = /\baway\b/i.test(text);
    if (mentionsHome && !mentionsAway) side = 'home';
    else if (mentionsAway && !mentionsHome) side = 'away';
    else {
      const spreadMatch = text.match(/\b(?:spread|line)\b[^+-]{0,20}([+-]?\d+(?:\.\d+)?)/i);
      if (spreadMatch) {
        const n = Number(spreadMatch[1]);
        if (Number.isFinite(n) && n !== 0) side = n < 0 ? 'home' : 'away';
      }
    }
  }

  let total: 'over' | 'under' | undefined;
  let line: number | undefined;
  const totalMatch =
    text.match(/\b(over|under)\s*(\d+(?:\.\d+)?)\b/i) ||
    text.match(/\b(?:total|o\/u)\s*(over|under)?\s*(\d+(?:\.\d+)?)\b/i);
  if (totalMatch) {
    const lean = String(totalMatch[1] || '').toLowerCase();
    if (lean === 'over' || lean === 'under') total = lean;
    const n = Number(totalMatch[2]);
    if (Number.isFinite(n)) line = n;
  }
  if (!total) {
    const mentionsOver = /\bover\b/i.test(text);
    const mentionsUnder = /\bunder\b/i.test(text);
    if (mentionsOver && !mentionsUnder) total = 'over';
    else if (mentionsUnder && !mentionsOver) total = 'under';
  }

  return { side, total, line, whole, text };
}

function judgeSides(
  judgment: Record<string, any>,
  game: SlateGame,
  v2: boolean
): Set<'home' | 'away'> {
  const sides = new Set<'home' | 'away'>();
  const addSide = (value: unknown) => {
    const s = String(value || '').trim().toLowerCase();
    if (s === 'home' || s === 'away') sides.add(s);
  };

  addSide(judgment.side);

  const likelyWinner = judgment.likelyWinner ?? judgment.likely_winner ?? judgment.winner;
  if (typeof likelyWinner === 'string' && likelyWinner.trim()) {
    if (teamsEqual(likelyWinner, game.homeTeam)) sides.add('home');
    else if (teamsEqual(likelyWinner, game.awayTeam)) sides.add('away');
  }

  const projMargin = finiteNumber(judgment.projMargin ?? judgment.proj_margin);
  if (projMargin !== null) {
    if (projMargin > 0) sides.add('home');
    else if (projMargin < 0) sides.add('away');
  }

  const fairSpread = finiteNumber(judgment.fairSpread ?? judgment.fair_spread);
  if (fairSpread !== null) {
    if (fairSpread < 0) sides.add('home');
    else if (fairSpread > 0) sides.add('away');
  }

  const winProbHome = finiteNumber(judgment.winProbHome ?? judgment.win_prob_home);
  if (winProbHome !== null) {
    if (winProbHome > 0.5) sides.add('home');
    else if (winProbHome < 0.5) sides.add('away');
  }

  if (!v2 && sides.size === 0 && typeof judgment.side === 'string') {
    addSide(judgment.side);
  }
  return sides;
}

function judgeTotalInfo(judgment: Record<string, any>): {
  lean: string;
  totalNum: number | null;
} {
  const lean = String(judgment.totalLean ?? judgment.total_lean ?? '').trim().toLowerCase();
  const totalNum = finiteNumber(
    judgment.fairTotal ?? judgment.fair_total ?? judgment.projTotal ?? judgment.proj_total
  );
  return { lean, totalNum };
}

function judgeFavorsTotal(
  targetTotal: 'over' | 'under',
  line: number | undefined,
  info: { lean: string; totalNum: number | null }
): boolean {
  if (targetTotal === 'over' && info.lean === 'over') return true;
  if (targetTotal === 'under' && info.lean === 'under') return true;
  if (line !== undefined && info.totalNum !== null) {
    if (targetTotal === 'over' && info.totalNum > line) return true;
    if (targetTotal === 'under' && info.totalNum < line) return true;
  }
  return false;
}

function stripClaimFromText(text: string, claim: string): string {
  if (!text || !claim) return text;
  const rx = new RegExp(escapeRegex(claim), 'i');
  if (!rx.test(text)) return '';
  return text
    .replace(rx, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/^[\s,.;:]+|[\s,.;:]+$/g, '')
    .trim();
}

function stripVetoedClaimsFromJudgment(
  judgment: Record<string, any>,
  vetoedClaims: string[]
): string[] {
  const stripped: string[] = [];
  const stripOne = (text: string): string => {
    let current = text;
    for (let i = 0; i < vetoedClaims.length + 1; i++) {
      const matched = findRepeatedVetoedClaimInClause(current, vetoedClaims);
      if (!matched) break;
      if (!stripped.includes(matched)) stripped.push(matched);
      const next = stripClaimFromText(current, matched);
      if (!next || next === current) {
        current = '';
        break;
      }
      current = next;
    }
    return current;
  };

  if (Array.isArray(judgment.reasons)) {
    const kept: string[] = [];
    for (const raw of judgment.reasons) {
      if (typeof raw !== 'string') {
        kept.push(raw);
        continue;
      }
      const cleaned = stripOne(raw);
      if (cleaned.trim()) kept.push(cleaned);
    }
    if (kept.length === 0 && judgment.reasons.length > 0) {
      kept.push(NEUTRAL_REASON);
    }
    judgment.reasons = kept;
  }

  if (Array.isArray(judgment.arguments)) {
    const kept: any[] = [];
    for (const arg of judgment.arguments) {
      if (!arg || typeof arg !== 'object') {
        kept.push(arg);
        continue;
      }
      const next = { ...arg };
      if (typeof next.claim === 'string') {
        const cleaned = stripOne(next.claim);
        if (!cleaned.trim()) continue;
        next.claim = cleaned;
      }
      if (typeof next.supportingData === 'string') {
        const cleaned = stripOne(next.supportingData);
        if (cleaned.trim()) next.supportingData = cleaned;
        else delete next.supportingData;
      }
      kept.push(next);
    }
    judgment.arguments = kept;
  }

  for (const field of ['summary', 'analysis', 'reason', 'rationale', 'conclusion'] as const) {
    if (typeof judgment[field] === 'string' && judgment[field].trim()) {
      judgment[field] = stripOne(judgment[field]);
    }
  }

  if (Array.isArray(judgment.insights)) {
    judgment.insights = judgment.insights
      .map((item: any) => (typeof item === 'string' ? stripOne(item) : item))
      .filter((item: any) => typeof item !== 'string' || item.trim().length > 0);
  }

  return stripped;
}

function isClaimOnlyVetoText(text: string): boolean {
  if (!/\bclaim\b/i.test(text)) return false;
  if (/\bR\d+\b/i.test(text)) return false;
  if (/\b(?:leg|pick|side|spread|moneyline|total|over|under)\b/i.test(text)) return false;
  return true;
}

/**
 * Deterministic morning-only check: map the judge's projection fields and reasons against
 * stage-2 critic vetoed legs/claims. No model calls and no network calls.
 */
export function applyMorningCriticVetoBinding(
  input: MorningCriticVetoBindingInput
): MorningCriticVetoBindingResult {
  const { judgment, game, v2 = false } = input;
  if (!judgment || typeof judgment !== 'object') return { status: 'none' };

  const rawVetoTexts = dedupeVetoMessages([
    ...(Array.isArray(input.criticVetoes) ? input.criticVetoes : []),
    ...(Array.isArray(input.vetoedLegs) ? input.vetoedLegs.map((v) => v?.reason || '') : []),
    ...(Array.isArray(input.vetoedClaims) ? input.vetoedClaims : [])
  ]);

  const headers = input.headers && input.headers.length > 0 ? input.headers : buildMorningHeaders(game);
  const rowMap = input.rowMap ?? extractRowOptions([], headers);
  const mergedClaims = mergeVetoedClaims(
    input.vetoedClaims,
    extractQuotedVetoedClaims(rawVetoTexts)
  );
  const legVetoTexts = rawVetoTexts.filter((t) => {
    if (isClaimOnlyVetoText(t)) return false;
    const lower = t.toLowerCase();
    const mentionsVetoedClaim = mergedClaims.some((c) => lower.includes(c.toLowerCase()));
    if (
      mentionsVetoedClaim &&
      !/\bR\d+\b/i.test(t) &&
      !/\b(?:leg|pick|side|spread|moneyline|total|over|under)\b/i.test(t)
    ) {
      return false;
    }
    return true;
  });
  const mergedLegs = mergeVetoedLegTargets(
    input.vetoedLegs,
    extractVetoedLegTargets(legVetoTexts, headers, rowMap)
  );

  const inferredVeto =
    input.criticApproved === false ||
    (input.criticApproved === undefined && rawVetoTexts.length > 0);
  const hasVetoSignal = inferredVeto || mergedLegs.length > 0 || mergedClaims.length > 0;
  if (!hasVetoSignal) return { status: 'none' };

  const report: Record<string, any> = {
    ...(inferredVeto ? { pass: false, criticApproved: false } : {}),
    ...(input.criticApproved === true ? { pass: true, criticApproved: true } : {}),
    verdict: rawVetoTexts.join(' | '),
    feedback: rawVetoTexts.join(' | '),
    flags: Array.isArray(input.criticFlags) ? input.criticFlags : [],
    vetoedLegs: mergedLegs,
    vetoedClaims: mergedClaims
  };
  const blanketCheck = detectUncitedBlanketCriticVeto({
    report,
    vetoedLegs: mergedLegs,
    vetoedClaims: mergedClaims,
    hasDeterministicFailures:
      input.criticAuditFailed === true || mergedLegs.length > 0 || mergedClaims.length > 0,
    criticSkippedAudit: input.criticAuditFailed === true
  });
  if (blanketCheck.isUncitedBlanketVeto) {
    return { status: 'ignored_uncited', reason: blanketCheck.reason };
  }

  if (!inferredVeto && mergedLegs.length === 0 && mergedClaims.length === 0) {
    return { status: 'none' };
  }

  const sides = judgeSides(judgment, game, v2);
  const totalInfo = judgeTotalInfo(judgment);
  let bindingReason = '';
  let bindingVetoText = '';

  const addBinding = (text: string, reason: string) => {
    if (bindingReason) return;
    bindingReason = reason;
    bindingVetoText = text;
  };

  for (const target of mergedLegs) {
    const cls = classifyVetoedLeg(target, game, rowMap);
    const targetText = target.reason || cls.text || target.teamLabel || target.rowId || 'vetoed leg';
    if (cls.whole) {
      addBinding(targetText, `cited veto on whole judgment: ${targetText}`);
      continue;
    }
    if (cls.side && sides.has(cls.side)) {
      addBinding(targetText, `cited veto on ${cls.side} side: ${targetText}`);
      continue;
    }
    if (cls.total && judgeFavorsTotal(cls.total, cls.line, totalInfo)) {
      addBinding(targetText, `cited veto on ${cls.total} total: ${targetText}`);
      continue;
    }
    if (!cls.side && !cls.total && !cls.whole && inferredVeto && mergedClaims.length === 0) {
      addBinding(targetText, `cited veto on judgment: ${targetText}`);
    }
  }

  if (
    !bindingReason &&
    inferredVeto &&
    mergedLegs.length === 0 &&
    mergedClaims.length === 0 &&
    rawVetoTexts.length > 0
  ) {
    const text = rawVetoTexts.join(' | ');
    addBinding(text, `cited veto on whole judgment: ${text}`);
  }

  if (bindingReason) {
    const vetoText = bindingVetoText || rawVetoTexts.join(' | ') || 'cited critic veto';
    return {
      status: 'binding',
      vetoText,
      reason: bindingReason,
      outcome: { status: 'binding', veto_text: vetoText, reason: bindingReason }
    };
  }

  const strippedClaims =
    mergedClaims.length > 0 ? stripVetoedClaimsFromJudgment(judgment, mergedClaims) : [];
  if (strippedClaims.length > 0) {
    const vetoText = rawVetoTexts.join(' | ') || strippedClaims.join('; ');
    return {
      status: 'partial',
      judgment,
      vetoText,
      strippedClaims,
      outcome: { status: 'partial', veto_text: vetoText, stripped_claims: strippedClaims }
    };
  }

  const vetoText =
    rawVetoTexts.join(' | ') ||
    mergedLegs.map((l) => l.reason).filter(Boolean).join(' | ') ||
    mergedClaims.join('; ');
  return {
    status: 'clear',
    vetoText,
    outcome: { status: 'clear', veto_text: vetoText }
  };
}
