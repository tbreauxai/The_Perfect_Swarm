/**
 * Dependency-free wire contract definitions for The_Perfect_Swarm <-> DuelOdds.
 * Node 22 strip-only TypeScript compatible (plain const as const, export type, export interface).
 */

export const CONTRACT_VERSION = 1 as const;

export const SCORECARD_ROW_ID = /^R\d+$/;

/**
 * R# row labels are slate-local. Recalled lessons must not pass them to a new slate.
 * Replace each label with a neutral historical marker instead of dropping the lesson.
 */
export const STALE_ROW_REFERENCE_REPLACEMENT = 'prior-slate row';
const STALE_ROW_REFERENCE_PATTERN = /\bR\d+\b/gi;

export function sanitizeStaleRowReferences(
  text: string,
  replacement: string = STALE_ROW_REFERENCE_REPLACEMENT
): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  return text.replace(STALE_ROW_REFERENCE_PATTERN, replacement);
}

export const HISTORY_CONTEXT_SECTIONS = [
  'game',
  'venue',
  'form',
  'h2h',
  'injuries',
  'weather',
  'odds'
] as const;

export const HISTORY_OPTIONAL_CONTEXT = ['lessons'] as const;

export const HISTORY_PURPOSES = ['parlay', 'bet-chat', 'morning'] as const;

export type HistoryContextSectionKey = (typeof HISTORY_CONTEXT_SECTIONS)[number];
export type HistoryOptionalContextKey = (typeof HISTORY_OPTIONAL_CONTEXT)[number];
export type HistoryPurpose = (typeof HISTORY_PURPOSES)[number];

export const MAX_RETRIEVAL_GROUPS = 4;
export const MAX_UNIQUE_EVENTS = 20;
/** Full-slate board requests may carry up to this many root eventIds (no retrievalContext envelope). */
export const MAX_SLATE_EVENTS = 64;
export const MAX_UNIQUE_ENTITIES = 40;
export const MAX_ENVELOPE_METADATA_BYTES = 4096;
export const MAX_REQUEST_ID_LENGTH = 128;
export const MAX_ID_BYTE_LENGTH = 128;
export const MAX_SPORT_BYTE_LENGTH = 64;
export const PUBLIC_DUELODDS_APP_ID = 'duelodds';

export const WIRE_CONTRACT_DRIFT = {
  hardCap: 4096,
  clientBound: 3072,
  safe: 2800,
  slimSwarmRequestOmits: ['asOf', 'purpose', 'snapshotRefs'] as const
} as const;

export interface RetrievalContextGroup {
  sport: string;
  date: string;
  eventIds: string[];
  entityIds?: string[];
}

export interface RetrievalContextEnvelope {
  version: 1;
  requestId?: string;
  purpose?: HistoryPurpose;
  asOf?: string;
  groups: RetrievalContextGroup[];
  requiredContext?: HistoryContextSectionKey[];
  optionalContext?: HistoryOptionalContextKey[];
}

export interface SnapshotRef {
  event_id: string;
  game_date: string;
  sport: string;
  snapshot_id: string;
  content_hash: string;
}

export interface TrustedRetrievalScope {
  callerAppId: string;
  asOf: string;
  asOfMs: number;
  requestReceivedAt: string;
  requestReceivedAtMs: number;
  requestId?: string;
  purpose?: HistoryPurpose;
  groups: RetrievalContextGroup[];
  eventIds: string[];
  entityIds: string[];
  sport?: string;
  date?: string;
  requiredContext: HistoryContextSectionKey[];
  optionalContext: HistoryOptionalContextKey[];
  snapshotRefs: SnapshotRef[];
  hasExplicitRetrievalContext: boolean;
  usesContextStore: boolean;
}

export type RetrievalScopeValidationResult =
  | {
      ok: true;
      scope: TrustedRetrievalScope;
      retrievalContext?: RetrievalContextEnvelope;
      snapshotRefs?: SnapshotRef[];
      status?: 400;
      error?: string;
      reason?: string;
    }
  | {
      ok: false;
      status: 400;
      error: string;
      reason: string;
    };

export const ALLOWED_ENVELOPE_KEYS = new Set<string>([
  'version',
  'requestId',
  'purpose',
  'asOf',
  'groups',
  'requiredContext',
  'optionalContext',
  'snapshotRefs'
]);

export const ALLOWED_GROUP_KEYS = new Set<string>(['sport', 'date', 'eventIds', 'entityIds']);

export const ALLOWED_SNAPSHOT_REF_KEYS = new Set<string>([
  'event_id',
  'game_date',
  'sport',
  'snapshot_id',
  'content_hash'
]);

export const SLIM_PAYLOAD_VERSION = 'slim-v1' as const;

export interface SlimSwarmRequest {
  payload: typeof SLIM_PAYLOAD_VERSION;
  task: string;
  date: string;
  eventIds: string[];
  sport: string;
}

export const SEED_MANIFEST_VERSION = 'v2-seed' as const;

export interface SeedManifestPricing {
  selection: string;
  book_odds: number;
  fair_prob: number;
  line?: number;
}

export interface SeedManifestFlags {
  is_dome: boolean;
  hours_to_kickoff: number;
  has_active_injury_tags: boolean;
}

export interface SeedManifest {
  manifest_version: typeof SEED_MANIFEST_VERSION;
  candidate_id: string;
  game_id: string;
  sport: string;
  market_type: string;
  pricing: SeedManifestPricing;
  flags: SeedManifestFlags;
  available_tools: string[];
  task?: string;
  settings?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface VerdictV1SeatVote {
  seat: string;
  /** Probability for the side this seat picked (`side`). */
  prob: number;
  weight?: number;
  side?: string | null;
  homeProbability?: number;
  awayProbability?: number;
}

export interface VerdictV1Pick {
  row: string | null;
  eventId: string | null;
  side: string | null;
  market: string | null;
  line: number | string | null;
  /** Optional additive signals. Older clients ignore them; absent means "no signal". */
  ensembleProb?: number;
  /** Side that `ensembleProb` refers to when the ensemble pooled a side pick. */
  ensembleSide?: string | null;
  /** [low, high], same tuple shape as mathGrounding's ci95. */
  ci95?: [number, number];
  /** Per-seat probabilities; `proposingSeats` can be derived from this list. */
  seatVotes?: VerdictV1SeatVote[];
  /** 0..4 aligned dossier pillars. */
  alignedPillars?: 0 | 1 | 2 | 3 | 4;
  /** Seat names only; use `seatVotes` when probabilities are available. */
  proposingSeats?: string[];
}

export interface VerdictV1VetoedLeg {
  row: string | null;
  eventId: string | null;
  reason: string;
}

export type VerdictOutcome = 'critic_unavailable' | 'critic_veto';

export interface VerdictV1 {
  // v1 stays backward compatible: every new pick field is optional.
  picks: VerdictV1Pick[];
  vetoedLegs: VerdictV1VetoedLeg[];
  criticApproved: boolean;
  wageringPass: boolean;
  contractVersion: typeof CONTRACT_VERSION;
  /** Explicit fail-closed cause: outage is critic_unavailable, never critic_veto. */
  outcome?: VerdictOutcome;
  /** Provider/model and reason when the critic did not answer. */
  reasons?: string[];
}

export const WIRE_CONTRACT_V1_DESCRIPTOR = {
  version: 'wire-contract-v1',
  contractVersion: CONTRACT_VERSION,
  rowIdPattern: '^R\\d+$',
  payloadVersions: {
    slim: SLIM_PAYLOAD_VERSION,
    seedManifest: SEED_MANIFEST_VERSION
  },
  caps: {
    MAX_RETRIEVAL_GROUPS,
    MAX_UNIQUE_EVENTS,
    MAX_SLATE_EVENTS,
    MAX_UNIQUE_ENTITIES,
    MAX_ENVELOPE_METADATA_BYTES,
    MAX_REQUEST_ID_LENGTH,
    MAX_ID_BYTE_LENGTH,
    MAX_SPORT_BYTE_LENGTH
  },
  drift: {
    hardCap: WIRE_CONTRACT_DRIFT.hardCap,
    clientBound: WIRE_CONTRACT_DRIFT.clientBound,
    safe: WIRE_CONTRACT_DRIFT.safe,
    slimSwarmRequestOmits: [...WIRE_CONTRACT_DRIFT.slimSwarmRequestOmits]
  },
  allowedEnvelopeKeys: Array.from(ALLOWED_ENVELOPE_KEYS),
  allowedGroupKeys: Array.from(ALLOWED_GROUP_KEYS),
  allowedSnapshotRefKeys: Array.from(ALLOWED_SNAPSHOT_REF_KEYS),
  historyContextSections: [...HISTORY_CONTEXT_SECTIONS],
  historyOptionalContext: [...HISTORY_OPTIONAL_CONTEXT],
  historyPurposes: [...HISTORY_PURPOSES]
} as const;
