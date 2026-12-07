/**
 * Form and recent-results claim detection.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { isNumericStatGrounded, isScorePairGrounded } from './evidenceNumeric.ts';
import { findTargetTeamsForSpan, isRecordGrounded } from './groundedRecords.ts';
import type { GroundedRecordSet } from './groundedRecords.ts';
import { normalizeText, rxGroup } from './groundingRules.ts';
import type { TeamDescriptor } from './groundingRules.ts';
import { findTeamMentionsInText } from './teamDescriptors.ts';

interface FormClaimDetail {
  reason: string;
  claimTexts: string[];
}

export function findUngroundedFormClaimDetailInClause(
  clause: string,
  cleanEvidence: string,
  groundedRecords?: GroundedRecordSet,
  candidates: TeamDescriptor[] = [],
  hasSportsSignal: boolean = false,
  sideHint?: string
): FormClaimDetail | null {
  if (!clause || typeof clause !== 'string') return null;
  const norm = normalizeText(clause);

  const numberPatterns: RegExp[] = [
    /\b(\d+(?:\.\d+)?)\+?\s+(?:goals?|points?|pts|runs?)\s+(?:allowed|against|conceded|surrendered|given\s+up)\b/gi,
    /\b(?:allowed|allowing|allows|gave\s+up|giving\s+up|gives\s+up|surrendered|surrendering|surrenders|conceded|conceding|concedes|yielded|yielding|yields)\s+(?:over\s+|nearly\s+|about\s+|around\s+|~)?(\d+(?:\.\d+)?)\+?\s+(?:goals?|points?|pts|runs?)\b/gi,
    /\b(?:scored|scoring|scores|netted|tallied|put\s+up|putting\s+up|posted|posting|held\s+to)\s+(?:over\s+|nearly\s+|about\s+|around\s+|~)?(\d+(?:\.\d+)?)\+?\s+(?:goals?|points?|pts|runs?|ppg|gpg|rpg)\b/gi,
    /\b(?:averaging|averages?|avg\.?)\s+(?:over\s+|nearly\s+|about\s+|around\s+|~)?(\d+(?:\.\d+)?)\+?\s*(?:ppg|gpg|rpg|pts\/g(?:m)?|points?\s+per\s+game|goals?\s+per\s+game|runs?\s+per\s+game|points?|pts|goals?|runs?)\b/gi,
    /\b(\d+(?:\.\d+)?)\+?\s*(?:ppg|gpg|rpg|pf\/g|pa\/g|gf\/g|rf\/g|ra\/g|pts\/g(?:m)?|GAA|GA\/G|goals\s+against\s+avg)\b/gi,
    /\b(\d+(?:\.\d+)?)\+?\s+(?:goals?|points?|pts|runs?)\s+(?:per\s+game|last\s+game|last\s+night|last\s+outing)\b/gi
  ];

  // If evidence is structured into EVENT blocks, allow team-scoped evidence verification so
  // another game's stat never falsely grounds a team whose game has no form tool result.
  const eventBlocks = cleanEvidence && /\bEVENT\s+[a-z0-9_-]+/i.test(cleanEvidence)
    ? cleanEvidence.split(/(?=\bEVENT\s+[a-z0-9_-]+)/i).filter(Boolean)
    : [];

  for (const rx of numberPatterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(norm)) !== null) {
      const val = rxGroup(m, 1);
      let evidenceForStat = cleanEvidence;
      if (eventBlocks.length > 0 && candidates.length > 0) {
        const targetTeams = findTargetTeamsForSpan(norm, m.index, m.index + m[0].length, candidates, sideHint);
        const targetEventIds = Array.from(new Set(targetTeams.flatMap(t => t.eventIds).filter(Boolean)));
        if (targetEventIds.length > 0) {
          const matchingBlocks = eventBlocks.filter(blk => targetEventIds.some(id => blk.includes(id)));
          evidenceForStat = matchingBlocks.join('\n');
        }
      }
      if (!isNumericStatGrounded(val, evidenceForStat)) {
        const phrase = m[0].trim();
        const claims = [phrase];
        const shortPpg = phrase.match(/\b(\d+(?:\.\d+)?\+?\s*(?:ppg|gpg|rpg|points?\s+per\s+game))\b/i);
        if (shortPpg && shortPpg[1] && !claims.includes(shortPpg[1])) {
          claims.push(shortPpg[1]);
        }
        return {
          reason: `Ungrounded form/score claim ("${phrase}") not found in a successful tool result.`,
          claimTexts: claims
        };
      }
    }
  }

  const scorePatterns: RegExp[] = [
    /\b(?:(?:lost|fell|dropped(?:\s+a)?|won|shut\s*out|beat|defeated)(?:\s+(?:(?:(?:to|against|vs\.?)\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,2}|at\s+home|on\s+the\s+road|in\s+(?:OT|overtime)))?|final(?:\s+score)?|score(?:d)?\s+of)\s+(?:by\s+)?(\d{1,3})\s*-\s*(\d{1,3})\b/gi,
    /\b(\d{1,3})\s*-\s*(\d{1,3})\s+(?:loss(?!es)|win(?!s|\s+streak)|defeat|victory|blowout|rout|shutout|decision|final)\b/gi
  ];

  for (const rx of scorePatterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(norm)) !== null) {
      if (!isScorePairGrounded(rxGroup(m, 1), rxGroup(m, 2), cleanEvidence)) {
        const phrase = m[0].trim();
        return {
          reason: `Ungrounded score claim ("${phrase}") not found in a successful tool result.`,
          claimTexts: [phrase]
        };
      }
    }
  }

  const recordPatterns: RegExp[] = [
    /\b(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?\s*(?:(?:in\s+(?:their\s+|the\s+)?|over\s+(?:their\s+|the\s+)?)?(?:last|past)\s+\d{1,2}\b|(?:(?:in|over|across)\s+(?:their\s+|the\s+)?)?L\d{1,2}\b|W-L\b|ATS\b|SU\b|overall\b|(?:(?:away|home|road|season|overall)\s+)?record\b|on\s+the\s+(?:season|year|road)\b|at\s+home\b|form\b)/gi,
    /\b(?:L\d{1,2}|(?:last|past)\s+\d{1,2}\b|W-L|record(?:\s+of)?|ATS(?:\s+record)?|recent\s+form|form(?:\s+of)?)\s*(?::|=|is|are|was|were|at|of)?\s*(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?\b/gi
  ];
  if (hasSportsSignal) {
    recordPatterns.push(
      /\b(?:went|gone|going|sits(?:\s+at)?|stands(?:\s+at)?)\s+(\d{1,3})\s*-\s*(\d{1,3})(?:\s*-\s*(\d{1,3}))?(?![\s-]*(?:leg|legs|game|games|unit|units|pt|pts|point|points|goal|goals|run|runs|pick|picks|seat|seats|day|days|%))/gi
    );
  }

  const checkRecordMatch = (m: RegExpExecArray): FormClaimDetail | null => {
    const targetTeams = findTargetTeamsForSpan(norm, m.index, m.index + m[0].length, candidates, sideHint);
    const isGrounded = targetTeams.length > 0
      ? targetTeams.every(t => isRecordGrounded(rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3), t, groundedRecords))
      : isRecordGrounded(rxGroup(m, 1), rxGroup(m, 2), rxGroup(m, 3), undefined, groundedRecords);
    if (!isGrounded) {
      const phrase = m[0].trim();
      const claims = [phrase];
      if (rxGroup(m, 3)) {
        claims.push(`${rxGroup(m, 1)}-${rxGroup(m, 2)}-${rxGroup(m, 3)}`);
      }
      return {
        reason: `Ungrounded record/form claim ("${phrase}") not found in a successful tool result.`,
        claimTexts: claims
      };
    }
    return null;
  };

  for (const rx of recordPatterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(norm)) !== null) {
      const detail = checkRecordMatch(m);
      if (detail) return detail;
    }
  }

  if (hasSportsSignal && candidates.length > 0) {
    const copulaRx =
      /\b(?:is|are|was|were)\s+(\d{1,2})\s*-\s*(\d{1,2})(?:\s*-\s*(\d{1,2}))?(?![\s-]*(?:leg|legs|game|games|unit|units|pt|pts|point|points|goal|goals|run|runs|pick|picks|seat|seats|day|days|%|sentence|sentences|hour|hours|minute|minutes|month|months|week|weeks|star|stars|tier|tiers|round|rounds|attempt|attempts|book|books|team|teams|player|players|injur|out|questionable|doubtful|probable))/gi;
    let cm: RegExpExecArray | null;
    while ((cm = copulaRx.exec(norm)) !== null) {
      const preText = norm.slice(Math.max(0, cm.index - 20), cm.index);
      if (/\b(?:score|total|spread|line|margin|range|ratio|odds|price|rank|seed|tier|phase|attempt|between|from|down|up|trailing|leading|tied)\b/i.test(preText)) {
        continue;
      }
      const precedingMentions = findTeamMentionsInText(norm.slice(0, cm.index), candidates);
      const hasClosePrecedingTeam = precedingMentions.some(tm => cm!.index - tm.end <= 40);
      if (!hasClosePrecedingTeam) continue;
      const detail = checkRecordMatch(cm);
      if (detail) return detail;
    }
  }

  return null;
}

/**
 * Checks a single clause for ungrounded score / goals-allowed / points-allowed / runs-allowed / W-L record claims.
 */
export function findUngroundedFormClaimInClause(
  clause: string,
  cleanEvidence: string,
  groundedRecords?: GroundedRecordSet,
  candidates: TeamDescriptor[] = [],
  hasSportsSignal: boolean = false,
  sideHint?: string
): string | null {
  return (
    findUngroundedFormClaimDetailInClause(
      clause,
      cleanEvidence,
      groundedRecords,
      candidates,
      hasSportsSignal,
      sideHint
    )?.reason ?? null
  );
}
