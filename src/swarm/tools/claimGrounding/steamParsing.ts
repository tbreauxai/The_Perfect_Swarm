/**
 * Steam and injury-balance evidence parsing helpers.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import type { GameHeader } from '../../context/gameHeaders.ts';

import type { TeamDescriptor } from './groundingRules.ts';
import { rxGroup } from './groundingRules.ts';
import { findTeamMentionsInText } from './teamDescriptors.ts';

export interface ParsedSteamEntry {
  eventId?: string;
  marketKind: 'moneyline' | 'spread' | 'total';
  isNeutral?: boolean;
  genericNeutral?: boolean;
  towardRole?: 'home' | 'away' | 'over' | 'under';
  towardTeam?: string;
  towardDesc?: TeamDescriptor;
  againstRole?: 'home' | 'away' | 'over' | 'under';
  againstTeam?: string;
  againstDesc?: TeamDescriptor;
  impliedShiftPp?: number;
  spreadShiftPts?: number;
  totalShiftPts?: number;
}

export interface ParsedInjuryBalanceEntry {
  eventId: string;
  homeTeam?: string;
  homeOut: number;
  homeQ: number;
  awayTeam?: string;
  awayOut: number;
  awayQ: number;
  healthBalance:
    | 'symmetric'
    | 'home_advantage'
    | 'away_advantage'
    | 'conditional_home_advantage'
    | 'conditional_away_advantage'
    | 'uncertain_questionable'
    | 'single_team_only';
}

export const STEAM_TOPIC_REGEX =
  /\b(?:steam|line\s+move(?:ment)?|market\s+(?:steam|move(?:ment)?|money|action)|sharp\s+(?:money|steam|action)|RLM)\b/i;

export const CONTRA_STEAM_CONTRARIAN_REGEX =
  /\b(?:despite|fading|fade|contrarian|counter-?steam|negative\s+steam|opposing\s+steam|(?:moves?|moving|moved|steamed|going|betting|is)\s+against|against\s+(?:the\s+)?(?:market\s+)?(?:steam|line\s+move(?:ment)?|sharp\s+(?:money|action|steam))|(?:no|without|not\s+(?:backed|supported)\s+by|disqualif\w*\s+(?:for\s+)?)\s+(?:favorable\s+)?(?:market\s+)?steam)\b/i;

export const FAVORABLE_STEAM_CLAIM_REGEX =
  /\b(?:favorable\s+(?:market\s+)?steam|(?:market\s+|sharp\s+)?steam\s+(?:is\s+|has\s+been\s+)?(?:moves?|moving|moved|backs?|backing|supports?|supporting|favors?|favoring|indicates?|indicating|indicated|confirms?|confirming|points?\s+to|pointing\s+to|on|for|behind|toward|towards)\b|(?:sharp|market)\s+(?:money|action|movement|line\s+move(?:ment)?)\s+(?:is\s+)?(?:moves?|moving|moved|backs?|backing|supports?|supporting|favors?|favoring|indicates?|indicating|indicated|toward|towards|on)\b|backing\s+(?:heavy\s+)?(?:market\s+)?steam|following\s+(?:the\s+)?steam|aligned\s+with\s+(?:the\s+)?(?:market\s+)?steam|steam\s+(?:confirmation|support|play)|line\s+move(?:ment)?\s+(?:favors?|supports?|backs?|indicates?|moves?\s+toward))\b/i;

export const STEAM_NEGATED_OR_NEUTRAL_REGEX =
  /\b(?:neutral\s+(?:market\s+)?(?:steam|line\s+move(?:ment)?)|steam\s*(?::|is|was|remains|indicates?|shows?|suggests?)?\s*neutral|steam\s+(?:indicates?|shows?|suggests?)\s+no\b|no\s+(?:favorable|directional|sharp|market)?\s*(?:steam|line\s+move(?:ment)?)|without\s+(?:favorable|directional|sharp|market)?\s*(?:steam|line\s+move(?:ment)?)|not\s+(?:backed|supported)\s+by\s+(?:favorable|directional|sharp|market)?\s*steam|lack(?:s|ing)?\s+(?:favorable|directional|sharp)?\s*steam|zero\s+steam|flat\s+steam)\b/i;

export const DIRECTIONAL_OR_SHARP_STEAM_CLAIM_REGEX =
  /\b(?:(?:favorable|directional|positive|sharp|heavy|strong|clear|confirmed)\s+(?:market\s+)?(?:steam|line\s+move(?:ment)?|money|action)|(?:market\s+|sharp\s+|directional\s+)?steam\s+(?:is\s+|has\s+been\s+)?(?:moves?|moving|moved|backs?|backing|supports?|supporting|favors?|favoring|indicates?|indicating|indicated|confirms?|confirming|points?\s+to|pointing\s+to|on|for|behind|toward|towards)\b|(?:sharp|market)\s+(?:money|action|movement|line\s+move(?:ment)?)\s+(?:is\s+|has\s+been\s+)?(?:moves?|moving|moved|backs?|backing|supports?|supporting|favors?|favoring|indicates?|indicating|indicated|toward|towards|on)\b|backed\s+by\s+(?:favorable|directional|sharp|market)?\s*(?:steam|sharp\s+money|line\s+move(?:ment)?)|following\s+(?:the\s+)?(?:sharp\s+|directional\s+)?steam|aligned\s+with\s+(?:the\s+)?(?:market\s+)?steam|steam\s+(?:confirmation|support|play|signal|move(?:ment)?|edge)|line\s+move(?:ment)?\s+(?:favors?|supports?|backs?|indicates?|moves?\s+toward)|steamed\s+(?:down|up|toward|towards|from|on))\b/i;

export const HEALTH_ADVANTAGE_CLAIM_REGEX =
  /\b(?:health\s+(?:advantage|edge)|injury\s+(?:advantage|edge)|(?:health|injury)\s+balance\s+(?:favors?|supports?|backs?)|asymmetric\s+(?:roster\s+)?(?:health|injur(?:y|ies))|clean(?:\s*\/\s*asymmetric)?\s+(?:roster\s+)?health|opponent\s+injury\s+(?:edge|advantage|asymmetry)|pillar\s*3(?:\s*\([^)]*health[^)]*\))?|healthier\s+(?:side|team|roster|squad|than)|less\s+injured|cleaner\s+injury\s+report|relatively\s+healthy|availability\s+(?:advantage|edge)|roster\s+(?:health\s+)?(?:advantage|edge)|fewer\s+injuries)\b/i;

export const UNCERTAIN_Q_HEALTH_CLAIM_REGEX =
  /\b(?:healthy\s+roster|roster\s+health(?:\s+support)?|healthier\s+roster|clean\s+bill\s+of\s+health)\b/i;

export const HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX =
  /\b(?:no|not|without|lacks?|neither|zero|disqualif\w*|cannot\s+claim|(?:does|do|did|is|are|was|were)\s+not\s+(?:hold|have|provide|offer|grant)|(?:doesn't|don't|isn't|aren't|won't|can't)|uncertain_questionable|symmetric|balanced|neutral|comparable|caution|risk|flag|caveat|voids?|negat\w*|ruled\s+out\s+as)\b/i;

export const BLANKET_MULTI_LEG_SUBJECT_REGEX =
  /\b(?:each\s+(?:leg|pick|play|selection|game|side)|all\s+(?:(?:two|three|four|five|\d+)\s+)?(?:legs?|picks?|plays?|selections?|sides?)|every\s+(?:leg|pick|play|selection|side)|both\s+(?:legs?|picks?|plays?|selections?|sides?)|(?:the\s+)?(?:2|3|4)-leg\s+parlay|parlay\s+legs?)\b/i;

export const BLANKET_TWO_PILLAR_CLAIM_REGEX =
  /\b(?:(?:>=?|at\s+least\s+)?(?:2|two)\s*(?:-|\s+)?pillars?|(?:all\s+)?(?:3|three)\s*(?:-|\s+)?pillars?|satisf(?:y|ies|ying)\s+[^.;\n]{0,50}\bpillars?)\b/i;

export const GENERIC_PILLAR_FRAMEWORK_REGEX =
  /\b(?:at\s+least\s+(?:2|two)\s+of\s+(?:the\s+)?(?:3|three)\s+pillars?|form\s*\/\s*diff\s+edge,?\s+(?:and\s+)?steam\s+or\s+model[_\s-]?signal|clean\s*\/\s*asymmetric\s+health|based\s+on\s+form,\s*health,?\s+and\s+steam|3-pillar\s+(?:framework|criteria|filter|rubric|threshold)|three-pillar\s+(?:framework|criteria|filter|rubric|threshold))\b/i;

export const HEALTH_BALANCED_ACK_REGEX =
  /\b(?:no\s+(?:asymmetric\s+)?(?:roster\s+)?(?:health|injury|injuries)\s*(?:advantage|edge|asymmetry)?|zero\s+(?:health|injury|roster)\s+(?:advantage|edge|asymmetry)|without\s+(?:an?\s+)?(?:health|injury|roster)\s+(?:advantage|edge|asymmetry)|not\s+(?:an?\s+)?(?:health|injury|roster)\s+(?:advantage|edge|asymmetry)|neither\s+(?:team|side)\s+(?:is\s+healthier|holds?\s+an?\s+(?:injury|health|roster)\s+(?:advantage|edge)|has\s+an?\s+(?:injury|health|roster)\s+(?:advantage|edge))|(?:health|injury)\s+balances?\s+(?:is|are|remain)\s+(?:symmetric|balanced|even|equal|comparable|neutral)|symmetric(?:\s+(?:for|across|between|health|injury))?|evenly\s+(?:matched|depleted)|equally\s+(?:depleted|banged\s+up|short-?handed)|offsetting\s+injuries|both\s+(?:teams|[A-Za-z .'-]{2,35}\s+and\s+[A-Za-z .'-]{2,35})\s+(?:have|are\s+(?:missing|dealing\s+with|down|without)|miss(?:ing)?))\b/i;

export const DEPLETION_MENTION_REGEX =
  /\b(?:missing|out|injured|depleted|decimated|shorthanded|short-?handed|banged\s+up|availability|without|scratches|players?\s+out|rotation\s+players?|starters?\s+out)\b/i;

export function extractLineEventId(line: string): string | undefined {
  const m =
    line.match(/^EVENT\s+([a-z0-9_-]+)/i) ||
    line.match(/===\s*GAME DOSSIER:\s*([a-z0-9_-]+)/i) ||
    line.match(/\[(?:MARKET\s+MOVEMENT|INJURY[^:\]]*|MATCHUP[^:\]]*):\s*([a-z0-9_-]+)/i) ||
    line.match(/\bevent_id\s*=\s*([a-z0-9_-]+)/i) ||
    line.match(/\b((?:nba|nhl|nfl|mlb|ncaab|ncaaf|wnba|epl|mls)-[a-z0-9_-]+)\b/i);
  return m?.[1];
}

export function splitMultiLegSeatContext(
  seatContext: string,
  candidates: TeamDescriptor[]
): string[] {
  const baseSentences = seatContext
    .split(/(?<=[.!?])\s+|\n+|;\s+|\s*\|\s*/)
    .map(c => c.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const sent of baseSentences) {
    const rowIds = Array.from(new Set((sent.match(/\bR\d+\b/gi) || []).map(r => r.toUpperCase())));
    const teamMentions = findTeamMentionsInText(sent, candidates).sort((a, b) => a.start - b.start);
    const distinctTeamKeys = new Set(teamMentions.map(m => m.team.key));
    if (rowIds.length < 2 && distinctTeamKeys.size < 2) {
      out.push(sent);
      continue;
    }

    const delimRx = /,\s*(?:and|but|while|whereas)\s+|,\s+|\s+\b(?:while|whereas)\b\s+|:\s+|\s+\band\b\s+/gi;
    const splitPoints = new Set<number>();
    let currentTeamKey: string | null = null;
    let lastSliceStart = 0;

    let m: RegExpExecArray | null;
    while ((m = delimRx.exec(sent)) !== null) {
      const delimStart = m.index;
      const delimEnd = m.index + m[0].length;
      const prefix = sent.slice(lastSliceStart, delimStart);
      const prefixMentions = findTeamMentionsInText(prefix, candidates).sort((a, b) => a.start - b.start);
      const [firstPrefixMention] = prefixMentions;
      if (firstPrefixMention) {
        currentTeamKey = firstPrefixMention.team.key;
      }

      const after = sent.slice(delimEnd);
      const clauseHeadLen = Math.min(48, (after.split(/[,;(\n|]/)[0] ?? '').length);
      const headWindow = after.slice(0, clauseHeadLen);
      const startsWithRowId = /^(?:\*{0,2})R\d+\b/i.test(headWindow);
      const headTeam = teamMentions.find(
        (tm) => tm.start >= delimEnd && tm.start < delimEnd + clauseHeadLen
      );
      const introducesNewLeg =
        startsWithRowId ||
        Boolean(headTeam && headTeam.team.key !== currentTeamKey);

      if (introducesNewLeg) {
        splitPoints.add(delimStart);
        lastSliceStart = delimEnd;
        currentTeamKey = headTeam ? headTeam.team.key : null;
      }
    }

    if (splitPoints.size === 0) {
      out.push(sent);
      continue;
    }

    let pos = 0;
    delimRx.lastIndex = 0;
    while ((m = delimRx.exec(sent)) !== null) {
      if (splitPoints.has(m.index)) {
        const part = sent.slice(pos, m.index).trim();
        if (part) out.push(part);
        pos = m.index + m[0].length;
      }
    }
    const tail = sent.slice(pos).trim();
    if (tail) out.push(tail);
  }
  return out;
}

export function cleanSteamTeamLabel(raw: string): string {
  return raw
    .replace(/\s*\([^)]*\)/g, '')
    .replace(/\s+(?:ML|moneyline|spread)\s*$/i, '')
    .trim();
}

export function descriptorMatchesHeaderSide(desc: TeamDescriptor | undefined, headerSide: string, candidates: TeamDescriptor[]): boolean {
  if (!headerSide) return false;
  if (desc) {
    const lowerSide = headerSide.toLowerCase();
    if (desc.allAliases.some(a => lowerSide === a || (a.length >= 4 && lowerSide.includes(a)))) {
      return true;
    }
  }
  const sideDesc = findTeamMentionsInText(headerSide, candidates)[0]?.team;
  return Boolean(desc && sideDesc && desc.key === sideDesc.key);
}

export function inferPickedRoleAndTeam(
  pickText: string,
  header: GameHeader | undefined,
  eventCandidates: TeamDescriptor[],
  allCandidates: TeamDescriptor[]
): {
  pickedRole?: 'home' | 'away' | 'over' | 'under';
  pickedDesc?: TeamDescriptor;
  pickedTeamLabel?: string;
  isTotal: boolean;
} {
  if (/\bover\b/i.test(pickText) && !/\bML\b/i.test(pickText) && !/\bovertime\b/i.test(pickText)) {
    return { pickedRole: 'over', pickedTeamLabel: 'Over', isTotal: true };
  }
  if (/\bunder\b/i.test(pickText) && !/\bML\b/i.test(pickText)) {
    return { pickedRole: 'under', pickedTeamLabel: 'Under', isTotal: true };
  }

  const pool = eventCandidates.length > 0 ? eventCandidates : allCandidates;
  const pickedDesc = findTeamMentionsInText(pickText, pool)[0]?.team;
  let pickedRole: 'home' | 'away' | undefined;
  if (header) {
    if (descriptorMatchesHeaderSide(pickedDesc, header.away, pool) || /^\s*away\b/i.test(pickText)) {
      pickedRole = 'away';
    } else if (descriptorMatchesHeaderSide(pickedDesc, header.home, pool) || /^\s*home\b/i.test(pickText)) {
      pickedRole = 'home';
    }
  } else if (/^\s*away\b/i.test(pickText)) {
    pickedRole = 'away';
  } else if (/^\s*home\b/i.test(pickText)) {
    pickedRole = 'home';
  }

  const pickedTeamLabel =
    pickedDesc?.label ||
    (pickedRole === 'home' ? header?.home : pickedRole === 'away' ? header?.away : undefined);

  return { pickedRole, pickedDesc, pickedTeamLabel, isTotal: false };
}

function americanOddsToImpliedPct(odds: number): number | undefined {
  if (!Number.isFinite(odds) || odds === 0 || Math.abs(odds) < 100) return undefined;
  if (odds < 0) return ((-odds) / (-odds + 100)) * 100;
  return (100 / (odds + 100)) * 100;
}

export function extractImpliedShiftPpFromParen(parenText: string): number | undefined {
  if (!parenText) return undefined;
  const m = parenText.match(/([+-]?\d+(?:\.\d+)?)\s*(?:pp\s*implied|%\s*imp(?:lied)?)\b/i);
  if (m) {
    const val = Math.abs(parseFloat(rxGroup(m, 1)));
    if (Number.isFinite(val)) return val;
  }
  const oddsMove = parenText.match(/([+-]\d{3,4})\s*(?:->|→|to)\s*([+-]\d{3,4})/i);
  if (oddsMove) {
    const p1 = americanOddsToImpliedPct(parseFloat(rxGroup(oddsMove, 1)));
    const p2 = americanOddsToImpliedPct(parseFloat(rxGroup(oddsMove, 2)));
    if (p1 !== undefined && p2 !== undefined) {
      return Math.round(Math.abs(p2 - p1) * 10) / 10;
    }
  }
  return undefined;
}

export function extractSpreadShiftPtsFromParen(parenText: string, marketText: string = '', maxLineMag: number = 60): number | undefined {
  const combined = `${marketText} ${parenText}`;
  if (!combined.trim()) return undefined;
  const ptsExplicit = combined.match(/([+-]?\d+(?:\.\d+)?)\s*(?:pts?|points?)\b/i);
  if (ptsExplicit) {
    const v = Math.abs(parseFloat(rxGroup(ptsExplicit, 1)));
    if (Number.isFinite(v)) return v;
  }
  const lineMove = combined.match(/([+-]?\d+(?:\.\d+)?)\s*(?:->|→|to)\s*([+-]?\d+(?:\.\d+)?)/i);
  if (lineMove) {
    const fromVal = parseFloat(rxGroup(lineMove, 1));
    const toVal = parseFloat(rxGroup(lineMove, 2));
    if (Number.isFinite(fromVal) && Number.isFinite(toVal) && Math.abs(fromVal) <= maxLineMag && Math.abs(toVal) <= maxLineMag) {
      return Math.round(Math.abs(toVal - fromVal) * 100) / 100;
    }
  }
  return undefined;
}

const FABRICATED_STEAM_SHIFT_RX =
  /(\b(?:positive\s+|favorable\s+|negative\s+|sharp\s+|market\s+)?(?:steam|line\s+move(?:ment)?|market\s+move(?:ment)?|implied(?:\s+prob(?:ability)?)?)\b[^.;\n]{0,45}?)([+-]?\d+(?:\.\d+)?)\s*(%|pp)\s*(shift|move|swing|delta|implied(?:\s+shift)?|imp|increase|jump|gain)?/gi;

export function findFabricatedSteamShiftInClause(
  clause: string,
  actualShiftPp: number,
): { rawClaim: string; claimed: number } | null {
  if (!clause || !Number.isFinite(actualShiftPp)) return null;
  FABRICATED_STEAM_SHIFT_RX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FABRICATED_STEAM_SHIFT_RX.exec(clause)) !== null) {
    const prefix = rxGroup(m, 1) || '';
    const numStr = rxGroup(m, 2);
    const unit = rxGroup(m, 3);
    const suffix = rxGroup(m, 4) || '';
    const hasExplicitSteamContext =
      Boolean(suffix) || /\bimplied\b/i.test(prefix) || /\bsteam\b/i.test(prefix);
    if (!hasExplicitSteamContext) continue;
    if (unit === '%' && !suffix && !/\bimplied\b/i.test(prefix)) continue;
    const claimed = Math.abs(parseFloat(numStr));
    if (!Number.isFinite(claimed)) continue;
    if (Math.abs(claimed - actualShiftPp) > 2.5) {
      return { rawClaim: `${numStr}${unit}${suffix ? ` ${suffix}` : ''}`, claimed };
    }
  }
  return null;
}

export function rewriteFabricatedSteamShiftInText(text: string, actualShiftPp: number): { text: string; changed: boolean } {
  if (!text || !Number.isFinite(actualShiftPp)) return { text, changed: false };
  const targetStr = `+${actualShiftPp.toFixed(1)}pp implied`;
  let changed = false;
  const next = text.replace(FABRICATED_STEAM_SHIFT_RX, (full, prefix, numStr, unit, suffix) => {
    const hasExplicitSteamContext =
      Boolean(suffix) || /\bimplied\b/i.test(prefix) || /\bsteam\b/i.test(prefix);
    if (!hasExplicitSteamContext) return full;
    if (unit === '%' && !suffix && !/\bimplied\b/i.test(prefix)) return full;
    const claimed = Math.abs(parseFloat(numStr));
    if (!Number.isFinite(claimed) || Math.abs(claimed - actualShiftPp) <= 2.5) {
      return full;
    }
    changed = true;
    const suffixClean = suffix && !/^(?:implied|imp)$/i.test(suffix.trim()) ? ` ${suffix.trim()}` : '';
    return `${prefix}${targetStr}${suffixClean}`;
  });
  return { text: next, changed };
}
