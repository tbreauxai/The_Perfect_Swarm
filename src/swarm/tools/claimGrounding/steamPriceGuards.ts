/**
 * Steam and price guard enforcement.
 *
 * Split out of tools/claimGrounding.ts; behaviour is unchanged.
 */

import { parseGameHeaders } from '../../context/gameHeaders.ts';
import type { GameHeader } from '../../context/gameHeaders.ts';
import { extractAuthoritativeInjuries } from '../injuryAttribution.ts';
import { extractRowOptions } from '../marketRowBinding.ts';
import type { RowOptionEntry, RowPriceTier } from '../marketRowBinding.ts';

import { auditClaimGrounding } from './claimGroundingAudit.ts';
import { extractSuccessfulEvidenceText } from './evidenceNumeric.ts';
import type { GroundingAuditResult, VetoedLegTarget } from './groundingRules.ts';
import { rxGroup } from './groundingRules.ts';
import { buildTeamDescriptors } from './teamDescriptors.ts';
import { buildVetoTargetFromPick, stripVetoedLegsFromParlayText } from './vetoRewrites.ts';
import { normalizePassIfAllLegsVetoed } from './vetoText.ts';
export interface SteamAndPriceEnforcementResult<T = any> {
  report: T;
  applied: boolean;
  outcome: 'unchanged' | 'downgraded_to_single' | 'pruned_partial' | 'failed_closed_pass';
  audit: GroundingAuditResult;
  droppedLegs: VetoedLegTarget[];
}

function extractNormalizedRowIdFromPick(pk: any): string | undefined {
  if (!pk) return undefined;
  if (typeof pk === 'string') {
    const m = pk.match(/\b(R\d+)\b/i);
    return m ? rxGroup(m, 1).toUpperCase() : undefined;
  }
  if (typeof pk !== 'object') return undefined;
  for (const raw of [pk.row, pk.rowId, pk.id]) {
    if (typeof raw === 'string') {
      const m = raw.trim().match(/\b(R\d+)\b/i);
      if (m) return rxGroup(m, 1).toUpperCase();
    }
  }
  const sideText = [pk.side, pk.pick, pk.selection, pk.team]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');
  const m = sideText.match(/\b(R\d+)\b/i);
  return m ? rxGroup(m, 1).toUpperCase() : undefined;
}

/**
 * Deterministic enforcer:
 * - Drops any leg failing `neutral_steam_misread` / `taxed_late_steam_chase` / leg grounding.
 * - Blocks stacking >= 2 `price=taxed` legs with zero `price=value`/`price=fair` legs:
 *   downgrades to the single highest-confidence cleanly grounded leg (as a standard single wager,
 *   never a "1-leg parlay"), or fails closed to `picks: []`, `wageringPass: true` when no leg
 *   is cleanly grounded.
 */
export function enforceSteamAndPriceGuards<T extends Record<string, any>>(
  report: T,
  evidenceText: string,
  slateText?: string,
  options?: {
    headers?: GameHeader[];
    rowMap?: Map<string, RowOptionEntry>;
    vetoTexts?: string[];
    vetoedLegs?: VetoedLegTarget[];
    vetoedClaims?: string[];
    curatedDossier?: string | { sections?: Array<{ tool?: string; event_id?: string; summary?: string }> };
    seatScorecards?: any[];
  }
): SteamAndPriceEnforcementResult<T> {
  const fullAudit = auditClaimGrounding(report, evidenceText, slateText, options);
  if (!report || typeof report !== 'object' || !Array.isArray(report.picks) || report.picks.length === 0) {
    return {
      report,
      applied: false,
      outcome: 'unchanged',
      audit: fullAudit,
      droppedLegs: []
    };
  }

  const headers = options?.headers && options.headers.length > 0
    ? options.headers
    : parseGameHeaders(slateText);
  const rowMap = options?.rowMap ?? extractRowOptions([slateText], headers);

  const originalPicks = [...report.picks];
  const resolvedTiers = originalPicks.map((pk: any) => {
    const rid = extractNormalizedRowIdFromPick(pk);
    return rid ? rowMap.get(rid)?.priceTier : undefined;
  });
  const allTaxedParlay =
    originalPicks.length >= 2 &&
    resolvedTiers.every((tier): tier is RowPriceTier => tier === 'taxed');

  const steamOrPriceFlags = new Set([
    'neutral_steam_misread',
    'taxed_late_steam_chase',
    'all_taxed_parlay_blocked',
    'contra_market_signal',
    'contra_injury_signal'
  ]);
  const hasSteamOrPriceFlag = fullAudit.flags.some(f => steamOrPriceFlags.has(f));

  if (!allTaxedParlay && !hasSteamOrPriceFlag) {
    return {
      report,
      applied: false,
      outcome: 'unchanged',
      audit: fullAudit,
      droppedLegs: []
    };
  }

  const successfulEvidence = extractSuccessfulEvidenceText(evidenceText);
  const outInjuries = extractAuthoritativeInjuries(successfulEvidence, slateText)
    .filter(inj => /^(?:OUT|IR|INJURED\s+RESERVE|SUSPENDED)$/i.test(inj.status));
  const candidates = buildTeamDescriptors(headers, outInjuries, headers.length > 0 || Boolean(successfulEvidence));

  const cleanPicks: Array<{ pick: any; idx: number }> = [];
  const legReasonsByPick = new Map<any, string[]>();

  originalPicks.forEach((pk, idx) => {
    const singleAudit = auditClaimGrounding(
      {
        picks: [pk],
        ...(typeof report.analysis === 'string' ? { analysis: report.analysis } : {}),
        ...(typeof report.summary === 'string' ? { summary: report.summary } : {})
      },
      evidenceText,
      slateText,
      {
        headers,
        ...(options?.curatedDossier !== undefined ? { curatedDossier: options.curatedDossier } : {})
      }
    );
    if (singleAudit.pass) {
      cleanPicks.push({ pick: pk, idx });
    } else {
      legReasonsByPick.set(pk, singleAudit.violations);
    }
  });

  const buildDropTarget = (pk: any, fallbackReason: string): VetoedLegTarget => {
    const reasons = legReasonsByPick.get(pk);
    const reasonText = (reasons && reasons.length > 0 ? reasons[0] : fallbackReason) || 'Removed by steam/price guard';
    const built = buildVetoTargetFromPick(pk, headers, rowMap, candidates, reasonText);
    const rid = extractNormalizedRowIdFromPick(pk);
    const sideStr = typeof pk === 'string'
      ? pk
      : [pk?.side, pk?.pick, pk?.selection, pk?.team].filter((v): v is string => typeof v === 'string').join(' ').trim();
    if (built) {
      if (sideStr && !built.teamAliases.includes(sideStr.toLowerCase())) {
        built.teamAliases = Array.from(new Set([...built.teamAliases, sideStr.toLowerCase()]));
      }
      return built;
    }
    return {
      ...(rid ? { rowId: rid } : {}),
      ...(sideStr ? { teamLabel: sideStr } : {}),
      teamAliases: sideStr ? [sideStr.toLowerCase()] : [],
      reason: reasonText.slice(0, 140)
    };
  };

  if (cleanPicks.length === 0) {
    const droppedLegs = originalPicks.map(pk => buildDropTarget(pk, 'Failed grounding verification.'));
    const rep = report as Record<string, any>;
    rep.picks = [];
    rep.wageringPass = true;
    rep.pass = true;
    rep.criticApproved = false;
    normalizePassIfAllLegsVetoed(rep, originalPicks.length, true, {
      vetoTexts: [...(options?.vetoTexts || []), ...fullAudit.violations],
      vetoedLegs: droppedLegs,
      seatScorecards: options?.seatScorecards,
      criticApproved: false
    });
    return {
      report,
      applied: true,
      outcome: 'failed_closed_pass',
      audit: fullAudit,
      droppedLegs
    };
  }

  let keptEntries: Array<{ pick: any; idx: number }>;
  if (allTaxedParlay) {
    const sorted = [...cleanPicks].sort((a, b) => {
      const ca = typeof a.pick?.confidence === 'number' && Number.isFinite(a.pick.confidence) ? a.pick.confidence : -1;
      const cb = typeof b.pick?.confidence === 'number' && Number.isFinite(b.pick.confidence) ? b.pick.confidence : -1;
      if (cb !== ca) return cb - ca;
      return a.idx - b.idx;
    });
    const [topEntry] = sorted;
    keptEntries = topEntry ? [topEntry] : [];
  } else {
    keptEntries = cleanPicks;
  }

  const keptSet = new Set(keptEntries.map(e => e.idx));
  const droppedLegs = originalPicks
    .map((pk, idx) => (!keptSet.has(idx) ? buildDropTarget(pk, 'Blocked stacking multiple price=taxed legs.') : null))
    .filter((t): t is VetoedLegTarget => Boolean(t));

  const rep = report as Record<string, any>;
  rep.picks = keptEntries.map(e => e.pick);
  rep.wageringPass = false;
  rep.pass = false;
  if (rep.status === 'no_play') {
    delete rep.status;
  }

  if (droppedLegs.length > 0) {
    const scrubProse = (val: unknown): string => {
      if (typeof val !== 'string' || !val.trim()) return typeof val === 'string' ? val : '';
      let out = stripVetoedLegsFromParlayText(val, droppedLegs);
      if (rep.picks.length === 1) {
        out = out
          .replace(/\b(?:\d+|two|three|four|five|six)\s*[-\s]+leg(?:\s+same[\s-]*game)?\s+parlay\b/gi, 'single-leg play')
          .replace(/\b(?:\d+|two|three|four|five|six)\s+legs\b/gi, '1 leg');
      }
      return out.trim();
    };
    if (typeof rep.summary === 'string') {
      const cleaned = scrubProse(rep.summary);
      if (cleaned) rep.summary = cleaned;
    }
    if (typeof rep.analysis === 'string') {
      const cleaned = scrubProse(rep.analysis);
      if (cleaned) rep.analysis = cleaned;
    }
  }

  return {
    report,
    applied: true,
    outcome: rep.picks.length === 1 ? 'downgraded_to_single' : 'pruned_partial',
    audit: fullAudit,
    droppedLegs
  };
}
