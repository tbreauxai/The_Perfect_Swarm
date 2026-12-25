import type { SeedManifest } from '../server/slimPayload.ts';
import type { SeatFitRecord } from '../promptFitPolicy.ts';

const MAX_RUN_DEBUG_RECORDS = 10;
const MAX_TOOL_RESULTS = 32;

/** v2 adds the seed manifest and structured per-seat/run tool results. */
export const RUN_DEBUG_SCHEMA_VERSION = 2;

export interface RunDebugToolResult {
  tool: string;
  success: boolean;
  /** Trimmed the same way `toolResultsSent` blocks are trimmed. */
  summary: string;
}

export interface RunDebugToolResultInput {
  tool: string;
  success?: boolean;
  summary: string;
}

export interface RunDebugEdit {
  check: string;
  before?: string;
  after?: string;
  reason: string;
}

export interface RunDebugVerdict {
  pass: boolean;
  flags?: string[];
}

export interface RunDebugSeatRecord {
  seat: string;
  role: string;
  provider: string;
  model?: string;
  promptChars: number;
  limitChars: number;
  headerChars?: number;
  headerBudget?: number;
  pricedHeaders?: number;
  postFailoverProvider?: string;
  postFailoverLimitChars?: number;
  toolResultsSent?: string;
  /** Real tool results this seat used: name, success flag and summary. */
  toolResults?: RunDebugToolResult[];
  outputDigest?: string;
  verdict?: RunDebugVerdict;
  droppedBlocks: string[];
  /** How the model capability layer fitted this seat content to its model. */
  fit?: SeatFitRecord;
  edits: RunDebugEdit[];
}

export interface RunDebugLearningSummary {
  lessonsSeen: number;
  proposalsMade: number;
  lessonsProcessed: number;
  lessonsFailed: number;
  /** Shadow proposals the optimizer holds for this app after the pass. */
  proposalCount?: number;
  /** Parameters of the newest shadow proposal. */
  latestProposal?: Record<string, number>;
}

export interface RunDebugRecord {
  /** Absent in older payloads; those read as version 1. */
  schemaVersion: number;
  workflowId: string;
  createdAt: string;
  /** Trusted owner. A record without it is admin-only. */
  ownerAppId?: string;
  /** Seed manifest the run started from, stored as sent. */
  manifest?: SeedManifest;
  /** Real tool calls of the run: name, success flag and trimmed summary. */
  toolResults?: RunDebugToolResult[];
  agreementLevel?: string;
  /** Graded lesson pass: shows whether the loop ran with input. */
  learning?: RunDebugLearningSummary;
  /** Explicit final verdict outcome; critic_unavailable is an outage, not a veto. */
  finalOutcome?: string;
  criticStatus?: string;
  criticUnavailable?: boolean;
  verdictBuiltWithoutCritic?: boolean;
  repaired?: boolean;
  repairCause?: string;
  reasons?: string[];
  seats: Record<string, RunDebugSeatRecord>;
}

export interface RunDebugOutcomeInput {
  finalOutcome?: string;
  criticStatus?: string;
  criticUnavailable?: boolean;
  verdictBuiltWithoutCritic?: boolean;
  repaired?: boolean;
  repairCause?: string;
  reasons?: string[];
}

const runDebugRing = new Map<string, RunDebugRecord>();

export function isRunDebugEnabled(): boolean {
  return typeof process !== 'undefined' && process.env?.SWARM_RUN_DEBUG === '1';
}

function scrubKeyLikeStrings(text: string): string {
  if (!text) return '';
  return text
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|gsk_[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z._-]{15,}|ghp_[0-9A-Za-z]{20,})\b/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|authorization|token|secret)\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]');
}

function ensureRecord(workflowId: string): RunDebugRecord {
  let rec = runDebugRing.get(workflowId);
  if (rec) return rec;
  if (runDebugRing.size >= MAX_RUN_DEBUG_RECORDS) {
    const oldestKey = runDebugRing.keys().next().value;
    if (oldestKey !== undefined) {
      runDebugRing.delete(oldestKey);
    }
  }
  rec = {
    schemaVersion: RUN_DEBUG_SCHEMA_VERSION,
    workflowId,
    createdAt: new Date().toISOString(),
    seats: {}
  };
  runDebugRing.set(workflowId, rec);
  return rec;
}

function cleanToolResults(input: RunDebugToolResultInput[]): RunDebugToolResult[] {
  const out: RunDebugToolResult[] = [];
  for (const item of input) {
    if (!item || typeof item !== 'object') continue;
    const tool = scrubKeyLikeStrings(String(item.tool || '')).trim();
    if (!tool || out.length >= MAX_TOOL_RESULTS) continue;
    // One entry per tool keeps the payload small; findings for other games are
    // already in the run's seats and text evidence.
    if (out.some((entry) => entry.tool === tool)) continue;
    out.push({
      tool,
      success: item.success === true,
      summary: scrubKeyLikeStrings(String(item.summary || '')).slice(0, 600)
    });
  }
  return out;
}

function ensureSeat(rec: RunDebugRecord, seatKey: string, defaults?: Partial<RunDebugSeatRecord>): RunDebugSeatRecord {
  let seat = rec.seats[seatKey];
  if (!seat) {
    seat = {
      seat: seatKey,
      role: defaults?.role || seatKey,
      provider: defaults?.provider || 'unknown',
      promptChars: 0,
      limitChars: 0,
      droppedBlocks: [],
      edits: []
    };
    rec.seats[seatKey] = seat;
  }
  return seat;
}

export function recordRunDebugSeat(
  workflowId: string | undefined,
  seatKey: string,
  data: Partial<RunDebugSeatRecord>
): void {
  if (!isRunDebugEnabled() || !workflowId || !seatKey) return;
  const rec = ensureRecord(workflowId);
  const seat = ensureSeat(rec, seatKey, data);
  if (data.role) seat.role = data.role;
  if (data.provider) seat.provider = data.provider;
  if (data.model) seat.model = data.model;
  if (typeof data.promptChars === 'number') seat.promptChars = data.promptChars;
  if (typeof data.limitChars === 'number') seat.limitChars = data.limitChars;
  if (typeof data.headerChars === 'number') seat.headerChars = data.headerChars;
  if (typeof data.headerBudget === 'number') seat.headerBudget = data.headerBudget;
  if (typeof data.pricedHeaders === 'number') seat.pricedHeaders = data.pricedHeaders;
  if (data.postFailoverProvider) seat.postFailoverProvider = data.postFailoverProvider;
  if (typeof data.postFailoverLimitChars === 'number') seat.postFailoverLimitChars = data.postFailoverLimitChars;
  if (typeof data.toolResultsSent === 'string') {
    seat.toolResultsSent = scrubKeyLikeStrings(data.toolResultsSent);
  }
  if (Array.isArray(data.toolResults)) {
    // A seat can report once per chunk; merge so earlier tools are kept.
    const clean = cleanToolResults([...(seat.toolResults ?? []), ...data.toolResults]);
    if (clean.length > 0) seat.toolResults = clean;
  }
  if (typeof data.outputDigest === 'string') {
    seat.outputDigest = scrubKeyLikeStrings(data.outputDigest).slice(0, 600);
  }
  if (data.fit && typeof data.fit === 'object') {
    seat.fit = {
      strategy: data.fit.strategy,
      droppedBlocks: Array.isArray(data.fit.droppedBlocks) ? data.fit.droppedBlocks.map(String) : [],
      pages: Number(data.fit.pages) || 1,
      originalChars: Number(data.fit.originalChars) || 0,
      sentChars: Number(data.fit.sentChars) || 0,
    };
  }
  if (data.verdict && typeof data.verdict === 'object' && typeof data.verdict.pass === 'boolean') {
    seat.verdict = {
      pass: data.verdict.pass,
      ...(Array.isArray(data.verdict.flags)
        ? { flags: data.verdict.flags.map(f => scrubKeyLikeStrings(String(f))) }
        : {})
    };
  }
  if (Array.isArray(data.droppedBlocks)) {
    for (const b of data.droppedBlocks) {
      const clean = scrubKeyLikeStrings(b);
      if (clean && !seat.droppedBlocks.includes(clean)) seat.droppedBlocks.push(clean);
    }
  }
  if (Array.isArray(data.edits)) {
    for (const e of data.edits) {
      seat.edits.push({
        check: e.check,
        ...(e.before !== undefined ? { before: scrubKeyLikeStrings(e.before).slice(0, 240) } : {}),
        ...(e.after !== undefined ? { after: scrubKeyLikeStrings(e.after).slice(0, 240) } : {}),
        reason: scrubKeyLikeStrings(e.reason)
      });
    }
  }
}

export function recordRunDebugDrop(
  workflowId: string | undefined,
  seatKey: string,
  blockLabel: string
): void {
  if (!isRunDebugEnabled() || !workflowId || !seatKey || !blockLabel) return;
  recordRunDebugSeat(workflowId, seatKey, { droppedBlocks: [blockLabel] });
}

export function recordRunDebugEdit(
  workflowId: string | undefined,
  seatKey: string,
  edit: RunDebugEdit
): void {
  if (!isRunDebugEnabled() || !workflowId || !seatKey) return;
  recordRunDebugSeat(workflowId, seatKey, { edits: [edit] });
}

function canonicalFailoverSeatKey(seatKey: string): string {
  const s = seatKey.trim();
  if (/verifier/i.test(s)) return 'verifier';
  if (/critic/i.test(s)) return 'critic';
  if (/manager/i.test(s)) return 'manager';
  if (/(^a1$|quant)/i.test(s)) return 'a1';
  if (/(^a2$|market)/i.test(s)) return 'a2';
  return seatKey;
}

export function recordRunDebugFailover(
  workflowId: string | undefined,
  seatKey: string,
  provider: string,
  limitChars: number
): void {
  if (!isRunDebugEnabled() || !workflowId || !seatKey) return;
  recordRunDebugSeat(workflowId, canonicalFailoverSeatKey(seatKey), {
    postFailoverProvider: provider,
    postFailoverLimitChars: limitChars
  });
}

export function formatRunDebugOutputDigest(output: unknown): string {
  if (output === null || output === undefined) return '';
  let raw = '';
  if (typeof output === 'string') {
    raw = output;
  } else {
    try {
      raw = JSON.stringify(output);
    } catch {
      raw = String(output);
    }
  }
  return scrubKeyLikeStrings(raw).slice(0, 600);
}

export function recordRunDebugAgreement(
  workflowId: string | undefined,
  agreementLevel: string | undefined
): void {
  if (!isRunDebugEnabled() || !workflowId || !agreementLevel) return;
  const rec = ensureRecord(workflowId);
  rec.agreementLevel = scrubKeyLikeStrings(agreementLevel);
}

/** Record how many graded lessons the learning pass saw and closed. */
export function recordRunDebugLearning(
  workflowId: string | undefined,
  summary: RunDebugLearningSummary
): void {
  if (!isRunDebugEnabled() || !workflowId || !summary) return;
  const learning: RunDebugLearningSummary = {
    lessonsSeen: Number(summary.lessonsSeen) || 0,
    proposalsMade: Number(summary.proposalsMade) || 0,
    lessonsProcessed: Number(summary.lessonsProcessed) || 0,
    lessonsFailed: Number(summary.lessonsFailed) || 0
  };
  if (summary.proposalCount !== undefined) {
    learning.proposalCount = Number(summary.proposalCount) || 0;
  }
  if (summary.latestProposal) {
    learning.latestProposal = { ...summary.latestProposal };
  }
  ensureRecord(workflowId).learning = learning;
}

/** Record the seed manifest the run started from, before any await. */
export function recordRunDebugManifest(
  workflowId: string | undefined,
  manifest: SeedManifest | undefined
): void {
  if (!isRunDebugEnabled() || !workflowId || !manifest || typeof manifest !== 'object') return;
  ensureRecord(workflowId).manifest = manifest;
}

/** Record the real tool calls of the run, not one seat's text blob. */
export function recordRunDebugRunToolResults(
  workflowId: string | undefined,
  results: RunDebugToolResultInput[]
): void {
  if (!isRunDebugEnabled() || !workflowId || !Array.isArray(results)) return;
  const clean = cleanToolResults(results);
  if (clean.length > 0) ensureRecord(workflowId).toolResults = clean;
}

/** Record the real tool results one seat used. */
export function recordRunDebugToolResults(
  workflowId: string | undefined,
  seatKey: string,
  results: RunDebugToolResultInput[]
): void {
  if (!isRunDebugEnabled() || !workflowId || !seatKey || !Array.isArray(results)) return;
  const seat = ensureSeat(ensureRecord(workflowId), seatKey);
  const clean = cleanToolResults([...(seat.toolResults ?? []), ...results]);
  if (clean.length > 0) seat.toolResults = clean;
}

/** Record the final verdict outcome and whether it was built without a critic. */
export function recordRunDebugOutcome(
  workflowId: string | undefined,
  outcome: RunDebugOutcomeInput | undefined
): void {
  if (!isRunDebugEnabled() || !workflowId || !outcome) return;
  const rec = ensureRecord(workflowId);
  if (typeof outcome.finalOutcome === 'string' && outcome.finalOutcome.trim()) {
    rec.finalOutcome = scrubKeyLikeStrings(outcome.finalOutcome.trim());
  }
  if (typeof outcome.criticStatus === 'string' && outcome.criticStatus.trim()) {
    rec.criticStatus = scrubKeyLikeStrings(outcome.criticStatus.trim());
  }
  if (typeof outcome.criticUnavailable === 'boolean') {
    rec.criticUnavailable = outcome.criticUnavailable;
  }
  if (typeof outcome.verdictBuiltWithoutCritic === 'boolean') {
    rec.verdictBuiltWithoutCritic = outcome.verdictBuiltWithoutCritic;
  }
  if (typeof outcome.repaired === 'boolean') {
    rec.repaired = outcome.repaired;
  }
  if (typeof outcome.repairCause === 'string' && outcome.repairCause.trim()) {
    rec.repairCause = scrubKeyLikeStrings(outcome.repairCause.trim().slice(0, 180));
  }
  if (Array.isArray(outcome.reasons)) {
    rec.reasons = outcome.reasons
      .map((r) => scrubKeyLikeStrings(String(r ?? '').trim()))
      .filter(Boolean)
      .slice(0, 12);
  }
}

/** Record the owner as early as possible, before any await. */
export function recordRunDebugOwner(workflowId: string | undefined, ownerAppId: string | undefined): void {
  if (!workflowId || !ownerAppId) return;
  const rec = ensureRecord(workflowId);
  if (!rec.ownerAppId) rec.ownerAppId = String(ownerAppId).trim();
}

export function getRunDebugRecord(
  workflowId: string,
  requesterAppId?: string,
  isAdmin: boolean = false
): RunDebugRecord | undefined {
  if (!isRunDebugEnabled() || !workflowId) return undefined;
  const rec = runDebugRing.get(workflowId);
  if (!rec) return undefined;
  // TEN-04: a foreign trace looks exactly like a missing one.
  if (isAdmin) return rec;
  // A caller-less read is an in-process read (tests, admin tooling). HTTP always
  // passes the tenant, so route reads stay closed.
  if (requesterAppId === undefined) return rec;
  if (!rec.ownerAppId) return undefined;
  return rec.ownerAppId === requesterAppId ? rec : undefined;
}

export function getRunDebugRingIds(): string[] {
  return Array.from(runDebugRing.keys());
}

export function clearRunDebugRecords(): void {
  runDebugRing.clear();
}
