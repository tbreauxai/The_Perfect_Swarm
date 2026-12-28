import type { ShadowAgentConfig } from './adapter.ts';
import type { ShadowLessonsSummary } from './lessons.ts';
import type { SeatFitRecord } from '../../src/swarm/promptFitPolicy.ts';
import type { RowLineMovement } from '../../src/swarm/tools/marketRowBinding.ts';
import type { ProviderLimiterReport } from '../../src/swarm/providers/limiter.ts';
import type { ProbabilityCalibrationResult } from '../../src/swarm/feedback/probabilityCalibration.ts';
import type { EngineVetoLegResult } from './engineVeto.ts';

export type ShadowSeatFit = SeatFitRecord;

export type ShadowSeatId = 'a1' | 'a2' | 'critic' | 'manager';
export type ShadowSeatStatus = 'ok' | 'invalid' | 'error' | 'skipped';
export type ShadowFinalStatus = 'ok' | 'no_play' | 'failed';
export type ShadowSeatErrorCode = 'all_providers_exhausted';

export interface ShadowProviderFailure {
  seat: ShadowSeatId;
  provider: string;
  model: string;
  status: number | null;
  attempt: number;
  kind: 'capacity' | 'unfit' | 'invalid_output' | 'timeout' | 'error' | 'hard_error';
  reason: string;
  /** Seat page count that shaped the provider call timeout budget (timeout failures). */
  pages?: number;
  /** Page-aware provider call timeout budget used, in ms (timeout failures). */
  timeoutBudgetMs?: number;
}

export interface ShadowContractViolation {
  code: string;
  message: string;
  rows?: string[];
}

export interface ShadowFallbackRecord {
  seat: ShadowSeatId;
  attempt: number;
  kind: 'initial' | 'repair' | 'manager';
  originalProvider: string;
  originalModel: string;
  fallbackProvider: string;
  fallbackModel: string;
  status: number | null;
  error: string | null;
  reason: string | null;
  trigger: string;
}

export interface ShadowDiversityOverlap {
  model: string;
  seats: ShadowSeatId[];
  providers: string[];
}

export interface ShadowDiversityDegradation {
  degraded: true;
  reason: string;
  overlaps: ShadowDiversityOverlap[];
}

export type ShadowCriticVerdict = 'approve' | 'veto' | 'risk';

export type ShadowCriticLineStatus =
  | 'matched'
  | 'steam_against_leg'
  | 'stale_line_date'
  | 'stale_line_mismatch'
  | 'stale_line_missing'
  | 'stale_line_age_unavailable';

export interface ShadowCriticLineCheck {
  status: ShadowCriticLineStatus;
  movement: 'none' | 'for' | 'against' | 'unknown';
  rowLine: string;
  sourceLine: string | null;
  sourceAsOf: string | null;
  reason: string;
}

export interface ShadowCriticRowTaskEntry {
  row: string;
  market: string;
  side: string;
  label: string;
  analystReason: string;
  analystReasons: Array<{ seat: string; reason: string }>;
  lineCheck?: ShadowCriticLineCheck;
  lineMovement?: RowLineMovement;
  engineVeto?: EngineVetoLegResult;
}

export interface ShadowSeatFreshnessStats {
  thresholdMinutes: number;
  rowsInBoard: number;
  droppedForFreshness: number;
  droppedRowIds: string[];
  proposalRowsDropped: number;
  oldestLineAgeMinutes: number | null;
  newestLineAgeMinutes: number | null;
  oldestEligibleLineAgeMinutes: number | null;
  newestEligibleLineAgeMinutes: number | null;
  ageUnavailableRows: number;
  steamCount: number;
  missingOpeningLineCount: number;
}

export interface ShadowRunFreshnessSummary {
  thresholdMinutes: number;
  referenceTime: string | null;
  rowsInBoard: number;
  droppedForFreshness: number;
  staleRowIds: string[];
  ageUnavailableRowIds: string[];
  staleReasons: Array<{ rowId: string; ageStatus: string; reason: string }>;
  oldestLineAgeMinutes: number | null;
  newestLineAgeMinutes: number | null;
  oldestEligibleLineAgeMinutes: number | null;
  newestEligibleLineAgeMinutes: number | null;
  ageUnavailableRows: number;
  steamCount: number;
  steamUnavailableCount: number;
  steamUnavailableReasons: Array<{ rowId: string; reason: string }>;
  missingOpeningLineCount: number;
}

export interface ShadowSteamSummary {
  thresholdPoints: number;
  thresholdMoneyline: number;
  windowMinutes: number;
  rowsInBoard: number;
  steamCount: number;
  steamRowIds: string[];
  steamForLegCount: number;
  steamForLegRowIds: string[];
  steamAgainstLegCount: number;
  steamAgainstLegRowIds: string[];
  steamUnavailableCount: number;
  steamUnavailableRowIds: string[];
  steamUnavailableReasons: Array<{ rowId: string; reason: string }>;
  missingOpeningLineCount: number;
  missingOpeningLineRowIds: string[];
}

export interface ShadowCriticVerdictCounts {
  approve: number;
  veto: number;
  risk: number;
}

export interface ShadowCriticLineGuardAdjustment {
  row: string;
  from: ShadowCriticVerdict;
  to: ShadowCriticVerdict;
  action:
    | 'cleared_false_movement_veto'
    | 'relabeled_stale_line'
    | 'vetoed_stale_line'
    | 'vetoed_steam_against_leg'
    | 'relabeled_steam_against_leg'
    | 'vetoed_engine_veto'
    | 'relabeled_engine_veto';
  basis: string;
  note: string;
}

export interface ShadowCriticRowVerdict {
  row: string;
  verdict: ShadowCriticVerdict;
  note: string;
}

export interface ShadowCriticVerdictScorecard {
  seat: string;
  verdicts: ShadowCriticRowVerdict[];
  key_risk?: string;
  confidence?: number;
  status?: 'ok' | 'no_play';
}

export interface ShadowCriticPromptDigest {
  chars: number;
  sha256: string;
  preview: string;
  tail?: string;
}

export interface ShadowCriticRequestDigest {
  source: 'provider' | 'agent' | 'planned';
  provider: string;
  model: string;
  maxTokens: number | null;
  bodySha256: string;
  shortDigest: string;
  bodyBytes: number;
  systemPrompt: ShadowCriticPromptDigest;
  userPrompt: ShadowCriticPromptDigest;
  responseFormat: unknown;
  responseFormatType: string | null;
  responseFormatName?: string;
  responseFormatStrict?: boolean;
  responseSchemaSha256?: string | null;
  schemaRowEnum?: string[];
  schemaVerdictEnum?: string[];
  taskPresent: boolean;
  taskRows: string[];
  verdictOutputFormatPresent: boolean;
  legacyScorecardFormatPresent: boolean;
  enumeratedSystemInstruction: boolean;
}

export interface ShadowCriticSeatAnswer {
  seat: ShadowSeatId;
  role: string;
  provider: string;
  model: string;
  source: 'primary' | 'fallback';
  fallbackIndex?: number;
}

export interface ShadowCriticSeatTrial {
  provider: string;
  model: string;
  source: 'primary' | 'fallback';
  status: ShadowSeatStatus;
  attempts: number;
  violationCodes?: string[];
  error?: string;
}

export interface ShadowValidation {
  ok: boolean;
  error?: string;
  synthesized?: boolean;
  /** Critic-only: true when a legacy `picks` reply was coerced to ordered verdicts. */
  coercedFromLegacy?: boolean;
  /** Critic-only: structured contract or schema violations for this attempt. */
  violations?: ShadowContractViolation[];
  /** Critic-only: short codes for violations. */
  violationCodes?: string[];
}

export interface ShadowAttempt {
  attempt: number;
  kind: 'initial' | 'repair' | 'manager';
  provider: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  rawText: string;
  parsedJson: unknown;
  validation: ShadowValidation;
  /** Critic-only: raw picks returned by the model for this attempt (old free-pick shape audit). */
  rawPicks?: unknown[];
  /** Critic-only: raw verdict entries returned by the model for this attempt. */
  rawVerdicts?: unknown[];
  /** Critic-only: true when a legacy `picks` reply was coerced to ordered verdicts. */
  coercedFromLegacy?: boolean;
  /** Critic-only: digest of the exact request body handed to the provider for this attempt. */
  criticRequest?: ShadowCriticRequestDigest;
  /** Critic-only: structured violations for this attempt. */
  violations?: ShadowContractViolation[];
  /** Critic-only: short codes for this attempt's violations. */
  violationCodes?: string[];
  /** Provider fallbacks triggered during this attempt. */
  fallbacks?: ShadowFallbackRecord[];
  /** First fallback trigger for quick access. */
  fallback?: ShadowFallbackRecord;
  /** How the model capability layer fitted this seat content to the model. */
  fit?: ShadowSeatFit;
  error?: string;
}

export interface ShadowSeatReport {
  seat: ShadowSeatId;
  role: string;
  order: number;
  /** Actual provider/model from the last completed (or attempted) provider call. */
  provider: string;
  model: string;
  configuredProvider: string;
  configuredModel: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number;
  rawText: string;
  parsedJson: unknown;
  validation: ShadowValidation;
  repaired: boolean;
  status: ShadowSeatStatus;
  attempts: ShadowAttempt[];
  /** Critic-only: exact cited row shortlist given to the Critic. */
  citedRows?: string[];
  /** Critic-only: server-enumerated row task given to the Critic. */
  criticTask?: ShadowCriticRowTaskEntry[];
  /** Critic-only: raw picks from the final attempt (old free-pick shape audit). */
  rawPicks?: unknown[];
  /** Critic-only: raw verdict entries from the final attempt. */
  rawVerdicts?: unknown[];
  /** Critic-only: true when the final scorecard came from coercing a legacy `picks` reply. */
  coercedFromLegacy?: boolean;
  /** Critic-only: digest of the exact request body for the seat that answered. */
  criticRequest?: ShadowCriticRequestDigest;
  /** Which provider/model actually produced the valid seat answer (analyst, critic, or manager). */
  answeredBy?: ShadowCriticSeatAnswer;
  /** Critic-only: every critic seat tried, in order, with its outcome. */
  triedCriticSeats?: ShadowCriticSeatTrial[];
  /** Critic-only: structured violations from the final attempt. */
  violations?: ShadowContractViolation[];
  /** Critic-only: short codes for the final attempt's violations. */
  violationCodes?: string[];
  /** Provider fallbacks triggered across this seat's attempts. */
  fallbacks?: ShadowFallbackRecord[];
  /** First fallback trigger for quick access. */
  fallback?: ShadowFallbackRecord;
  /** How the model capability layer fitted this seat content to the model. */
  fit?: ShadowSeatFit;
  /** Per-seat line freshness counts and line age range that went into the board. */
  freshness?: ShadowSeatFreshnessStats;
  /** Named terminal error code when the seat failed for a specific reason. */
  errorCode?: ShadowSeatErrorCode;
  /** Per-provider failures recorded while trying this seat (capacity, unfit, timeout, invalid output, error, hard error). */
  providerFailures?: ShadowProviderFailure[];
  error?: string;
}

export interface ShadowErrorEntry {
  seat?: ShadowSeatId;
  role?: string;
  attempt?: number;
  message: string;
  /** Named error state, e.g. all_providers_exhausted. */
  errorCode?: ShadowSeatErrorCode;
  /** Per-provider failure reasons for a named exhaustion error. */
  providerFailures?: ShadowProviderFailure[];
  /** Critic-only: violation codes from the failed attempt. */
  violationCodes?: string[];
  /** Critic-only: raw picks from the failed attempt (old free-pick shape audit). */
  rawPicks?: unknown[];
  /** Critic-only: raw verdict entries from the failed attempt. */
  rawVerdicts?: unknown[];
}

export interface ShadowSnapshotSummary {
  task: string;
  eventIds: string[];
  dataBytes: number;
  games: number;
  rows: number;
  scorecardMode: boolean | null;
  allowParlay?: boolean;
  allowSameGame?: boolean;
  domain?: string;
  domains?: string[];
  agents: ShadowAgentConfig[];
}

export interface ShadowConsensusRecord {
  overlap: number;
  overlapRows: string[];
  a1Rows: string[];
  a2Rows: string[];
  level: 'none' | 'low' | 'full';
  reason: 'no_shared_proposer_rows' | 'low_proposer_row_overlap' | 'full_proposer_row_overlap';
  approvedRowIds: string[];
  approvedRowsByProposer: {
    a1Only: string[];
    a2Only: string[];
    both: string[];
  };
  criticBlanketVeto: boolean;
  criticVerdictCounts: ShadowCriticVerdictCounts;
  criticBlanketVetoReasonCounts: Record<string, number>;
  criticLineGuardAdjustments: ShadowCriticLineGuardAdjustment[];
  /** Number of Critic-approved rows available to the Manager. */
  approvedRowCount: number;
  /** Number of legs in the final enforced Manager response. */
  managerSelectedLegCount: number;
  managerSelectedRowIds: string[];
  /** Target leg count after adaptive reduction. */
  targetLegCount: number | null;
  /** Requested leg count before adaptive reduction. */
  requestedLegCount: number | null;
  /** True when SHADOW_ADAPTIVE_LEG_COUNT reduced the target below the request. */
  adaptiveLegCount: boolean;
  legCountReason: 'insufficient_approved_legs' | 'manager_unapproved_pick' | 'adaptive_leg_count' | null;
  /** Manager picks rejected by the contract, with the rejection reason. */
  rejectedPickIds: Array<{ row: string | null; reason: string }>;
  managerOutcome: 'not_run' | 'ok' | 'no_play' | 'failed';
  noPlayCause: 'no_approved_rows' | 'insufficient_approved_legs' | 'manager_unapproved_pick' | 'manager_pass' | null;
  noPlayReason: string | null;
  managerConsensusClaimRejected: boolean;
  managerConsensusClaim: string | null;
}

export interface ShadowRunReport {
  tool: 'shadow-swarm';
  runId: string;
  snapshotId: string | null;
  inputKind: 'snapshot_export' | 'raw_request';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  seatOrder: ShadowSeatId[];
  parallelGroups: ShadowSeatId[][];
  snapshot: ShadowSnapshotSummary;
  seats: ShadowSeatReport[];
  finalStatus: ShadowFinalStatus;
  finalManagerResult: unknown;
  errors: ShadowErrorEntry[];
  lessons: ShadowLessonsSummary;
  /** Provider fallback triggers across all seats and attempts. */
  fallbacks: ShadowFallbackRecord[];
  /** Proposer row overlap, critic approvals, and Manager outcome signal. */
  consensus?: ShadowConsensusRecord;
  /** Board-wide line freshness age range and reference time. */
  freshness?: ShadowRunFreshnessSummary;
  /** Board-wide steam counts and rows with a named missing opening line. */
  steam?: ShadowSteamSummary;
  /** True when two proposing seats ended on the same actual model. */
  degradedDiversity: boolean;
  /** Explanation and model overlap when degradedDiversity is true. */
  degradedDiversityDetail?: ShadowDiversityDegradation;
  /** Per-provider call counts, cap hits, cooldowns and named route status. */
  providerReport?: ProviderLimiterReport;
  /** Raw and calibrated Manager parlay probability provenance; unavailable entries name the reason. */
  probabilityCalibration?: ProbabilityCalibrationResult | null;
}
