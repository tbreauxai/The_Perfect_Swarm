/**
 * The auditClaimGrounding entry point.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { extractAuthoritativeInjuries, splitAuditClausesOutsideParens } from '../injuryAttribution.ts';
import { extractRowOptions } from '../marketRowBinding.ts';
import type { RowPriceTier } from '../marketRowBinding.ts';

import { auditCriticPremiseContradictions, collectStaleMarketEventIds } from './criticPremiseContradictions.ts';
import { buildCleanEvidenceForNumericCheck, extractSuccessfulEvidenceText } from './evidenceNumeric.ts';
import { findUngroundedFormClaimDetailInClause } from './formClaims.ts';
import { extractGroundedRecordsWithSlate } from './groundedRecords.ts';
import type { GroundingAuditResult, VetoedLegTarget } from './groundingRules.ts';
import { rxGroup } from './groundingRules.ts';
import { SPORTS_CONTEXT_REGEX, buildTeamDescriptors, collectSuccessfulInjuryCoverage, findHealthViolationInClause } from './teamDescriptors.ts';
import { buildVetoTargetFromPick, dataTableRowMatchesTarget, findRepeatedVetoedClaimInClause, findSingleBetRewriteViolationInClause, findVetoedLegRecommendationInClause, isRecommendationTable, targetMatchesTextSpan } from './vetoRewrites.ts';
import { EXPLICIT_VETO_EXPLANATION_REGEX, extractQuotedVetoedClaims, extractVetoedLegTargets, mergeVetoedClaims, mergeVetoedLegTargets, pickMatchesVetoedTarget } from './vetoTargets.ts';
/**
 * Deterministically audits a proposal or analyst report for:
 *  1) Ungrounded score / goals-allowed / form claims not in successful tool results
 *  2) Contradicted or ungrounded positive team health claims
 *  3) Vetoed legs retained in picks/Recommended Bets tables or rewritten as recommended bets/singles
 *  4) Previously vetoed claims repeated in retry attempts or final analysis
 */
export function auditClaimGrounding(
  proposal: any,
  evidenceText: string,
  slateText?: string,
  options?: {
    headers?: GameHeader[];
    vetoTexts?: string[];
    vetoedLegs?: VetoedLegTarget[];
    vetoedClaims?: string[];
    curatedDossier?: string | { sections?: Array<{ tool?: string; event_id?: string; summary?: string }> };
    skipRowSideCheck?: boolean;
    riskProfile?: string;
    allowParlay?: boolean;
    task?: string;
    marketToolRecords?: unknown[];
  }
): GroundingAuditResult {
  if (!proposal) return { pass: true, violations: [], flags: [] };

  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(slateText);
  const rowMap = extractRowOptions([slateText], headers);

  let curatedDossierText = '';
  if (typeof options?.curatedDossier === 'string') {
    curatedDossierText = options.curatedDossier.trim();
  } else if (options?.curatedDossier && Array.isArray(options.curatedDossier.sections)) {
    curatedDossierText = options.curatedDossier.sections
      .map(s => {
        const sum = typeof s?.summary === 'string' ? s.summary.trim() : '';
        if (!sum) return '';
        return s.event_id && !sum.includes(s.event_id) ? `EVENT ${s.event_id}\n${sum}` : sum;
      })
      .filter(Boolean)
      .join('\n\n');
  }
  const combinedEvidenceInput = [curatedDossierText, evidenceText].filter(Boolean).join('\n\n');

  const successfulEvidence = extractSuccessfulEvidenceText(combinedEvidenceInput);
  const cleanEvidence = buildCleanEvidenceForNumericCheck(successfulEvidence);

  const rawProposalText = typeof proposal === 'string' ? proposal : JSON.stringify(proposal);
  const hasSportsSignal =
    headers.length > 0 ||
    SPORTS_CONTEXT_REGEX.test(rawProposalText) ||
    SPORTS_CONTEXT_REGEX.test(slateText || '') ||
    Boolean(successfulEvidence);

  const allInjuries = extractAuthoritativeInjuries(successfulEvidence, slateText);
  const outInjuries = allInjuries.filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status));
  const candidates = buildTeamDescriptors(headers, outInjuries, hasSportsSignal);
  // P0-1: Build record corpus from authoritative Hop-1 curatedDossier/tool summaries unioned with COMPACT SLATE.
  const groundedRecords = extractGroundedRecordsWithSlate(successfulEvidence, slateText, candidates, headers);
  const injuryCoverage = collectSuccessfulInjuryCoverage(successfulEvidence, candidates);
  const vetoedTargets = mergeVetoedLegTargets(
    options?.vetoedLegs,
    extractVetoedLegTargets(options?.vetoTexts || [], headers, rowMap, candidates)
  );
  const priorVetoedClaims = mergeVetoedClaims(
    options?.vetoedClaims,
    extractQuotedVetoedClaims(options?.vetoTexts || [])
  );

  const violations: string[] = [];
  const flags: string[] = [];
  const detectedVetoedLegs: VetoedLegTarget[] = [];
  const detectedVetoedClaims: string[] = [];

  const addViolation = (flag: string, msg: string) => {
    if (!flags.includes(flag)) flags.push(flag);
    if (!violations.includes(msg)) violations.push(msg);
  };
  const recordClaims = (claims: string[]) => {
    for (const c of claims) {
      if (c && !detectedVetoedClaims.some(x => x.toLowerCase() === c.toLowerCase())) {
        detectedVetoedClaims.push(c);
      }
    }
  };
  const recordVetoedLeg = (target: VetoedLegTarget | null) => {
    if (!target) return;
    detectedVetoedLegs.push(target);
  };

  let vetoedInActiveTicketOrInsights = false;
  if (typeof proposal === 'object' && vetoedTargets.length > 0) {
    if (Array.isArray(proposal.picks)) {
      for (const pk of proposal.picks) {
        const matched = vetoedTargets.find(t => pickMatchesVetoedTarget(pk, t));
        if (matched) {
          vetoedInActiveTicketOrInsights = true;
          addViolation(
            'vetoed_leg_kept',
            `Vetoed leg (${matched.rowId || matched.teamLabel || 'pick'}) must be removed from picks.`
          );
          recordVetoedLeg(matched);
        }
      }
    }
    if (Array.isArray(proposal.components)) {
      for (const comp of proposal.components) {
        if (!comp || typeof comp !== 'object' || !comp.props) continue;
        if (comp.type === 'DataTable' && isRecommendationTable(comp) && Array.isArray(comp.props.rows)) {
          for (const row of comp.props.rows) {
            if (row && typeof row === 'object' && vetoedTargets.some(t => dataTableRowMatchesTarget(row, t))) {
              vetoedInActiveTicketOrInsights = true;
            }
          }
        } else if (comp.type === 'InsightList' && Array.isArray(comp.props.insights)) {
          for (const ins of comp.props.insights) {
            const msg = typeof ins === 'string' ? ins : ins?.message;
            if (typeof msg === 'string' && !EXPLICIT_VETO_EXPLANATION_REGEX.test(msg) && vetoedTargets.some(t => targetMatchesTextSpan(msg, t))) {
              vetoedInActiveTicketOrInsights = true;
            }
          }
        }
      }
    }
  }

  let priorSubWasVetoed = false;
  const checkText = (
    text: unknown,
    sideHint?: string,
    onViolation?: (reason: string) => void,
    checkLegRec: boolean = true
  ) => {
    if (typeof text !== 'string' || !text.trim()) return;
    priorSubWasVetoed = false;
    const clauses = splitAuditClausesOutsideParens(text);
    for (const clause of clauses) {
      if (!clause.trim()) continue;

      const formDetail = findUngroundedFormClaimDetailInClause(
        clause,
        cleanEvidence,
        groundedRecords,
        candidates,
        hasSportsSignal,
        sideHint
      );
      if (formDetail) {
        addViolation('ungrounded_form_claim', formDetail.reason);
        recordClaims(formDetail.claimTexts);
        onViolation?.(formDetail.reason);
      }

      const healthErr = findHealthViolationInClause(
        clause,
        candidates,
        outInjuries,
        headers,
        injuryCoverage,
        sideHint
      );
      if (healthErr) {
        addViolation(healthErr.flag, healthErr.reason);
        recordClaims([healthErr.claimText]);
        onViolation?.(healthErr.reason);
      }

      const repeatedClaim = findRepeatedVetoedClaimInClause(clause, priorVetoedClaims);
      if (repeatedClaim) {
        const msg = `Vetoed claim ("${repeatedClaim}") must not be repeated.`;
        addViolation('vetoed_claim_repeated', msg);
        recordClaims([repeatedClaim]);
        onViolation?.(msg);
      }

      const singleBetRes = findSingleBetRewriteViolationInClause(clause, vetoedTargets, priorSubWasVetoed);
      priorSubWasVetoed = singleBetRes.endsWithVetoedSubject;
      if (singleBetRes.violation) {
        addViolation('vetoed_leg_rewritten', singleBetRes.violation);
      } else if (checkLegRec && vetoedTargets.length > 0) {
        const legRec = findVetoedLegRecommendationInClause(clause, vetoedTargets, {
          isInActiveTicketOrInsights: vetoedInActiveTicketOrInsights
        });
        if (legRec) {
          const label = legRec.target.rowId || legRec.target.teamLabel || 'vetoed leg';
          addViolation(
            'vetoed_leg_recommended',
            `Vetoed leg (${label}) must not be recommended in analysis.`
          );
        }
      }
    }
  };

  if (typeof proposal === 'string') {
    checkText(proposal);
  } else if (typeof proposal === 'object') {
    checkText(proposal.summary);
    checkText(proposal.analysis);
    checkText(proposal.reason);
    checkText(proposal.rationale);
    checkText(proposal.conclusion);

    if (Array.isArray(proposal.insights)) {
      for (const ins of proposal.insights) checkText(ins);
    }
    if (Array.isArray(proposal.anomalies)) {
      for (const anom of proposal.anomalies) checkText(anom);
    }
    if (Array.isArray(proposal.picks)) {
      for (const pk of proposal.picks) {
        if (!pk || typeof pk !== 'object') {
          checkText(pk, undefined, (reason) => {
            recordVetoedLeg(buildVetoTargetFromPick(pk, headers, rowMap, candidates, reason));
          }, false);
          continue;
        }
        const sideHint = String(pk.side || pk.pick || pk.selection || pk.team || '');
        const onPickViolation = (reason: string) => {
          recordVetoedLeg(buildVetoTargetFromPick(pk, headers, rowMap, candidates, reason));
        };
        checkText(pk.reason, sideHint, onPickViolation, false);
        checkText(pk.rationale, sideHint, onPickViolation, false);
        checkText(pk.edge, sideHint, onPickViolation, false);
        checkText(pk.note, sideHint, onPickViolation, false);
        checkText(pk.description, sideHint, onPickViolation, false);
        checkText(pk.claim, sideHint, onPickViolation, false);
        if (Array.isArray(pk.reasons)) {
          for (const r of pk.reasons) checkText(r, sideHint, onPickViolation, false);
        }
      }
    }
    if (Array.isArray(proposal.scorecards)) {
      for (const sc of proposal.scorecards) {
        if (!sc || typeof sc !== 'object') continue;
        const sideHint = String(sc.pick || sc.side || '');
        const onScViolation = (reason: string) => {
          recordVetoedLeg(buildVetoTargetFromPick(sc, headers, rowMap, candidates, reason));
        };
        checkText(sc.note, sideHint, onScViolation, false);
        checkText(sc.reason, sideHint, onScViolation, false);
        checkText(sc.summary, sideHint, onScViolation, false);
        if (Array.isArray(sc.reasons)) {
          for (const r of sc.reasons) checkText(r, sideHint, onScViolation, false);
        }
      }
    }
    if (proposal.scorecard && typeof proposal.scorecard === 'object') {
      const sc = proposal.scorecard;
      const sideHint = String(sc.pick || sc.side || '');
      const onScViolation = (reason: string) => {
        recordVetoedLeg(buildVetoTargetFromPick(sc, headers, rowMap, candidates, reason));
      };
      checkText(sc.note, sideHint, onScViolation, false);
      checkText(sc.reason, sideHint, onScViolation, false);
      checkText(sc.summary, sideHint, onScViolation, false);
    }
    if (Array.isArray(proposal.components)) {
      for (const comp of proposal.components) {
        if (!comp || typeof comp !== 'object' || !comp.props) continue;
        if (comp.type === 'InsightList' && Array.isArray(comp.props.insights)) {
          for (const ins of comp.props.insights) {
            checkText(typeof ins === 'string' ? ins : ins?.message);
          }
        } else if (comp.type === 'MetricCard' && typeof comp.props.subtitle === 'string') {
          checkText(comp.props.subtitle);
        } else if (comp.type === 'DataTable' && Array.isArray(comp.props.rows)) {
          const isRecs = isRecommendationTable(comp);
          for (const row of comp.props.rows) {
            if (!row || typeof row !== 'object') continue;
            if (isRecs && vetoedTargets.length > 0) {
              const matched = vetoedTargets.find(t => dataTableRowMatchesTarget(row, t));
              if (matched) {
                addViolation(
                  'vetoed_leg_kept',
                  `Vetoed leg (${matched.rowId || matched.teamLabel || 'pick'}) must be removed from ${comp.props.title || 'DataTable'}.`
                );
              }
            }
            for (const val of Object.values(row)) {
              if (typeof val === 'string') checkText(val, undefined, undefined, false);
            }
          }
        }
      }
    }
  }

  const premiseAudit = auditCriticPremiseContradictions(proposal, combinedEvidenceInput, slateText, {
    headers,
    skipRowSideCheck: options?.skipRowSideCheck,
    staleMarketEventIds: collectStaleMarketEventIds(options?.marketToolRecords),
    ...(options?.riskProfile ? { riskProfile: options.riskProfile } : {}),
    ...(options?.allowParlay !== undefined ? { allowParlay: options.allowParlay } : {}),
    ...(options?.task ? { task: options.task } : {})
  });
  if (!premiseAudit.pass) {
    for (const f of premiseAudit.flags) {
      if (!flags.includes(f)) flags.push(f);
    }
    for (const v of premiseAudit.violations) {
      if (!violations.includes(v)) violations.push(v);
    }
    if (Array.isArray(premiseAudit.vetoedLegs)) {
      for (const leg of premiseAudit.vetoedLegs) recordVetoedLeg(leg);
    }
    if (Array.isArray(premiseAudit.vetoedClaims)) {
      recordClaims(premiseAudit.vetoedClaims);
    }
  }

  if (typeof proposal === 'object' && Array.isArray(proposal.picks) && proposal.picks.length >= 2) {
    const resolvedTiers: Array<RowPriceTier | undefined> = proposal.picks.map((pk: any) => {
      const rawRow = pk && typeof pk === 'object' ? (pk.row ?? pk.rowId ?? pk.id) : undefined;
      let rid = typeof rawRow === 'string' && /^R\d+$/i.test(rawRow.trim()) ? rawRow.trim().toUpperCase() : undefined;
      if (!rid) {
        const text = typeof pk === 'string'
          ? pk
          : [pk?.side, pk?.pick, pk?.selection, pk?.team].filter((v): v is string => typeof v === 'string').join(' ');
        const m = text.match(/\b(R\d+)\b/i);
        if (m) rid = rxGroup(m, 1).toUpperCase();
      }
      return rid ? rowMap.get(rid)?.priceTier : undefined;
    });
    if (resolvedTiers.every((tier): tier is RowPriceTier => tier === 'taxed')) {
      addViolation(
        'all_taxed_parlay_blocked',
        `all_taxed_parlay_blocked: Parlay stacks ${proposal.picks.length} price=taxed legs with zero price=value or price=fair anchors.`
      );
    }
  }

  const mergedLegs = mergeVetoedLegTargets(detectedVetoedLegs);
  const mergedClaims = mergeVetoedClaims(detectedVetoedClaims);

  if (violations.length > 0) {
    return {
      pass: false,
      violations,
      flags,
      feedback: `Veto (GROUNDING): ${violations.join(' ')}`,
      ...(mergedLegs.length > 0 ? { vetoedLegs: mergedLegs } : {}),
      ...(mergedClaims.length > 0 ? { vetoedClaims: mergedClaims } : {})
    };
  }

  return { pass: true, violations: [], flags: [] };
}
