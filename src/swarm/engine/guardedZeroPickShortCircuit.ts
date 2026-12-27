import {
  isCriticSeatLabel,
  isSwarmVerdictV1Enabled,
  syncVerdictV1WithFinalAnalysis
} from "../tools/criticAudit.ts";

const GUARDED_ZERO_PICK_SEATS = ["a1", "a2"] as const;

export const GUARDED_ZERO_PICK_UI_TITLE = "NO PLAY — No Analyst Picks";
export const GUARDED_ZERO_PICK_REASON =
  "Both analyst seats (a1, a2) returned zero picks; Critic and Manager were skipped under verdict_v1.";

function normalizeSeat(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function isInvalidZeroPickReport(report: any): boolean {
  if (!report || typeof report !== "object" || Array.isArray(report)) return true;
  if (report._placeholder === true || report.parseFailed === true) return true;
  if (report.unstructured === true || report.scorecard?.unstructured === true) return true;
  if (
    Array.isArray(report.scorecards) &&
    report.scorecards.some((sc: any) => sc && typeof sc === "object" && sc.unstructured === true)
  ) {
    return true;
  }
  return false;
}

/** Counts every pick-shaped field an analyst report can carry, including scorecard variants. */
export function countReportPickCandidates(report: any): number {
  if (!report || typeof report !== "object" || Array.isArray(report)) return 0;
  let count = 0;
  if (Array.isArray(report.picks)) count += report.picks.length;
  if (report.scorecard?.pick) count += 1;
  if (Array.isArray(report.scorecard?.picks)) count += report.scorecard.picks.length;
  if (Array.isArray(report.scorecard?.parlay?.rows)) count += report.scorecard.parlay.rows.length;
  if (Array.isArray(report.scorecards)) {
    for (const sc of report.scorecards) {
      if (!sc || typeof sc !== "object") continue;
      if (sc.pick) count += 1;
      if (Array.isArray(sc.picks)) count += sc.picks.length;
      if (Array.isArray(sc.parlay?.rows)) count += sc.parlay.rows.length;
    }
  }
  return count;
}

/**
 * L91: Guarded zero-pick short-circuit.
 *
 * Fires only when verdict_v1 is active (SWARM_VERDICT_V1=1|shadow), this is not a
 * morning_judge run, analysts a1 and a2 are both present and healthy, and every
 * non-critic analyst report has zero picks. Any other state keeps the current flow.
 */
export function isGuardedZeroPickShortCircuit(params: {
  analysts?: Array<{ id?: unknown; role?: unknown }>;
  allAnalystReports?: any[][];
  degraded?: string[];
  isMorningJudgeRun?: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  if (params.isMorningJudgeRun) return false;
  if (!isSwarmVerdictV1Enabled(params.env)) return false;

  const analysts = Array.isArray(params.analysts) ? params.analysts : [];
  const allAnalystReports = Array.isArray(params.allAnalystReports) ? params.allAnalystReports : [];
  const findSeatIdx = (seat: string): number =>
    analysts.findIndex((analyst) => normalizeSeat(analyst?.id) === seat);
  const a1Idx = findSeatIdx(GUARDED_ZERO_PICK_SEATS[0]);
  const a2Idx = findSeatIdx(GUARDED_ZERO_PICK_SEATS[1]);
  if (a1Idx < 0 || a2Idx < 0) return false;

  const degradedKeys = new Set(
    (Array.isArray(params.degraded) ? params.degraded : []).map(normalizeSeat).filter(Boolean)
  );
  const seatIsDegraded = (idx: number): boolean => {
    const analyst = analysts[idx];
    const labels = [normalizeSeat(analyst?.id), normalizeSeat(analyst?.role)].filter(Boolean);
    return labels.some((label) => degradedKeys.has(label));
  };
  if (seatIsDegraded(a1Idx) || seatIsDegraded(a2Idx)) return false;

  for (let i = 0; i < analysts.length; i++) {
    const analyst = analysts[i];
    const seatId = normalizeSeat(analyst?.id);
    const seatRole = normalizeSeat(analyst?.role);
    const isCriticSeat = isCriticSeatLabel(seatId) || isCriticSeatLabel(seatRole);
    if (isCriticSeat) continue;

    const reports = (allAnalystReports[i] || []).filter((r: any) => r !== null && r !== undefined);
    if (reports.some((r: any) => isInvalidZeroPickReport(r))) return false;
    if (reports.some((r: any) => countReportPickCandidates(r) > 0)) return false;

    if (i === a1Idx || i === a2Idx) {
      if (reports.length === 0) return false;
    } else if (seatIsDegraded(i)) {
      return false;
    }
  }

  return true;
}

/**
 * Builds the verdict_v1-compatible zero-pick final analysis used by the guarded
 * short-circuit. Top-level picks/verdict fields stay fail-closed and the
 * verdict_v1 envelope is synced immediately.
 */
export function buildGuardedZeroPickFinalAnalysis(): Record<string, any> {
  const rep: Record<string, any> = {
    ui_title: GUARDED_ZERO_PICK_UI_TITLE,
    summary: GUARDED_ZERO_PICK_REASON,
    analysis: GUARDED_ZERO_PICK_REASON,
    reason: GUARDED_ZERO_PICK_REASON,
    picks: [],
    components: [],
    pass: true,
    status: "no_play",
    wageringPass: true,
    criticApproved: false,
    zeroPickShortCircuit: true,
    verified: false,
    verificationSkipped: true,
    verificationSkipReason: 'zero_pick_short_circuit',
    verification: {
      success: false,
      skipped: true,
      skipReason: 'zero_pick_short_circuit',
      detail: 'Deep verification skipped: zero_pick_short_circuit (both analyst seats returned zero picks).',
      reasons: ['Deep verification skipped: zero_pick_short_circuit.']
    }
  };
  return syncVerdictV1WithFinalAnalysis(rep);
}
