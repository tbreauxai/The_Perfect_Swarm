import type { ShadowAgentConfig } from './adapter.ts';
import type { ShadowLessonsSummary } from './lessons.ts';

export type ShadowSeatId = 'a1' | 'a2' | 'critic' | 'manager';
export type ShadowSeatStatus = 'ok' | 'invalid' | 'error' | 'skipped';
export type ShadowFinalStatus = 'ok' | 'no_play' | 'failed';

export interface ShadowValidation {
  ok: boolean;
  error?: string;
  synthesized?: boolean;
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
  error?: string;
}

export interface ShadowErrorEntry {
  seat?: ShadowSeatId;
  role?: string;
  attempt?: number;
  message: string;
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
