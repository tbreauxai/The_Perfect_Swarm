import type { ShadowAgentConfig } from './adapter.ts';
import type { ShadowLessonsSummary } from './lessons.ts';

export type ShadowSeatId = 'a1' | 'a2' | 'critic' | 'manager';
export type ShadowSeatStatus = 'ok' | 'invalid' | 'error' | 'skipped';
export type ShadowFinalStatus = 'ok' | 'no_play' | 'failed';

export interface ShadowContractViolation {
  code: string;
  message: string;
  rows?: string[];
}

export interface ShadowValidation {
  ok: boolean;
  error?: string;
  synthesized?: boolean;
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
  /** Critic-only: raw picks returned by the model for this attempt. */
  rawPicks?: unknown[];
  /** Critic-only: structured violations for this attempt. */
  violations?: ShadowContractViolation[];
  /** Critic-only: short codes for this attempt's violations. */
  violationCodes?: string[];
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
  /** Critic-only: raw picks from the final attempt. */
  rawPicks?: unknown[];
  /** Critic-only: structured violations from the final attempt. */
  violations?: ShadowContractViolation[];
  /** Critic-only: short codes for the final attempt's violations. */
  violationCodes?: string[];
  error?: string;
}

export interface ShadowErrorEntry {
  seat?: ShadowSeatId;
  role?: string;
  attempt?: number;
  message: string;
  /** Critic-only: violation codes from the failed attempt. */
  violationCodes?: string[];
  /** Critic-only: raw picks from the failed attempt. */
  rawPicks?: unknown[];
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
}
