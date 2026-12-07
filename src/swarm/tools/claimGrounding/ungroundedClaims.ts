/**
 * Ungrounded claim sanitisation.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { getEventIdForPick, parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { extractAuthoritativeInjuries } from '../injuryAttribution.ts';
import { extractRowOptions } from '../marketRowBinding.ts';
import { splitSentencesSafe } from '../../parser/responseGuards.ts';

import { buildCleanEvidenceForNumericCheck, extractSuccessfulEvidenceText } from './evidenceNumeric.ts';
import { findUngroundedFormClaimInClause } from './formClaims.ts';
import { extractGroundedRecordsWithSlate } from './groundedRecords.ts';
import type { VetoedLegTarget } from './groundingRules.ts';
import { parseInjuryBalanceFromEvidence, parseSteamEntriesFromEvidence } from './injuryBalance.ts';
import { GENERIC_PILLAR_FRAMEWORK_REGEX, HEALTH_ADVANTAGE_CLAIM_REGEX, HEALTH_BALANCED_ACK_REGEX, HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX, inferPickedRoleAndTeam, rewriteFabricatedSteamShiftInText } from './steamParsing.ts';
import { SPORTS_CONTEXT_REGEX, buildTeamDescriptors, collectSuccessfulInjuryCoverage, findHealthViolationInClause, findTeamMentionsInText } from './teamDescriptors.ts';
import { buildVetoTargetFromPick, dataTableRowMatchesTarget, findRepeatedVetoedClaimInClause, findSingleBetRewriteViolationInClause, findVetoedLegRecommendationInClause, isRecommendationTable, stripVetoedLegsFromParlayText } from './vetoRewrites.ts';
import { extractQuotedVetoedClaims, extractVetoedLegTargets, mergeVetoedClaims, mergeVetoedLegTargets, pickMatchesVetoedTarget } from './vetoTargets.ts';

function hasForbiddenParlayOddsOrMetricClaim(sentence: string, successfulEvidence: string): boolean {
  if (!sentence) return false;
  if (/\b(?:combined|parlay|total)\s+(?:odds|payout|implied\s+probability)\b[^.\n]{0,30}[+-]?\d|\bparlay\s+pays\s+/i.test(sentence)) {
    return true;
  }
  const metricMatch = sentence.match(/\b(offensive|defensive)\s+(metrics|efficiency|rating)\b/i);
  if (metricMatch) {
    const inTool = new RegExp(`\\b${metricMatch[1]}\\s+${metricMatch[2]}\\b`, 'i').test(successfulEvidence);
    if (!inTool) return true;
  }
  return false;
}

/**
 * Deterministically removes vetoed legs from picks/scorecards/Recommended Bets tables and strips
 * ungrounded/vetoed form/score/health claims and vetoed leg recommendations from report prose fields.
 */
export function sanitizeUngroundedClaims<T extends Record<string, any>>(
  report: T,
  evidenceText: string,
  slateText?: string,
  options?: {
    headers?: GameHeader[];
    vetoTexts?: string[];
    vetoedLegs?: VetoedLegTarget[];
    vetoedClaims?: string[];
    stripVetoedLegRecommendations?: boolean;
  }
): T {
  if (!report || typeof report !== 'object') return report;

  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(slateText);
  const rowMap = extractRowOptions([slateText], headers);

  const successfulEvidence = extractSuccessfulEvidenceText(evidenceText);
  const cleanEvidence = buildCleanEvidenceForNumericCheck(successfulEvidence);

  const rawReportText = JSON.stringify(report);
  const hasSportsSignal =
    headers.length > 0 ||
    SPORTS_CONTEXT_REGEX.test(rawReportText) ||
    SPORTS_CONTEXT_REGEX.test(slateText || '') ||
    Boolean(successfulEvidence);

  const allInjuries = extractAuthoritativeInjuries(successfulEvidence, slateText);
  const outInjuries = allInjuries.filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status));
  const candidates = buildTeamDescriptors(headers, outInjuries, hasSportsSignal);
  const groundedRecords = extractGroundedRecordsWithSlate(successfulEvidence, slateText, candidates, headers);
  const injuryCoverage = collectSuccessfulInjuryCoverage(successfulEvidence, candidates);
  const injuryBalances = successfulEvidence
    ? parseInjuryBalanceFromEvidence(successfulEvidence, headers, allInjuries, candidates)
    : new Map();
  const symmetricOrDisadvantagedEventIds = new Set<string>();
  for (const [evId, bal] of injuryBalances.entries()) {
    if (
      bal.healthBalance === 'symmetric' ||
      bal.healthBalance === 'uncertain_questionable' ||
      bal.healthBalance === 'home_advantage' ||
      bal.healthBalance === 'away_advantage' ||
      bal.healthBalance === 'conditional_home_advantage' ||
      bal.healthBalance === 'conditional_away_advantage'
    ) {
      symmetricOrDisadvantagedEventIds.add(evId);
    }
  }

  const findSymmetricHealthAdvantageViolation = (sentence: string, sideHint?: string): boolean => {
    if (injuryBalances.size === 0 || !HEALTH_ADVANTAGE_CLAIM_REGEX.test(sentence)) return false;
    if (GENERIC_PILLAR_FRAMEWORK_REGEX.test(sentence)) return false;
    if (HEALTH_BALANCED_ACK_REGEX.test(sentence) || HEALTH_CLAIM_NEGATION_OR_DISCLAIMER_REGEX.test(sentence)) {
      return false;
    }
    const mentions = findTeamMentionsInText(sentence, candidates);
    const matchedEvents = new Set<string>();
    for (const m of mentions) {
      for (const evId of m.team.eventIds) matchedEvents.add(evId);
    }
    if (matchedEvents.size === 0 && sideHint) {
      for (const m of findTeamMentionsInText(sideHint, candidates)) {
        for (const evId of m.team.eventIds) matchedEvents.add(evId);
      }
    }
    if (matchedEvents.size === 0 && headers.length === 1 && headers[0]?.eventId) {
      matchedEvents.add(headers[0].eventId);
    }
    for (const evId of matchedEvents) {
      const bal = injuryBalances.get(evId);
      if (!bal) continue;
      if (bal.healthBalance === 'symmetric' || bal.healthBalance === 'uncertain_questionable') {
        return true;
      }
      if (sideHint) {
        const sideRole = inferPickedRoleAndTeam(sideHint, headers.find(h => h.eventId === evId), candidates, candidates).pickedRole;
        const isDisadvantaged =
          (sideRole === 'home' && (bal.healthBalance === 'away_advantage' || bal.healthBalance === 'conditional_away_advantage')) ||
          (sideRole === 'away' && (bal.healthBalance === 'home_advantage' || bal.healthBalance === 'conditional_home_advantage'));
        if (isDisadvantaged) return true;
      }
    }
    return false;
  };

  let vetoedTargets = mergeVetoedLegTargets(
    options?.vetoedLegs,
    extractVetoedLegTargets(options?.vetoTexts || [], headers, rowMap, candidates)
  );
  const vetoedClaims = mergeVetoedClaims(
    options?.vetoedClaims,
    extractQuotedVetoedClaims(options?.vetoTexts || [])
  );

  const sentenceHasViolation = (
    sentence: string,
    sideHint?: string,
    priorSubWasVetoed: boolean = false,
    checkLegRec: boolean = false
  ): { hasViolation: boolean; endsWithVetoedSubject: boolean } => {
    if (!sentence.trim()) return { hasViolation: false, endsWithVetoedSubject: priorSubWasVetoed };
    const singleRes = findSingleBetRewriteViolationInClause(sentence, vetoedTargets, priorSubWasVetoed);
    const legRecViolation = checkLegRec && vetoedTargets.length > 0
      ? Boolean(findVetoedLegRecommendationInClause(sentence, vetoedTargets))
      : false;
    const hasViolation = Boolean(
      findUngroundedFormClaimInClause(
        sentence,
        cleanEvidence,
        groundedRecords,
        candidates,
        hasSportsSignal,
        sideHint
      ) ||
      findHealthViolationInClause(sentence, candidates, outInjuries, headers, injuryCoverage, sideHint) ||
      findSymmetricHealthAdvantageViolation(sentence, sideHint) ||
      findRepeatedVetoedClaimInClause(sentence, vetoedClaims) ||
      hasForbiddenParlayOddsOrMetricClaim(sentence, successfulEvidence) ||
      singleRes.violation ||
      legRecViolation
    );
    return { hasViolation, endsWithVetoedSubject: singleRes.endsWithVetoedSubject };
  };

  const capitalizeAndPunctuate = (raw: string): string => {
    let out = raw.trim();
    if (!out) return '';
    if (/^[a-z]/.test(out)) {
      out = out.charAt(0).toUpperCase() + out.slice(1);
    }
    if (!/[.!?]$/.test(out)) {
      out = `${out}.`;
    }
    return out;
  };

  const cleanTextField = (text: string, sideHint?: string, checkLegRec: boolean = true): string => {
    const preStripped = vetoedTargets.length > 0 ? stripVetoedLegsFromParlayText(text, vetoedTargets) : text;
    const sentences = splitSentencesSafe(preStripped);
    const kept: string[] = [];
    let priorSubWasVetoed = false;
    for (const s of sentences) {
      const checkRes = sentenceHasViolation(s, sideHint, priorSubWasVetoed, checkLegRec);
      const prevVetoFlag = priorSubWasVetoed;
      priorSubWasVetoed = checkRes.endsWithVetoedSubject;
      if (!checkRes.hasViolation) {
        kept.push(s.trim());
        continue;
      }
      // S1: Whole-sentence removal only for vetoed-leg violations — never slice mid-sentence at a comma or clause.
      const isVetoedLegSentence =
        Boolean(findSingleBetRewriteViolationInClause(s, vetoedTargets, prevVetoFlag).violation) ||
        Boolean(checkLegRec && findVetoedLegRecommendationInClause(s, vetoedTargets));
      if (isVetoedLegSentence) {
        continue;
      }
      // For non-veto parenthetical metric claims (e.g. "(L5: 4-1)"), stripping only a complete parenthetical preserves a full sentence.
      const withoutParen = s.replace(/\s*\([^)]*\)/g, '').replace(/\s{2,}/g, ' ').trim();
      if (
        withoutParen &&
        withoutParen !== s.trim() &&
        !sentenceHasViolation(withoutParen, sideHint, prevVetoFlag, checkLegRec).hasViolation
      ) {
        kept.push(capitalizeAndPunctuate(withoutParen));
      }
    }
    return kept.join(' ').trim();
  };

  const rep = report as Record<string, any>;
  const stripRecs = options?.stripVetoedLegRecommendations !== false;

  // Rewrite fabricated steam implied-prob shifts (e.g., "11% shift" -> "+3.6pp implied") from dossier steam entries
  const steamEntriesForShift = parseSteamEntriesFromEvidence(successfulEvidence, headers, candidates);
  if (steamEntriesForShift.some(se => typeof se.impliedShiftPp === 'number')) {
    const impliedByEvent = new Map<string, number>();
    let uniqueFallbackImplied: number | undefined;
    const allImpliedVals = new Set<number>();
    for (const se of steamEntriesForShift) {
      if (typeof se.impliedShiftPp !== 'number') continue;
      if (se.eventId) impliedByEvent.set(se.eventId, se.impliedShiftPp);
      allImpliedVals.add(se.impliedShiftPp);
    }
    if (allImpliedVals.size === 1) {
      uniqueFallbackImplied = Array.from(allImpliedVals)[0];
    }
    if (Array.isArray(rep.picks)) {
      for (const pk of rep.picks) {
        if (!pk || typeof pk !== 'object') continue;
        const pkEvId = getEventIdForPick(pk, headers) || (typeof pk.row === 'string' ? rowMap.get(pk.row.trim().toUpperCase())?.eventId : undefined);
        const targetShift = (pkEvId ? impliedByEvent.get(pkEvId) : undefined) ?? uniqueFallbackImplied;
        if (typeof targetShift !== 'number') continue;
        for (const field of ['reason', 'rationale', 'edge', 'note', 'description', 'claim'] as const) {
          if (typeof pk[field] === 'string' && pk[field].trim()) {
            pk[field] = rewriteFabricatedSteamShiftInText(pk[field], targetShift).text;
          }
        }
        if (Array.isArray(pk.reasons)) {
          pk.reasons = pk.reasons.map((r: any) =>
            typeof r === 'string' ? rewriteFabricatedSteamShiftInText(r, targetShift).text : r
          );
        }
      }
    }
    if (typeof uniqueFallbackImplied === 'number') {
      for (const field of ['summary', 'analysis'] as const) {
        if (typeof rep[field] === 'string' && rep[field].trim()) {
          rep[field] = rewriteFabricatedSteamShiftInText(rep[field], uniqueFallbackImplied).text;
        }
      }
    }
  }

  // If a pick repeats a previously vetoed claim in its reasoning, that leg is also vetoed.
  if (Array.isArray(rep.picks) && vetoedClaims.length > 0) {
    const additionalTargets: VetoedLegTarget[] = [];
    for (const pk of rep.picks) {
      if (!pk || typeof pk !== 'object') {
        if (typeof pk === 'string' && findRepeatedVetoedClaimInClause(pk, vetoedClaims)) {
          const t = buildVetoTargetFromPick(pk, headers, rowMap, candidates, 'Vetoed claim repeated in pick.');
          if (t) additionalTargets.push(t);
        }
        continue;
      }
      const pkTexts = [
        pk.reason,
        pk.rationale,
        pk.edge,
        pk.note,
        pk.description,
        pk.claim,
        ...(Array.isArray(pk.reasons) ? pk.reasons : [])
      ].filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
      if (pkTexts.some(t => Boolean(findRepeatedVetoedClaimInClause(t, vetoedClaims)))) {
        const t = buildVetoTargetFromPick(pk, headers, rowMap, candidates, 'Vetoed claim repeated in pick reasoning.');
        if (t) additionalTargets.push(t);
      }
    }
    if (additionalTargets.length > 0) {
      vetoedTargets = mergeVetoedLegTargets(vetoedTargets, additionalTargets);
    }
  }

  if (Array.isArray(rep.picks)) {
    if (vetoedTargets.length > 0) {
      rep.picks = rep.picks.filter((pk: any) => !vetoedTargets.some(t => pickMatchesVetoedTarget(pk, t)));
    }
    for (const pk of rep.picks) {
      if (!pk || typeof pk !== 'object') continue;
      const sideHint = String(pk.side || pk.pick || pk.selection || pk.team || '');
      for (const field of ['reason', 'rationale', 'edge', 'note', 'description', 'claim'] as const) {
        if (typeof pk[field] === 'string' && pk[field].trim()) {
          pk[field] = cleanTextField(pk[field], sideHint, false);
        }
      }
      if (Array.isArray(pk.reasons)) {
        pk.reasons = pk.reasons
          .map((r: any) => (typeof r === 'string' ? cleanTextField(r, sideHint, false) : r))
          .filter((r: any) => typeof r !== 'string' || r.trim().length > 0);
      }
    }
  }

  if (Array.isArray(rep.scorecards)) {
    const isSeatScorecard = (sc: any): boolean =>
      Boolean(
        sc &&
        typeof sc === 'object' &&
        (typeof sc.seat === 'string' ||
          typeof sc.role === 'string' ||
          typeof sc.verdict === 'string' ||
          typeof sc.criticApproved === 'boolean' ||
          typeof sc.wageringPass === 'boolean')
      );
    if (vetoedTargets.length > 0) {
      // S1: Never wipe seat scorecards (including Risk Critic veto scorecards) when pruning vetoed pick legs.
      rep.scorecards = rep.scorecards.filter((sc: any) =>
        isSeatScorecard(sc) || !vetoedTargets.some(t => pickMatchesVetoedTarget(sc, t))
      );
    }
    for (const sc of rep.scorecards) {
      if (!sc || typeof sc !== 'object' || isSeatScorecard(sc)) continue;
      const sideHint = String(sc.pick || sc.side || '');
      for (const field of ['note', 'reason', 'summary'] as const) {
        if (typeof sc[field] === 'string' && sc[field].trim()) {
          sc[field] = cleanTextField(sc[field], sideHint, false);
        }
      }
    }
  }

  for (const field of ['summary', 'analysis', 'reason', 'rationale', 'conclusion'] as const) {
    if (typeof rep[field] === 'string' && rep[field].trim()) {
      rep[field] = cleanTextField(rep[field], undefined, stripRecs);
    }
  }

  if (Array.isArray(rep.insights)) {
    rep.insights = rep.insights
      .map((ins: any) => (typeof ins === 'string' ? cleanTextField(ins, undefined, stripRecs) : ins))
      .filter((ins: any) => typeof ins !== 'string' || ins.trim().length > 0);
  }
  if (Array.isArray(rep.anomalies)) {
    rep.anomalies = rep.anomalies
      .map((anom: any) => (typeof anom === 'string' ? cleanTextField(anom, undefined, false) : anom))
      .filter((anom: any) => typeof anom !== 'string' || anom.trim().length > 0);
  }
  if (Array.isArray(rep.components)) {
    for (const comp of rep.components) {
      if (!comp || typeof comp !== 'object' || !comp.props) continue;
      if (comp.type === 'InsightList' && Array.isArray(comp.props.insights)) {
        comp.props.insights = comp.props.insights
          .map((ins: any) => {
            if (typeof ins === 'string') return cleanTextField(ins, undefined, stripRecs);
            if (ins && typeof ins === 'object' && typeof ins.message === 'string') {
              return { ...ins, message: cleanTextField(ins.message, undefined, stripRecs) };
            }
            return ins;
          })
          .filter((ins: any) => {
            if (typeof ins === 'string') return ins.trim().length > 0;
            if (ins && typeof ins === 'object' && typeof ins.message === 'string') return ins.message.trim().length > 0;
            return true;
          });
      } else if (comp.type === 'MetricCard' && typeof comp.props.subtitle === 'string') {
        comp.props.subtitle = cleanTextField(comp.props.subtitle, undefined, stripRecs);
      } else if (comp.type === 'DataTable' && Array.isArray(comp.props.rows)) {
        const isRecs = isRecommendationTable(comp);
        if (isRecs && vetoedTargets.length > 0) {
          comp.props.rows = comp.props.rows.filter((row: any) => !vetoedTargets.some(t => dataTableRowMatchesTarget(row, t)));
        }
        for (const row of comp.props.rows) {
          if (!row || typeof row !== 'object') continue;
          for (const key of Object.keys(row)) {
            if (typeof row[key] === 'string' && row[key].trim()) {
              row[key] = cleanTextField(row[key], undefined, false);
            }
          }
        }
      }
    }
  }

  return report;
}
