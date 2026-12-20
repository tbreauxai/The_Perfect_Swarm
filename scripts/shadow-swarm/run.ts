import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Agent, redactErrorSnippet } from '../../src/swarm/agent.ts';
import { SwarmContext } from '../../src/swarm/context.ts';
import { resolveSwarmAgents } from '../../src/swarm/engine/agentResolution.ts';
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
  SCORECARD_CRITIC_MAX_TOKENS,
  selectScorecardCritic,
} from '../../src/swarm/engine/scorecardCritic.ts';
import { parseJsonSafe, guardManagerResponse } from '../../src/swarm/parser.ts';
import { ManagerResponseSchema } from '../../src/swarm/schemas.ts';
import { AnalystScorecardSchema, CriticScorecardSchema } from '../../src/swarm/types.ts';
import { filterCriticScorecardBySideSignals } from '../../src/swarm/tools/claimGrounding/sideSignalGuard.ts';
import { extractCriticScorecardApprovedRowIds, isBlanketCriticScorecard } from '../../src/swarm/tools/criticAudit.ts';
import { extractRowOptions } from '../../src/swarm/tools/marketRowBinding.ts';
import type { ShadowAgentConfig, ShadowSnapshot } from './adapter.ts';
import {
  appendCriticRepairGuidance,
  computeAnalystOverlap,
  enforceManagerContract,
  validateCriticContract,
} from './contracts.ts';
import { assertShadowSnapshotContextComplete } from './snapshotContext.ts';
import {
  renderLessonsPromptBlock,
  summarizeLessons,
  type LessonsDocument,
} from './lessons.ts';
import { buildCriticSeatPrompt, buildManagerSeatPrompt, buildProposerSeatPrompt } from './prompts.ts';
import { parseSnapshotUnifiedDossier } from './snapshotDossier.ts';
import type {
  ShadowAttempt,
  ShadowContractViolation,
  ShadowErrorEntry,
  ShadowFinalStatus,
  ShadowRunReport,
  ShadowSeatId,
  ShadowSeatReport,
  ShadowSeatStatus,
  ShadowValidation,
} from './types.ts';

export const DEFAULT_SHADOW_TIMEOUT_MS = 240_000;

const SEAT_ORDER: ShadowSeatId[] = ['a1', 'a2', 'critic', 'manager'];
const PARALLEL_GROUPS: ShadowSeatId[][] = [['a1', 'a2'], ['critic'], ['manager']];
const DEFAULT_ROLES: Record<ShadowSeatId, string> = {
  a1: 'Quant Proposer',
  a2: 'Market Proposer',
  critic: 'Risk Critic',
  manager: 'GodView Compiler',
};

export interface RunShadowSwarmOptions {
  timeoutMs?: number;
  runId?: string;
  lessons?: LessonsDocument | null;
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

function schemaViolationFromError(error?: string): ShadowContractViolation {
  const message = error || 'scorecard schema validation failed';
  const tooManyPicks =
    /\bpicks\b[^;]*(?:too (?:big|many)|<=?\s*8|at most\s*8|max(?:imum)?\s*(?:of\s*)?8)/i.test(message);
  return { code: tooManyPicks ? 'TOO_MANY_PICKS' : 'SCHEMA_VALIDATION_FAILED', message };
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
  scorecard?: any;
  finalManagerResult?: any;
}

interface ScorecardSeatOutcome {
  report: ShadowSeatReport;
  scorecard?: any;
  errors: ShadowErrorEntry[];
}

async function callScorecardAttempt(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  kind: 'initial' | 'repair';
  attemptNo: number;
  prompt: string;
  systemInstruction: string;
  schema: { safeParse: (data: unknown) => any };
  maxTokens: number;
  maxTokensCap?: number;
  isCritic: boolean;
  runId: string;
  signal: AbortSignal;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}): Promise<AttemptOutcome> {
  const { agent, seat, kind, attemptNo, prompt, systemInstruction, schema, maxTokens, maxTokensCap, isCritic, runId, signal, validate } = params;
  agent.setSystemInstruction(systemInstruction);
  const context = new SwarmContext();
  (context as any).id = `${runId}:${seat}`;
  (context as any).abortSignal = signal;
  const startedAt = new Date();
  const startedMs = Date.now();
  let raw: unknown;
  let thrown: unknown;
  try {
    raw = await agent.run(prompt, context, {
      responseMimeType: 'application/json',
      responseJsonSchema: buildScorecardResponseSchema(schema, scorecardV2()),
      bypassCache: true,
      groqMode: 'chat',
      maxTokens,
      ...(maxTokensCap ? { maxTokensCap } : {}),
      ...(isCritic ? { reasoning: { enabled: false, exclude: true } } : {}),
      signal,
    } as any);
  } catch (err) {
    thrown = err;
  }
  const durationMs = Math.max(0, Date.now() - startedMs);
  const finishedAt = new Date();
  const used = extractActualModel(context.events, String(agent.provider), String(agent.modelName || ''));

  let validation: ShadowValidation;
  let rawText = '';
  let parsedJson: unknown = null;
  let scorecard: any;
  let error: string | undefined;
  let violations: ShadowContractViolation[] = [];
  let rawPicks: unknown[] = [];

  if (thrown !== undefined) {
    error = `provider call failed: ${errorText(thrown)}`;
    validation = { ok: false, error };
  } else {
    rawText = stringifyJson(raw);
    const validated = validateScorecard<any>(raw, seat, schema, scorecardV2(), isCritic);
    validation = cleanValidation({
      ok: validated.ok,
      ...(validated.error ? { error: validated.error } : {}),
      ...(validated.synthesized ? { synthesized: true } : {}),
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
        violations = [schemaViolationFromError(validation.error)];
        validation = cleanValidation({
          ...validation,
          violations,
          violationCodes: violationCodes(violations),
        });
      }
    }
    if (isCritic) rawPicks = extractRawPicks(rawText, parsedJson);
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
          ...(violations.length > 0
            ? { violations, violationCodes: violationCodes(violations) }
            : {}),
        }
      : {}),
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
    ...(scorecard ? { scorecard } : {}),
  };
}

async function executeScorecardSeat(params: {
  agent: Agent;
  seat: 'a1' | 'a2' | 'critic';
  order: number;
  prompt: string;
  systemInstruction: string;
  schema: { safeParse: (data: unknown) => any };
  maxTokens: number;
  maxTokensCap?: number;
  isCritic: boolean;
  runId: string;
  signal: AbortSignal;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
  citedRows?: string[];
  buildRepairPrompt?: (basePrompt: string, error?: string) => string;
  validate?: (scorecard: any) => { ok: boolean; error?: string; violations?: ShadowContractViolation[] };
}): Promise<ScorecardSeatOutcome> {
  const { agent, seat, order, prompt, systemInstruction, schema, maxTokens, maxTokensCap, isCritic, runId, signal, snapshot, agents, citedRows, buildRepairPrompt, validate } = params;
  const meta = configuredSeatMeta(seat, snapshot, agents);
  const errors: ShadowErrorEntry[] = [];
  const attempts: ShadowAttempt[] = [];
  const startedAt = new Date();
  const startedMs = startedAt.getTime();

  const first = await callScorecardAttempt({
    agent, seat, kind: 'initial', attemptNo: 1, prompt, systemInstruction, schema, maxTokens, maxTokensCap, isCritic, runId, signal, validate,
  });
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
  } else {
    const repairPrompt = buildRepairPrompt
      ? buildRepairPrompt(prompt, first.validation.error)
      : buildScorecardRepairPrompt(prompt, first.validation.error);
    const second = await callScorecardAttempt({
      agent, seat, kind: 'repair', attemptNo: 2, prompt: repairPrompt, systemInstruction, schema, maxTokens, maxTokensCap, isCritic, runId, signal, validate,
    });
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
        validation: first.validation,
        violations: first.violations,
        violationCodes: first.violationCodes,
        rawPicks: first.rawPicks.length > 0 ? first.rawPicks : second.rawPicks,
        error: `repair call failed: ${second.error || 'provider call failed'}`,
      };
      errors.push({
        seat,
        role: meta.role,
        attempt: 2,
        message: finalOutcome.error || 'repair call failed',
        ...(isCritic && finalOutcome.violationCodes.length > 0
          ? { violationCodes: finalOutcome.violationCodes }
          : {}),
        ...(isCritic ? { rawPicks: finalOutcome.rawPicks } : {}),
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
        ...(isCritic ? { rawPicks: second.rawPicks } : {}),
      });
    }
  }

  const status: ShadowSeatStatus = finalOutcome.ok ? 'ok' : first.threw ? 'error' : 'invalid';
  const finishedAt = new Date();
  const lastAttempt = attempts[attempts.length - 1]!;
  const finalRawPicks = isCritic
    ? finalOutcome.rawPicks.length > 0
      ? finalOutcome.rawPicks
      : extractRawPicks(stringifyJson(finalOutcome.rawText), finalOutcome.parsedJson)
    : [];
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
    ...(isCritic
      ? {
          ...(citedRows ? { citedRows: citedRows.map((row) => row.toUpperCase()) } : {}),
          rawPicks: finalRawPicks,
          ...(finalViolations.length > 0 ? { violations: finalViolations } : {}),
          ...(finalViolationCodes.length > 0 ? { violationCodes: finalViolationCodes } : {}),
        }
      : {}),
    ...(!finalOutcome.ok && finalOutcome.error ? { error: finalOutcome.error } : {}),
  };

  return {
    report,
    ...(finalOutcome.ok && finalOutcome.scorecard ? { scorecard: finalOutcome.scorecard } : {}),
    errors,
  };
}

async function executeManagerSeat(params: {
  agent: Agent;
  prompt: string;
  systemInstruction: string;
  runId: string;
  signal: AbortSignal;
  snapshot: ShadowSnapshot;
  agents: Partial<Record<ShadowSeatId, Agent>>;
}): Promise<{ report: ShadowSeatReport; finalManagerResult: any | null; errors: ShadowErrorEntry[] }> {
  const { agent, prompt, systemInstruction, runId, signal, snapshot, agents } = params;
  const meta = configuredSeatMeta('manager', snapshot, agents);
  const errors: ShadowErrorEntry[] = [];
  agent.setSystemInstruction(systemInstruction);
  const context = new SwarmContext();
  (context as any).id = `${runId}:manager`;
  (context as any).abortSignal = signal;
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
      signal,
    } as any);
  } catch (err) {
    thrown = err;
  }
  const durationMs = Math.max(0, Date.now() - startedMs);
  const finishedAt = new Date();
  const used = extractActualModel(context.events, String(agent.provider), String(agent.modelName || ''));

  let validation: ShadowValidation;
  let rawText = '';
  let parsedJson: unknown = null;
  let finalManagerResult: any | null = null;
  let error: string | undefined;

  if (thrown !== undefined) {
    error = `provider call failed: ${errorText(thrown)}`;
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
    ...(error ? { error } : {}),
  };
  const status: ShadowSeatStatus = validation.ok ? 'ok' : thrown !== undefined ? 'error' : 'invalid';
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
    ...(error ? { error } : {}),
  };
  return { report, finalManagerResult, errors };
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

export async function runShadowSwarm(
  snapshot: ShadowSnapshot,
  options: RunShadowSwarmOptions = {}
): Promise<ShadowRunReport> {
  assertShadowSnapshotContextComplete(snapshot);
  const runId = options.runId || `shadow-${randomUUID()}`;
  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_SHADOW_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = new Date();
  const startedMs = startedAt.getTime();

  const reports = new Map<ShadowSeatId, ShadowSeatReport>();
  const errors: ShadowErrorEntry[] = [];
  const agents: Partial<Record<ShadowSeatId, Agent>> = {};
  let finalManagerResult: any | null = null;

  try {
    const resolved = resolveSwarmAgents(snapshot.settings as any, undefined);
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

    const analystMaxTokens = scorecardAnalystMaxTokens(snapshot.settings as any);
    const lessonsBlock = options.lessons ? renderLessonsPromptBlock(options.lessons) : '';
    const a1Prompt = buildProposerSeatPrompt(snapshot, 'a1', a1.role, String(a1.provider), lessonsBlock);
    const a2Prompt = buildProposerSeatPrompt(snapshot, 'a2', a2.role, String(a2.provider), lessonsBlock);

    const [a1Outcome, a2Outcome] = await Promise.all([
      executeScorecardSeat({
        agent: a1,
        seat: 'a1',
        order: 1,
        prompt: a1Prompt.prompt,
        systemInstruction: a1Prompt.systemInstruction,
        schema: AnalystScorecardSchema,
        maxTokens: analystMaxTokens,
        maxTokensCap: analystMaxTokens,
        isCritic: false,
        runId,
        signal: controller.signal,
        snapshot,
        agents,
      }),
      executeScorecardSeat({
        agent: a2,
        seat: 'a2',
        order: 2,
        prompt: a2Prompt.prompt,
        systemInstruction: a2Prompt.systemInstruction,
        schema: AnalystScorecardSchema,
        maxTokens: analystMaxTokens,
        maxTokensCap: analystMaxTokens,
        isCritic: false,
        runId,
        signal: controller.signal,
        snapshot,
        agents,
      }),
    ]);
    reports.set('a1', a1Outcome.report);
    reports.set('a2', a2Outcome.report);
    errors.push(...a1Outcome.errors, ...a2Outcome.errors);

    if (!a1Outcome.scorecard || !a2Outcome.scorecard) {
      errors.push({
        message: 'fail-closed: a required analyst scorecard was not valid after one repair attempt; Risk Critic and Manager were not run',
      });
    } else {
      const analystReports = [
        [scorecardToAnalystReport({ seat: 'a1', scorecard: a1Outcome.scorecard, repaired: a1Outcome.report.repaired }, a1.role)],
        [scorecardToAnalystReport({ seat: 'a2', scorecard: a2Outcome.scorecard, repaired: a2Outcome.report.repaired }, a2.role)],
      ];
      const overlap = computeAnalystOverlap(a1Outcome.scorecard, a2Outcome.scorecard);
      const citedRows = Array.from(new Set([...overlap.a1Rows, ...overlap.a2Rows])).sort(
        (a, b) => Number(a.slice(1)) - Number(b.slice(1))
      );
      const blackboard = buildBlackboard({
        brief: snapshot.task,
        data: snapshot.data,
        analysts: [a1, a2],
        allAnalystReports: analystReports,
        degraded: [],
        unifiedDossier: parseSnapshotUnifiedDossier(snapshot.data),
      });
      const rowMap = extractRowOptions(
        [blackboard.board || snapshot.data, snapshot.data],
        blackboard.boardHeaders
      );
      const criticPrompt = buildCriticSeatPrompt(blackboard);
      const criticOutcome = await executeScorecardSeat({
        agent: critic,
        seat: 'critic',
        order: 3,
        prompt: criticPrompt.prompt,
        systemInstruction: criticPrompt.systemInstruction,
        schema: CriticScorecardSchema,
        maxTokens: SCORECARD_CRITIC_MAX_TOKENS,
        isCritic: true,
        runId,
        signal: controller.signal,
        snapshot,
        agents,
        citedRows,
        buildRepairPrompt: (basePrompt, error) =>
          appendCriticRepairGuidance(buildScorecardRepairPrompt(basePrompt, error), citedRows),
        validate: (scorecard) => {
          const contract = validateCriticContract({ scorecard, citedRows, rowMap });
          if (contract.ok) return { ok: true };
          const error = `critic contract violated: ${contract.violations
            .map((violation) => `[${violation.code}] ${violation.message}`)
            .join('; ')}`;
          return { ok: false, error, violations: contract.violations };
        },
      });
      reports.set('critic', criticOutcome.report);
      errors.push(...criticOutcome.errors);

      if (!criticOutcome.scorecard) {
        errors.push({
          message: 'fail-closed: Risk Critic scorecard was not valid after one repair attempt; Manager was not run',
        });
      } else {
        let criticScorecard = criticOutcome.scorecard;
        const signalGuard = filterCriticScorecardBySideSignals(
          criticScorecard,
          blackboard.board || snapshot.data,
          blackboard.boardHeaders ? { headers: blackboard.boardHeaders } : undefined
        );
        if (signalGuard.applied) {
          criticScorecard = signalGuard.scorecard;
          criticOutcome.report.parsedJson = criticScorecard;
          errors.push({
            seat: 'critic',
            role: criticOutcome.report.role,
            message: `critic side-signal guard removed row(s): ${signalGuard.removedRows.join(', ') || 'none'}`,
          });
        }
        blackboard.critic = criticScorecard;
        blackboard.analystOverlap = overlap;
        const criticBlanketVeto = isBlanketCriticScorecard(criticScorecard);
        const criticApprovedRowIds = criticBlanketVeto
          ? []
          : extractCriticScorecardApprovedRowIds(criticScorecard);
        const managerPrompt = buildManagerSeatPrompt(
          snapshot,
          blackboard,
          {
            id: manager.id,
            role: manager.role,
          },
          lessonsBlock
        );
        const managerOutcome = await executeManagerSeat({
          agent: manager,
          prompt: managerPrompt.prompt,
          systemInstruction: managerPrompt.systemInstruction,
          runId,
          signal: controller.signal,
          snapshot,
          agents,
        });
        reports.set('manager', managerOutcome.report);
        errors.push(...managerOutcome.errors);
        if (managerOutcome.finalManagerResult) {
          const managerContract = enforceManagerContract({
            result: managerOutcome.finalManagerResult,
            rowMap,
            approvedRowIds: criticApprovedRowIds,
            criticBlanketVeto,
            overlapCount: overlap.count,
          });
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
    clearTimeout(timeout);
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

  const finishedAt = new Date();
  const finalStatus: ShadowFinalStatus = finalManagerResult ? deriveFinalStatus(finalManagerResult) : 'failed';
  const lessonsPromptBlock = options.lessons ? renderLessonsPromptBlock(options.lessons) : '';
  const lessonsSummary = summarizeLessons(
    options.lessons,
    lessonsPromptBlock ? ['a1', 'a2', 'manager'] : []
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
    snapshot: {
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
    },
    seats,
    finalStatus,
    finalManagerResult,
    errors,
    lessons: lessonsSummary,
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
