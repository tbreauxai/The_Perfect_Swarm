/**
 * Vetoed-leg rewrite, repetition and recommendation-table detection.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { getEventIdForPick } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { matchTeamByLabel } from '../injuryAttribution.ts';
import type { RowOptionEntry } from '../marketRowBinding.ts';

import { escapeRegex, normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor, VetoedLegTarget } from './groundingRules.ts';
import { descriptorFromEntry, findTeamMentionsInText } from './teamDescriptors.ts';
import { EXPLICIT_VETO_EXPLANATION_REGEX, EXPLICIT_VETO_PRONOUN_REGEX, LEG_REC_CONTEXT_REGEX, NEGATED_SINGLE_BET_REGEX, SINGLE_BET_REC_REGEX, VETO_PRONOUN_REF_REGEX, resolveRowTeamDescriptor, textMatchesAliases } from './vetoTargets.ts';

export function findSingleBetRewriteViolationInClause(
  clause: string,
  vetoedTargets: VetoedLegTarget[],
  priorSubjectWasVetoed: boolean
): { violation: string | null; endsWithVetoedSubject: boolean } {
  if (!clause || vetoedTargets.length === 0) {
    return { violation: null, endsWithVetoedSubject: false };
  }
  const norm = normalizeText(clause);
  const endsWithVetoed = vetoedTargets.some(t => targetMatchesTextSpan(norm.slice(-120), t));

  SINGLE_BET_REC_REGEX.lastIndex = 0;
  if (!SINGLE_BET_REC_REGEX.test(norm) || NEGATED_SINGLE_BET_REGEX.test(norm)) {
    return { violation: null, endsWithVetoedSubject: endsWithVetoed };
  }

  // Split into sub-clauses so a negated/explanatory veto clause followed by a DIFFERENT grounded leg passes cleanly.
  const subClauses = norm
    .split(/,\s*(?=(?:so|leaving|making|which\s+leaves|instead|thus|therefore)\b)|;\s*/i)
    .map(s => s.trim())
    .filter(Boolean);

  for (let i = 0; i < subClauses.length; i++) {
    const sub = subClauses[i];
    if (!sub) continue;
    SINGLE_BET_REC_REGEX.lastIndex = 0;
    if (!SINGLE_BET_REC_REGEX.test(sub) || NEGATED_SINGLE_BET_REGEX.test(sub)) continue;
    if (EXPLICIT_VETO_EXPLANATION_REGEX.test(sub) && !/\b(?:as\s+a\s+single|recommended\s+single|standalone\s+(?:bet|play|wager)|play\s+(?:it|that\s+leg)\s+as\s+a\s+single)\b/i.test(sub)) continue;

    // Look directly in this sub-clause for a vetoed target (taking care if both vetoed & non-vetoed appear, use segment right before single-bet phrase)
    const mSingle = SINGLE_BET_REC_REGEX.exec(sub);
    const localSpan = mSingle ? sub.slice(Math.max(0, mSingle.index - 80), mSingle.index + mSingle[0].length) : sub;

    const directMatch = vetoedTargets.find(t => targetMatchesTextSpan(localSpan, t))
      || vetoedTargets.find(t => targetMatchesTextSpan(sub, t));
    if (directMatch && !/^(?:the|that)\s+vetoed/i.test(sub)) {
      const label = directMatch.rowId || directMatch.teamLabel || 'vetoed leg';
      return {
        violation: `Vetoed leg (${label}) must not be rewritten as a recommended single bet.`,
        endsWithVetoedSubject: true
      };
    }

    // Pronoun fallback when sub-clause refers to prior vetoed subject without naming a non-vetoed team
    if (
      (EXPLICIT_VETO_PRONOUN_REGEX.test(sub) || (VETO_PRONOUN_REF_REGEX.test(sub) && (priorSubjectWasVetoed || i > 0)))
    ) {
      const prevSub = i > 0 ? subClauses[i - 1] : '';
      const prevTarget = prevSub ? vetoedTargets.find(t => targetMatchesTextSpan(prevSub, t)) : undefined;
      if (prevTarget || priorSubjectWasVetoed || EXPLICIT_VETO_PRONOUN_REGEX.test(sub)) {
        const label = prevTarget?.rowId || prevTarget?.teamLabel || 'vetoed leg';
        return {
          violation: `Vetoed leg (${label}) must not be rewritten as a recommended single bet.`,
          endsWithVetoedSubject: true
        };
      }
    }
  }

  return { violation: null, endsWithVetoedSubject: endsWithVetoed };
}

export function targetMatchesTextSpan(text: string, target: VetoedLegTarget): boolean {
  if (!text) return false;
  if (target.rowId && new RegExp(`\\b${escapeRegex(target.rowId)}\\b`, 'i').test(text)) {
    return true;
  }
  if (target.teamAliases.length > 0 && textMatchesAliases(text, target.teamAliases)) {
    return true;
  }
  return false;
}

export function findRepeatedVetoedClaimInClause(clause: string, vetoedClaims: string[]): string | null {
  if (!clause || !Array.isArray(vetoedClaims) || vetoedClaims.length === 0) return null;
  const normClause = normalizeText(clause);
  for (const claim of vetoedClaims) {
    if (!claim || claim.length < 3) continue;
    const escaped = escapeRegex(claim);
    const rx = new RegExp(`(?<![a-zA-Z0-9-])${escaped}(?![a-zA-Z0-9-])`, 'i');
    if (rx.test(normClause)) {
      return claim;
    }
  }
  return null;
}

function isParlayLegString(segment: string): boolean {
  return /\b(?:R\d+|ML|moneyline|puckline|runline|over|under)\b|[+-]\d+(?:\.\d+)?/i.test(segment);
}

/**
 * Strips vetoed legs from `+`-separated parlay lists (e.g. "Ottawa ML + Chicago ML + Vancouver +1.5").
 */
export function stripVetoedLegsFromParlayText(text: string, vetoedTargets: VetoedLegTarget[]): string {
  if (!text || vetoedTargets.length === 0 || !text.includes('+')) return text;
  // Match "+"-joined multi-leg parlay phrases (2+ segments joined by " + ")
  return text.replace(
    /([A-Za-z0-9.()\-+\s/']{3,55}?(?:\s+\+\s+[A-Za-z0-9.()\-+\s/']{3,55}?)+)/g,
    (fullMatch) => {
      const parts = fullMatch.split(/\s+\+\s+/);
      if (parts.length < 2) return fullMatch;
      const looksLikeParlay = parts.some(isParlayLegString);
      if (!looksLikeParlay) return fullMatch;
      const kept = parts.filter(part => !vetoedTargets.some(t => targetMatchesTextSpan(part, t)));
      if (kept.length === parts.length || kept.length === 0) return fullMatch;
      return kept.join(' + ');
    }
  );
}

export function findVetoedLegRecommendationInClause(
  clause: string,
  vetoedTargets: VetoedLegTarget[],
  options?: { isInActiveTicketOrInsights?: boolean }
): { target: VetoedLegTarget; subClause: string } | null {
  if (!clause || vetoedTargets.length === 0) return null;
  const norm = normalizeText(clause);
  const subClauses = norm
    .split(
      /,\s*(?=(?:so|leaving|making|which\s+leaves|instead|after|while|whereas|because|since|although|though|but|however|following)\b)|;\s+|\s+(?=(?:after|because|since|while|whereas|although|though)\s+[^.;]{0,120}\b(?:vetoed|rejected|dropped|excluded|removed|ruled\s+out|pruned|stripped|omitted)\b)/i
    )
    .map(s => s.trim())
    .filter(Boolean);

  for (const sub of subClauses) {
    if (EXPLICIT_VETO_EXPLANATION_REGEX.test(sub)) continue;
    const matched = vetoedTargets.find(t => targetMatchesTextSpan(sub, t));
    if (!matched) continue;

    // P0-2: If the vetoed leg is absent from picks[], Selected Wagers, and InsightList,
    // and the enclosing clause is a rejection/explanation clause, do not treat it as an active recommendation.
    if (!options?.isInActiveTicketOrInsights && EXPLICIT_VETO_EXPLANATION_REGEX.test(norm)) {
      continue;
    }

    // Flag if sub-clause either lists it as a "+" parlay leg, includes bet syntax (ML/+1.5/R-id),
    // or explicitly recommends/plays/picks/backs it.
    const hasParlayPlus = /\s\+\s/.test(sub);
    const hasBetMarker =
      (matched.rowId && new RegExp(`\\b${escapeRegex(matched.rowId)}\\b`, 'i').test(sub)) ||
      /\b(?:ML|moneyline|puckline|over\s+\d|under\s+\d)\b|[+-]\d+(?:\.5|\.0)\b/i.test(sub);
    if (hasParlayPlus || (hasBetMarker && LEG_REC_CONTEXT_REGEX.test(sub)) || /\b(?:play|back|take|pick|recommend(?:s|ed|ing)?|parlay)\b/i.test(sub)) {
      return { target: matched, subClause: sub };
    }
  }
  return null;
}

export function buildVetoTargetFromPick(
  pk: any,
  headers: GameHeader[],
  rowMap: Map<string, RowOptionEntry>,
  candidates: TeamDescriptor[],
  reason: string
): VetoedLegTarget | null {
  if (!pk) return null;
  if (typeof pk === 'string') {
    const rMatch = pk.match(/\b(R\d+)\b/i);
    const rowId = rMatch ? rxGroup(rMatch, 1).toUpperCase() : undefined;
    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    const rowTeam = rowEntry ? resolveRowTeamDescriptor(rowEntry, candidates) : undefined;
    const textTeam = rowTeam || findTeamMentionsInText(pk, candidates)[0]?.team;
    const matchedEntry = textTeam ? undefined : matchTeamByLabel(pk);
    const teamAliases = textTeam
      ? textTeam.allAliases
      : (matchedEntry ? descriptorFromEntry(matchedEntry).allAliases : []);
    if (!rowId && teamAliases.length === 0) return null;
    return {
      ...(rowId ? { rowId } : {}),
      eventId: rowEntry?.eventId || textTeam?.eventIds[0],
      teamLabel: textTeam?.label || matchedEntry?.name,
      teamAliases,
      reason: reason.slice(0, 140)
    };
  }

  if (typeof pk !== 'object') return null;
  let rowId = typeof pk.row === 'string' && /^R\d+$/i.test(pk.row.trim())
    ? pk.row.trim().toUpperCase()
    : (typeof pk.id === 'string' && /^R\d+$/i.test(pk.id.trim()) ? pk.id.trim().toUpperCase() : undefined);
  const sideText = [pk.side, pk.pick, pk.selection, pk.team, pk.note]
    .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    .join(' ')
    .trim();
  if (!rowId && sideText) {
    const m = sideText.match(/\b(R\d+)\b/i);
    if (m) rowId = rxGroup(m, 1).toUpperCase();
  }

  const rowEntry = rowId ? rowMap.get(rowId) : undefined;
  const eventId = getEventIdForPick(pk, headers) || rowEntry?.eventId;
  const scopedCandidates = eventId
    ? candidates.filter(c => c.eventIds.length === 0 || c.eventIds.includes(eventId))
    : candidates;
  const pool = scopedCandidates.length > 0 ? scopedCandidates : candidates;

  const sideTeam = sideText ? findTeamMentionsInText(sideText, pool)[0]?.team : undefined;
  const rowTeam = rowEntry ? resolveRowTeamDescriptor(rowEntry, pool) : undefined;
  const team = sideTeam || rowTeam;
  const matchedEntry = !team && sideText ? matchTeamByLabel(sideText) : undefined;
  const teamAliases = team
    ? team.allAliases
    : (matchedEntry ? descriptorFromEntry(matchedEntry).allAliases : []);
  const teamLabel = team?.label || matchedEntry?.name || (sideText || undefined);

  if (!rowId && teamAliases.length === 0) return null;
  return {
    ...(rowId ? { rowId } : {}),
    ...(eventId ? { eventId } : {}),
    ...(teamLabel ? { teamLabel } : {}),
    teamAliases,
    reason: reason.slice(0, 140)
  };
}

export function isRecommendationTable(comp: any): boolean {
  if (!comp || comp.type !== 'DataTable' || !comp.props) return false;
  const title = String(comp.props.title || '');
  if (/\b(?:recommend|bet|pick|parlay|play|selection|card|leg)\b/i.test(title) && !/\bslate\s+overview\b|\bodds\s+board\b/i.test(title)) {
    return true;
  }
  const cols = Array.isArray(comp.props.columns) ? comp.props.columns : [];
  if (cols.some((c: any) => /^(?:pick|leg|selection|bet|side|parlay)$/i.test(String(c?.key || c?.header || '')))) {
    return true;
  }
  const headers = Array.isArray(comp.props.headers) ? comp.props.headers : [];
  return headers.some((h: any) => /^(?:pick|leg|selection|bet|side|parlay)$/i.test(String(h || '')));
}

export function dataTableRowMatchesTarget(row: any, target: VetoedLegTarget): boolean {
  if (!row || typeof row !== 'object') return false;
  const rawRow = row.row ?? row.Row ?? row.id ?? row.ID;
  const rowId = typeof rawRow === 'string' && /^R\d+$/i.test(rawRow.trim())
    ? rawRow.trim().toUpperCase()
    : undefined;
  if (target.rowId && rowId) return rowId === target.rowId;
  const joined = Object.values(row)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');
  return targetMatchesTextSpan(joined, target);
}
