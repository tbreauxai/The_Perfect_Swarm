import { mkdir, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { Agent, redactErrorSnippet } from '../../src/swarm/agent.ts';
import { SwarmContext } from '../../src/swarm/context.ts';
import { resolveSwarmAgents } from '../../src/swarm/engine/agentResolution.ts';
import {
  ALL_PROVIDERS_EXHAUSTED_OUTCOME,
  assessProviderCapacityFailure,
  extractProviderErrorStatus,
  globalProviderLimiter,
} from '../../src/swarm/providers/limiter.ts';
import { buildBlackboard } from '../../src/swarm/engine/blackboard.ts';
import {
  buildScorecardRepairPrompt,
  buildScorecardResponseSchema,
  scorecardAnalystMaxTokens,
  scorecardToAnalystReport,
  scorecardV2,
  validateScorecard,
} from '../../src/swarm/engine/scorecard.ts';
import {
  selectScorecardCritic,
} from '../../src/swarm/engine/scorecardCritic.ts';
import { parseJsonSafe, guardManagerResponse } from '../../src/swarm/parser.ts';
import { ManagerResponseSchema } from '../../src/swarm/schemas.ts';
import {
  fitCalibration,
  observationsForApp,
  type CalibrationFit,
  type ProbabilityCalibrationResult,
} from '../../src/swarm/feedback/probabilityCalibration.ts';
import { AnalystScorecardSchema, type ProviderRequestCapture } from '../../src/swarm/types.ts';
import { filterCriticScorecardBySideSignals } from '../../src/swarm/tools/claimGrounding/sideSignalGuard.ts';
import { extractCriticScorecardApprovedRowIds, isBlanketCriticScorecard } from '../../src/swarm/tools/criticAudit.ts';
import { extractRowOptions } from '../../src/swarm/tools/marketRowBinding.ts';
import {
  withDefaultShadowSeatBackups,
  type ShadowAgentConfig,
  type ShadowSnapshot,
} from './adapter.ts';
import {
  buildCriticRowTask,
  buildCriticVerdictRepairPrompt,
  buildCriticVerdictResponseSchema,
  computeAnalystOverlap,
  criticVerdictCardToScorecard,
  CriticVerdictScorecardSchema,
  enforceManagerContract,
  isShadowAdaptiveLegCountEnabled,
  parseTargetLegCount,
  resolveAdaptiveTargetLegCount,
  reviseCriticLineMovementVerdicts,
  SHADOW_ADAPTIVE_LEG_COUNT_REASON,
  SHADOW_DAILY_PARLAY_LEGS,
  summarizeCriticVerdictCard,
  validateCriticVerdictResponse,
  validateCriticVerdicts,
} from './contracts.ts';
import { assertShadowSnapshotContextComplete } from './snapshotContext.ts';
import {
  collectRenderedLessonIds,
  renderLessonsPromptBlock,
  summarizeLessons,
  type LessonsDocument,
  type RenderedLessonIds,
} from './lessons.ts';
import { buildCriticSeatPrompt, buildManagerSeatPrompt, buildProposerSeatPrompt } from './prompts.ts';
import {
  buildProposerShortlist,
  PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS,
} from './proposerShortlist.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import { buildCriticRowLineChecks } from './criticLineSource.ts';
import { mergeScorecardSeatPages } from '../../src/swarm/promptFitPolicy.ts';
import { mergeManagerResponses } from '../../src/swarm/promptFitPolicy.ts';
import {
  buildSnapshotBoardFreshness,
  engineLegFromPlacedLine,
  filterScorecardForFreshness,
  runFreshnessSummary,
  runSteamSummary,
  seatFreshnessStats,
  type ShadowBoardFreshness,
} from './lineFreshness.ts';
import { evaluateEngineVetoRows } from './engineVeto.ts';
import { getSeatFitBounds, seatContentFits, type FitSeatContentResult, type SeatFitPage, type SeatFitRecord } from '../../src/swarm/promptFitPolicy.ts';
import { getSeatTimeoutBudget } from '../../src/swarm/providers/profiles/registry.ts';

import {
  fitCriticSeatContent,
  fitManagerSeatContent,
  fitProposerSeatContent,
  fitRepairPromptForSeat,
  PROPOSER_REPAIR_RESERVE_CHARS,
} from './seatContent.ts';
import type {
  ShadowAttempt,
  ShadowConsensusRecord,
  ShadowContractViolation,
  ShadowCriticLineGuardAdjustment,
  ShadowCriticPromptDigest,
  ShadowCriticRequestDigest,
  ShadowCriticRowTaskEntry,
  ShadowCriticSeatAnswer,
  ShadowCriticSeatTrial,
  ShadowCriticVerdictCounts,
  ShadowDiversityDegradation,
  ShadowErrorEntry,
  ShadowFallbackRecord,
  ShadowFinalStatus,
  ShadowProviderFailure,
  ShadowRunReport,
  ShadowSeatId,
  ShadowSeatReport,
  ShadowSeatStatus,
  ShadowValidation,
} from './types.ts';

/** Per-seat time budget. A slow seat fails with a named reason without stopping other seats. */
export const DEFAULT_SEAT_TIMEOUT_MS = 360_000;
/** Local shadow proposer (a1, a2) seat budget: 13 pages at about 51 s each. */
export const DEFAULT_PROPOSER_SEAT_TIMEOUT_MS = 900_000;
/** Back-compat alias: timeoutMs now maps to the per-seat budget. */
export const DEFAULT_SHADOW_TIMEOUT_MS = DEFAULT_SEAT_TIMEOUT_MS;

const SEAT_ORDER: ShadowSeatId[] = ['a1', 'a2', 'critic', 'manager'];
const PARALLEL_GROUPS: ShadowSeatId[][] = [['a1', 'a2'], ['critic'], ['manager']];
const DEFAULT_ROLES: Record<ShadowSeatId, string> = {
  a1: 'Quant Proposer',
  a2: 'Market Proposer',
  critic: 'Risk Critic',
  manager: 'GodView Compiler',
};

export interface RunShadowSwarmOptions {
  /** Per-seat time budget in ms. */
  seatTimeoutMs?: number;
  /** Legacy alias for seatTimeoutMs (per-seat budget). */
  timeoutMs?: number;
  /** Optional whole-run safety cap in ms; normal limits come from each seat budget. */
  runTimeoutMs?: number;
  runId?: string;
  lessons?: LessonsDocument | null;
  /** Target Manager ticket size (shadow daily parlay = 3). Overrides task parsing. */
  targetLegs?: number;
  /** Optional build clock for line age; defaults to Date.now() (the run start clock). */
  now?: Date;
  /** Overrides the per-row slate date (date part) used for source-date checks. */
  slateDate?: string;
  /** Explicit row build time in epoch milliseconds; overrides now and Date.now(). */
  referenceTimeMs?: number;
  /** App namespace for restored probability calibration observations (default duelodds). */
  calibrationAppId?: string;
  /** Explicit calibration fit override; null forces calibration_unavailable. */
  calibrationFit?: CalibrationFit | null;
}

function errorText(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err ?? 'unknown error');
  return redactErrorSnippet(message, 300) || 'unknown error';
}

function stringifyJson(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? null) ?? '';
  } catch {
    return String(value);
  }
}

function parseModelLabel(label: unknown): { provider: string; model: string } | null {
  if (typeof label !== 'string') return null;
  const sep = label.indexOf(' / ');
  if (sep <= 0) return null;
  const provider = label.slice(0, sep).trim();
  const model = label.slice(sep + 3).trim();
  return provider && model ? { provider, model } : null;
}

/** Prefer the last completed provider call's model; fall back to configured. */
function extractActualModel(
  events: Array<{ action?: string; modelName?: string }>,
  fallbackProvider: string,
  fallbackModel: string
): { provider: string; model: string } {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || !String(event.action || '').startsWith('Completed execution')) continue;
    const parsed = parseModelLabel(event.modelName);
    if (parsed) return parsed;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const parsed = parseModelLabel(events[i]?.modelName);
    if (parsed) return parsed;
  }
  return { provider: fallbackProvider, model: fallbackModel };
}

function cleanValidation(validation: ShadowValidation): ShadowValidation {
  return {
    ok: validation.ok,
    ...(validation.error ? { error: validation.error } : {}),
    ...(validation.synthesized ? { synthesized: true } : {}),
    ...(validation.violations && validation.violations.length > 0
      ? { violations: validation.violations }
      : {}),
    ...(validation.violationCodes && validation.violationCodes.length > 0
      ? { violationCodes: validation.violationCodes }
      : {}),
    ...(validation.coercedFromLegacy ? { coercedFromLegacy: true } : {}),
  };
}

function violationCodes(violations: ShadowContractViolation[]): string[] {
  return Array.from(new Set(violations.map((violation) => violation.code)));
}

function extractRawPicks(rawText: string, parsedJson: unknown): unknown[] {
  const pickArray = (value: unknown): unknown[] | null => {
    if (!value || typeof value !== 'object') return null;
    const picks = (value as Record<string, unknown>).picks;
    return Array.isArray(picks) ? picks : null;
  };
  const fromParsed = pickArray(parsedJson);
  if (fromParsed) return fromParsed;
  if (rawText) {
    try {
      const fromText = pickArray(JSON.parse(rawText));
      if (fromText) return fromText;
    } catch {
      // Raw text is not JSON; rawText already keeps the full reply.
    }
  }
  return [];
}

function extractRawVerdicts(rawText: string, parsedJson: unknown): unknown[] {
  const verdictArray = (value: unknown): unknown[] | null => {
    if (!value || typeof value !== 'object') return null;
    const verdicts = (value as Record<string, unknown>).verdicts;
    return Array.isArray(verdicts) ? verdicts : null;
  };
  const fromParsed = verdictArray(parsedJson);
  if (fromParsed) return fromParsed;
  if (rawText) {
    try {
      const fromText = verdictArray(JSON.parse(rawText));
      if (fromText) return fromText;
    } catch {
      // Raw text is not JSON; rawText already keeps the full reply.
    }
  }
  return [];
}

function schemaViolationFromError(error?: string): ShadowContractViolation {
  const message = error || 'critic verdict schema validation failed';
  return { code: 'SCHEMA_VALIDATION_FAILED', message };
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function textContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as any).text === 'string') return (part as any).text;
        return '';
      })
      .join('');
  }
  return '';
}

interface CapturedCriticRequest {
  capture?: ProviderRequestCapture;
  prompt: string;
  systemInstruction: string;
  responseJsonSchema?: Record<string, any>;
  provider: string;
  model: string;
  maxTokens?: number;
}

/**
 * Short audit digest of the exact request body handed to the provider. The body
 * snapshot comes from the adapter hook when available (provider); otherwise the
 * Agent-level post-compaction capture is used so a replay still shows the prompt
 * and schema that left the process.
 */
function buildCriticRequestDigest(params: CapturedCriticRequest): ShadowCriticRequestDigest {
  const capture = params.capture;
  const body = capture?.body && typeof capture.body === 'object' ? capture.body : null;
  const messages = Array.isArray((body as any)?.messages) ? (body as any).messages : [];
  const bodySystem = textContent(messages.find((m: any) => m?.role === 'system')?.content);
  const bodyUser = textContent(messages.find((m: any) => m?.role === 'user')?.content);
  const systemPrompt = bodySystem || capture?.systemPrompt || params.systemInstruction;
  const userPrompt = bodyUser || capture?.userPrompt || params.prompt;
  const responseFormat =
    capture?.responseFormat ??
    (body as any)?.response_format ??
    (params.responseJsonSchema ? { type: 'json_object', schema: params.responseJsonSchema } : null);
  const schema =
    (responseFormat as any)?.json_schema?.schema ??
    (responseFormat as any)?.schema ??
    params.responseJsonSchema;
  const schemaRows = schema?.properties?.verdicts?.items?.properties?.row?.enum;
  const schemaVerdicts = schema?.properties?.verdicts?.items?.properties?.verdict?.enum;
  const taskRows = Array.from(
    userPrompt.matchAll(/^\s*\d+\.\s*row:\s*(R\d+)\b/gim),
    (match) => String(match[1] || '').toUpperCase()
  ).filter(Boolean);
  const taskPresent = /Critic task\s*[—:-]?\s*exact cited rows/i.test(userPrompt);
  const verdictOutputFormatPresent = /CRITIC VERDICT OUTPUT FORMAT/i.test(userPrompt);
  const legacyScorecardFormatPresent =
    /(?:^|\n)OUTPUT FORMAT \(this overrides any other output format\)/i.test(userPrompt);
  const enumeratedSystemInstruction =
    /one verdict per enumerated row|verdicts MUST contain|CRITIC VERDICT OUTPUT FORMAT/i.test(systemPrompt);
  const responseFormatType =
    responseFormat && typeof (responseFormat as any).type === 'string'
      ? String((responseFormat as any).type)
      : null;
  const responseFormatName =
    typeof (responseFormat as any)?.json_schema?.name === 'string'
      ? String((responseFormat as any).json_schema.name)
      : undefined;
  const responseFormatStrict =
    typeof (responseFormat as any)?.json_schema?.strict === 'boolean'
      ? Boolean((responseFormat as any).json_schema.strict)
      : undefined;
  const bodyText = body
    ? JSON.stringify(body)
    : JSON.stringify({
        provider: capture?.provider || params.provider,
        model: capture?.model || params.model,
        max_tokens: capture?.maxTokens ?? params.maxTokens ?? null,
        system: systemPrompt,
        user: userPrompt,
        response_format: responseFormat,
      });
  const promptDigest = (text: string, withTail = false): ShadowCriticPromptDigest => ({
    chars: text.length,
    sha256: sha256Hex(text),
    preview: text.slice(0, 240),
    ...(withTail ? { tail: text.slice(-1200) } : {}),
  });
  return {
    source: body ? 'provider' : (capture?.source === 'agent' ? 'agent' : 'planned'),
    provider: capture?.provider || params.provider,
    model: capture?.model || params.model,
    maxTokens: capture?.maxTokens ?? params.maxTokens ?? null,
    bodySha256: sha256Hex(bodyText),
    shortDigest: sha256Hex(bodyText).slice(0, 16),
    bodyBytes: Buffer.byteLength(bodyText, 'utf8'),
    systemPrompt: promptDigest(systemPrompt),
    userPrompt: promptDigest(userPrompt, true),
    responseFormat,
    responseFormatType,
    ...(responseFormatName ? { responseFormatName } : {}),
    ...(responseFormatStrict !== undefined ? { responseFormatStrict } : {}),
    responseSchemaSha256: schema ? sha256Hex(JSON.stringify(schema)) : null,
    schemaRowEnum: Array.isArray(schemaRows) ? schemaRows.map(String) : taskRows,
    schemaVerdictEnum: Array.isArray(schemaVerdicts) ? schemaVerdicts.map(String) : [],
    taskPresent,
    taskRows: taskRows.length > 0 ? taskRows : (Array.isArray(schemaRows) ? schemaRows.map(String) : []),
    verdictOutputFormatPresent,
    legacyScorecardFormatPresent,
    enumeratedSystemInstruction,
  };
}

interface RawFallbackTrigger {
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  status: number | null;
  error: string;
  reason: string;
}

function numericStatus(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) return Number(value.trim());
  return null;
}

function parseFallbackTriggers(events: Array<any>): RawFallbackTrigger[] {
  const triggers: RawFallbackTrigger[] = [];
  for (const event of events || []) {
    if (!event || typeof event !== 'object') continue;
    const action = String(event.action || '');
    if (
      action !== 'Provider Failover Triggered' &&
      action !== 'Provider Skipped' &&
      action !== 'Manager Fallback Refused'
    ) {
      continue;
    }
    const failover = event.failover && typeof event.failover === 'object' ? event.failover : {};
    const output = event.output && typeof event.output === 'object' ? event.output : {};
    const fromProvider = String(
      failover.fromProvider || output.fromProvider || output.failedProvider || output.provider || '',
    ).trim();
    const fromModel = String(
      failover.fromModel || output.fromModel || output.failedModel || output.model || '',
    ).trim();
    const toProvider = String(
      failover.toProvider || output.toProvider || output.fallbackProvider || '',
    ).trim();
    const toModel = String(
      failover.toModel || output.toModel || output.fallbackModel || '',
    ).trim();
    const error = String(
      failover.errorSnippet || output.errorSnippet || event.error || output.error || '',
    ).trim();
    const reason = String(failover.reason || output.reason || '').trim();
    const status = numericStatus(failover.status ?? output.status);
    if (!fromProvider && !fromModel && !toProvider && !toModel && !error && !reason) continue;
    triggers.push({ fromProvider, fromModel, toProvider, toModel, status, error, reason });
  }
  return triggers;
}

function sameEndpoint(
  provider: string,
  model: string,
  originalProvider: string,
  originalModel: string,
): boolean {
  const providerMatches =
    !originalProvider || !provider || provider.toLowerCase() === originalProvider.toLowerCase();
  const modelMatches =
    !originalModel || !model || model.toLowerCase() === originalModel.toLowerCase();
  return providerMatches && modelMatches;
}

function formatFallbackTrigger(status: number | null, error: string, reason: string): string {
  if (status !== null) return String(status);
  const text = `${reason} ${error}`.toLowerCase();
  if (/\btimeout\b|timed out|deadline exceeded|aborted/.test(text)) return 'timeout';
  if (/\b429\b|rate.?limit|too many requests|quota|resource_exhausted/.test(text)) return '429';
  if (reason) return reason;
  if (error) return error.slice(0, 120);
  return 'provider_error';
}

function extractFallbackRecords(params: {
  events: Array<any>;
  seat: ShadowSeatId;
  attempt: number;
  kind: 'initial' | 'repair' | 'manager';
  originalProvider: string;
  originalModel: string;
  usedProvider: string;
  usedModel: string;
}): ShadowFallbackRecord[] {
  const events = params.events || [];
  const startedEvent = events.find((event) => String(event?.action || '') === 'Started execution');
  const startedEndpoint = parseModelLabel(startedEvent?.modelName);
  const originalProvider = String(startedEndpoint?.provider || params.originalProvider || '').trim();
  const originalModel = String(startedEndpoint?.model || params.originalModel || '').trim();
  const triggers = parseFallbackTriggers(events);
  const usedProvider = String(params.usedProvider || '').trim();
  const usedModel = String(params.usedModel || '').trim();
  const providerDiffers = Boolean(
    usedProvider && originalProvider && usedProvider.toLowerCase() !== originalProvider.toLowerCase(),
  );
  const modelDiffers = Boolean(
    usedModel && originalModel && usedModel.toLowerCase() !== originalModel.toLowerCase(),
  );
  const actualDiffers = providerDiffers || modelDiffers;
  const matchingOriginal = triggers.filter((trigger) =>
    sameEndpoint(trigger.fromProvider, trigger.fromModel, originalProvider, originalModel),
  );
  const primaryTrigger =
    matchingOriginal.find((trigger) => trigger.toProvider || trigger.toModel) ||
    matchingOriginal[matchingOriginal.length - 1] ||
    triggers.find((trigger) => trigger.toProvider || trigger.toModel) ||
    triggers[0];
  const lastTarget = [...triggers].reverse().find((trigger) => trigger.toProvider || trigger.toModel);
  const targetProvider = primaryTrigger?.toProvider || lastTarget?.toProvider || '';
  const targetModel = primaryTrigger?.toModel || lastTarget?.toModel || '';
  if (!actualDiffers && !targetProvider && !targetModel) return [];

  const fallbackProvider = actualDiffers ? usedProvider || targetProvider : targetProvider;
  const fallbackModel = actualDiffers ? usedModel || targetModel : targetModel;
  if (!fallbackProvider && !fallbackModel) return [];
  const status = primaryTrigger?.status ?? null;
  const error = primaryTrigger?.error || '';
  const reason = primaryTrigger?.reason || '';
  return [
    {
      seat: params.seat,
      attempt: params.attempt,
      kind: params.kind,
      originalProvider,
      originalModel,
      fallbackProvider,
      fallbackModel,
      status,
      error: error || null,
      reason: reason || null,
      trigger: formatFallbackTrigger(status, error, reason),
    },
  ];
}

function computeDiversityDegradation(seats: ShadowSeatReport[]): ShadowDiversityDegradation | null {
  const proposers = seats.filter(
    (seat) =>
      (seat.seat === 'a1' || seat.seat === 'a2') &&
      seat.status !== 'skipped' &&
      String(seat.model || '').trim(),
  );
  if (proposers.length < 2) return null;
  const byModel = new Map<string, ShadowSeatReport[]>();
  for (const seat of proposers) {
    const key = String(seat.model || '').trim().toLowerCase();
    const group = byModel.get(key) || [];
    group.push(seat);
    byModel.set(key, group);
  }
  const overlaps = Array.from(byModel.values())
    .filter((group) => group.length > 1)
    .map((group) => ({
      model: String(group[0]!.model || '').trim(),
      seats: group.map((seat) => seat.seat),
      providers: Array.from(
        new Set(group.map((seat) => String(seat.provider || '').trim()).filter(Boolean)),
      ),
    }));
  if (overlaps.length === 0) return null;
  const summary = overlaps
    .map((overlap) => `${overlap.seats.join(' and ')} both ran on ${overlap.model}`)
    .join('; ');
  return {
    degraded: true,
    reason: `degraded diversity: ${summary}; proposing seats no longer cover two different models.`,
    overlaps,
  };
}

function findAgentConfig(snapshot: ShadowSnapshot, seat: ShadowSeatId): ShadowAgentConfig | undefined {
  const patterns: Record<ShadowSeatId, RegExp> = {
    a1: /quant/i,
    a2: /market/i,
    critic: /critic|risk/i,
    manager: /manager|godview|compiler/i,
  };
  return (
    snapshot.agents.find((agent) => agent.id === seat) ||
    snapshot.agents.find((agent) => patterns[seat].test(agent.role))
  );
}

function configuredSeatMeta(
  seat: ShadowSeatId,
  snapshot: ShadowSnapshot,
  agents: Partial<Record<ShadowSeatId, Agent>>
): { role: string; configuredProvider: string; configuredModel: string } {
  const agent = agents[seat];
  const config = findAgentConfig(snapshot, seat);
  return {
    role: agent?.role || config?.role || DEFAULT_ROLES[seat],
    configuredProvider: String(agent?.provider ?? config?.provider ?? ''),
    configuredModel: String(agent?.modelName ?? config?.model ?? ''),
  };
}

function makeSkippedSeat(
  seat: ShadowSeatId,
  order: number,
  snapshot: ShadowSnapshot,
  agents: Partial<Record<ShadowSeatId, Agent>>,
  reason: string
): ShadowSeatReport {
  const meta = configuredSeatMeta(seat, snapshot, agents);
  return {
    seat,
    role: meta.role,
    order,
    provider: meta.configuredProvider,
    model: meta.configuredModel,
    configuredProvider: meta.configuredProvider,
    configuredModel: meta.configuredModel,
    startedAt: null,
    finishedAt: null,
    durationMs: 0,
    rawText: '',
    parsedJson: null,
    validation: { ok: false, error: reason },
    repaired: false,
    status: 'skipped',
    attempts: [],
    error: reason,
  };
}

interface AttemptOutcome {
  attempt: ShadowAttempt;
  ok: boolean;
  threw: boolean;
  error?: string;
  rawText: string;
  parsedJson: unknown;
  validation: ShadowValidation;
  violations: ShadowContractViolation[];
  violationCodes: string[];
  rawPicks: unknown[];
  rawVerdicts: unknown[];
  coercedFromLegacy?: boolean;
  criticRequest?: ShadowCriticRequestDigest;
  fallbacks: ShadowFallbackRecord[];
  scorecard?: any;
  finalManagerResult?: any;
}

interface ScorecardSeatOutcome {
  report: ShadowSeatReport;
  scorecard?: any;
  errors: ShadowErrorEntry[];
}

function unfitSeatReport(params: {
  seat: ShadowSeatId;
  order: number;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  fit: SeatFitRecord;
  reason: string;
  /** Actual provider/model whose content was unfit (fallback seats differ from the primary config). */
  provider?: string;
  model?: string;
}): { report: ShadowSeatReport; errors: ShadowErrorEntry[] } {
  const meta = configuredSeatMeta(params.seat, params.snapshot, params.agents);
  const now = new Date().toISOString();
  const message = params.reason || 'seat_content_unfit_for_model';
  return {
    report: {
      seat: params.seat,
      role: meta.role,
      order: params.order,
      provider: params.provider || meta.configuredProvider,
      model: params.model || meta.configuredModel,
      configuredProvider: meta.configuredProvider,
      configuredModel: meta.configuredModel,
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
      rawText: '',
      parsedJson: null,
      validation: { ok: false, error: message },
      repaired: false,
      status: 'error',
      attempts: [],
      fit: params.fit,
      error: message,
    },
    errors: [{ seat: params.seat, role: meta.role, message }],
  };
}

interface SeatBudget {
  seat: ShadowSeatId;
  controller: AbortController;
  signal: AbortSignal;
  timeoutMs: number;
  pagesNeeded: number;
  pagesCompleted: number;
  timedOut: boolean;
  startedAtMs: number;
  timeoutPromise: Promise<'seat_timeout'>;
  timeoutMessage(): string;
  notePageCompleted(): void;
  dispose(): void;
}

function seatTimeoutMessage(seat: ShadowSeatId, timeoutMs: number, pagesNeeded: number, pagesGot: number): string {
  return `seat_timeout (${seat}): ran out of time after ${pagesGot}/${pagesNeeded} pages (pages needed: ${pagesNeeded}, pages got: ${pagesGot}; seat budget: ${timeoutMs}ms)`;
}

function createSeatBudget(
  seat: ShadowSeatId,
  pagesNeeded: number,
  timeoutMs: number,
  parentSignal: AbortSignal,
): SeatBudget {
  const controller = new AbortController();
  let resolveTimeout!: (value: 'seat_timeout') => void;
  const timeoutPromise = new Promise<'seat_timeout'>((resolve) => {
    resolveTimeout = resolve;
  });
  const budget: SeatBudget = {
    seat,
    controller,
    signal: controller.signal,
    timeoutMs,
    pagesNeeded: Math.max(1, pagesNeeded),
    pagesCompleted: 0,
    timedOut: false,
    startedAtMs: Date.now(),
    timeoutPromise,
    timeoutMessage() {
      return seatTimeoutMessage(seat, timeoutMs, budget.pagesNeeded, budget.pagesCompleted);
    },
    notePageCompleted() {
      budget.pagesCompleted = Math.min(budget.pagesNeeded, budget.pagesCompleted + 1);
    },
    dispose() {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
  const onParentAbort = () => {
    if (!controller.signal.aborted) controller.abort(parentSignal.reason || new Error('Run aborted'));
  };
  if (parentSignal.aborted) {
    onParentAbort();
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    budget.timedOut = true;
    const message = budget.timeoutMessage();
    if (!controller.signal.aborted) controller.abort(new Error(message));
    resolveTimeout('seat_timeout');
  }, timeoutMs);
  (timer as any).unref?.();
  return budget;
}

function timeoutAttempt(budget: SeatBudget, kind: 'initial' | 'repair' | 'manager' = 'initial'): AttemptOutcome {
  const message = budget.timeoutMessage();
  const now = new Date();
  const attempt: ShadowAttempt = {
    attempt: 1,
    kind,
    provider: '',
    model: '',
    startedAt: new Date(budget.startedAtMs).toISOString(),
    finishedAt: now.toISOString(),
    durationMs: Math.max(0, now.getTime() - budget.startedAtMs),
    rawText: '',
    parsedJson: null,
    validation: { ok: false, error: message },
    error: message,
  };
  return {
    attempt,
    ok: false,
    threw: true,
    error: message,
    rawText: '',
    parsedJson: null,
    validation: { ok: false, error: message },
    violations: [],
    violationCodes: [],
    rawPicks: [],
    rawVerdicts: [],
    fallbacks: [],
  };
}

function seatTimeoutOutcome(params: {
  budget: SeatBudget;
  order: number;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  fit: SeatFitRecord;
  isCritic?: boolean;
  citedRows?: string[];
}): ScorecardSeatOutcome {
  const { budget, order, snapshot, agents, fit, isCritic, citedRows } = params;
  const seat = budget.seat;
  const meta = configuredSeatMeta(seat, snapshot, agents);
  const message = budget.timeoutMessage();
  const now = new Date();
  return {
    report: {
      seat,
      role: meta.role,
      order,
      provider: meta.configuredProvider,
      model: meta.configuredModel,
      configuredProvider: meta.configuredProvider,
      configuredModel: meta.configuredModel,
      startedAt: new Date(budget.startedAtMs).toISOString(),
      finishedAt: now.toISOString(),
      durationMs: Math.max(0, now.getTime() - budget.startedAtMs),
      rawText: '',
      parsedJson: null,
      validation: { ok: false, error: message },
      repaired: false,
      status: 'error',
      attempts: [],
      fit,
      ...(isCritic
        ? {
            ...(citedRows ? { citedRows: citedRows.map((row) => row.toUpperCase()) } : {}),
            rawPicks: [],
            rawVerdicts: [],
          }
        : {}),
      error: message,
    },
    errors: [{ seat, role: meta.role, message }],
  };
}

function managerTimeoutOutcome(params: {
  budget: SeatBudget;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  fit: SeatFitRecord;
}): { report: ShadowSeatReport; finalManagerResult: null; errors: ShadowErrorEntry[] } {
  const outcome = seatTimeoutOutcome({ ...params, order: 4 });
  return { report: outcome.report, finalManagerResult: null, errors: outcome.errors };
}

async function callScorecardAttempt(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  kind: 'initial' | 'repair';
  attemptNo: number;
  prompt: string;
  systemInstruction: string;
  schema: { safeParse: (data: unknown) => any };
  responseJsonSchema?: Record<string, any>;
  maxTokens?: number;
  maxTokensCap?: number;
  isCritic: boolean;
  citedRows?: string[];
  runId: string;
  signal: AbortSignal;
  timeoutMs?: number;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}): Promise<AttemptOutcome> {
  const { agent, seat, kind, attemptNo, prompt, systemInstruction, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, citedRows, runId, signal, timeoutMs, validate } = params;
  agent.setSystemInstruction(systemInstruction);
  const context = new SwarmContext();
  (context as any).id = `${runId}:${seat}`;
  (context as any).abortSignal = signal;
  const startedAt = new Date();
  const startedMs = Date.now();
  let raw: unknown;
  let thrown: unknown;
  const capturedRequests: ProviderRequestCapture[] = [];
  const includeLimits = String(agent.provider || '').toLowerCase() === 'groq' && isCritic;
  const effectiveSchema = responseJsonSchema || buildScorecardResponseSchema(schema, scorecardV2(), { includeLimits });
  try {
    raw = await agent.run(prompt, context, {
      responseMimeType: 'application/json',
      responseJsonSchema: effectiveSchema,
      ...(isCritic ? { strictJsonSchema: true } : {}),
      bypassCache: true,
      groqMode: 'chat',
      ...(maxTokens ? { maxTokens } : {}),
      ...(maxTokensCap ? { maxTokensCap } : {}),
      ...(timeoutMs ? { seatTimeoutBudgetMs: timeoutMs } : {}),
      ...(isCritic ? { reasoning: { enabled: false, exclude: true } } : {}),
      onProviderRequest: (capture: ProviderRequestCapture) => {
        capturedRequests.push(capture);
      },
      signal,
    } as any);
  } catch (err) {
    thrown = err;
  }
  const durationMs = Math.max(0, Date.now() - startedMs);
  const finishedAt = new Date();
  const used = extractActualModel(context.events, String(agent.provider), String(agent.modelName || ''));
  const capturedRequest = capturedRequests.length > 0
    ? capturedRequests[capturedRequests.length - 1]
    : undefined;
  const criticRequest = isCritic
    ? buildCriticRequestDigest({
        capture: capturedRequest,
        prompt,
        systemInstruction,
        responseJsonSchema: effectiveSchema,
        provider: used.provider || String(agent.provider || ''),
        model: used.model || String(agent.modelName || ''),
        ...(maxTokens ? { maxTokens } : {}),
      })
    : undefined;
  const fallbacks = extractFallbackRecords({
    events: context.events,
    seat,
    attempt: attemptNo,
    kind,
    originalProvider: String(agent.provider || ''),
    originalModel: String(agent.modelName || ''),
    usedProvider: used.provider,
    usedModel: used.model,
  });

  let validation: ShadowValidation;
  let rawText = '';
  let parsedJson: unknown = null;
  let scorecard: any;
  let error: string | undefined;
  let violations: ShadowContractViolation[] = [];
  let rawPicks: unknown[] = [];
  let rawVerdicts: unknown[] = [];
  let coercedFromLegacy = false;

  if (thrown !== undefined) {
    error = `provider call failed: ${errorText(thrown)}`;
    validation = { ok: false, error };
  } else {
    rawText = stringifyJson(raw);
    const validated: {
      ok: boolean;
      scorecard?: any;
      error?: string;
      synthesized?: boolean;
      violations?: ShadowContractViolation[];
      coercedFromLegacy?: boolean;
    } = isCritic
      ? validateCriticVerdictResponse(raw, seat, citedRows || [])
      : validateScorecard<any>(raw, seat, schema, scorecardV2(), isCritic);
    coercedFromLegacy = Boolean(validated.coercedFromLegacy);
    validation = cleanValidation({
      ok: validated.ok,
      ...(validated.error ? { error: validated.error } : {}),
      ...(validated.synthesized ? { synthesized: true } : {}),
      ...(validated.coercedFromLegacy ? { coercedFromLegacy: true } : {}),
    });
    if (validated.ok && validated.scorecard) {
      const contract = validate ? validate(validated.scorecard) : { ok: true };
      if (contract.ok) {
        scorecard = validated.scorecard;
        parsedJson = validated.scorecard;
      } else {
        const contractError = contract.error || 'scorecard contract validation failed';
        violations = contract.violations && contract.violations.length > 0
          ? contract.violations
          : [{ code: 'CONTRACT_VIOLATION', message: contractError }];
        validation = cleanValidation({
          ok: false,
          error: contractError,
          violations,
          violationCodes: violationCodes(violations),
        });
        parsedJson = validated.scorecard;
        error = contractError;
      }
    } else {
      parsedJson =
        typeof raw === 'string' ? parseJsonSafe<unknown>(raw, null) : (raw ?? null);
      error = validated.error || 'scorecard validation failed';
      if (isCritic) {
        violations = validated.violations && validated.violations.length > 0
          ? validated.violations
          : [schemaViolationFromError(validation.error)];
        validation = cleanValidation({
          ...validation,
          violations,
          violationCodes: violationCodes(violations),
        });
      }
    }
    if (isCritic) {
      rawPicks = extractRawPicks(rawText, parsedJson);
      rawVerdicts = extractRawVerdicts(rawText, parsedJson);
    }
  }

  const attempt: ShadowAttempt = {
    attempt: attemptNo,
    kind,
    provider: used.provider,
    model: used.model,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    rawText,
    parsedJson,
    validation,
    ...(isCritic
      ? {
          rawPicks,
          rawVerdicts,
          ...(coercedFromLegacy ? { coercedFromLegacy: true } : {}),
          ...(criticRequest ? { criticRequest } : {}),
          ...(violations.length > 0
            ? { violations, violationCodes: violationCodes(violations) }
            : {}),
        }
      : {}),
    ...(fallbacks.length > 0 ? { fallbacks, fallback: fallbacks[0] } : {}),
    ...(error ? { error } : {}),
  };

  return {
    attempt,
    ok: Boolean(scorecard),
    threw: thrown !== undefined,
    ...(error ? { error } : {}),
    rawText,
    parsedJson,
    validation,
    violations,
    violationCodes: violationCodes(violations),
    rawPicks,
    rawVerdicts,
    ...(coercedFromLegacy ? { coercedFromLegacy: true } : {}),
    ...(criticRequest ? { criticRequest } : {}),
    fallbacks,
    ...(scorecard ? { scorecard } : {}),
  };
}

async function executePagedScorecardSeat(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  order: number;
  pages: SeatFitPage[];
  fallbackPrompt: string;
  fallbackSystem: string;
  fit: SeatFitRecord;
  schema: { safeParse: (data: unknown) => any };
  responseJsonSchema?: Record<string, any>;
  maxTokens?: number;
  maxTokensCap?: number;
  isCritic: boolean;
  runId: string;
  signal: AbortSignal;
  budget: SeatBudget;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  citedRows?: string[];
  buildRepairPrompt?: (basePrompt: string, error?: string) => string;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}): Promise<ScorecardSeatOutcome> {
  const { agent, seat, order, pages, fallbackPrompt, fallbackSystem, fit, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, runId, signal, budget, snapshot, agents, citedRows, buildRepairPrompt, validate } = params;
  const meta = configuredSeatMeta(seat, snapshot, agents);
  const errors: ShadowErrorEntry[] = [];
  const attempts: ShadowAttempt[] = [];
  const startedAt = new Date();
  const startedMs = startedAt.getTime();
  const builder = buildRepairPrompt || buildScorecardRepairPrompt;
  const pageResults: any[] = [];
  const pageIds: string[][] = [];
  let failedOutcome: AttemptOutcome | undefined;
  let lastOutcome: AttemptOutcome | undefined;
  let repaired = false;

  const pageSignal = budget.signal;
  const pageTimeoutMs = getSeatTimeoutBudget(
    String(agent.provider || ''),
    String(agent.modelName || ''),
    pages.length,
  ).timeoutMs;
  const applyTimeoutName = (outcome: AttemptOutcome): AttemptOutcome => {
    if (!budget.timedOut || outcome.ok) return outcome;
    const message = budget.timeoutMessage();
    outcome.error = message;
    outcome.threw = true;
    outcome.validation = { ok: false, error: message };
    outcome.attempt.error = message;
    outcome.attempt.validation = { ok: false, error: message };
    return outcome;
  };
  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index]!;
    const pagePrompt = page.prompt || fallbackPrompt;
    const pageSystem = page.systemInstruction || fallbackSystem;
    const pageLabel = `part ${index + 1}/${pages.length}`;
    if (budget.timedOut) {
      const timedOut = timeoutAttempt(budget);
      timedOut.attempt.attempt = attempts.length + 1;
      attempts.push(timedOut.attempt);
      errors.push({ seat, role: meta.role, attempt: attempts.length, message: `${timedOut.error} (${pageLabel})` });
      failedOutcome = timedOut;
      break;
    }
    const first = applyTimeoutName(await callScorecardAttempt({
      agent, seat, kind: 'initial', attemptNo: attempts.length + 1, prompt: pagePrompt,
      systemInstruction: pageSystem, schema, responseJsonSchema, maxTokens, maxTokensCap,
      isCritic, citedRows, runId, signal: pageSignal, timeoutMs: pageTimeoutMs, validate,
    }));
    attempts.push(first.attempt);
    let outcome = first;
    let pageRepaired = false;
    if (!first.ok) {
      if (first.threw) {
        errors.push({ seat, role: meta.role, attempt: attempts.length, message: `${first.error || 'provider call failed'} (${pageLabel})` });
        failedOutcome = first;
        break;
      }
      const repairPrompt = fitRepairPromptForSeat({
        provider: String(agent.provider || ''),
        model: String(agent.modelName || ''),
        seatKind: isCritic ? 'critic' : 'analyst',
        systemInstruction: pageSystem,
        basePrompt: pagePrompt,
        error: first.validation.error,
        buildRepairPrompt: builder,
        maxExtraChars: PROPOSER_REPAIR_RESERVE_CHARS,
      });
      const second = applyTimeoutName(await callScorecardAttempt({
        agent, seat, kind: 'repair', attemptNo: attempts.length + 1, prompt: repairPrompt,
        systemInstruction: pageSystem, schema, responseJsonSchema, maxTokens, maxTokensCap,
        isCritic, citedRows, runId, signal: pageSignal, timeoutMs: pageTimeoutMs, validate,
      }));
      attempts.push(second.attempt);
      if (second.ok) {
        outcome = second;
        pageRepaired = true;
        repaired = true;
      } else if (second.threw) {
        failedOutcome = {
          ...second,
          rawText: first.rawText || second.rawText,
          parsedJson: first.parsedJson ?? second.parsedJson,
          validation: budget.timedOut ? second.validation : first.validation,
          violations: first.violations,
          violationCodes: first.violationCodes,
          rawPicks: first.rawPicks.length > 0 ? first.rawPicks : second.rawPicks,
          rawVerdicts: first.rawVerdicts.length > 0 ? first.rawVerdicts : second.rawVerdicts,
          coercedFromLegacy: first.coercedFromLegacy,
          criticRequest: first.criticRequest || second.criticRequest,
          error: budget.timedOut
            ? budget.timeoutMessage()
            : `repair call failed: ${second.error || 'provider call failed'}`,
        };
        errors.push({ seat, role: meta.role, attempt: attempts.length, message: `${failedOutcome.error} (${pageLabel})` });
        break;
      } else {
        failedOutcome = second;
        errors.push({
          seat, role: meta.role, attempt: attempts.length,
          message: `scorecard validation failed after one repair: ${second.validation.error || 'invalid scorecard'} (${pageLabel})`,
        });
        break;
      }
    }
    lastOutcome = outcome;
    pageResults.push({
      scorecard: outcome.scorecard,
      coveredEventIds: page.eventIds,
      repaired: pageRepaired,
      unstructured: '',
    });
    pageIds.push(page.eventIds);
    budget.notePageCompleted();
  }

  let finalOutcome: AttemptOutcome;
  if (failedOutcome || pageResults.length !== pages.length) {
    finalOutcome = failedOutcome || lastOutcome!;
  } else {
    const merged = mergeScorecardSeatPages({
      seat: seat as any,
      results: pageResults,
      eventIdsByPage: pageIds,
      coveredEventIdsByPage: pageIds,
    });
    const mergedScorecard: any = (merged as any).scorecard;
    if (mergedScorecard) {
      const last = lastOutcome!;
      finalOutcome = {
        ...last,
        ok: true,
        scorecard: mergedScorecard,
        rawText: JSON.stringify(mergedScorecard),
        parsedJson: mergedScorecard,
        validation: { ok: true },
        violations: [],
        violationCodes: [],
        error: undefined,
      } as AttemptOutcome;
    } else {
      finalOutcome = {
        ...lastOutcome!,
        ok: false,
        scorecard: undefined,
        error: 'merged paged scorecard was empty',
      };
    }
  }

  const status: ShadowSeatStatus = finalOutcome.ok ? 'ok' : (failedOutcome?.threw || budget.timedOut) ? 'error' : 'invalid';
  const finishedAt = new Date();
  const lastAttempt = attempts[attempts.length - 1]!;
  const seatFallbacks = attempts.flatMap((attempt) => attempt.fallbacks || []);
  const finalViolations = finalOutcome.violations || [];
  const finalViolationCodes = finalOutcome.violationCodes || [];
  const report: ShadowSeatReport = {
    seat,
    role: meta.role,
    order,
    provider: lastAttempt.provider || meta.configuredProvider,
    model: lastAttempt.model || meta.configuredModel,
    configuredProvider: meta.configuredProvider,
    configuredModel: meta.configuredModel,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedMs),
    rawText: finalOutcome.rawText,
    parsedJson: finalOutcome.parsedJson,
    validation: finalOutcome.validation,
    repaired,
    status,
    attempts,
    fit,
    ...(isCritic
      ? {
          ...(citedRows ? { citedRows: citedRows.map((row) => row.toUpperCase()) } : {}),
          rawPicks: finalOutcome.rawPicks,
          rawVerdicts: finalOutcome.rawVerdicts,
          ...(finalOutcome.coercedFromLegacy ? { coercedFromLegacy: true } : {}),
          ...(finalOutcome.criticRequest ? { criticRequest: finalOutcome.criticRequest } : {}),
          ...(finalViolations.length > 0 ? { violations: finalViolations } : {}),
          ...(finalViolationCodes.length > 0 ? { violationCodes: finalViolationCodes } : {}),
        }
      : {}),
    ...(seatFallbacks.length > 0 ? { fallbacks: seatFallbacks, fallback: seatFallbacks[0] } : {}),
    ...(!finalOutcome.ok && finalOutcome.error ? { error: finalOutcome.error } : {}),
  };
  return {
    report,
    ...(finalOutcome.ok && finalOutcome.scorecard ? { scorecard: finalOutcome.scorecard } : {}),
    errors,
  };
}

async function executeScorecardSeatInner(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  order: number;
  prompt: string;
  systemInstruction: string;
  fit?: SeatFitRecord;
  unfitReason?: string;
  pages?: SeatFitPage[];
  schema: { safeParse: (data: unknown) => any };
  responseJsonSchema?: Record<string, any>;
  maxTokens?: number;
  maxTokensCap?: number;
  isCritic: boolean;
  runId: string;
  signal: AbortSignal;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  citedRows?: string[];
  buildRepairPrompt?: (basePrompt: string, error?: string) => string;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}, budget: SeatBudget): Promise<ScorecardSeatOutcome> {
  const { agent, seat, order, prompt, systemInstruction, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, runId, snapshot, agents, citedRows, buildRepairPrompt, validate } = params;
  const meta = configuredSeatMeta(seat, snapshot, agents);
  const fitRecord: SeatFitRecord = params.fit || {
    strategy: 'none',
    droppedBlocks: [],
    pages: 1,
    originalChars: systemInstruction.length + prompt.length,
    sentChars: systemInstruction.length + prompt.length,
  };
  if (fitRecord.strategy === 'unfit') {
    const unfit = unfitSeatReport({
      seat,
      order,
      snapshot,
      agents,
      fit: fitRecord,
      reason: params.unfitReason
        ? `seat_content_unfit_for_model (${seat}): ${params.unfitReason}`
        : `seat_content_unfit_for_model (${seat})`,
      provider: String(agent.provider || '') || undefined,
      model: String(agent.modelName || '') || undefined,
    });
    return unfit;
  }
  if (params.pages && params.pages.length > 1) {
    return executePagedScorecardSeat({
      agent, seat, order, pages: params.pages, fallbackPrompt: prompt, fallbackSystem: systemInstruction,
      fit: fitRecord, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, runId, signal: budget.signal, budget,
      snapshot, agents, citedRows, buildRepairPrompt, validate,
    });
  }
  const errors: ShadowErrorEntry[] = [];
  const attempts: ShadowAttempt[] = [];
  const startedAt = new Date();
  const startedMs = startedAt.getTime();

  const applySingleTimeoutName = (outcome: AttemptOutcome): AttemptOutcome => {
    if (!budget.timedOut || outcome.ok) return outcome;
    const message = budget.timeoutMessage();
    outcome.error = message;
    outcome.threw = true;
    outcome.validation = { ok: false, error: message };
    outcome.attempt.error = message;
    outcome.attempt.validation = { ok: false, error: message };
    return outcome;
  };
  const singlePageTimeoutMs = getSeatTimeoutBudget(
    String(agent.provider || ''),
    String(agent.modelName || ''),
    1,
  ).timeoutMs;
  const first = applySingleTimeoutName(await callScorecardAttempt({
    agent, seat, kind: 'initial', attemptNo: 1, prompt, systemInstruction, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, citedRows, runId, signal: budget.signal, timeoutMs: singlePageTimeoutMs, validate,
  }));
  attempts.push(first.attempt);

  let finalOutcome = first;
  let repaired = false;
  let failed = !first.ok;

  if (first.ok) {
    failed = false;
  } else if (first.threw) {
    errors.push({
      seat,
      role: meta.role,
      attempt: 1,
      message: first.error || 'provider call failed',
    });
  } else if (budget.timedOut) {
    finalOutcome = applySingleTimeoutName({ ...first, threw: true } as AttemptOutcome);
    errors.push({
      seat,
      role: meta.role,
      attempt: 1,
      message: finalOutcome.error || 'seat_timeout',
    });
  } else {
    const repairBuilder = buildRepairPrompt || buildScorecardRepairPrompt;
    const repairPrompt = fitRepairPromptForSeat({
      provider: String(agent.provider || ''),
      model: String(agent.modelName || ''),
      seatKind: isCritic ? 'critic' : 'analyst',
      systemInstruction,
      basePrompt: prompt,
      error: first.validation.error,
      buildRepairPrompt: repairBuilder,
    });
    const second = applySingleTimeoutName(await callScorecardAttempt({
      agent, seat, kind: 'repair', attemptNo: 2, prompt: repairPrompt, systemInstruction, schema, responseJsonSchema, maxTokens, maxTokensCap, isCritic, citedRows, runId, signal: budget.signal, timeoutMs: singlePageTimeoutMs, validate,
    }));
    attempts.push(second.attempt);
    if (second.ok) {
      finalOutcome = second;
      repaired = true;
      failed = false;
    } else if (second.threw) {
      // Match runScorecardSeat: a failed repair call keeps the first reply's raw/parsed content.
      finalOutcome = {
        ...second,
        rawText: first.rawText || second.rawText,
        parsedJson: first.parsedJson ?? second.parsedJson,
        validation: budget.timedOut ? second.validation : first.validation,
        violations: first.violations,
        violationCodes: first.violationCodes,
        rawPicks: first.rawPicks.length > 0 ? first.rawPicks : second.rawPicks,
        rawVerdicts: first.rawVerdicts.length > 0 ? first.rawVerdicts : second.rawVerdicts,
        coercedFromLegacy: first.coercedFromLegacy,
        criticRequest: first.criticRequest || second.criticRequest,
        error: budget.timedOut
          ? budget.timeoutMessage()
          : `repair call failed: ${second.error || 'provider call failed'}`,
      };
      errors.push({
        seat,
        role: meta.role,
        attempt: 2,
        message: finalOutcome.error || 'repair call failed',
        ...(isCritic && finalOutcome.violationCodes.length > 0
          ? { violationCodes: finalOutcome.violationCodes }
          : {}),
        ...(isCritic ? { rawPicks: finalOutcome.rawPicks, rawVerdicts: finalOutcome.rawVerdicts } : {}),
      });
    } else {
      finalOutcome = second;
      errors.push({
        seat,
        role: meta.role,
        message: `scorecard validation failed after one repair: ${second.validation.error || 'invalid scorecard'}`,
        ...(isCritic && second.violationCodes.length > 0
          ? { violationCodes: second.violationCodes }
          : {}),
        ...(isCritic ? { rawPicks: second.rawPicks, rawVerdicts: second.rawVerdicts } : {}),
      });
    }
  }

  if (finalOutcome.ok) budget.notePageCompleted();
  const status: ShadowSeatStatus = finalOutcome.ok ? 'ok' : (first.threw || budget.timedOut) ? 'error' : 'invalid';
  const finishedAt = new Date();
  const lastAttempt = attempts[attempts.length - 1]!;
  const finalRawPicks = isCritic
    ? finalOutcome.rawPicks.length > 0
      ? finalOutcome.rawPicks
      : extractRawPicks(stringifyJson(finalOutcome.rawText), finalOutcome.parsedJson)
    : [];
  const finalRawVerdicts = isCritic
    ? finalOutcome.rawVerdicts.length > 0
      ? finalOutcome.rawVerdicts
      : extractRawVerdicts(stringifyJson(finalOutcome.rawText), finalOutcome.parsedJson)
    : [];
  const finalViolations = finalOutcome.violations || [];
  const finalViolationCodes = finalOutcome.violationCodes || [];
  const seatFallbacks = attempts.flatMap((attempt) => attempt.fallbacks || []);
  const report: ShadowSeatReport = {
    seat,
    role: meta.role,
    order,
    provider: lastAttempt.provider || meta.configuredProvider,
    model: lastAttempt.model || meta.configuredModel,
    configuredProvider: meta.configuredProvider,
    configuredModel: meta.configuredModel,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedMs),
    rawText: finalOutcome.rawText,
    parsedJson: finalOutcome.parsedJson,
    validation: finalOutcome.validation,
    repaired,
    status,
    attempts,
    fit: fitRecord,
    ...(isCritic
      ? {
          ...(citedRows ? { citedRows: citedRows.map((row) => row.toUpperCase()) } : {}),
          rawPicks: finalRawPicks,
          rawVerdicts: finalRawVerdicts,
          ...(finalOutcome.coercedFromLegacy ? { coercedFromLegacy: true } : {}),
          ...(finalOutcome.criticRequest ? { criticRequest: finalOutcome.criticRequest } : {}),
          ...(finalViolations.length > 0 ? { violations: finalViolations } : {}),
          ...(finalViolationCodes.length > 0 ? { violationCodes: finalViolationCodes } : {}),
        }
      : {}),
    ...(seatFallbacks.length > 0 ? { fallbacks: seatFallbacks, fallback: seatFallbacks[0] } : {}),
    ...(!finalOutcome.ok && finalOutcome.error ? { error: finalOutcome.error } : {}),
  };

  return {
    report,
    ...(finalOutcome.ok && finalOutcome.scorecard ? { scorecard: finalOutcome.scorecard } : {}),
    errors,
  };
}

async function executeScorecardSeat(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  order: number;
  prompt: string;
  systemInstruction: string;
  fit?: SeatFitRecord;
  unfitReason?: string;
  pages?: SeatFitPage[];
  schema: { safeParse: (data: unknown) => any };
  responseJsonSchema?: Record<string, any>;
  maxTokens?: number;
  maxTokensCap?: number;
  isCritic: boolean;
  runId: string;
  signal: AbortSignal;
  seatTimeoutMs?: number;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  citedRows?: string[];
  buildRepairPrompt?: (basePrompt: string, error?: string) => string;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}): Promise<ScorecardSeatOutcome> {
  const pagesNeeded = params.pages && params.pages.length > 1 ? params.pages.length : 1;
  const budgetMs = params.seatTimeoutMs && params.seatTimeoutMs > 0
    ? params.seatTimeoutMs
    : DEFAULT_SEAT_TIMEOUT_MS;
  const budget = createSeatBudget(params.seat, pagesNeeded, budgetMs, params.signal);
  const fitRecord: SeatFitRecord = params.fit || {
    strategy: 'none',
    droppedBlocks: [],
    pages: 1,
    originalChars: params.systemInstruction.length + params.prompt.length,
    sentChars: params.systemInstruction.length + params.prompt.length,
  };
  const sentinel = Symbol('seat_timeout');
  try {
    const raced = await Promise.race([
      executeScorecardSeatInner(params, budget),
      budget.timeoutPromise.then(() => sentinel),
    ]);
    if (typeof raced === 'symbol') {
      return seatTimeoutOutcome({
        budget,
        order: params.order,
        snapshot: params.snapshot,
        agents: params.agents,
        fit: fitRecord,
        isCritic: params.isCritic,
        citedRows: params.citedRows,
      });
    }
    if (budget.timedOut && !raced.scorecard) {
      const named = seatTimeoutOutcome({
        budget,
        order: params.order,
        snapshot: params.snapshot,
        agents: params.agents,
        fit: fitRecord,
        isCritic: params.isCritic,
        citedRows: params.citedRows,
      });
      const hasNamed = (raced.errors || []).some((entry) => /seat_timeout/i.test(String(entry.message || '')));
      return {
        report: {
          ...named.report,
          attempts: raced.report.attempts || [],
          startedAt: raced.report.startedAt || named.report.startedAt,
          durationMs: raced.report.durationMs || named.report.durationMs,
        },
        errors: hasNamed ? raced.errors : named.errors,
      };
    }
    return raced;
  } finally {
    budget.dispose();
  }
}

async function executePagedManagerSeat(params: {
  agent: Agent;
  pages: SeatFitPage[];
  fit: SeatFitRecord;
  runId: string;
  signal: AbortSignal;
  budget: SeatBudget;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  targetLegs?: number;
}): Promise<{ report: ShadowSeatReport; finalManagerResult: any | null; errors: ShadowErrorEntry[] }> {
  const { agent, pages, fit, runId, budget, snapshot, agents, targetLegs } = params;
  const meta = configuredSeatMeta('manager', snapshot, agents);
  const errors: ShadowErrorEntry[] = [];
  const attempts: ShadowAttempt[] = [];
  const fallbackRecords: ShadowFallbackRecord[] = [];
  const parsedPages: any[] = [];
  const pageTimeoutMs = getSeatTimeoutBudget(
    String(agent.provider || ''),
    String(agent.modelName || ''),
    pages.length,
  ).timeoutMs;
  const startedAt = new Date();
  const startedMs = startedAt.getTime();
  let validation: ShadowValidation = { ok: true };
  let rawText = '';
  let parsedJson: unknown = null;
  let error: string | undefined;
  let status: ShadowSeatStatus = 'ok';
  let lastUsed = { provider: String(agent.provider || ''), model: String(agent.modelName || '') };

  for (let index = 0; index < pages.length; index += 1) {
    const page = pages[index]!;
    const pageLabel = `part ${index + 1}/${pages.length}`;
    if (budget.timedOut) {
      const message = budget.timeoutMessage();
      const now = new Date();
      const attempt: ShadowAttempt = {
        attempt: attempts.length + 1,
        kind: 'manager',
        provider: lastUsed.provider,
        model: lastUsed.model,
        startedAt: now.toISOString(),
        finishedAt: now.toISOString(),
        durationMs: 0,
        rawText: '',
        parsedJson: null,
        validation: { ok: false, error: message },
        fit,
        error: message,
      };
      attempts.push(attempt);
      rawText = '';
      parsedJson = null;
      validation = attempt.validation;
      error = `${message} (${pageLabel})`;
      errors.push({ seat: 'manager', role: meta.role, attempt: attempt.attempt, message: error });
      parsedPages.length = 0;
      status = 'error';
      break;
    }
    agent.setSystemInstruction(page.systemInstruction);
    const context = new SwarmContext();
    (context as any).id = `${runId}:manager:${index + 1}`;
    (context as any).abortSignal = budget.signal;
    const attemptStartedAt = new Date();
    const attemptStartedMs = attemptStartedAt.getTime();
    let raw: unknown;
    let thrown: unknown;
    try {
      raw = await agent.run(page.prompt, context, {
        responseMimeType: 'application/json',
        zodSchema: ManagerResponseSchema,
        bypassCache: true,
        groqMode: 'chat',
        noRetry: true,
        seatTimeoutBudgetMs: pageTimeoutMs,
        signal: budget.signal,
      } as any);
    } catch (err) {
      thrown = err;
    }
    const used = extractActualModel(context.events, String(agent.provider), String(agent.modelName || ''));
    lastUsed = used;
    const pageFallbacks = extractFallbackRecords({
      events: context.events,
      seat: 'manager',
      attempt: attempts.length + 1,
      kind: 'manager',
      originalProvider: String(agent.provider || ''),
      originalModel: String(agent.modelName || ''),
      usedProvider: used.provider,
      usedModel: used.model,
    });
    fallbackRecords.push(...pageFallbacks);
    const attemptFinishedAt = new Date();
    let pageRawText = '';
    let pageParsedJson: unknown = null;
    let pageError: string | undefined;
    let pageValidation: ShadowValidation = { ok: true };
    let pageParsed: any = null;
    if (thrown !== undefined) {
      pageError = budget.timedOut
        ? budget.timeoutMessage()
        : `provider call failed: ${errorText(thrown)}`;
      pageValidation = { ok: false, error: pageError };
      status = 'error';
    } else {
      pageRawText = stringifyJson(raw);
      try {
        const guarded = guardManagerResponse(raw, 'Executive Swarm Synthesis');
        const parsed = ManagerResponseSchema.safeParse(guarded);
        if (parsed.success) {
          pageParsedJson = guarded;
          pageParsed = guarded;
        } else {
          const detail = (parsed.error.issues || [])
            .map((issue: any) => `${(issue.path || []).join('.') || '(root)'}: ${issue.message}`)
            .join('; ')
            .slice(0, 400);
          pageValidation = { ok: false, error: detail || 'invalid ManagerResponse' };
          pageParsedJson = typeof raw === 'string' ? parseJsonSafe<unknown>(raw, null) : (raw ?? null);
          pageError = `manager response validation failed: ${pageValidation.error}`;
          status = 'invalid';
        }
      } catch (guardErr) {
        pageValidation = { ok: false, error: `manager guard failed: ${errorText(guardErr)}` };
        pageParsedJson = typeof raw === 'string' ? parseJsonSafe<unknown>(raw, null) : (raw ?? null);
        pageError = pageValidation.error;
        status = 'invalid';
      }
    }
    const attempt: ShadowAttempt = {
      attempt: attempts.length + 1,
      kind: 'manager',
      provider: used.provider,
      model: used.model,
      startedAt: attemptStartedAt.toISOString(),
      finishedAt: attemptFinishedAt.toISOString(),
      durationMs: Math.max(0, attemptFinishedAt.getTime() - attemptStartedMs),
      rawText: pageRawText,
      parsedJson: pageParsedJson,
      validation: pageValidation,
      fit,
      ...(pageFallbacks.length > 0 ? { fallbacks: pageFallbacks, fallback: pageFallbacks[0] } : {}),
      ...(pageError ? { error: pageError } : {}),
    };
    attempts.push(attempt);
    rawText = pageRawText;
    parsedJson = pageParsedJson;
    validation = pageValidation;
    if (!pageValidation.ok) {
      error = `${pageError || 'manager page validation failed'} (${pageLabel})`;
      errors.push({ seat: 'manager', role: meta.role, attempt: attempt.attempt, message: error });
      parsedPages.length = 0;
      break;
    }
    parsedPages.push(pageParsed);
    budget.notePageCompleted();
  }

  let finalManagerResult: any | null = null;
  if (status === 'error' && budget.timedOut && !error) {
    error = budget.timeoutMessage();
    validation = { ok: false, error };
    errors.push({ seat: 'manager', role: meta.role, attempt: attempts.length, message: error });
  }
  if (status === 'ok' && parsedPages.length === pages.length) {
    const merged = mergeManagerResponses(parsedPages, { targetLegs });
    const parsedMerged = ManagerResponseSchema.safeParse(merged);
    if (merged && parsedMerged.success) {
      finalManagerResult = merged;
      rawText = JSON.stringify(merged);
      parsedJson = merged;
      validation = { ok: true };
    } else {
      status = 'invalid';
      error = 'merged paged manager response failed validation';
      validation = { ok: false, error };
      errors.push({ seat: 'manager', role: meta.role, attempt: attempts.length, message: error });
    }
  }
  const finishedAt = new Date();
  const lastAttempt = attempts[attempts.length - 1];
  const report: ShadowSeatReport = {
    seat: 'manager',
    role: meta.role,
    order: 4,
    provider: lastAttempt?.provider || lastUsed.provider || meta.configuredProvider,
    model: lastAttempt?.model || lastUsed.model || meta.configuredModel,
    configuredProvider: meta.configuredProvider,
    configuredModel: meta.configuredModel,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedMs),
    rawText,
    parsedJson,
    validation,
    repaired: false,
    status,
    attempts,
    fit,
    ...(fallbackRecords.length > 0 ? { fallbacks: fallbackRecords, fallback: fallbackRecords[0] } : {}),
    ...(error ? { error } : {}),
  };
  return { report, finalManagerResult, errors };
}

async function executeManagerSeatInner(params: {
  agent: Agent;
  prompt: string;
  systemInstruction: string;
  fit?: SeatFitRecord;
  unfitReason?: string;
  pages?: SeatFitPage[];
  runId: string;
  signal: AbortSignal;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  targetLegs?: number;
}, budget: SeatBudget): Promise<{ report: ShadowSeatReport; finalManagerResult: any | null; errors: ShadowErrorEntry[] }> {
  const { agent, prompt, systemInstruction, runId, snapshot, agents, targetLegs } = params;
  const meta = configuredSeatMeta('manager', snapshot, agents);
  const fitRecord: SeatFitRecord = params.fit || {
    strategy: 'none',
    droppedBlocks: [],
    pages: 1,
    originalChars: systemInstruction.length + prompt.length,
    sentChars: systemInstruction.length + prompt.length,
  };
  if (fitRecord.strategy === 'unfit') {
    const unfit = unfitSeatReport({
      seat: 'manager',
      order: 4,
      snapshot,
      agents,
      fit: fitRecord,
      reason: params.unfitReason
        ? `seat_content_unfit_for_model (manager): ${params.unfitReason}`
        : 'seat_content_unfit_for_model (manager)',
    });
    return { ...unfit, finalManagerResult: null };
  }
  if (params.pages && params.pages.length > 1) {
    return executePagedManagerSeat({
      agent, pages: params.pages, fit: fitRecord, runId, signal: budget.signal, budget, snapshot, agents, targetLegs,
    });
  }
  const errors: ShadowErrorEntry[] = [];
  agent.setSystemInstruction(systemInstruction);
  const context = new SwarmContext();
  (context as any).id = `${runId}:manager`;
  (context as any).abortSignal = budget.signal;
  const startedAt = new Date();
  const startedMs = startedAt.getTime();

  let raw: unknown;
  let thrown: unknown;
  try {
    raw = await agent.run(prompt, context, {
      responseMimeType: 'application/json',
      zodSchema: ManagerResponseSchema,
      bypassCache: true,
      groqMode: 'chat',
      noRetry: true,
      seatTimeoutBudgetMs: getSeatTimeoutBudget(
        String(agent.provider || ''),
        String(agent.modelName || ''),
        1,
      ).timeoutMs,
      signal: budget.signal,
    } as any);
  } catch (err) {
    thrown = err;
  }
  const durationMs = Math.max(0, Date.now() - startedMs);
  const finishedAt = new Date();
  const used = extractActualModel(context.events, String(agent.provider), String(agent.modelName || ''));
  const fallbacks = extractFallbackRecords({
    events: context.events,
    seat: 'manager',
    attempt: 1,
    kind: 'manager',
    originalProvider: String(agent.provider || ''),
    originalModel: String(agent.modelName || ''),
    usedProvider: used.provider,
    usedModel: used.model,
  });

  let validation: ShadowValidation;
  let rawText = '';
  let parsedJson: unknown = null;
  let finalManagerResult: any | null = null;
  let error: string | undefined;

  if (thrown !== undefined) {
    error = budget.timedOut
      ? budget.timeoutMessage()
      : `provider call failed: ${errorText(thrown)}`;
    validation = { ok: false, error };
    errors.push({ seat: 'manager', role: meta.role, attempt: 1, message: error });
  } else {
    rawText = stringifyJson(raw);
    try {
      const guarded = guardManagerResponse(raw, 'Executive Swarm Synthesis');
      const parsed = ManagerResponseSchema.safeParse(guarded);
      if (parsed.success) {
        validation = { ok: true };
        parsedJson = guarded;
        finalManagerResult = guarded;
      } else {
        const detail = (parsed.error.issues || [])
          .map((issue: any) => `${(issue.path || []).join('.') || '(root)'}: ${issue.message}`)
          .join('; ')
          .slice(0, 400);
        validation = { ok: false, error: detail || 'invalid ManagerResponse' };
        parsedJson = typeof raw === 'string' ? parseJsonSafe<unknown>(raw, null) : (raw ?? null);
        error = `manager response validation failed: ${validation.error}`;
      }
    } catch (guardErr) {
      validation = { ok: false, error: `manager guard failed: ${errorText(guardErr)}` };
      parsedJson = typeof raw === 'string' ? parseJsonSafe<unknown>(raw, null) : (raw ?? null);
      error = validation.error;
    }
    if (!validation.ok) {
      errors.push({ seat: 'manager', role: meta.role, message: error || 'manager validation failed' });
    }
  }

  const attempt: ShadowAttempt = {
    attempt: 1,
    kind: 'manager',
    provider: used.provider,
    model: used.model,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    rawText,
    parsedJson,
    validation,
    ...(fallbacks.length > 0 ? { fallbacks, fallback: fallbacks[0] } : {}),
    ...(error ? { error } : {}),
  };
  if (validation.ok) budget.notePageCompleted();
  const status: ShadowSeatStatus = validation.ok ? 'ok' : (thrown !== undefined || budget.timedOut) ? 'error' : 'invalid';
  const report: ShadowSeatReport = {
    seat: 'manager',
    role: meta.role,
    order: 4,
    provider: used.provider || meta.configuredProvider,
    model: used.model || meta.configuredModel,
    configuredProvider: meta.configuredProvider,
    configuredModel: meta.configuredModel,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    rawText,
    parsedJson,
    validation,
    repaired: false,
    status,
    attempts: [attempt],
    fit: fitRecord,
    ...(fallbacks.length > 0 ? { fallbacks, fallback: fallbacks[0] } : {}),
    ...(error ? { error } : {}),
  };
  return { report, finalManagerResult, errors };
}

async function executeManagerSeat(params: {
  agent: Agent;
  prompt: string;
  systemInstruction: string;
  fit?: SeatFitRecord;
  unfitReason?: string;
  pages?: SeatFitPage[];
  runId: string;
  signal: AbortSignal;
  seatTimeoutMs?: number;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  targetLegs?: number;
}): Promise<{ report: ShadowSeatReport; finalManagerResult: any | null; errors: ShadowErrorEntry[] }> {
  const pagesNeeded = params.pages && params.pages.length > 1 ? params.pages.length : 1;
  const budgetMs = params.seatTimeoutMs && params.seatTimeoutMs > 0
    ? params.seatTimeoutMs
    : DEFAULT_SEAT_TIMEOUT_MS;
  const budget = createSeatBudget('manager', pagesNeeded, budgetMs, params.signal);
  const fitRecord: SeatFitRecord = params.fit || {
    strategy: 'none',
    droppedBlocks: [],
    pages: 1,
    originalChars: params.systemInstruction.length + params.prompt.length,
    sentChars: params.systemInstruction.length + params.prompt.length,
  };
  const sentinel = Symbol('seat_timeout');
  try {
    const raced = await Promise.race([
      executeManagerSeatInner(params, budget),
      budget.timeoutPromise.then(() => sentinel),
    ]);
    if (typeof raced === 'symbol') {
      return managerTimeoutOutcome({
        budget,
        snapshot: params.snapshot,
        agents: params.agents,
        fit: fitRecord,
      });
    }
    if (budget.timedOut && !raced.finalManagerResult) {
      const named = managerTimeoutOutcome({
        budget,
        snapshot: params.snapshot,
        agents: params.agents,
        fit: fitRecord,
      });
      const hasNamed = (raced.errors || []).some((entry) => /seat_timeout/i.test(String(entry.message || '')));
      return {
        report: {
          ...named.report,
          attempts: raced.report.attempts || [],
          startedAt: raced.report.startedAt || named.report.startedAt,
          durationMs: raced.report.durationMs || named.report.durationMs,
        },
        finalManagerResult: null,
        errors: hasNamed ? raced.errors : named.errors,
      };
    }
    return raced;
  } finally {
    budget.dispose();
  }
}

function summarizeSnapshotForReport(snapshot: ShadowSnapshot): ShadowRunReport['snapshot'] {
  return {
    task: snapshot.task,
    eventIds: snapshot.eventIds,
    dataBytes: new TextEncoder().encode(snapshot.data).length,
    games: snapshot.eventIds.length,
    rows: new Set(Array.from(snapshot.data.matchAll(/\b(R\d+)\b/g), (match) => match[1])).size,
    scorecardMode: snapshot.scorecardMode,
    ...(typeof snapshot.allowParlay === 'boolean' ? { allowParlay: snapshot.allowParlay } : {}),
    ...(typeof snapshot.allowSameGame === 'boolean' ? { allowSameGame: snapshot.allowSameGame } : {}),
    ...(snapshot.domain ? { domain: snapshot.domain } : {}),
    ...(snapshot.domains ? { domains: snapshot.domains } : {}),
    agents: snapshot.agents.map((agent) => ({ ...agent })),
  };
}

function deriveFinalStatus(managerResult: any): ShadowFinalStatus {
  if (!managerResult || typeof managerResult !== 'object') return 'failed';
  const picks = Array.isArray(managerResult.picks) ? managerResult.picks : [];
  const status = String(managerResult.status || '').toLowerCase();
  const noPlay =
    picks.length === 0 ||
    managerResult.wageringPass === true ||
    managerResult.pass === true ||
    status === 'no_play';
  return noPlay ? 'no_play' : 'ok';
}

function sortConsensusRows(rows: Iterable<string>): string[] {
  return Array.from(new Set(Array.from(rows, (row) => String(row || '').trim().toUpperCase()).filter(Boolean)))
    .sort((a, b) => (Number(a.slice(1)) || 0) - (Number(b.slice(1)) || 0));
}

function buildShadowConsensusRecord(params: {
  overlap: ReturnType<typeof computeAnalystOverlap>;
  approvedRowIds: string[];
  criticBlanketVeto: boolean;
  criticVerdictCounts: ShadowCriticVerdictCounts;
  criticBlanketVetoReasonCounts: Record<string, number>;
  criticLineGuardAdjustments: ShadowCriticLineGuardAdjustment[];
  targetLegCount: number | null;
  requestedLegCount?: number | null;
  adaptiveLegCount?: boolean;
  legCountReason: ShadowConsensusRecord['legCountReason'];
  rejectedPickIds?: Array<{ row: string | null; reason: string }>;
  managerResult: any | null;
  managerReportStatus?: ShadowSeatStatus;
  managerConsensusClaimRejected: boolean;
  managerConsensusClaim: string | null;
}): ShadowConsensusRecord {
  const a1Rows = sortConsensusRows(params.overlap.a1Rows);
  const a2Rows = sortConsensusRows(params.overlap.a2Rows);
  const a1Set = new Set(a1Rows);
  const a2Set = new Set(a2Rows);
  const approvedRowIds = sortConsensusRows(params.approvedRowIds);
  const approvedRowsByProposer = {
    a1Only: approvedRowIds.filter((row) => a1Set.has(row) && !a2Set.has(row)),
    a2Only: approvedRowIds.filter((row) => !a1Set.has(row) && a2Set.has(row)),
    both: approvedRowIds.filter((row) => a1Set.has(row) && a2Set.has(row)),
  };
  let level: ShadowConsensusRecord['level'];
  let reason: ShadowConsensusRecord['reason'];
  if (params.overlap.count === 0) {
    level = 'none';
    reason = 'no_shared_proposer_rows';
  } else if (a1Set.size === a2Set.size && a1Rows.every((row) => a2Set.has(row))) {
    level = 'full';
    reason = 'full_proposer_row_overlap';
  } else {
    level = 'low';
    reason = 'low_proposer_row_overlap';
  }
  const managerOutcome: ShadowConsensusRecord['managerOutcome'] = params.managerResult
    ? (deriveFinalStatus(params.managerResult) === 'no_play' ? 'no_play' : 'ok')
    : (params.managerReportStatus === 'error' || params.managerReportStatus === 'invalid' ? 'failed' : 'not_run');
  const rawReason = params.managerResult && typeof params.managerResult.reason === 'string'
    ? params.managerResult.reason.trim()
    : '';
  const managerPicks = params.managerResult && Array.isArray(params.managerResult.picks)
    ? params.managerResult.picks
    : [];
  const managerSelectedRowIds = sortConsensusRows(
    managerPicks.map((pick: any) =>
      typeof pick === 'string' ? pick : pick?.row ?? pick?.rowId ?? pick?.row_id ?? ''
    ).filter((row: unknown) => typeof row === 'string' && row.trim())
  );
  const insufficientLegs = params.legCountReason === 'insufficient_approved_legs' ||
    /^insufficient_approved_legs\b/i.test(rawReason);
  const unapprovedPick = params.legCountReason === 'manager_unapproved_pick' ||
    /^manager_unapproved_pick\b/i.test(rawReason);
  const noPlayCause: ShadowConsensusRecord['noPlayCause'] = managerOutcome === 'no_play'
    ? (approvedRowIds.length === 0
        ? 'no_approved_rows'
        : (unapprovedPick
            ? 'manager_unapproved_pick'
            : (insufficientLegs ? 'insufficient_approved_legs' : 'manager_pass')))
    : null;
  return {
    overlap: params.overlap.count,
    overlapRows: sortConsensusRows(params.overlap.rows),
    a1Rows,
    a2Rows,
    level,
    reason,
    approvedRowIds,
    approvedRowsByProposer,
    criticBlanketVeto: params.criticBlanketVeto,
    criticVerdictCounts: params.criticVerdictCounts,
    criticBlanketVetoReasonCounts: params.criticBlanketVetoReasonCounts,
    criticLineGuardAdjustments: params.criticLineGuardAdjustments,
    approvedRowCount: approvedRowIds.length,
    managerSelectedLegCount: managerPicks.length,
    managerSelectedRowIds,
    targetLegCount: params.targetLegCount,
    requestedLegCount: params.requestedLegCount ?? params.targetLegCount,
    adaptiveLegCount: params.adaptiveLegCount === true,
    legCountReason: params.legCountReason,
    rejectedPickIds: params.rejectedPickIds || [],
    managerOutcome,
    noPlayCause,
    noPlayReason: managerOutcome === 'no_play' ? rawReason || null : null,
    managerConsensusClaimRejected: params.managerConsensusClaimRejected,
    managerConsensusClaim: params.managerConsensusClaim,
  };
}

const FREE_SEAT_FALLBACK_MODELS: Record<string, RegExp[]> = {
  groq: [/^(?:openai\/gpt-oss-(?:20b|120b)|qwen\/qwen3\.8-27b|llama-3\.3-70b-versatile)$/i],
  cloudflare: [/^@cf\//i],
  nvidia: [/nemotron/i],
  gemini: [/^(?:gemini-3\.5-flash-lite|gemini-3\.1-flash-lite|gemini-3\.8-flash)$/i],
  cohere: [/^command-a-03-2025$/i],
  openrouter: [/^nvidia\/nemotron-3\.5-lightning:free$/i],
};

function isFreeSeatFallbackCredential(provider: string, model: string): boolean {
  const p = String(provider || '').trim().toLowerCase();
  const m = String(model || '').trim();
  if (!p) return false;
  // Test/local mock providers are allowed; production adapters remain real providers only.
  if (p.includes('mock') || p === 'simulated') return true;
  const patterns = FREE_SEAT_FALLBACK_MODELS[p];
  if (!patterns) return false;
  if (!m) return false;
  return patterns.some((pattern) => pattern.test(m));
}

/**
 * Builds the backup provider agents for a seat from the resolved fallback chain.
 * Chain order is preserved, the primary provider is excluded, and paid/unknown
 * models are skipped. Backups share the seat role, id, and maxTokens so the
 * same seat content/schema reaches every provider.
 */
function buildSeatFallbackAgents(primaryAgent: Agent, seat: ShadowSeatId): Agent[] {
  const rawFallbacks = typeof primaryAgent.getFallbacks === 'function' ? primaryAgent.getFallbacks() : [];
  const primaryKey = `${String(primaryAgent.provider || '').toLowerCase()}::${String(primaryAgent.modelName || '').toLowerCase()}`;
  const seen = new Set<string>([primaryKey]);
  const out: Agent[] = [];
  for (const credential of rawFallbacks) {
    if (!credential || !credential.provider) continue;
    const provider = String(credential.provider || '').trim();
    const model = String(credential.modelName || '').trim();
    if (!isFreeSeatFallbackCredential(provider, model)) continue;
    const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fallbackAgent = new Agent(
      primaryAgent.role,
      model,
      provider as any,
      credential.apiKey || '',
      credential.aiClient
    );
    fallbackAgent.id = primaryAgent.id || seat;
    fallbackAgent.maxTokens = primaryAgent.maxTokens;
    fallbackAgent.preserveFallbackOrder = true;
    fallbackAgent.disableFallback = true;
    out.push(fallbackAgent);
  }
  return out;
}

type CriticFailureKind = 'capacity' | 'unfit' | 'invalid_output' | 'timeout' | 'error' | 'hard_error';

const EXHAUSTIBLE_PROVIDER_FAILURE_KINDS: ReadonlySet<CriticFailureKind> = new Set([
  'capacity',
  'unfit',
  'invalid_output',
  'timeout',
  'error',
]);

function isExhaustibleProviderFailure(kind: CriticFailureKind): boolean {
  return EXHAUSTIBLE_PROVIDER_FAILURE_KINDS.has(kind);
}

function providerFailureLogOutcome(kind: CriticFailureKind): string {
  if (kind === 'capacity') return 'capacity_failure';
  if (kind === 'unfit') return 'unfit_skipped';
  return kind;
}

/** Names an unfit provider skip with provider, model, block size, trim mode and provider limit. */
function namedProviderUnfitReason(params: {
  provider: string;
  model: string;
  reason?: string;
  blockSize?: number;
  trimMode?: string;
  providerLimit?: number;
}): string {
  const provider = String(params.provider || '').trim() || 'unknown';
  const model = String(params.model || '').trim() || 'default';
  const raw = String(params.reason || '').trim();
  let detail = '';
  for (const prefix of ['provider_unfit_for_model:', 'content_unfit_for_model:']) {
    const idx = raw.indexOf(prefix);
    if (idx < 0) continue;
    const tail = raw.slice(idx + prefix.length);
    const open = tail.indexOf('(');
    const close = tail.lastIndexOf(')');
    if (open >= 0 && close > open) detail = tail.slice(open + 1, close).trim();
    break;
  }
  if (!detail) {
    const parts: string[] = [];
    if (params.blockSize !== undefined) parts.push(`block=seat_content size=${params.blockSize} chars`);
    if (params.trimMode !== undefined) parts.push(`trimmed=${params.trimMode || 'none'}`);
    if (params.providerLimit !== undefined) parts.push(`provider_limit=${params.providerLimit} chars`);
    detail = parts.length > 0 ? parts.join('; ') : (raw || 'content does not fit provider limit');
  }
  return `provider_unfit_for_model:${provider}/${model} (${detail})`;
}

interface KeyedSeatProvider {
  provider: string;
  model: string;
}

/** Keyed provider/model pairs available to the run (resolved primaries and fallbacks). */
function collectKeyedSeatProviders(agents: Partial<Record<ShadowSeatId, Agent>>): KeyedSeatProvider[] {
  const out: KeyedSeatProvider[] = [];
  const seen = new Set<string>();
  for (const seat of SEAT_ORDER) {
    const agent = agents[seat];
    if (!agent) continue;
    const creds = [agent.getPrimaryCredential(), ...agent.getFallbacks()];
    for (const cred of creds) {
      if (!cred || !cred.provider) continue;
      const provider = String(cred.provider || '').trim();
      const model = String(cred.modelName || '').trim();
      if (!provider) continue;
      const key = `${provider.toLowerCase()}::${model.toLowerCase()}`;
      if (seen.has(key)) continue;
      const isMock = /mock|simulated/i.test(provider);
      const keyed = isMock || Boolean(String(cred.apiKey || '').trim() || cred.aiClient);
      if (!keyed) continue;
      seen.add(key);
      out.push({ provider, model });
    }
  }
  return out;
}

/**
 * Named hint line for the all-providers-unfit case: lists keyed providers that
 * can take the unchanged seat content, computed from each capability profile's
 * fit bounds, so the fix path (a key for a larger provider) is visible.
 */
export function buildAllUnfitHintLine(params: {
  seat: ShadowSeatId;
  seatKind: 'analyst' | 'critic' | 'manager';
  pages: SeatFitPage[];
  systemInstruction: string;
  prompt: string;
  keyedProviders: KeyedSeatProvider[];
}): string {
  const pages = params.pages && params.pages.length > 0
    ? params.pages
    : [{
        index: 0,
        total: 1,
        eventIds: [],
        systemInstruction: params.systemInstruction,
        prompt: params.prompt,
      }];
  const canTake: string[] = [];
  const cannotTake: string[] = [];
  for (const candidate of params.keyedProviders) {
    const bounds = getSeatFitBounds(candidate.provider, candidate.model, params.seatKind);
    const fits = pages.every((page) => seatContentFits(page.systemInstruction, page.prompt, bounds));
    const label = `${candidate.provider}/${candidate.model || 'default'} (provider_limit=${bounds.maxPromptChars} chars)`;
    if (fits) canTake.push(label);
    else cannotTake.push(label);
  }
  const maxPageChars = Math.max(
    ...pages.map((page) => page.systemInstruction.length + page.prompt.length),
  );
  return (
    `unfit_capacity_hint: seat=${params.seat} content_pages=${pages.length} max_page_chars=${maxPageChars} ` +
    `keyed providers that can take the seat content unchanged: ${canTake.length > 0 ? canTake.join(', ') : 'none'}; ` +
    `keyed providers that cannot: ${cannotTake.length > 0 ? cannotTake.join(', ') : 'none'}`
  );
}

/**
 * Checks whether a backup provider can take the primary's fitted seat content
 * unchanged (every page). No trimming, shortening, or dropped data is allowed.
 */
function evaluateBackupSeatFit(params: {
  provider: string;
  model: string;
  seatKind: 'critic' | 'analyst';
  pages: SeatFitPage[];
  prompt: string;
  systemInstruction: string;
  primaryFit: SeatFitRecord;
  primaryUnfitReason?: string;
}): {
  fits: boolean;
  pages: SeatFitPage[];
  prompt: string;
  systemInstruction: string;
  fit: SeatFitRecord;
  unfitReason?: string;
} {
  const pages = params.pages && params.pages.length > 0
    ? params.pages
    : [{
        index: 0,
        total: 1,
        eventIds: [],
        systemInstruction: params.systemInstruction,
        prompt: params.prompt,
      }];
  const provider = String(params.provider || '').trim();
  const model = String(params.model || '').trim();
  const bounds = getSeatFitBounds(provider, model, params.seatKind);
  const fitsUnchanged = pages.every((page) =>
    seatContentFits(page.systemInstruction, page.prompt, bounds)
  );
  const sentChars = pages.reduce(
    (sum, page) => sum + page.systemInstruction.length + page.prompt.length,
    0
  );
  if (fitsUnchanged) {
    return {
      fits: true,
      pages,
      prompt: pages[0]!.prompt,
      systemInstruction: pages[0]!.systemInstruction,
      fit: {
        strategy: pages.length > 1 ? 'paged' : 'none',
        droppedBlocks: [],
        pages: pages.length,
        originalChars: params.primaryFit.originalChars,
        sentChars,
      },
    };
  }
  const largestPageChars = Math.max(
    ...pages.map((page) => page.systemInstruction.length + page.prompt.length)
  );
  const primaryDetail = String(params.primaryUnfitReason || '');
  const blockMatch = primaryDetail.match(/block=([a-z_]+)\s+size=(\d+)\s+chars/i);
  const trimMatch = primaryDetail.match(/trimmed=([^;)]+)/i);
  const trimMode = trimMatch?.[1]?.trim() || params.primaryFit.droppedBlocks.join(',') || 'none';
  const blockSize = blockMatch ? Number(blockMatch[2]) : largestPageChars;
  const blockName = blockMatch ? blockMatch[1] : 'seat_content';
  const detail =
    `block=${blockName} size=${blockSize} chars; trimmed=${trimMode}; ` +
    `provider_limit=${bounds.maxPromptChars} chars`;
  const unfitReason = namedProviderUnfitReason({
    provider,
    model,
    reason: `content_unfit_for_model:${provider || 'unknown'}/${model || 'default'} (${detail})`,
  });
  return {
    fits: false,
    pages,
    prompt: pages[0]!.prompt,
    systemInstruction: pages[0]!.systemInstruction,
    fit: {
      strategy: 'unfit',
      droppedBlocks: [],
      pages: pages.length,
      originalChars: params.primaryFit.originalChars,
      sentChars: 0,
    },
    unfitReason,
  };
}

interface CriticFailureInfo {
  provider: string;
  model: string;
  status: number | null;
  attempt: number;
  kind: CriticFailureKind;
  reason: string;
  pages?: number;
  timeoutBudgetMs?: number;
}

/**
 * Classifies why a critic provider attempt failed. 429/quota errors are provider
 * capacity failures and keep the seat alive on the next backup provider; non-429
 * hard 4xx/auth/billing errors fail the seat fast without trying backups.
 */
function classifyCriticSeatFailure(
  report: ShadowSeatReport,
  outcome: { errors: ShadowErrorEntry[] },
): CriticFailureInfo {
  const provider = String(report.provider || report.configuredProvider || '').trim();
  const model = String(report.model || report.configuredModel || '').trim();
  const attempt = Math.max(1, report.attempts.length);
  const errText = String(
    report.error ||
      outcome.errors.map((entry) => entry.message).filter(Boolean).join('; ') ||
      report.validation?.error ||
      'provider call failed',
  ).trim();
  if (
    report.fit?.strategy === 'unfit' ||
    /seat_content_unfit_for_model|provider_unfit_for_model|content_unfit_for_model/.test(errText)
  ) {
    const namedReason = namedProviderUnfitReason({ provider, model, reason: errText });
    return { provider, model, status: null, attempt, kind: 'unfit', reason: namedReason };
  }
  if (report.status === 'invalid') {
    return { provider, model, status: null, attempt, kind: 'invalid_output', reason: errText || 'invalid scorecard' };
  }
  const assessment = assessProviderCapacityFailure(provider, errText);
  const fallbackStatus = report.fallback?.status ?? report.fallbacks?.[0]?.status;
  const status =
    assessment.status ??
    (typeof fallbackStatus === 'number' && Number.isFinite(fallbackStatus) ? fallbackStatus : null) ??
    extractProviderErrorStatus(errText);
  if (assessment.capacity || status === 429) {
    return { provider, model, status: status ?? 429, attempt, kind: 'capacity', reason: errText || 'provider capacity failure' };
  }
  if (/seat_timeout|timed out|\btimeout\b|deadline exceeded|aborted/i.test(errText)) {
    const pages = Math.max(1, Number(report.fit?.pages) || 1);
    const isSeatLevelTimeout = /seat_timeout/i.test(errText);
    const timeoutBudgetMs = isSeatLevelTimeout
      ? undefined
      : getSeatTimeoutBudget(provider, model, pages).timeoutMs;
    return {
      provider,
      model,
      status: status ?? null,
      attempt,
      kind: 'timeout',
      reason: errText || 'timeout',
      pages,
      ...(timeoutBudgetMs !== undefined ? { timeoutBudgetMs } : {}),
    };
  }
  if (status !== null && status >= 500) {
    return { provider, model, status, attempt, kind: 'error', reason: errText || `HTTP ${status}` };
  }
  if (
    (status !== null && status >= 400 && status < 500) ||
    /invalid api key|unauthorized|forbidden|bad request|billing|payment required|not found|model_decommissioned/i.test(errText)
  ) {
    return { provider, model, status: status ?? null, attempt, kind: 'hard_error', reason: errText || `HTTP ${status ?? 'error'}` };
  }
  return { provider, model, status: status ?? null, attempt, kind: 'error', reason: errText || 'provider call failed' };
}

function toProviderFailure(failure: CriticFailureInfo, seat: ShadowSeatId = 'critic'): ShadowProviderFailure {
  return {
    seat,
    provider: failure.provider,
    model: failure.model,
    status: failure.status,
    attempt: failure.attempt,
    kind: failure.kind,
    reason: redactErrorSnippet(failure.reason, 300),
    ...(failure.pages !== undefined ? { pages: failure.pages } : {}),
    ...(failure.timeoutBudgetMs !== undefined ? { timeoutBudgetMs: failure.timeoutBudgetMs } : {}),
  };
}

function logCriticProviderEvent(params: {
  seat: ShadowSeatId;
  provider: string;
  model: string;
  status: number | null;
  attempt: number;
  outcome?: string;
  pages?: number;
  timeoutBudgetMs?: number;
  reason?: string;
  reasonMaxLen?: number;
  answeredBy?: string;
}): void {
  const fields = [
    `seat=${params.seat}`,
    `provider=${params.provider || 'unknown'}`,
    `model=${params.model || 'default'}`,
    `status=${params.status ?? 'none'}`,
    `attempt=${params.attempt}`,
  ];
  if (params.outcome) fields.push(`outcome=${params.outcome}`);
  if (params.pages !== undefined) fields.push(`pages=${params.pages}`);
  if (params.timeoutBudgetMs !== undefined) fields.push(`timeout_budget_ms=${params.timeoutBudgetMs}`);
  if (params.reason) fields.push(`reason=${JSON.stringify(redactErrorSnippet(params.reason, params.reasonMaxLen ?? 220))}`);
  if (params.answeredBy) fields.push(`answeredBy=${params.answeredBy}`);
  const line = `[ShadowSeatProvider] ${fields.join(' ')}`;
  if (params.answeredBy && params.answeredBy !== 'none') console.info(line);
  else console.warn(line);
}

function criticTrialEntry(
  report: ShadowSeatReport,
  source: 'primary' | 'fallback'
): ShadowCriticSeatTrial {
  const lastAttempt = report.attempts[report.attempts.length - 1];
  return {
    provider: lastAttempt?.provider || report.provider,
    model: lastAttempt?.model || report.model,
    source,
    status: report.status,
    attempts: report.attempts.length,
    ...(report.violationCodes && report.violationCodes.length > 0
      ? { violationCodes: report.violationCodes }
      : {}),
    ...(report.error ? { error: report.error } : {}),
  };
}

function mergeCriticSeatReport(params: {
  base: ShadowSeatReport;
  primary: ShadowSeatReport;
  attempts: ShadowAttempt[];
  trials: ShadowCriticSeatTrial[];
  criticTask: ShadowCriticRowTaskEntry[];
  answeredBy?: ShadowCriticSeatAnswer;
  providerFailures?: ShadowProviderFailure[];
}): ShadowSeatReport {
  const { base, primary, attempts, trials, criticTask, answeredBy, providerFailures } = params;
  const combinedAttempts = attempts.map((attempt, index) => ({
    ...attempt,
    attempt: index + 1,
  }));
  const lastAttempt = combinedAttempts[combinedAttempts.length - 1];
  const seatFallbacks = combinedAttempts.flatMap((attempt) => attempt.fallbacks || []);
  const report: ShadowSeatReport = {
    ...base,
    provider: lastAttempt?.provider || base.provider,
    model: lastAttempt?.model || base.model,
    configuredProvider: primary.configuredProvider,
    configuredModel: primary.configuredModel,
    startedAt: primary.startedAt,
    durationMs: base.durationMs,
    attempts: combinedAttempts,
    ...(primary.citedRows ? { citedRows: primary.citedRows } : {}),
    criticTask,
    triedCriticSeats: trials,
    ...(answeredBy ? { answeredBy } : {}),
    ...(seatFallbacks.length > 0
      ? { fallbacks: seatFallbacks, fallback: seatFallbacks[0] }
      : {}),
    ...(providerFailures && providerFailures.length > 0 ? { providerFailures } : {}),
  };
  if (!answeredBy) {
    delete report.answeredBy;
  }
  return report;
}

function mergeFallbackSeatReport(params: {
  base: ShadowSeatReport;
  primary: ShadowSeatReport;
  attempts: ShadowAttempt[];
  answeredBy?: ShadowCriticSeatAnswer;
  providerFailures?: ShadowProviderFailure[];
}): ShadowSeatReport {
  const { base, primary, attempts, answeredBy, providerFailures } = params;
  const combinedAttempts = attempts.map((attempt, index) => ({
    ...attempt,
    attempt: index + 1,
  }));
  const lastAttempt = combinedAttempts[combinedAttempts.length - 1];
  const seatFallbacks = combinedAttempts.flatMap((attempt) => attempt.fallbacks || []);
  const report: ShadowSeatReport = {
    ...base,
    provider: lastAttempt?.provider || base.provider,
    model: lastAttempt?.model || base.model,
    configuredProvider: primary.configuredProvider,
    configuredModel: primary.configuredModel,
    startedAt: primary.startedAt,
    durationMs: base.durationMs,
    attempts: combinedAttempts,
    fit: base.fit || primary.fit,
    ...(seatFallbacks.length > 0
      ? { fallbacks: seatFallbacks, fallback: seatFallbacks[0] }
      : {}),
    ...(providerFailures && providerFailures.length > 0 ? { providerFailures } : {}),
  };
  if (answeredBy) report.answeredBy = answeredBy;
  else delete report.answeredBy;
  return report;
}

async function executeAnalystSeatWithUnfitFailover(params: {
  agent: Agent;
  seat: 'a1' | 'a2';
  order: number;
  fitResult: FitSeatContentResult;
  schema: { safeParse: (data: unknown) => any };
  maxTokens?: number;
  maxTokensCap?: number;
  runId: string;
  signal: AbortSignal;
  seatTimeoutMs?: number;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  keyedProviders: KeyedSeatProvider[];
  refitForProvider?: (provider: string, model: string) => FitSeatContentResult;
}): Promise<ScorecardSeatOutcome> {
  const {
    agent, seat, order, fitResult, schema, maxTokens, maxTokensCap,
    runId, signal, seatTimeoutMs, snapshot, agents, keyedProviders,
  } = params;
  const baseParams = {
    agent,
    seat,
    order,
    prompt: fitResult.prompt,
    systemInstruction: fitResult.systemInstruction,
    fit: fitResult.fit,
    unfitReason: fitResult.unfitReason,
    pages: fitResult.pages,
    schema,
    maxTokens,
    maxTokensCap,
    isCritic: false,
    runId,
    signal,
    seatTimeoutMs,
    snapshot,
    agents,
  };
  const primaryOutcome = await executeScorecardSeat(baseParams);
  const primaryFailure = primaryOutcome.scorecard
    ? null
    : classifyCriticSeatFailure(primaryOutcome.report, primaryOutcome);
  if (!primaryFailure || primaryFailure.kind !== 'unfit') return primaryOutcome;

  const primaryReport = primaryOutcome.report;
  primaryReport.error = primaryFailure.reason;
  primaryReport.validation = { ...primaryReport.validation, error: primaryFailure.reason };
  const providerFailures: ShadowProviderFailure[] = [toProviderFailure(primaryFailure, seat)];
  const combinedErrors: ShadowErrorEntry[] = [
    ...primaryOutcome.errors,
    {
      seat,
      role: primaryReport.role,
      attempt: Math.max(1, primaryReport.attempts.length),
      message: `analyst provider unfit on ${primaryFailure.provider}/${primaryFailure.model}: ${redactErrorSnippet(primaryFailure.reason, 300)}; trying next ${seat} provider`,
    },
  ];
  logCriticProviderEvent({
    seat,
    provider: primaryFailure.provider,
    model: primaryFailure.model,
    status: null,
    attempt: Math.max(1, primaryReport.attempts.length),
    outcome: providerFailureLogOutcome(primaryFailure.kind),
    pages: primaryFailure.pages,
    timeoutBudgetMs: primaryFailure.timeoutBudgetMs,
    reason: primaryFailure.reason,
  });
  const backupAgents = buildSeatFallbackAgents(agent, seat);
  const combinedAttempts: ShadowAttempt[] = [...primaryReport.attempts];
  let lastReport = primaryReport;

  for (let index = 0; index < backupAgents.length; index += 1) {
    const backupAgent = backupAgents[index]!;
    const backupProvider = String(backupAgent.provider || '');
    const backupModel = String(backupAgent.modelName || '');
    let backupFit = evaluateBackupSeatFit({
      provider: backupProvider,
      model: backupModel,
      seatKind: 'analyst',
      pages: fitResult.pages,
      prompt: fitResult.prompt,
      systemInstruction: fitResult.systemInstruction,
      primaryFit: fitResult.fit,
      primaryUnfitReason: fitResult.unfitReason,
    });
    if (!backupFit.fits && params.refitForProvider) {
      const refit = params.refitForProvider(backupProvider, backupModel);
      const backupBounds = getSeatFitBounds(backupProvider, backupModel, 'analyst');
      const refitFits = refit.fits && refit.pages.length > 0 &&
        refit.pages.every((page) => seatContentFits(page.systemInstruction, page.prompt, backupBounds));
      if (refitFits) {
        backupFit = {
          fits: true,
          pages: refit.pages,
          prompt: refit.prompt,
          systemInstruction: refit.systemInstruction,
          fit: refit.fit,
        };
      }
    }
    let backupOutcome: ScorecardSeatOutcome;
    if (!backupFit.fits) {
      backupOutcome = unfitSeatReport({
        seat,
        order,
        snapshot,
        agents,
        fit: backupFit.fit,
        reason: backupFit.unfitReason || `provider_unfit_for_model:${backupProvider}/${backupModel || 'default'}`,
        provider: backupProvider || undefined,
        model: backupModel || undefined,
      });
    } else {
      if (backupFit.fit.pages > 1) backupAgent.preserveFallbackOrder = true;
      backupOutcome = await executeScorecardSeat({
        ...baseParams,
        agent: backupAgent,
        prompt: backupFit.prompt,
        systemInstruction: backupFit.systemInstruction,
        fit: backupFit.fit,
        unfitReason: undefined,
        pages: backupFit.pages,
      });
    }
    const backupReport = backupOutcome.report;
    const backupFailure = backupOutcome.scorecard
      ? null
      : classifyCriticSeatFailure(backupReport, backupOutcome);
    combinedAttempts.push(...backupReport.attempts);
    combinedErrors.push(...backupOutcome.errors);
    if (backupFailure) {
      providerFailures.push(toProviderFailure(backupFailure, seat));
      logCriticProviderEvent({
        seat,
        provider: backupFailure.provider,
        model: backupFailure.model,
        status: backupFailure.status,
        attempt: backupFailure.attempt,
        outcome: providerFailureLogOutcome(backupFailure.kind),
        pages: backupFailure.pages,
        timeoutBudgetMs: backupFailure.timeoutBudgetMs,
        reason: backupFailure.reason,
      });
    }
    if (backupOutcome.scorecard) {
      const answeredBy: ShadowCriticSeatAnswer = {
        seat,
        role: backupReport.role,
        provider: backupReport.provider,
        model: backupReport.model,
        source: 'fallback',
        fallbackIndex: index + 1,
      };
      logCriticProviderEvent({
        seat,
        provider: backupReport.provider,
        model: backupReport.model,
        status: 200,
        attempt: Math.max(1, backupReport.attempts.length),
        outcome: 'backup_answered',
        answeredBy: `${backupReport.provider}/${backupReport.model}`,
      });
      return {
        report: mergeFallbackSeatReport({
          base: backupReport,
          primary: primaryReport,
          attempts: combinedAttempts,
          answeredBy,
          providerFailures,
        }),
        scorecard: backupOutcome.scorecard,
        errors: combinedErrors,
      };
    }
    lastReport = backupReport;
    if (backupFailure?.kind === 'hard_error') break;
    const nextBackup = backupAgents[index + 1];
    if (nextBackup) {
      combinedErrors.push({
        seat,
        role: backupReport.role,
        attempt: Math.max(1, backupReport.attempts.length),
        message: backupFailure?.kind === 'unfit'
          ? `analyst backup seat content unfit on ${backupReport.provider}/${backupReport.model}; trying next ${seat} provider`
          : `analyst provider ${backupFailure?.kind || 'error'} on ${backupReport.provider}/${backupReport.model}: ${redactErrorSnippet(backupFailure?.reason || '', 200)}; trying next ${seat} provider`,
      });
    }
  }

  const allExhausted =
    providerFailures.length > 0 &&
    providerFailures.every((failure) => isExhaustibleProviderFailure(failure.kind));
  let finalReport = mergeFallbackSeatReport({
    base: lastReport,
    primary: primaryReport,
    attempts: combinedAttempts,
    providerFailures,
  });
  if (allExhausted) {
    const reasonSummary = providerFailures
      .map((failure) => `${failure.provider}/${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} ${failure.kind}: ${failure.reason}`)
      .join(' | ');
    const allUnfit = providerFailures.every((failure) => failure.kind === 'unfit');
    const hint = allUnfit
      ? `\n${buildAllUnfitHintLine({
          seat,
          seatKind: 'analyst',
          pages: fitResult.pages,
          systemInstruction: fitResult.systemInstruction,
          prompt: fitResult.prompt,
          keyedProviders,
        })}`
      : '';
    const namedError = `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: seat=${seat} every provider failed or was unavailable: ${reasonSummary}${hint}`;
    finalReport = {
      ...finalReport,
      status: 'error',
      errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
      error: namedError,
      providerFailures,
    };
    combinedErrors.push({
      seat,
      role: primaryReport.role,
      message: namedError,
      errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
      providerFailures,
    });
    logCriticProviderEvent({
      seat,
      provider: 'chain',
      model: 'all_providers',
      status: providerFailures.find((failure) => failure.status !== null)?.status ?? null,
      attempt: providerFailures[0]?.attempt ?? 1,
      outcome: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
      answeredBy: 'none',
      reason: reasonSummary,
      reasonMaxLen: 4000,
    });
  }
  return { report: finalReport, errors: combinedErrors };
}

export async function runShadowSwarm(
  snapshot: ShadowSnapshot,
  options: RunShadowSwarmOptions = {}
): Promise<ShadowRunReport> {
  assertShadowSnapshotContextComplete(snapshot);
  const runId = options.runId || `shadow-${randomUUID()}`;
  const explicitSeatTimeoutMs =
    options.seatTimeoutMs && options.seatTimeoutMs > 0
      ? options.seatTimeoutMs
      : (options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : undefined);
  // Only the proposers get the longer default budget; critic and manager stay at 360 s.
  const proposerSeatTimeoutMs = explicitSeatTimeoutMs ?? DEFAULT_PROPOSER_SEAT_TIMEOUT_MS;
  const seatTimeoutMs = explicitSeatTimeoutMs ?? DEFAULT_SEAT_TIMEOUT_MS;
  const runTimeoutMs = options.runTimeoutMs && options.runTimeoutMs > 0 ? options.runTimeoutMs : undefined;
  const controller = new AbortController();
  const timeout = runTimeoutMs ? setTimeout(() => controller.abort(), runTimeoutMs) : undefined;
  const startedAt = new Date();
  const startedMs = startedAt.getTime();
  const runReferenceNow =
    options.now instanceof Date && Number.isFinite(options.now.getTime())
      ? options.now
      : new Date(Date.now());
  const parsedTaskTargetLegs = parseTargetLegCount(snapshot.task, snapshot.userPrompt);
  const managerTargetLegs =
    typeof options.targetLegs === 'number' && Number.isFinite(options.targetLegs) && options.targetLegs > 0
      ? Math.floor(options.targetLegs)
      : (parsedTaskTargetLegs !== null && parsedTaskTargetLegs >= SHADOW_DAILY_PARLAY_LEGS
          ? parsedTaskTargetLegs
          : undefined);
  let boardFreshness: ShadowBoardFreshness = buildSnapshotBoardFreshness(snapshot, {
    now: runReferenceNow,
    referenceTimeMs: options.referenceTimeMs,
    slateDate: options.slateDate,
  });
  // Zero gate-eligible rows short-circuits before any seat or provider call.
  // Never send a full-board slate in its place.
  const proposerShortlist = buildProposerShortlist({ snapshot, boardFreshness });
  if (!proposerShortlist.bypassed && proposerShortlist.offeredRowIds.length === 0) {
    const reason = PROPOSER_SHORTLIST_NO_GATE_ELIGIBLE_ROWS;
    const finishedAt = new Date();
    const seats = SEAT_ORDER.map((seat, index) =>
      makeSkippedSeat(seat, index + 1, snapshot, {}, reason)
    );
    const lessonsSummary = summarizeLessons(options.lessons, [], { ruleIds: [], observationIds: [] });
    return {
      tool: 'shadow-swarm',
      runId,
      snapshotId: snapshot.snapshotId,
      inputKind: snapshot.inputKind,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedMs),
      seatOrder: [...SEAT_ORDER],
      parallelGroups: PARALLEL_GROUPS.map((group) => [...group]),
      snapshot: summarizeSnapshotForReport(snapshot),
      seats,
      finalStatus: 'no_play',
      finalManagerResult: {
        status: 'no_play',
        wageringPass: true,
        picks: [],
        criticApproved: false,
        reason,
        summary: reason,
      },
      errors: [],
      lessons: lessonsSummary,
      freshness: runFreshnessSummary(boardFreshness),
      steam: runSteamSummary(boardFreshness),
      fallbacks: [],
      degradedDiversity: false,
      providerReport: globalProviderLimiter.getProviderReport(),
    };
  }
  const a1ProposalDroppedRowIds: string[] = [];
  const a2ProposalDroppedRowIds: string[] = [];
  const renderedLessonsBySeat = new Map<string, RenderedLessonIds>();

  const reports = new Map<ShadowSeatId, ShadowSeatReport>();
  const errors: ShadowErrorEntry[] = [];
  const agents: Partial<Record<ShadowSeatId, Agent>> = {};
  let finalManagerResult: any | null = null;
  let overlapForConsensus: ReturnType<typeof computeAnalystOverlap> | null = null;
  let criticApprovedForConsensus: string[] = [];
  let criticBlanketForConsensus = false;
  let criticVerdictCountsForConsensus: ShadowCriticVerdictCounts = { approve: 0, veto: 0, risk: 0 };
  let criticBlanketVetoReasonCountsForConsensus: Record<string, number> = {};
  let criticLineGuardAdjustmentsForConsensus: ShadowCriticLineGuardAdjustment[] = [];
  let managerConsensusClaimRejected = false;
  let managerConsensusClaim: string | null = null;
  const managerRequestedLegs = managerTargetLegs ?? null;
  const adaptiveLegCountEnabled = isShadowAdaptiveLegCountEnabled();
  let managerTargetLegCountForConsensus: number | null = managerTargetLegs ?? null;
  let managerAdaptiveLegCountForConsensus = false;
  let managerLegCountReasonForConsensus: ShadowConsensusRecord['legCountReason'] = null;
  let managerRejectedPickIdsForConsensus: Array<{ row: string | null; reason: string }> = [];
  let managerProbabilityCalibration: ProbabilityCalibrationResult | null = null;
  const calibrationAppId = options.calibrationAppId?.trim() || 'duelodds';
  const calibrationFit =
    options.calibrationFit !== undefined
      ? options.calibrationFit
      : (() => {
          const rows = observationsForApp(calibrationAppId);
          return rows.length > 0 ? fitCalibration(rows) : null;
        })();

  try {
    const resolved = resolveSwarmAgents(withDefaultShadowSeatBackups(snapshot.settings as any), undefined);
    const proposers = resolved.analysts.filter((agent) => {
      const idRole = `${agent.id || ''} ${agent.role || ''}`;
      return !/critic|risk|manager/i.test(idRole);
    });
    const a1 = proposers.find((agent) => agent.id === 'a1' || /\bquant\b/i.test(agent.role));
    const a2 = proposers.find((agent) => agent.id === 'a2' || /\bmarket\b/i.test(agent.role));
    if (!a1) {
      throw new Error('shadow snapshot roster is missing the Quant Proposer seat (a1)');
    }
    if (!a2) {
      throw new Error('shadow snapshot roster is missing the Market Proposer seat (a2)');
    }
    const manager = resolved.managerAgent;
    const critic = resolved.dedicatedCriticAgent || selectScorecardCritic(manager, [a1, a2], null);
    if (!critic) {
      throw new Error('shadow snapshot roster is missing the Risk Critic seat');
    }
    agents.a1 = a1;
    agents.a2 = a2;
    agents.critic = critic;
    agents.manager = manager;
    const keyedSeatProviders = collectKeyedSeatProviders(agents);

    const analystMaxTokens = scorecardAnalystMaxTokens(snapshot.settings as any);
    const lessonsBlock = options.lessons ? renderLessonsPromptBlock(options.lessons) : '';
    // Seat request is built once without any provider/model input. The capability
    // layer fits the same content to each model (none, paged, or trimmed).
    const a1RawPrompt = buildProposerSeatPrompt(snapshot, 'a1', a1.role, undefined, lessonsBlock, boardFreshness);
    const a2RawPrompt = buildProposerSeatPrompt(snapshot, 'a2', a2.role, undefined, lessonsBlock, boardFreshness);
    const proposerChainProviders = (agent: Agent): Array<{ provider: string; model?: string }> => {
      const primary = { provider: String(agent.provider || ''), model: String(agent.modelName || '') };
      const backups = buildSeatFallbackAgents(agent, String(agent.id || '').toLowerCase().includes('quant') ? 'a1' : 'a2')
        .map((backup) => ({ provider: String(backup.provider || ''), model: String(backup.modelName || '') }));
      return [primary, ...backups].filter((item) => Boolean(item.provider));
    };
    const a1Fit = fitProposerSeatContent({
      snapshot,
      seat: 'a1',
      role: a1.role,
      lessonsBlock,
      provider: String(a1.provider || ''),
      model: String(a1.modelName || ''),
      providers: proposerChainProviders(a1),
      raw: a1RawPrompt,
      boardFreshness,
    });
    const a2Fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role: a2.role,
      lessonsBlock,
      provider: String(a2.provider || ''),
      model: String(a2.modelName || ''),
      providers: proposerChainProviders(a2),
      raw: a2RawPrompt,
      boardFreshness,
    });
    renderedLessonsBySeat.set('a1', collectRenderedLessonIds(a1Fit.pages));
    renderedLessonsBySeat.set('a2', collectRenderedLessonIds(a2Fit.pages));
    if (a1Fit.fit.pages > 1) a1.preserveFallbackOrder = true;
    if (a2Fit.fit.pages > 1) a2.preserveFallbackOrder = true;

    const [a1Outcome, a2Outcome] = await Promise.all([
      executeAnalystSeatWithUnfitFailover({
        agent: a1,
        seat: 'a1',
        order: 1,
        fitResult: a1Fit,
        schema: AnalystScorecardSchema,
        ...(analystMaxTokens ? { maxTokens: analystMaxTokens, maxTokensCap: analystMaxTokens } : {}),
        runId,
        signal: controller.signal,
        seatTimeoutMs: proposerSeatTimeoutMs,
        snapshot,
        agents,
        keyedProviders: keyedSeatProviders,
        refitForProvider: (provider, model) => fitProposerSeatContent({
          snapshot,
          seat: 'a1',
          role: a1.role,
          lessonsBlock,
          provider,
          model,
          providers: proposerChainProviders(a1),
          raw: a1RawPrompt,
          boardFreshness,
        }),
      }),
      executeAnalystSeatWithUnfitFailover({
        agent: a2,
        seat: 'a2',
        order: 2,
        fitResult: a2Fit,
        schema: AnalystScorecardSchema,
        ...(analystMaxTokens ? { maxTokens: analystMaxTokens, maxTokensCap: analystMaxTokens } : {}),
        runId,
        signal: controller.signal,
        seatTimeoutMs: proposerSeatTimeoutMs,
        snapshot,
        agents,
        keyedProviders: keyedSeatProviders,
        refitForProvider: (provider, model) => fitProposerSeatContent({
          snapshot,
          seat: 'a2',
          role: a2.role,
          lessonsBlock,
          provider,
          model,
          providers: proposerChainProviders(a2),
          raw: a2RawPrompt,
          boardFreshness,
        }),
      }),
    ]);
    const applyFreshnessFilter = (outcome: ScorecardSeatOutcome, droppedOut: string[]) => {
      if (!outcome.scorecard) return;
      // An all-stale board still goes to the Critic audit so every stale cited row gets a named veto.
      if (boardFreshness.rowIds.length > 0 && boardFreshness.staleRowIds.length >= boardFreshness.rowIds.length) return;
      const filtered = filterScorecardForFreshness(outcome.scorecard, boardFreshness.rows);
      if (filtered.droppedRowIds.length === 0) return;
      outcome.scorecard = filtered.scorecard;
      outcome.report.parsedJson = filtered.scorecard;
      outcome.report.rawText = JSON.stringify(filtered.scorecard);
      droppedOut.push(...filtered.droppedRowIds);
    };
    applyFreshnessFilter(a1Outcome, a1ProposalDroppedRowIds);
    applyFreshnessFilter(a2Outcome, a2ProposalDroppedRowIds);
    reports.set('a1', a1Outcome.report);
    reports.set('a2', a2Outcome.report);
    errors.push(...a1Outcome.errors, ...a2Outcome.errors);

    const analystConfigs = [
      { seat: 'a1' as const, agent: a1, outcome: a1Outcome },
      { seat: 'a2' as const, agent: a2, outcome: a2Outcome },
    ];
    const isSeatTimeoutOutcome = (outcome: ScorecardSeatOutcome): boolean =>
      /seat_timeout/i.test(String(outcome.report.error || '')) ||
      outcome.errors.some((entry) => /seat_timeout/i.test(String(entry.message || '')));
    const missingAnalysts = analystConfigs.filter(({ outcome }) => !outcome.scorecard);
    const onlyTimedOutMissing =
      missingAnalysts.length > 0 &&
      missingAnalysts.length < analystConfigs.length &&
      missingAnalysts.every(({ outcome }) => isSeatTimeoutOutcome(outcome));
    if (missingAnalysts.length >= analystConfigs.length || (missingAnalysts.length > 0 && !onlyTimedOutMissing)) {
      errors.push({
        message: 'fail-closed: a required analyst scorecard was not valid after one repair attempt; Risk Critic and Manager were not run',
      });
    } else {
      const analystReports = analystConfigs.map(({ seat, agent, outcome }) =>
        outcome.scorecard
          ? [scorecardToAnalystReport({ seat, scorecard: outcome.scorecard, repaired: outcome.report.repaired }, agent.role)]
          : []
      );
      const overlap = computeAnalystOverlap(a1Outcome.scorecard || undefined, a2Outcome.scorecard || undefined);
      overlapForConsensus = overlap;
      const citedRows = Array.from(new Set([...overlap.a1Rows, ...overlap.a2Rows])).sort(
        (a, b) => Number(a.slice(1)) - Number(b.slice(1))
      );
      const snapshotDossier = parseSnapshotUnifiedDossier(snapshot.data);
      const blackboard = buildBlackboard({
        brief: snapshot.task,
        data: snapshot.data,
        analysts: [a1, a2],
        allAnalystReports: analystReports,
        degraded: [],
        unifiedDossier: snapshotDossier,
      });
      const rowMap = extractRowOptions(
        [blackboard.board || snapshot.data, snapshot.data],
        blackboard.boardHeaders
      );
      boardFreshness = buildSnapshotBoardFreshness(snapshot, {
        rowMap,
        now: runReferenceNow,
        referenceTimeMs: options.referenceTimeMs,
        slateDate: options.slateDate,
      });
      const analystInput = analystConfigs
        .filter(({ outcome }) => Boolean(outcome.scorecard))
        .map(({ seat, outcome }) => ({ seat, scorecard: outcome.scorecard }));
      const baseCriticTaskEntries = buildCriticRowTask({
        citedRows,
        rowMap,
        citedLines: blackboard.citedRows,
        analysts: analystInput,
      });
      const criticLineChecks = buildCriticRowLineChecks({
        citedRows,
        rowMap,
        headers: blackboard.boardHeaders || [],
        entries: snapshotDossier,
        marketByRow: new Map(baseCriticTaskEntries.map((entry) => [entry.row, entry.market])),
        sideByRow: new Map(baseCriticTaskEntries.map((entry) => [entry.row, entry.side])),
        referenceTimeMs: boardFreshness.referenceTimeMs,
        slateDate: options.slateDate,
      });
      const engineVetoByRow = evaluateEngineVetoRows({
        legs: citedRows.map((row) => {
          const rowEntry = rowMap.get(row);
          return engineLegFromPlacedLine(row, rowEntry?.eventId, rowEntry?.text || '');
        }),
        rowMath: snapshot.rowMath ?? null,
        snapshotData: snapshot.data,
        movementsByRow: boardFreshness.movements,
        now: runReferenceNow,
      });
      const criticTaskEntries = buildCriticRowTask({
        citedRows,
        rowMap,
        citedLines: blackboard.citedRows,
        lineChecks: criticLineChecks,
        engineVetoByRow,
        analysts: analystInput,
      });
      const rawCriticPrompt = buildCriticSeatPrompt(
        blackboard,
        criticTaskEntries,
        boardFreshness.rows,
        boardFreshness.movements
      );
      const primaryCriticFit = fitCriticSeatContent({
        provider: String(critic.provider || ''),
        model: String(critic.modelName || ''),
        raw: rawCriticPrompt,
      });
      if (primaryCriticFit.fit.pages > 1) critic.preserveFallbackOrder = true;
      const criticResponseSchema = buildCriticVerdictResponseSchema(citedRows);
      const criticSeatParams = {
        seat: 'critic' as const,
        order: 3,
        prompt: primaryCriticFit.prompt,
        systemInstruction: primaryCriticFit.systemInstruction,
        fit: primaryCriticFit.fit,
        unfitReason: primaryCriticFit.unfitReason,
        pages: primaryCriticFit.pages,
        schema: CriticVerdictScorecardSchema,
        responseJsonSchema: criticResponseSchema,
        isCritic: true,
        runId,
        signal: controller.signal,
        seatTimeoutMs,
        snapshot,
        agents,
        citedRows,
        buildRepairPrompt: (basePrompt: string, error?: string) =>
          buildCriticVerdictRepairPrompt(basePrompt, error, citedRows),
        validate: (scorecard: any) => {
          const contract = validateCriticVerdicts({ scorecard, citedRows });
          if (contract.ok) return { ok: true };
          const error = `critic verdict contract violated: ${contract.violations
            .map((violation) => `[${violation.code}] ${violation.message}`)
            .join('; ')}`;
          return { ok: false, error, violations: contract.violations };
        },
      };
      const criticBackupAgents = buildSeatFallbackAgents(critic, 'critic');
      // The critic seat loop owns provider-capacity retries so every backup attempt
      // is logged with seat/provider/model/status/attempt and counted for exhaustion.
      critic.setFallbacks([]);
      const primaryCriticOutcome = await executeScorecardSeat({
        ...criticSeatParams,
        agent: critic,
      });
      const primaryCriticReport = primaryCriticOutcome.report;
      const primaryFailure = primaryCriticOutcome.scorecard
        ? null
        : classifyCriticSeatFailure(primaryCriticReport, primaryCriticOutcome);
      if (primaryFailure?.kind === 'unfit') {
        primaryCriticReport.error = primaryFailure.reason;
        primaryCriticReport.validation = { ...primaryCriticReport.validation, error: primaryFailure.reason };
      }
      const primaryTrial = criticTrialEntry(primaryCriticReport, 'primary');
      const criticTrials: ShadowCriticSeatTrial[] = [primaryTrial];
      const criticCombinedAttempts: ShadowAttempt[] = [...primaryCriticReport.attempts];
      const criticCombinedErrors: ShadowErrorEntry[] = [...primaryCriticOutcome.errors];
      const providerFailures: ShadowProviderFailure[] = [];
      if (primaryFailure) {
        providerFailures.push(toProviderFailure(primaryFailure));
        logCriticProviderEvent({
          seat: 'critic',
          provider: primaryFailure.provider,
          model: primaryFailure.model,
          status: primaryFailure.status,
          attempt: primaryFailure.attempt,
          outcome: providerFailureLogOutcome(primaryFailure.kind),
          pages: primaryFailure.pages,
          timeoutBudgetMs: primaryFailure.timeoutBudgetMs,
          reason: primaryFailure.reason,
        });
      }
      let criticOutcome = {
        report: primaryCriticReport,
        ...(primaryCriticOutcome.scorecard ? { scorecard: primaryCriticOutcome.scorecard } : {}),
        errors: primaryCriticOutcome.errors,
      } as ScorecardSeatOutcome;
      const canTryCriticBackups = Boolean(
        primaryFailure &&
        primaryFailure.kind !== 'hard_error',
      );

      if (canTryCriticBackups) {
        const primaryProvider = primaryTrial.provider;
        const primaryModel = primaryTrial.model;
        if (criticBackupAgents.length > 0) {
          criticCombinedErrors.push({
            seat: 'critic',
            role: primaryCriticReport.role,
            attempt: Math.max(1, primaryCriticReport.attempts.length),
            message: primaryFailure!.kind === 'invalid_output'
              ? `critic seat schema failed after one repair on ${primaryProvider}/${primaryModel}; trying next critic seat`
              : primaryFailure!.kind === 'capacity'
                ? `critic provider capacity failure on ${primaryProvider}/${primaryModel} (status=${primaryFailure!.status ?? 'none'}): ${redactErrorSnippet(primaryFailure!.reason, 200)}; trying next critic seat`
                : primaryFailure!.kind === 'unfit'
                  ? `critic provider unfit on ${primaryProvider}/${primaryModel}: ${redactErrorSnippet(primaryFailure!.reason, 300)}; trying next critic seat`
                  : `critic seat provider error on ${primaryProvider}/${primaryModel}: ${redactErrorSnippet(primaryFailure!.reason, 200)}; trying next critic seat`,
            ...(primaryCriticReport.violationCodes && primaryCriticReport.violationCodes.length > 0
              ? { violationCodes: primaryCriticReport.violationCodes }
              : {}),
            ...(primaryCriticReport.rawPicks && primaryCriticReport.rawPicks.length > 0
              ? { rawPicks: primaryCriticReport.rawPicks }
              : {}),
            ...(primaryCriticReport.rawVerdicts && primaryCriticReport.rawVerdicts.length > 0
              ? { rawVerdicts: primaryCriticReport.rawVerdicts }
              : {}),
          });
        }
        let fallbackSucceeded = false;
        let lastFailureReport: ShadowSeatReport = primaryCriticReport;
        for (let index = 0; index < criticBackupAgents.length; index += 1) {
          const fallbackAgent = criticBackupAgents[index]!;
          const fallbackProvider = String(fallbackAgent.provider || '');
          const fallbackModel = String(fallbackAgent.modelName || '');
          // Model-agnostic seat: every backup receives the same primary-fitted seat
          // content and pages. Each backup is checked against its own bounds and is
          // skipped when the content does not fit unchanged; nothing is trimmed.
          const fallbackFit = evaluateBackupSeatFit({
            provider: fallbackProvider,
            model: fallbackModel,
            seatKind: 'critic',
            pages: primaryCriticFit.pages,
            prompt: primaryCriticFit.prompt,
            systemInstruction: primaryCriticFit.systemInstruction,
            primaryFit: primaryCriticFit.fit,
            primaryUnfitReason: primaryCriticFit.unfitReason,
          });
          let fallbackOutcome: ScorecardSeatOutcome;
          if (!fallbackFit.fits) {
            fallbackOutcome = unfitSeatReport({
              seat: 'critic',
              order: 3,
              snapshot,
              agents,
              fit: fallbackFit.fit,
              reason: fallbackFit.unfitReason || `provider_unfit_for_model:${fallbackProvider}/${fallbackModel || 'default'}`,
              provider: fallbackProvider || undefined,
              model: fallbackModel || undefined,
            });
          } else {
            if (fallbackFit.fit.pages > 1) fallbackAgent.preserveFallbackOrder = true;
            fallbackOutcome = await executeScorecardSeat({
              ...criticSeatParams,
              agent: fallbackAgent,
              prompt: fallbackFit.prompt,
              systemInstruction: fallbackFit.systemInstruction,
              fit: fallbackFit.fit,
              unfitReason: undefined,
              pages: fallbackFit.pages,
            });
          }
          const fallbackReport = fallbackOutcome.report;
          const fallbackFailure = fallbackOutcome.scorecard
            ? null
            : classifyCriticSeatFailure(fallbackReport, fallbackOutcome);
          if (fallbackFailure) {
            providerFailures.push(toProviderFailure(fallbackFailure));
            logCriticProviderEvent({
              seat: 'critic',
              provider: fallbackFailure.provider,
              model: fallbackFailure.model,
              status: fallbackFailure.status,
              attempt: fallbackFailure.attempt,
              outcome: providerFailureLogOutcome(fallbackFailure.kind),
              pages: fallbackFailure.pages,
              timeoutBudgetMs: fallbackFailure.timeoutBudgetMs,
              reason: fallbackFailure.reason,
            });
          }
          criticTrials.push(criticTrialEntry(fallbackReport, 'fallback'));
          criticCombinedAttempts.push(...fallbackReport.attempts);
          criticCombinedErrors.push(...fallbackOutcome.errors);
          if (fallbackOutcome.scorecard) {
            const answeredBy: ShadowCriticSeatAnswer = {
              seat: 'critic',
              role: fallbackReport.role,
              provider: fallbackReport.provider,
              model: fallbackReport.model,
              source: 'fallback',
              fallbackIndex: index + 1,
            };
            logCriticProviderEvent({
              seat: 'critic',
              provider: fallbackReport.provider,
              model: fallbackReport.model,
              status: 200,
              attempt: Math.max(1, fallbackReport.attempts.length),
              outcome: 'backup_answered',
              answeredBy: `${fallbackReport.provider}/${fallbackReport.model}`,
            });
            criticOutcome = {
              report: mergeCriticSeatReport({
                base: fallbackReport,
                primary: primaryCriticReport,
                attempts: criticCombinedAttempts,
                trials: criticTrials,
                criticTask: criticTaskEntries,
                answeredBy,
                providerFailures,
              }),
              scorecard: fallbackOutcome.scorecard,
              errors: criticCombinedErrors,
            };
            fallbackSucceeded = true;
            break;
          }
          lastFailureReport = fallbackReport;
          if (fallbackFailure?.kind === 'hard_error') break;
          const nextFallback = criticBackupAgents[index + 1];
          if (nextFallback) {
            const capacityFailure = fallbackFailure?.kind === 'capacity';
            const unfitFailure = fallbackFailure?.kind === 'unfit';
            criticCombinedErrors.push({
              seat: 'critic',
              role: fallbackReport.role,
              attempt: fallbackReport.attempts.length,
              message: capacityFailure
                ? `critic provider capacity failure on ${fallbackReport.provider}/${fallbackReport.model} (status=${fallbackFailure?.status ?? 'none'}): ${redactErrorSnippet(fallbackFailure?.reason || '', 200)}; trying next critic seat`
                : unfitFailure
                  ? `critic backup seat content unfit on ${fallbackReport.provider}/${fallbackReport.model}; trying next critic seat`
                  : `critic fallback seat schema failed after one repair on ${fallbackReport.provider}/${fallbackReport.model}; trying next critic seat`,
              ...(fallbackReport.violationCodes && fallbackReport.violationCodes.length > 0
                ? { violationCodes: fallbackReport.violationCodes }
                : {}),
              ...(fallbackReport.rawPicks && fallbackReport.rawPicks.length > 0
                ? { rawPicks: fallbackReport.rawPicks }
                : {}),
              ...(fallbackReport.rawVerdicts && fallbackReport.rawVerdicts.length > 0
                ? { rawVerdicts: fallbackReport.rawVerdicts }
                : {}),
            });
          }
        }
        if (!fallbackSucceeded) {
          const allExhausted =
            providerFailures.length > 0 &&
            providerFailures.every((failure) => isExhaustibleProviderFailure(failure.kind)) &&
            providerFailures.some((failure) => failure.kind !== 'invalid_output');
          let finalReport = mergeCriticSeatReport({
            base: lastFailureReport,
            primary: primaryCriticReport,
            attempts: criticCombinedAttempts,
            trials: criticTrials,
            criticTask: criticTaskEntries,
            providerFailures,
          });
          if (allExhausted) {
            const reasonSummary = providerFailures
              .map((failure) => `${failure.provider}/${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} ${failure.kind}: ${failure.reason}`)
              .join(' | ');
            const allUnfit = providerFailures.every((failure) => failure.kind === 'unfit');
            const hint = allUnfit
              ? `\n${buildAllUnfitHintLine({
                  seat: 'critic',
                  seatKind: 'critic',
                  pages: primaryCriticFit.pages,
                  systemInstruction: primaryCriticFit.systemInstruction,
                  prompt: primaryCriticFit.prompt,
                  keyedProviders: keyedSeatProviders,
                })}`
              : '';
            const namedError = `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: seat=critic every provider failed or was unavailable: ${reasonSummary}${hint}`;
            finalReport = {
              ...finalReport,
              status: 'error',
              errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
              error: namedError,
              providerFailures,
            };
            criticCombinedErrors.push({
              seat: 'critic',
              role: primaryCriticReport.role,
              message: namedError,
              errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
              providerFailures,
            });
            logCriticProviderEvent({
              seat: 'critic',
              provider: 'chain',
              model: 'all_providers',
              status: providerFailures.find((failure) => failure.status !== null)?.status ?? null,
              attempt: providerFailures[0]?.attempt ?? 1,
              outcome: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
              answeredBy: 'none',
              reason: reasonSummary,
              reasonMaxLen: 4000,
            });
          }
          criticOutcome = {
            report: finalReport,
            errors: criticCombinedErrors,
          };
        }
      } else if (primaryFailure) {
        // Unfit primary or non-429 hard error: fail fast, no backup attempts.
        criticOutcome.report = {
          ...criticOutcome.report,
          criticTask: criticTaskEntries,
          triedCriticSeats: criticTrials,
          ...(providerFailures.length > 0 ? { providerFailures } : {}),
        };
      } else {
        const answeredBy: ShadowCriticSeatAnswer = {
          seat: 'critic',
          role: primaryCriticReport.role,
          provider: primaryCriticReport.provider,
          model: primaryCriticReport.model,
          source: 'primary',
        };
        criticOutcome.report = {
          ...criticOutcome.report,
          criticTask: criticTaskEntries,
          triedCriticSeats: criticTrials,
          ...(criticOutcome.scorecard ? { answeredBy } : {}),
        };
      }
      criticOutcome.report.criticTask = criticTaskEntries;
      reports.set('critic', criticOutcome.report);
      errors.push(...criticOutcome.errors);

      if (!criticOutcome.scorecard) {
        errors.push({
          message: 'fail-closed: Risk Critic scorecard was not valid after one repair attempt; Manager was not run',
        });
      } else {
        let criticVerdictCard = criticOutcome.scorecard;
        const lineRevision = reviseCriticLineMovementVerdicts({
          verdictCard: criticVerdictCard,
          taskEntries: criticTaskEntries,
        });
        if (lineRevision.changed) {
          criticVerdictCard = lineRevision.scorecard;
          criticOutcome.report.parsedJson = criticVerdictCard;
          criticLineGuardAdjustmentsForConsensus = lineRevision.adjustments;
        }
        let criticScorecard = criticVerdictCardToScorecard(criticVerdictCard);
        const signalGuard = filterCriticScorecardBySideSignals(
          criticScorecard,
          blackboard.board || snapshot.data,
          blackboard.boardHeaders ? { headers: blackboard.boardHeaders } : undefined
        );
        if (signalGuard.applied) {
          criticScorecard = signalGuard.scorecard;
          if (Array.isArray(criticVerdictCard?.verdicts)) {
            const removedRows = new Set(
              signalGuard.removedRows.map((row) => String(row || '').toUpperCase())
            );
            criticOutcome.report.parsedJson = {
              ...criticVerdictCard,
              verdicts: criticVerdictCard.verdicts.map((entry: any) =>
                removedRows.has(String(entry?.row || '').toUpperCase())
                  ? { ...entry, verdict: 'veto' }
                  : entry
              ),
            };
          }
          errors.push({
            seat: 'critic',
            role: criticOutcome.report.role,
            message: `critic side-signal guard removed row(s): ${signalGuard.removedRows.join(', ') || 'none'}`,
          });
        }
        blackboard.critic = criticScorecard;
        blackboard.analystOverlap = overlap;
        const finalCriticCard =
          criticOutcome.report.parsedJson &&
          Array.isArray((criticOutcome.report.parsedJson as any).verdicts)
            ? (criticOutcome.report.parsedJson as any)
            : criticVerdictCard;
        const verdictSummary = summarizeCriticVerdictCard(finalCriticCard);
        criticVerdictCountsForConsensus = verdictSummary.counts;
        criticBlanketVetoReasonCountsForConsensus = verdictSummary.reasonCounts;
        const criticBlanketVeto = isBlanketCriticScorecard(criticScorecard);
        const criticApprovedRowIds = criticBlanketVeto
          ? []
          : extractCriticScorecardApprovedRowIds(criticScorecard);
        criticApprovedForConsensus = criticApprovedRowIds;
        criticBlanketForConsensus = criticBlanketVeto;
        const managerEffectiveLegs = resolveAdaptiveTargetLegCount({
          requestedLegs: managerTargetLegs,
          approvedRowCount: criticApprovedRowIds.length,
          adaptiveEnabled: adaptiveLegCountEnabled,
        });
        const approvedNotes = new Map<string, string>();
        for (const entry of Array.isArray((finalCriticCard as any)?.verdicts) ? (finalCriticCard as any).verdicts : []) {
          if ((entry?.verdict === 'approve' || entry?.verdict === 'risk') && entry?.row) {
            approvedNotes.set(String(entry.row).trim().toUpperCase(), String(entry.note || '').trim());
          }
        }
        const managerPrompt = buildManagerSeatPrompt(
          snapshot,
          blackboard,
          {
            id: manager.id,
            role: manager.role,
          },
          lessonsBlock,
          managerEffectiveLegs ?? undefined,
          criticApprovedRowIds
        );
        const managerFit = fitManagerSeatContent({
          snapshot,
          blackboard,
          provider: String(manager.provider || ''),
          model: String(manager.modelName || ''),
          lessonsBlock,
          targetLegs: managerEffectiveLegs ?? undefined,
          approvedRowIds: criticApprovedRowIds,
          raw: managerPrompt,
        });
        renderedLessonsBySeat.set('manager', collectRenderedLessonIds(managerFit.pages));
        if (managerFit.fit.pages > 1) manager.preserveFallbackOrder = true;
        const managerSeatParams = {
          prompt: managerFit.prompt,
          systemInstruction: managerFit.systemInstruction,
          fit: managerFit.fit,
          unfitReason: managerFit.unfitReason,
          pages: managerFit.pages,
          runId,
          signal: controller.signal,
          seatTimeoutMs,
          snapshot,
          agents,
          targetLegs: managerEffectiveLegs ?? undefined,
        };
        const managerBackupAgents = buildSeatFallbackAgents(manager, 'manager');
        // The manager seat loop owns provider retries so every provider attempt
        // is logged with seat/provider/model/status/attempt and counted for exhaustion.
        manager.setFallbacks([]);
        const primaryManagerOutcome = await executeManagerSeat({ ...managerSeatParams, agent: manager });
        const primaryManagerReport = primaryManagerOutcome.report;
        const managerProviderFailures: ShadowProviderFailure[] = [];
        const managerCombinedAttempts: ShadowAttempt[] = [...primaryManagerReport.attempts];
        const managerCombinedErrors: ShadowErrorEntry[] = [...primaryManagerOutcome.errors];
        const primaryManagerFailure = primaryManagerOutcome.finalManagerResult
          ? null
          : classifyCriticSeatFailure(primaryManagerReport, primaryManagerOutcome);
        if (primaryManagerFailure) {
          managerProviderFailures.push(toProviderFailure(primaryManagerFailure, 'manager'));
          logCriticProviderEvent({
            seat: 'manager',
            provider: primaryManagerFailure.provider,
            model: primaryManagerFailure.model,
            status: primaryManagerFailure.status,
            attempt: primaryManagerFailure.attempt,
            outcome: primaryManagerFailure.kind === 'capacity'
              ? 'capacity_failure'
              : primaryManagerFailure.kind === 'unfit'
                ? 'unfit_skipped'
                : primaryManagerFailure.kind,
            pages: primaryManagerFailure.pages,
            timeoutBudgetMs: primaryManagerFailure.timeoutBudgetMs,
            reason: primaryManagerFailure.reason,
          });
        }
        const canTryManagerBackups = Boolean(
          primaryManagerFailure &&
          primaryManagerFailure.kind !== 'unfit' &&
          primaryManagerFailure.kind !== 'hard_error' &&
          primaryManagerReport.fit?.strategy !== 'unfit'
        );
        let managerOutcome: Awaited<ReturnType<typeof executeManagerSeat>> = primaryManagerOutcome;
        if (!primaryManagerFailure) {
          logCriticProviderEvent({
            seat: 'manager',
            provider: primaryManagerReport.provider,
            model: primaryManagerReport.model,
            status: 200,
            attempt: Math.max(1, primaryManagerReport.attempts.length),
            outcome: 'primary_answered',
            answeredBy: `${primaryManagerReport.provider}/${primaryManagerReport.model}`,
          });
          managerOutcome = {
            ...primaryManagerOutcome,
            report: {
              ...primaryManagerReport,
              answeredBy: {
                seat: 'manager',
                role: primaryManagerReport.role,
                provider: primaryManagerReport.provider,
                model: primaryManagerReport.model,
                source: 'primary',
              },
            },
          };
        } else if (canTryManagerBackups) {
          managerCombinedErrors.push({
            seat: 'manager',
            role: primaryManagerReport.role,
            attempt: Math.max(1, primaryManagerReport.attempts.length),
            message: primaryManagerFailure!.kind === 'capacity'
              ? `manager provider capacity failure on ${primaryManagerFailure!.provider}/${primaryManagerFailure!.model} (status=${primaryManagerFailure!.status ?? 'none'}): ${redactErrorSnippet(primaryManagerFailure!.reason, 200)}; trying next manager provider`
              : `manager provider error on ${primaryManagerFailure!.provider}/${primaryManagerFailure!.model} (status=${primaryManagerFailure!.status ?? 'none'}): ${redactErrorSnippet(primaryManagerFailure!.reason, 200)}; trying next manager provider`,
          });
          let managerFallbackSucceeded = false;
          let lastManagerFailureReport = primaryManagerReport;
          for (let index = 0; index < managerBackupAgents.length; index += 1) {
            const backupAgent = managerBackupAgents[index]!;
            const backupProvider = String(backupAgent.provider || '');
            const backupModel = String(backupAgent.modelName || '');
            const backupBounds = getSeatFitBounds(backupProvider, backupModel, 'manager');
            const pagesToCheck = managerFit.fit.pages > 1
              ? managerFit.pages
              : [{
                  index: 0,
                  total: 1,
                  eventIds: [] as string[],
                  systemInstruction: managerFit.systemInstruction,
                  prompt: managerFit.prompt,
                }];
            const backupFitsUnchanged = pagesToCheck.every((page) =>
              seatContentFits(page.systemInstruction, page.prompt, backupBounds)
            );
            let backupOutcome: { report: ShadowSeatReport; finalManagerResult: any | null; errors: ShadowErrorEntry[] };
            if (!backupFitsUnchanged) {
              const unfit = unfitSeatReport({
                seat: 'manager',
                order: 4,
                snapshot,
                agents,
                fit: {
                  strategy: 'unfit',
                  droppedBlocks: [],
                  pages: Math.max(1, pagesToCheck.length),
                  originalChars: managerFit.fit.originalChars,
                  sentChars: 0,
                },
                reason: `seat_content_unfit_for_model (manager): backup ${backupProvider}/${backupModel || 'default'} cannot take the seat content unchanged`,
                provider: backupProvider || undefined,
                model: backupModel || undefined,
              });
              backupOutcome = { ...unfit, finalManagerResult: null };
            } else {
              const backupFit: SeatFitRecord = {
                ...managerFit.fit,
                strategy: pagesToCheck.length > 1 ? 'paged' : 'none',
                droppedBlocks: [],
                pages: pagesToCheck.length,
              };
              backupOutcome = await executeManagerSeat({
                ...managerSeatParams,
                agent: backupAgent,
                fit: backupFit,
              });
            }
            const fallbackReport = backupOutcome.report;
            const fallbackFailure = backupOutcome.finalManagerResult
              ? null
              : classifyCriticSeatFailure(fallbackReport, backupOutcome);
            if (fallbackFailure) {
              managerProviderFailures.push(toProviderFailure(fallbackFailure, 'manager'));
              logCriticProviderEvent({
                seat: 'manager',
                provider: fallbackFailure.provider,
                model: fallbackFailure.model,
                status: fallbackFailure.status,
                attempt: fallbackFailure.attempt,
                outcome: fallbackFailure.kind === 'capacity'
                  ? 'capacity_failure'
                  : fallbackFailure.kind === 'unfit'
                    ? 'unfit_skipped'
                    : fallbackFailure.kind,
                pages: fallbackFailure.pages,
                timeoutBudgetMs: fallbackFailure.timeoutBudgetMs,
                reason: fallbackFailure.reason,
              });
            }
            managerCombinedAttempts.push(...fallbackReport.attempts);
            managerCombinedErrors.push(...backupOutcome.errors);
            if (backupOutcome.finalManagerResult) {
              const answeredBy: ShadowCriticSeatAnswer = {
                seat: 'manager',
                role: fallbackReport.role,
                provider: fallbackReport.provider,
                model: fallbackReport.model,
                source: 'fallback',
                fallbackIndex: index + 1,
              };
              logCriticProviderEvent({
                seat: 'manager',
                provider: fallbackReport.provider,
                model: fallbackReport.model,
                status: 200,
                attempt: Math.max(1, fallbackReport.attempts.length),
                outcome: 'backup_answered',
                answeredBy: `${fallbackReport.provider}/${fallbackReport.model}`,
              });
              managerOutcome = {
                report: mergeFallbackSeatReport({
                  base: fallbackReport,
                  primary: primaryManagerReport,
                  attempts: managerCombinedAttempts,
                  answeredBy,
                  providerFailures: managerProviderFailures,
                }),
                finalManagerResult: backupOutcome.finalManagerResult,
                errors: managerCombinedErrors,
              };
              managerFallbackSucceeded = true;
              break;
            }
            lastManagerFailureReport = fallbackReport;
            if (fallbackFailure?.kind === 'hard_error') break;
            const nextBackup = managerBackupAgents[index + 1];
            if (nextBackup) {
              managerCombinedErrors.push({
                seat: 'manager',
                role: fallbackReport.role,
                attempt: Math.max(1, fallbackReport.attempts.length),
                message: fallbackFailure?.kind === 'capacity'
                  ? `manager provider capacity failure on ${fallbackReport.provider}/${fallbackReport.model} (status=${fallbackFailure?.status ?? 'none'}): ${redactErrorSnippet(fallbackFailure?.reason || '', 200)}; trying next manager provider`
                  : fallbackFailure?.kind === 'unfit'
                    ? `manager backup seat content unfit on ${fallbackReport.provider}/${fallbackReport.model}; trying next manager provider`
                    : `manager provider error on ${fallbackReport.provider}/${fallbackReport.model} (status=${fallbackFailure?.status ?? 'none'}): ${redactErrorSnippet(fallbackFailure?.reason || '', 200)}; trying next manager provider`,
              });
            }
          }
          if (!managerFallbackSucceeded) {
            const allExhausted =
              managerProviderFailures.length > 0 &&
              managerProviderFailures.every((failure) =>
                failure.kind === 'capacity' ||
                failure.kind === 'unfit' ||
                failure.kind === 'error' ||
                failure.kind === 'timeout' ||
                failure.kind === 'invalid_output'
              );
            let finalReport = mergeFallbackSeatReport({
              base: lastManagerFailureReport,
              primary: primaryManagerReport,
              attempts: managerCombinedAttempts,
              providerFailures: managerProviderFailures,
            });
            if (allExhausted) {
              const reasonSummary = managerProviderFailures
                .map((failure) => `${failure.provider}/${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} ${failure.kind}: ${failure.reason}`)
                .join(' | ');
              const allUnfit = managerProviderFailures.every((failure) => failure.kind === 'unfit');
              const hint = allUnfit
                ? `\n${buildAllUnfitHintLine({
                    seat: 'manager',
                    seatKind: 'manager',
                    pages: managerFit.pages,
                    systemInstruction: managerFit.systemInstruction,
                    prompt: managerFit.prompt,
                    keyedProviders: keyedSeatProviders,
                  })}`
                : '';
              const namedError = `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: seat=manager every provider failed or was unavailable: ${reasonSummary}${hint}`;
              finalReport = {
                ...finalReport,
                status: 'error',
                errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
                error: namedError,
                providerFailures: managerProviderFailures,
              };
              managerCombinedErrors.push({
                seat: 'manager',
                role: primaryManagerReport.role,
                message: namedError,
                errorCode: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
                providerFailures: managerProviderFailures,
              });
              logCriticProviderEvent({
                seat: 'manager',
                provider: 'chain',
                model: 'all_providers',
                status: managerProviderFailures.find((failure) => failure.status !== null)?.status ?? null,
                attempt: managerProviderFailures[0]?.attempt ?? 1,
                outcome: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
                answeredBy: 'none',
                reason: reasonSummary,
                reasonMaxLen: 4000,
              });
            }
            managerOutcome = {
              report: finalReport,
              finalManagerResult: null,
              errors: managerCombinedErrors,
            };
          }
        } else {
          // Hard non-429 errors and unfit primary fail fast without backup attempts.
          managerOutcome = {
            ...primaryManagerOutcome,
            report: {
              ...primaryManagerReport,
              ...(managerProviderFailures.length > 0
                ? { providerFailures: managerProviderFailures }
                : {}),
            },
          };
        }
        reports.set('manager', managerOutcome.report);
        errors.push(...managerOutcome.errors);
        if (managerOutcome.finalManagerResult) {
          const managerContract = enforceManagerContract({
            result: managerOutcome.finalManagerResult,
            rowMap,
            approvedRowIds: criticApprovedRowIds,
            criticBlanketVeto,
            overlapCount: overlap.count,
            targetLegs: managerEffectiveLegs ?? undefined,
            approvedNotes,
            adaptiveLegCount: adaptiveLegCountEnabled,
            calibrationFit,
          });
          managerProbabilityCalibration = managerContract.probabilityCalibration;
          managerConsensusClaimRejected = managerContract.consensusClaimRejected;
          managerConsensusClaim = managerContract.consensusClaim;
          managerTargetLegCountForConsensus = managerContract.targetLegCount;
          managerLegCountReasonForConsensus =
            managerContract.legCountReason ??
            (managerEffectiveLegs !== null &&
            managerRequestedLegs !== null &&
            managerEffectiveLegs < managerRequestedLegs
              ? SHADOW_ADAPTIVE_LEG_COUNT_REASON
              : null);
          managerAdaptiveLegCountForConsensus =
            adaptiveLegCountEnabled &&
            ((managerEffectiveLegs !== null &&
              managerRequestedLegs !== null &&
              managerEffectiveLegs < managerRequestedLegs) ||
              managerContract.legCountReason === SHADOW_ADAPTIVE_LEG_COUNT_REASON);
          managerRejectedPickIdsForConsensus = managerContract.rejectedPickIds;
          for (const message of managerContract.errors) {
            errors.push({ seat: 'manager', role: managerOutcome.report.role, message });
          }
          finalManagerResult = managerOutcome.finalManagerResult;
        } else {
          errors.push({
            message: 'fail-closed: Manager synthesis did not produce a valid ManagerResponse',
          });
        }
      }
    }
  } catch (err) {
    errors.push({ message: `shadow swarm setup/run failed: ${errorText(err)}` });
  } finally {
    if (timeout) clearTimeout(timeout);
  }

  const skipReason =
    errors.length > 0
      ? 'fail-closed: seat was not run because an earlier required seat failed'
      : 'seat was not run';
  const seats: ShadowSeatReport[] = SEAT_ORDER.map((seat, index) => {
    const existing = reports.get(seat);
    if (existing) return existing;
    return makeSkippedSeat(seat, index + 1, snapshot, agents, skipReason);
  });

  const a1Dropped = a1ProposalDroppedRowIds.length;
  const a2Dropped = a2ProposalDroppedRowIds.length;
  for (const seat of seats) {
    const proposalDropped =
      seat.seat === 'a1' ? a1Dropped : seat.seat === 'a2' ? a2Dropped : 0;
    seat.freshness = seatFreshnessStats(boardFreshness, { proposalRowsDropped: proposalDropped });
  }

  const finishedAt = new Date();
  const finalStatus: ShadowFinalStatus = finalManagerResult ? deriveFinalStatus(finalManagerResult) : 'failed';
  const allFallbacks = seats.flatMap((seat) => seat.fallbacks || []);
  const degradedDiversity = computeDiversityDegradation(seats);
  const consensus = overlapForConsensus
    ? buildShadowConsensusRecord({
        overlap: overlapForConsensus,
        approvedRowIds: criticApprovedForConsensus,
        criticBlanketVeto: criticBlanketForConsensus,
        criticVerdictCounts: criticVerdictCountsForConsensus,
        criticBlanketVetoReasonCounts: criticBlanketVetoReasonCountsForConsensus,
        criticLineGuardAdjustments: criticLineGuardAdjustmentsForConsensus,
        targetLegCount: managerTargetLegCountForConsensus,
        requestedLegCount: managerRequestedLegs,
        adaptiveLegCount: managerAdaptiveLegCountForConsensus,
        legCountReason: managerLegCountReasonForConsensus,
        rejectedPickIds: managerRejectedPickIdsForConsensus,
        managerResult: finalManagerResult,
        managerReportStatus: reports.get('manager')?.status,
        managerConsensusClaimRejected,
        managerConsensusClaim,
      })
    : undefined;
  const appliedLessonRuleIds = new Set<string>();
  const appliedLessonObservationIds = new Set<string>();
  const lessonsPromptSeats: string[] = [];
  for (const seat of ['a1', 'a2', 'manager']) {
    const ids = renderedLessonsBySeat.get(seat);
    if (!ids) continue;
    if (ids.ruleIds.length > 0 || ids.observationIds.length > 0) lessonsPromptSeats.push(seat);
    for (const id of ids.ruleIds) appliedLessonRuleIds.add(id);
    for (const id of ids.observationIds) appliedLessonObservationIds.add(id);
  }
  const lessonsSummary = summarizeLessons(
    options.lessons,
    lessonsPromptSeats,
    { ruleIds: [...appliedLessonRuleIds], observationIds: [...appliedLessonObservationIds] }
  );

  return {
    tool: 'shadow-swarm',
    runId,
    snapshotId: snapshot.snapshotId,
    inputKind: snapshot.inputKind,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: Math.max(0, finishedAt.getTime() - startedMs),
    seatOrder: [...SEAT_ORDER],
    parallelGroups: PARALLEL_GROUPS.map((group) => [...group]),
    snapshot: summarizeSnapshotForReport(snapshot),
    seats,
    finalStatus,
    finalManagerResult,
    errors,
    lessons: lessonsSummary,
    ...(consensus ? { consensus } : {}),
    freshness: runFreshnessSummary(boardFreshness),
    steam: runSteamSummary(boardFreshness),
    fallbacks: allFallbacks,
    degradedDiversity: Boolean(degradedDiversity),
    ...(degradedDiversity ? { degradedDiversityDetail: degradedDiversity } : {}),
    providerReport: globalProviderLimiter.getProviderReport(),
    ...(managerProbabilityCalibration ? { probabilityCalibration: managerProbabilityCalibration } : {}),
  };
}

export async function writeShadowReport(report: ShadowRunReport, outDir: string): Promise<string> {
  const safeId = (report.snapshotId || 'snapshot').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'snapshot';
  const safeRunId = report.runId.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'run';
  const stamp = report.startedAt.replace(/[:.]/g, '-');
  const fileName = `shadow-swarm-${safeId}-${stamp}-${safeRunId}.json`;
  const dir = path.resolve(outDir);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, fileName);
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return filePath;
}
