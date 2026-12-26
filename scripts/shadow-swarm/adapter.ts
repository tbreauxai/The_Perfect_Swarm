import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import type { ShadowRowMathDocument } from './engineVeto.ts';

export interface ShadowAgentConfig {
  id: string;
  role: string;
  provider: string;
  model: string;
  maxTokens?: number;
  /** Optional sanitized fallback chain from the request roster (no API keys kept). */
  fallbackProviders?: Array<{ provider: string; model?: string; modelName?: string }>;
}

export interface ShadowSnapshot {
  snapshotId: string | null;
  inputKind: 'snapshot_export' | 'raw_request';
  task: string;
  userPrompt?: string;
  data: string;
  eventIds: string[];
  /** Source request flag; the shadow tool always runs the scorecard seat flow. */
  scorecardMode: boolean | null;
  allowParlay?: boolean;
  allowSameGame?: boolean;
  domain?: string;
  domains?: string[];
  agents: ShadowAgentConfig[];
  /** Sanitized settings for resolveSwarmAgents (no API keys from the snapshot). */
  settings: Record<string, any>;
  /** Frozen row math exported with the snapshot (used by the shared engine veto rules). */
  rowMath?: ShadowRowMathDocument | null;
}

export class ShadowSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShadowSnapshotError';
  }
}

/** Default free roster for the shadow pilot. Matches scripts/live-verify/fixtures.ts DEFAULT_AGENTS. */
export const DEFAULT_SHADOW_AGENTS: readonly ShadowAgentConfig[] = [
  { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
  { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'manager', role: 'GodView Compiler', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
];

/**
 * Critic backup providers in provider roster order (PROVIDER_ROSTER, excluding the
 * OpenRouter primary). resolveSwarmAgents keeps only entries with a server/env key.
 * The primary critic seat remains model-agnostic; these are capacity-failure backups.
 */
export const DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS: ReadonlyArray<{ provider: string; model: string }> = [
  { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { provider: 'groq', model: 'openai/gpt-oss-20b' },
  { provider: 'cohere', model: 'command-a-03-2025' },
  { provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
  { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
];

/**
 * Manager backup providers in provider roster order (excluding the Gemini primary).
 * resolveSwarmAgents keeps only entries with a server/env key. OpenRouter uses the
 * free Nemotron model already in the roster; paid models are skipped.
 */
export const DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS: ReadonlyArray<{ provider: string; model: string }> = [
  { provider: 'groq', model: 'openai/gpt-oss-20b' },
  { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { provider: 'cohere', model: 'command-a-03-2025' },
  { provider: 'cloudflare', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
  { provider: 'nvidia', model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
];

function enrichSeatDefaults(
  settings: Record<string, any>,
  seat: 'critic' | 'manager',
  defaults: ReadonlyArray<{ provider: string; model: string }>,
): Record<string, any> {
  const isTarget = (raw: any): boolean => {
    if (!isRecord(raw)) return false;
    const id = nonEmptyString(raw.id).toLowerCase();
    const role = nonEmptyString(raw.role).toLowerCase();
    if (seat === 'critic') return id === 'critic' || role.includes('critic') || role.includes('risk');
    return id === 'manager' || role.includes('manager') || role.includes('godview') || role.includes('compiler');
  };
  const enrich = (raw: any): any => {
    if (!isRecord(raw) || !isTarget(raw)) return raw;
    const rawFallbacks = Array.isArray(raw.fallbackProviders)
      ? raw.fallbackProviders
      : (Array.isArray(raw.fallbacks) ? raw.fallbacks : []);
    const existing: Array<{ provider: string; model?: string }> = [];
    for (const fb of rawFallbacks) {
      if (!isRecord(fb)) continue;
      const provider = nonEmptyString(fb.provider);
      if (!provider) continue;
      const model = nonEmptyString(fb.model ?? fb.modelName);
      existing.push({ provider, ...(model ? { model } : {}) });
    }
    const merged = [...existing];
    const seen = new Set(existing.map((fb) => `${fb.provider.toLowerCase()}::${String(fb.model || '').toLowerCase()}`));
    for (const backup of defaults) {
      const key = `${backup.provider.toLowerCase()}::${backup.model.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...backup });
    }
    return { ...raw, fallbackProviders: merged };
  };
  const agents = Array.isArray(settings?.agents) ? settings.agents.map(enrich) : undefined;
  const out: Record<string, any> = { ...settings };
  if (agents) out.agents = agents;
  if (isRecord(settings?.[seat])) out[seat] = enrich(settings[seat]);
  return out;
}

/**
 * Gives every shadow critic seat at least three backup providers in roster order.
 * Explicit snapshot fallbacks stay first; defaults are appended only for missing
 * entries. Works on a copy so the sanitized snapshot summary is unchanged.
 */
export function withDefaultShadowCriticBackups(settings: Record<string, any>): Record<string, any> {
  return enrichSeatDefaults(settings, 'critic', DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS);
}

/** Gives every shadow manager seat roster-order backup providers (at least three keyed). */
export function withDefaultShadowManagerBackups(settings: Record<string, any>): Record<string, any> {
  return enrichSeatDefaults(settings, 'manager', DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS);
}

/** Injects both critic and manager default backup providers for a shadow run. */
export function withDefaultShadowSeatBackups(settings: Record<string, any>): Record<string, any> {
  return withDefaultShadowCriticBackups(withDefaultShadowManagerBackups(settings));
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function inferSeatId(role: string, index: number): string {
  const lower = role.toLowerCase();
  if (lower.includes('quant')) return 'a1';
  if (lower.includes('market')) return 'a2';
  if (lower.includes('critic') || lower.includes('risk')) return 'critic';
  if (lower.includes('manager') || lower.includes('godview') || lower.includes('compiler')) return 'manager';
  return `agent-${index + 1}`;
}

function sanitizeAgent(raw: unknown, label: string, index: number): ShadowAgentConfig {
  if (!isRecord(raw)) {
    throw new ShadowSnapshotError(`${label}[${index}] must be an object`);
  }
  const role = nonEmptyString(raw.role);
  const provider = nonEmptyString(raw.provider);
  const model = nonEmptyString(raw.model ?? raw.modelName);
  if (!role) throw new ShadowSnapshotError(`${label}[${index}] is missing required field "role"`);
  if (!provider) throw new ShadowSnapshotError(`${label}[${index}] is missing required field "provider"`);
  if (!model) throw new ShadowSnapshotError(`${label}[${index}] is missing required field "model"`);
  const id = nonEmptyString(raw.id) || inferSeatId(role, index);
  const config: ShadowAgentConfig = { id, role, provider, model };
  if (typeof raw.maxTokens === 'number' && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0) {
    config.maxTokens = Math.floor(raw.maxTokens);
  }
  const rawFallbacks = Array.isArray(raw.fallbackProviders)
    ? raw.fallbackProviders
    : (Array.isArray(raw.fallbacks) ? raw.fallbacks : undefined);
  if (rawFallbacks) {
    const fallbackProviders: Array<{ provider: string; model?: string }> = [];
    for (const fb of rawFallbacks) {
      if (!isRecord(fb)) continue;
      const fbProvider = nonEmptyString(fb.provider);
      if (!fbProvider) continue;
      const fbModel = nonEmptyString(fb.model ?? fb.modelName);
      fallbackProviders.push({ provider: fbProvider, ...(fbModel ? { model: fbModel } : {}) });
    }
    if (fallbackProviders.length > 0) config.fallbackProviders = fallbackProviders;
  }
  return config;
}

function normalizeAgents(raw: unknown): ShadowAgentConfig[] {
  if (raw === undefined || raw === null) return DEFAULT_SHADOW_AGENTS.map((agent) => ({ ...agent }));
  if (!Array.isArray(raw)) {
    throw new ShadowSnapshotError('request "agents" (or settings.agents) must be an array');
  }
  if (raw.length === 0) return DEFAULT_SHADOW_AGENTS.map((agent) => ({ ...agent }));
  return raw.map((agent, index) => sanitizeAgent(agent, 'request agents', index));
}

function findSnapshotId(wrapper: Record<string, any>, body: Record<string, any>): string | null {
  const candidates: Array<Record<string, any> | undefined> = [
    wrapper.metadata,
    wrapper,
    body.metadata,
    body,
  ];
  const keys = ['snapshot_id', 'snapshotId', 'snapshot-id', 'id'];
  for (const source of candidates) {
    if (!isRecord(source)) continue;
    for (const key of keys) {
      const value = nonEmptyString(source[key]);
      if (value) return value;
    }
  }
  return null;
}

function parseRequestBody(raw: unknown): Record<string, any> | null {
  if (isRecord(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (isRecord(parsed)) return parsed;
    } catch {
      throw new ShadowSnapshotError('snapshot "request_body" is not valid JSON');
    }
  }
  return null;
}

function sanitizeSystemPrompts(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && value.trim()) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseRowMath(raw: unknown): ShadowRowMathDocument | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!isRecord(value) || !isRecord(value.rows)) return null;
  return value as ShadowRowMathDocument;
}

/**
 * Accepts either:
 * - an exported DuelOdds shadow snapshot ({ snapshot_id/metadata, request_body }), or
 * - a raw The_Perfect_Swarm request object ({ task, data, ... }).
 */
export function adaptShadowSnapshot(input: unknown): ShadowSnapshot {
  if (!isRecord(input)) {
    throw new ShadowSnapshotError('snapshot input must be a JSON object');
  }

  const hasRequestBody = Object.prototype.hasOwnProperty.call(input, 'request_body');
  let body: Record<string, any>;
  let inputKind: 'snapshot_export' | 'raw_request';

  if (hasRequestBody) {
    const parsed = parseRequestBody(input.request_body);
    if (!parsed) {
      throw new ShadowSnapshotError('snapshot "request_body" must be a JSON object or a JSON string with an object');
    }
    body = parsed;
    inputKind = 'snapshot_export';
  } else if (isRecord(input.request_body_parsed)) {
    body = input.request_body_parsed;
    inputKind = 'snapshot_export';
  } else {
    body = input;
    inputKind = 'raw_request';
  }

  const task = nonEmptyString(body.task);
  const data = typeof body.data === 'string' ? body.data : '';
  const missing: string[] = [];
  if (!task) missing.push('task');
  if (!data.trim()) missing.push('data');
  if (missing.length > 0) {
    if (inputKind === 'snapshot_export') {
      throw new ShadowSnapshotError(
        `snapshot request_body is missing required field(s): ${missing.map((field) => `"${field}"`).join(', ')}`
      );
    }
    throw new ShadowSnapshotError(
      `input is missing required snapshot field(s): ${missing.map((field) => `"${field}"`).join(', ')}. ` +
        'Expected an exported snapshot with "request_body" or a raw swarm request with "task" and "data".'
    );
  }
  if (typeof body.data !== 'string') {
    throw new ShadowSnapshotError('request field "data" must be a string');
  }

  const rawSettings = isRecord(body.settings) ? body.settings : {};
  const rawAgents = Array.isArray(body.agents) ? body.agents : rawSettings.agents;
  const agents = normalizeAgents(rawAgents);

  const settings: Record<string, any> = { agents, scorecardMode: true };
  const systemPrompts = sanitizeSystemPrompts(rawSettings.systemPrompts);
  if (systemPrompts) settings.systemPrompts = systemPrompts;
  if (typeof rawSettings.managerInstruction === 'string' && rawSettings.managerInstruction.trim()) {
    settings.managerInstruction = rawSettings.managerInstruction;
  }
  if (
    typeof rawSettings.scorecardAnalystMaxTokens === 'number' &&
    Number.isFinite(rawSettings.scorecardAnalystMaxTokens) &&
    rawSettings.scorecardAnalystMaxTokens > 0
  ) {
    settings.scorecardAnalystMaxTokens = Math.floor(rawSettings.scorecardAnalystMaxTokens);
  }
  if (typeof rawSettings.disableFallback === 'boolean') {
    settings.disableFallback = rawSettings.disableFallback;
  }
  if (isRecord(rawSettings.critic)) {
    settings.critic = sanitizeAgent(rawSettings.critic, 'request settings.critic', 0);
  }

  const eventIdsRaw = Array.isArray(body.eventIds)
    ? body.eventIds.map((id: unknown) => nonEmptyString(id)).filter(Boolean)
    : [];
  const parsedHeaders = parseGameHeaders(data, undefined);
  const eventIds = eventIdsRaw.length > 0 ? eventIdsRaw : parsedHeaders.map((header) => header.eventId).filter(Boolean);

  const rawRowMath =
    input.row_math ??
    input.rowMath ??
    (isRecord(body) ? (body.row_math ?? body.rowMath) : undefined);
  const rowMath = parseRowMath(rawRowMath);

  const userPrompt = nonEmptyString(body.userPrompt) || nonEmptyString(body.userQuestion) || undefined;
  const snapshot: ShadowSnapshot = {
    snapshotId: findSnapshotId(input, body),
    inputKind,
    task,
    ...(userPrompt ? { userPrompt } : {}),
    data,
    eventIds: Array.from(new Set(eventIds)),
    scorecardMode:
      typeof body.scorecardMode === 'boolean'
        ? body.scorecardMode
        : typeof rawSettings.scorecardMode === 'boolean'
          ? rawSettings.scorecardMode
          : null,
    ...(typeof body.allowParlay === 'boolean'
      ? { allowParlay: body.allowParlay }
      : typeof rawSettings.allowParlay === 'boolean'
        ? { allowParlay: rawSettings.allowParlay }
        : {}),
    ...(typeof body.allowSameGame === 'boolean' ? { allowSameGame: body.allowSameGame } : {}),
    ...(nonEmptyString(body.domain) ? { domain: nonEmptyString(body.domain) } : {}),
    ...(Array.isArray(body.domains)
      ? { domains: body.domains.map((d: unknown) => nonEmptyString(d)).filter(Boolean) }
      : {}),
    agents,
    settings,
    ...(rowMath ? { rowMath } : {}),
  };

  return snapshot;
}
