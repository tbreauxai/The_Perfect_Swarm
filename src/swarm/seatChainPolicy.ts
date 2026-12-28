import type { GoogleGenAI } from '@google/genai';
import type {
  AgentConfig,
  Provider,
  ProviderCredential,
  SwarmEngineSettings,
} from './types.ts';
import { sanitizeApiKey, resolveProvider } from './engine/utils.ts';
import {
  globalProviderLimiter,
  isGeminiProjectWideFailure,
  FAILOVER_MAX_TPM_WAIT_MS,
} from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer/tokenBudgetManager.ts';
import { getModelCapabilities } from './providers/profiles/registry.ts';
import {
  DEFAULT_PROVIDER_MODELS,
  isModelDead,
  remapDeprecatedGeminiModel,
} from './server/modelsProvider.ts';
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from './providers/registry.ts';
import { normalizeCloudflareModelId } from './providers/cloudflare.ts';
import type { CallFailure } from './providers/callExecutor.ts';

// ---------------------------------------------------------------------------
// Policy data (moved, values unchanged)
// ---------------------------------------------------------------------------

export const SEAT_CHAIN_FAILURE_BUDGET = 2;
export const SEAT_ATTEMPT_BUDGET_DEFAULT = 2;
export const SEAT_ATTEMPT_BUDGET_SINGLE = 1;
/** Fixed total model attempts allowed per seat per page (across providers and models). */
export const SEAT_PAGE_ATTEMPT_BUDGET = 3;
export const MAX_SEAT_PAGE_ATTEMPTS = SEAT_PAGE_ATTEMPT_BUDGET;
export const SEAT_SIBLING_SKIP_PROVIDERS: readonly string[] = ['gemini'];

export const MANAGER_CHAIN: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: 'gemini' as Provider, model: 'gemini-3.5-flash-lite' },
  { provider: 'openrouter' as Provider, model: 'nvidia/nemotron-3.5-super-vl:free' },
  { provider: 'cloudflare' as Provider, model: '@cf/openai/gpt-oss-120b' },
  { provider: 'cloudflare' as Provider, model: '@cf/qwen/qwen3.8-27b' },
  { provider: 'groq' as Provider, model: 'openai/gpt-oss-120b' },
  { provider: 'groq' as Provider, model: 'openai/gpt-oss-20b' },
  { provider: 'nvidia' as Provider, model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
  { provider: 'groq' as Provider, model: 'qwen/qwen3.8-27b' },
];

/** Critic-specific chain: reasoning Cloudflare first, then NVIDIA/Gemini/OpenRouter/Groq. */
export const CRITIC_CHAIN: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: 'cloudflare' as Provider, model: '@cf/openai/gpt-oss-120b' },
  { provider: 'cloudflare' as Provider, model: '@cf/qwen/qwen3.8-27b' },
  { provider: 'nvidia' as Provider, model: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
  { provider: 'gemini' as Provider, model: 'gemini-3.5-flash-lite' },
  { provider: 'openrouter' as Provider, model: 'nvidia/nemotron-3.5-super-vl:free' },
  { provider: 'groq' as Provider, model: 'openai/gpt-oss-120b' },
  { provider: 'groq' as Provider, model: 'openai/gpt-oss-20b' },
  { provider: 'groq' as Provider, model: 'qwen/qwen3.8-27b' },
];

/** Analyst safety fallbacks: NVIDIA Super first, then reasoning Cloudflare models. */
export const DEFAULT_ANALYST_SAFETY_FALLBACKS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: 'nvidia' as Provider, model: 'nvidia/nemotron-3.5-super-vl-120b-a12b' },
  { provider: 'cloudflare' as Provider, model: '@cf/openai/gpt-oss-120b' },
  { provider: 'cloudflare' as Provider, model: '@cf/qwen/qwen3.8-27b' },
];

export const MORNING_POOL_PROVIDERS: Provider[] = [
  'cloudflare',
  'nvidia',
  'openrouter',
  'cohere',
  'gemini',
  'groq',
];
export const MORNING_GROQ_JUDGE_MODEL = 'openai/gpt-oss-120b';
export const MORNING_NVIDIA_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';

export const MORNING_NO_GROQ_SEAT_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: 'cloudflare' as Provider, model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
  { provider: 'nvidia' as Provider, model: MORNING_NVIDIA_MODEL },
  { provider: 'openrouter' as Provider, model: 'nvidia/nemotron-3.5-lightning:free' },
  { provider: 'cohere' as Provider, model: 'command-a-03-2025' },
  { provider: 'gemini' as Provider, model: 'gemini-3.1-flash-lite' },
  { provider: 'groq' as Provider, model: 'openai/gpt-oss-20b' },
];

export const MORNING_NO_GROQ_JUDGE_REPLACEMENTS: ReadonlyArray<{
  provider: Provider;
  model: string;
}> = [
  { provider: 'cloudflare' as Provider, model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
  { provider: 'nvidia' as Provider, model: MORNING_NVIDIA_MODEL },
  { provider: 'openrouter' as Provider, model: 'nvidia/nemotron-3.5-lightning:free' },
  { provider: 'cohere' as Provider, model: 'command-a-03-2025' },
  { provider: 'gemini' as Provider, model: 'gemini-3.1-flash-lite' },
  { provider: 'groq' as Provider, model: MORNING_GROQ_JUDGE_MODEL },
];

export const SEAT_INDEPENDENCE_ENV = 'SWARM_SEAT_INDEPENDENCE';
export const MANAGER_1M_CONTEXT_ENV = 'SWARM_MANAGER_1M_CONTEXT';
export const MANAGER_1M_CONTEXT_TOKENS = 1_000_000;
export const MANAGER_1M_NVIDIA_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export interface ManagerLongContextCandidate {
  provider: Provider;
  model: string;
  contextTokens: number;
}

export const MANAGER_1M_FREE_CANDIDATES: ReadonlyArray<ManagerLongContextCandidate> = [
  { provider: 'nvidia' as Provider, model: MANAGER_1M_NVIDIA_MODEL, contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.5-flash-lite', contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.8-flash', contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.1-flash-lite', contextTokens: MANAGER_1M_CONTEXT_TOKENS },
];

export const ROLE_FALLBACK_PROVIDER_PRIORITY: Record<SeatRoleKind, readonly string[]> = {
  manager: ['nvidia', 'gemini', 'cloudflare', 'openrouter', 'cohere', 'groq'],
  critic: ['cloudflare', 'nvidia', 'gemini', 'openrouter', 'cohere', 'groq'],
  analyst: ['nvidia', 'cloudflare', 'gemini', 'openrouter', 'cohere', 'groq'],
};

export const PER_GAME_ANALYST_PROVIDER: Provider = 'nvidia';
export const PER_GAME_ANALYST_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const PER_GAME_ANALYST_FALLBACKS: ReadonlyArray<{ provider: Provider; modelName: string }> = [
  { provider: 'gemini' as Provider, modelName: 'gemini-3.5-flash-lite' },
  { provider: 'nvidia' as Provider, modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
];
export const PER_GAME_CRITIC_PROVIDER: Provider = 'gemini';
export const PER_GAME_CRITIC_MODEL = 'gemini-3.5-flash-lite';
export const PER_GAME_CRITIC_FALLBACK_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
export const PER_GAME_CRITIC_FALLBACKS: ReadonlyArray<{ provider: Provider; modelName: string }> = [
  { provider: 'nvidia' as Provider, modelName: PER_GAME_CRITIC_FALLBACK_MODEL },
];

export const ANALYST_JSON_BACKUP_CANDIDATES: ReadonlyArray<{
  provider: Provider;
  modelName: string;
  quantA1Only?: boolean;
}> = [
  { provider: 'gemini', modelName: 'gemini-4-hydrogen', quantA1Only: true },
  { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
  { provider: 'cloudflare', modelName: '@cf/qwen/qwen3.8-27b' },
  { provider: 'groq', modelName: 'qwen/qwen3.8-27b' },
  { provider: 'groq', modelName: 'openai/gpt-oss-20b' },
  { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' },
];

export const VERIFIER_SEAT_CANDIDATES: ReadonlyArray<{ provider: Provider; model: string }> = [
  { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { provider: 'cloudflare', model: '@cf/openai/gpt-oss-120b' },
  { provider: 'groq', model: 'openai/gpt-oss-20b' },
  { provider: 'groq', model: 'llama-3.3-70b-versatile' },
];
export const VERIFIER_DEFERRED_FALLBACK_MODEL = 'gemini-3.1-flash-lite';

const HOSTED_PROVIDERS = new Set<string>([
  'groq',
  'gemini',
  'cohere',
  'openrouter',
  'nvidia',
  'cloudflare',
]);

const ALL_PROVIDERS: Provider[] = ['gemini', 'openrouter', 'groq', 'cohere', 'nvidia', 'cloudflare'];

// ---------------------------------------------------------------------------
// Seat order and resolution
// ---------------------------------------------------------------------------

function isMockOrPlaceholderProvider(provider?: string): boolean {
  const p = String(provider || '').toLowerCase().trim();
  if (!p || p === 'none') return true;
  return p === 'simulated' || p === 'mock' || p === 'custom-mock' || p.includes('mock') || p.includes('simulated');
}

function isHydrogenModel(model?: string): boolean {
  return /gemini-4-hydrogen/i.test(String(model || ''));
}

function isGroqGptOss120bModel(model?: string): boolean {
  return /^(?:groq\/)?openai\/gpt-oss-120b$/i.test(String(model || '').trim());
}

function buildRoleChain(
  chain: ReadonlyArray<{ provider: Provider; model: string }>,
  defaultAi?: GoogleGenAI,
  exclude?: { provider: string; model?: string },
): ProviderCredential[] {
  const out: ProviderCredential[] = [];
  for (const entry of chain) {
    if (
      exclude &&
      entry.provider === exclude.provider &&
      (!exclude.model || exclude.model === entry.model)
    ) {
      continue;
    }
    if (!globalProviderLimiter.isAvailable(entry.provider, entry.model)) continue;
    const { key, client } = resolveProvider(
      entry.provider,
      {} as SwarmEngineSettings,
      defaultAi,
    );
    if (!key) continue;
    out.push({
      provider: entry.provider,
      modelName: entry.model,
      apiKey: key,
      aiClient: client,
    });
  }
  return spreadContendedFallbacks(out);
}

export function buildManagerChain(
  defaultAi?: GoogleGenAI,
  exclude?: { provider: string; model?: string },
): ProviderCredential[] {
  return buildRoleChain(MANAGER_CHAIN, defaultAi, exclude);
}

export function buildCriticChain(
  defaultAi?: GoogleGenAI,
  exclude?: { provider: string; model?: string },
): ProviderCredential[] {
  return buildRoleChain(CRITIC_CHAIN, defaultAi, exclude);
}

function spreadContendedFallbacks(list: ProviderCredential[]): ProviderCredential[] {
  if (list.length <= 1) return list;
  const remaining = [...list];
  const out: ProviderCredential[] = [];
  const isSingleSlotProvider = (cred: ProviderCredential): boolean => {
    const cfg = getModelCapabilities(cred.provider, cred.modelName);
    return cfg.managed && cfg.concurrency <= 1 && (cfg.effectiveTpm ?? cfg.tokensPerMinute) !== undefined;
  };
  let prevProvider: string | null = null;
  let prevCred: ProviderCredential | null = null;
  while (remaining.length > 0) {
    const prevWasSingleSlot = prevCred !== null && isSingleSlotProvider(prevCred);
    let idx = remaining.findIndex(
      (c) =>
        (!prevWasSingleSlot || c.provider !== prevProvider) &&
        !globalProviderLimiter.isContended(c.provider, c.modelName),
    );
    if (idx === -1 && prevWasSingleSlot) {
      idx = remaining.findIndex((c) => c.provider !== prevProvider);
    }
    if (idx === -1) {
      idx = remaining.findIndex(
        (c) => !globalProviderLimiter.isContended(c.provider, c.modelName),
      );
    }
    if (idx === -1) idx = 0;
    const [picked] = remaining.splice(idx, 1);
    if (picked === undefined) break;
    out.push(picked);
    prevProvider = picked.provider;
    prevCred = picked;
  }
  return out;
}

export function buildAnalystPool(
  providers: Provider[],
  settings: SwarmEngineSettings | undefined,
  rawAgents: AgentConfig[],
  defaultAi?: GoogleGenAI,
  options: { seatModelsOnly?: boolean; includeSafetyFallbacks?: boolean } = {},
): ProviderCredential[] {
  const pool: ProviderCredential[] = [];
  const includeSafetyFallbacks = options.includeSafetyFallbacks !== false;
  const hasRealSeat = rawAgents.some(
    (a: AgentConfig) => !!a && a.provider !== 'none' && !isMockOrPlaceholderProvider(a.provider),
  );
  for (const p of providers) {
    const { key, client } = resolveProvider(p, settings, defaultAi);
    if (!key) continue;
    const seat = rawAgents.find(
      (a: AgentConfig) => a.provider === p && a.model && a.model.trim().length > 0,
    );
    let model = '';
    if (seat) {
      model = (seat.model || DEFAULT_PROVIDER_MODELS[p] || '').trim();
    } else if (!options.seatModelsOnly && includeSafetyFallbacks && hasRealSeat) {
      const safetyEntries = DEFAULT_ANALYST_SAFETY_FALLBACKS.filter((s) => s.provider === p);
      if (safetyEntries.length === 0) continue;
      for (const safety of safetyEntries) {
        if (!safety.model) continue;
        if (!globalProviderLimiter.isAvailable(p, safety.model)) continue;
        const { key: safetyKey, client: safetyClient } = resolveProvider(p, settings, defaultAi);
        if (!safetyKey) continue;
        pool.push({ provider: p, apiKey: safetyKey, modelName: safety.model, aiClient: safetyClient });
      }
      continue;
    } else {
      continue;
    }
    if (!model) continue;
    if (!globalProviderLimiter.isAvailable(p, model)) continue;
    if (settings?.disableFallback && p === 'cloudflare') continue;
    pool.push({ provider: p, apiKey: key, modelName: model, aiClient: client });
  }
  return pool;
}

export function mergeFallbacks(...lists: ProviderCredential[][]): ProviderCredential[] {
  const seen = new Set<string>();
  const out: ProviderCredential[] = [];
  for (const list of lists) {
    for (const f of list) {
      if (!globalProviderLimiter.isAvailable(f.provider, f.modelName)) continue;
      const k = `${f.provider}::${f.modelName || ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(f);
    }
  }
  return spreadContendedFallbacks(out);
}

export function getMorningPoolProviders(): Provider[] {
  return MORNING_POOL_PROVIDERS;
}

function readFeatureFlag(name: string, env?: Record<string, string | undefined>): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.[name] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function isSeatIndependenceEnabled(env?: Record<string, string | undefined>): boolean {
  return readFeatureFlag(SEAT_INDEPENDENCE_ENV, env);
}

export function isManagerLongContextRoutingEnabled(env?: Record<string, string | undefined>): boolean {
  return readFeatureFlag(MANAGER_1M_CONTEXT_ENV, env);
}

export function normalizeProviderModelKey(provider?: string, model?: string): string {
  const p = String(provider || '').trim().toLowerCase();
  let m = String(model || '').trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) m = m.slice(p.length + 1);
  return `${p}::${m}`;
}

export function isFree1MContextModel(provider?: string, model?: string): boolean {
  const p = String(provider || '').trim().toLowerCase();
  if (!p) return false;
  const key = normalizeProviderModelKey(p, model);
  return MANAGER_1M_FREE_CANDIDATES.some(
    (candidate) => normalizeProviderModelKey(String(candidate.provider), candidate.model) === key,
  );
}

export function getManagerContextTokenCeiling(
  provider?: string,
  model?: string,
  env?: Record<string, string | undefined>,
): number {
  if (isManagerLongContextRoutingEnabled(env) && isFree1MContextModel(provider, model)) {
    return MANAGER_1M_CONTEXT_TOKENS;
  }
  return getModelCapabilities(provider, model).managerContextTokens;
}

export interface Resolved1MCandidate extends ProviderCredential {
  modelName: string;
  contextTokens: number;
}

export function resolveAvailable1MCandidates(
  settings: SwarmEngineSettings | undefined,
  defaultAi?: GoogleGenAI,
  exclude?: { provider?: string; model?: string },
): Resolved1MCandidate[] {
  const excludeKey = exclude ? normalizeProviderModelKey(exclude.provider, exclude.model) : '';
  const out: Resolved1MCandidate[] = [];
  for (const candidate of MANAGER_1M_FREE_CANDIDATES) {
    const key = normalizeProviderModelKey(String(candidate.provider), candidate.model);
    if (excludeKey && key === excludeKey) continue;
    if (isModelDead(String(candidate.provider), candidate.model)) continue;
    if (!globalProviderLimiter.isAvailable(String(candidate.provider), candidate.model)) continue;
    const { key: apiKey, client } = resolveProvider(String(candidate.provider), settings, defaultAi);
    if (!apiKey) continue;
    out.push({
      provider: candidate.provider,
      modelName: candidate.model,
      apiKey,
      aiClient: client,
      contextTokens: candidate.contextTokens,
    });
  }
  return out;
}

export type SeatRoleKind = 'manager' | 'critic' | 'analyst';

export function classifySeatRole(role?: string, id?: string): SeatRoleKind {
  const r = String(role || '').trim().toLowerCase();
  const seatId = String(id || '').trim().toLowerCase();
  if (seatId === 'manager' || r.includes('manager') || r.includes('compiler') || r.includes('godview')) {
    return 'manager';
  }
  if (
    seatId === 'critic' ||
    r.includes('critic') ||
    r.includes('verifier') ||
    r.includes('verification') ||
    r.includes('risk')
  ) {
    return 'critic';
  }
  return 'analyst';
}

export function orderFallbacksForRole(
  roleKind: SeatRoleKind,
  fallbacks: ProviderCredential[],
): ProviderCredential[] {
  const priority = ROLE_FALLBACK_PROVIDER_PRIORITY[roleKind] || ROLE_FALLBACK_PROVIDER_PRIORITY.analyst;
  const rank = (provider: string): number => {
    const idx = priority.indexOf(String(provider || '').trim().toLowerCase());
    return idx === -1 ? priority.length : idx;
  };
  const longContextManager = roleKind === 'manager' && isManagerLongContextRoutingEnabled();
  const tier = (fallback: ProviderCredential): number => {
    if (longContextManager && !isFree1MContextModel(String(fallback.provider), fallback.modelName)) {
      return 1;
    }
    return 0;
  };
  return fallbacks
    .filter((fallback) => fallback && !isRemovedProvider(String(fallback.provider || '')))
    .map((fallback, index) => ({ fallback, index }))
    .sort((a, b) =>
      tier(a.fallback) - tier(b.fallback) ||
      rank(String(a.fallback.provider)) - rank(String(b.fallback.provider)) ||
      a.index - b.index,
    )
    .map((entry) => entry.fallback);
}

export interface SeatRoutingCandidate {
  seat: string;
  role: string;
  kind?: SeatRoleKind;
  provider: Provider;
  modelName: string;
  apiKey: string;
  aiClient?: GoogleGenAI;
  fallbacks: ProviderCredential[];
}

function fallbackEndpointKey(fallback: ProviderCredential): string {
  return normalizeProviderModelKey(String(fallback.provider), fallback.modelName || '');
}

export function applySeatIndependenceGuard<T extends SeatRoutingCandidate>(seats: T[]): T[] {
  const originalPrimaryKeys = new Set<string>();
  for (const seat of seats) {
    originalPrimaryKeys.add(normalizeProviderModelKey(String(seat.provider), seat.modelName));
  }
  const primaryOwnerByKey = new Map<string, string>();
  for (const seat of seats) {
    const ownKey = normalizeProviderModelKey(String(seat.provider), seat.modelName);
    const existingOwner = primaryOwnerByKey.get(ownKey);
    if (existingOwner === undefined) {
      primaryOwnerByKey.set(ownKey, seat.seat);
      continue;
    }
    if (existingOwner === seat.seat) continue;
    const alternativeIdx = seat.fallbacks.findIndex((fallback) => {
      if (!fallback || !fallback.modelName) return false;
      if (isRemovedProvider(String(fallback.provider || ''))) return false;
      const key = fallbackEndpointKey(fallback);
      return !originalPrimaryKeys.has(key) && !primaryOwnerByKey.has(key);
    });
    if (alternativeIdx < 0) continue;
    const [alternative] = seat.fallbacks.splice(alternativeIdx, 1);
    if (!alternative) continue;
    seat.provider = alternative.provider;
    seat.modelName = alternative.modelName || seat.modelName;
    seat.apiKey = alternative.apiKey;
    seat.aiClient = alternative.aiClient;
    const newKey = normalizeProviderModelKey(String(seat.provider), seat.modelName);
    primaryOwnerByKey.set(newKey, seat.seat);
  }
  const primaryKeys = new Set<string>(primaryOwnerByKey.keys());

  const dedupedFallbacks: ProviderCredential[][] = seats.map((seat) => {
    const ownKey = normalizeProviderModelKey(String(seat.provider), seat.modelName);
    const seen = new Set<string>([ownKey]);
    const list: ProviderCredential[] = [];
    for (const fallback of seat.fallbacks || []) {
      if (!fallback || !fallback.modelName) continue;
      if (isRemovedProvider(String(fallback.provider || ''))) continue;
      const key = fallbackEndpointKey(fallback);
      if (seen.has(key)) continue;
      if (!globalProviderLimiter.isAvailable(String(fallback.provider), fallback.modelName)) continue;
      seen.add(key);
      list.push(fallback);
    }
    return list;
  });

  const reserved = new Set<string>(primaryKeys);
  const queues = dedupedFallbacks.map((list) => [...list]);
  const assigned: ProviderCredential[][] = seats.map(() => []);
  const usableCounts = dedupedFallbacks.map(
    (list) => list.filter((fallback) => !reserved.has(fallbackEndpointKey(fallback))).length,
  );
  const allocationOrder = seats
    .map((_, index) => index)
    .sort((a, b) => (usableCounts[a] ?? 0) - (usableCounts[b] ?? 0) || a - b);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const i of allocationOrder) {
      const queue = queues[i];
      if (!queue || queue.length === 0) continue;
      const idx = queue.findIndex((fallback) => !reserved.has(fallbackEndpointKey(fallback)));
      if (idx === -1) continue;
      const [pick] = queue.splice(idx, 1);
      if (!pick) continue;
      assigned[i]!.push(pick);
      reserved.add(fallbackEndpointKey(pick));
      progressed = true;
    }
  }
  for (let i = 0; i < seats.length; i++) {
    const seat = seats[i];
    if (!seat) continue;
    const unique = assigned[i] || [];
    seat.fallbacks = unique.length > 0 ? unique : (dedupedFallbacks[i] || []);
  }
  return seats;
}

function isManagerSeatConfig(a: AgentConfig): boolean {
  return a.id === 'manager' || a.role === 'Manager Node';
}

function seatLabel(a: AgentConfig, index: number): string {
  return a.id || a.role || `seat-${index + 1}`;
}

function replacementKey(pick: { provider: Provider; model: string }): string {
  return normalizeProviderModelKey(String(pick.provider), pick.model);
}

function withReplacement(a: AgentConfig, pick: { provider: Provider; model: string }): AgentConfig {
  return { ...a, provider: pick.provider, model: pick.model, apiKey: undefined };
}

export function buildMorningSeatPlan(
  agents: AgentConfig[],
  settings: SwarmEngineSettings | undefined,
): AgentConfig[] {
  const settingsForKeys = (settings || {}) as SwarmEngineSettings;
  const keyPresence = new Map<string, boolean>();
  const hasKey = (provider: string): boolean => {
    if (!keyPresence.has(provider)) {
      keyPresence.set(provider, !!resolveProvider(provider, settingsForKeys).key);
    }
    return keyPresence.get(provider) === true;
  };

  const seatCandidates = MORNING_NO_GROQ_SEAT_REPLACEMENTS.filter((r) => hasKey(r.provider));
  const judgeCandidates = MORNING_NO_GROQ_JUDGE_REPLACEMENTS.filter((r) => hasKey(r.provider));

  const plan: Array<AgentConfig | null> = new Array(agents.length).fill(null);
  const usedByKey = new Map<string, string>();

  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const removed = isRemovedProvider(a.provider);
    if (!HOSTED_PROVIDERS.has(a.provider) && !removed) {
      plan[i] = a;
      continue;
    }
    if (removed) continue;
    if (a.provider === 'groq' || a.provider === 'openrouter') continue;

    const label = seatLabel(a, i);
    const ownKey = normalizeProviderModelKey(a.provider, a.model);
    if (!usedByKey.has(ownKey)) {
      usedByKey.set(ownKey, label);
      plan[i] = a;
      continue;
    }
    const candidates = isManagerSeatConfig(a) ? judgeCandidates : seatCandidates;
    const pick = candidates.find((r) => !usedByKey.has(replacementKey(r)));
    if (pick) {
      usedByKey.set(replacementKey(pick), label);
      plan[i] = withReplacement(a, pick);
      continue;
    }
    console.warn(
      `[Morning] Seat ${label} duplicates ${a.provider}/${a.model} (already used by ${usedByKey.get(ownKey)}); no different provider/model is available, assigning as designed.`,
    );
    plan[i] = a;
  }

  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const wasRemoved = isRemovedProvider(a.provider);
    if (!HOSTED_PROVIDERS.has(a.provider) && !wasRemoved) continue;
    if (plan[i] !== null) continue;
    const manager = isManagerSeatConfig(a);
    if (!manager && a.provider !== 'groq' && a.provider !== 'openrouter' && !wasRemoved) continue;

    const label = seatLabel(a, i);
    const candidates = manager ? judgeCandidates : seatCandidates;
    if (candidates.length === 0) {
      if (manager && !wasRemoved) {
        const ownKey = normalizeProviderModelKey(a.provider, a.model);
        const existing = usedByKey.get(ownKey);
        if (existing && existing !== label) {
          console.warn(
            `[Morning] Seat ${label} duplicates ${a.provider}/${a.model} (already used by ${existing}); no different provider/model is available, assigning as designed.`,
          );
        }
        if (!existing) usedByKey.set(ownKey, label);
        plan[i] = a;
      } else if (wasRemoved) {
        console.warn(
          `[Morning] Dropping seat ${label}: provider ${a.provider} was removed and no remaining provider key is set (${NO_REMAINING_PROVIDER_OUTCOME}).`,
        );
        plan[i] = null;
      } else {
        console.warn(`[Morning] Dropping seat ${label}: no non-Groq or fallback key is set.`);
        plan[i] = null;
      }
      continue;
    }

    const unique = candidates.find((r) => !usedByKey.has(replacementKey(r)));
    if (unique) {
      usedByKey.set(replacementKey(unique), label);
      plan[i] = withReplacement(a, unique);
      continue;
    }

    const fallback = candidates[0]!;
    console.warn(
      `[Morning] Fewer distinct provider/model options than seats: ${candidates.length} option(s) available, seat ${label} duplicates ${fallback.provider}/${fallback.model} (already used by ${usedByKey.get(replacementKey(fallback))}).`,
    );
    plan[i] = withReplacement(a, fallback);
  }

  return plan.filter((a): a is AgentConfig => a !== null);
}

export function applyMorningProviderPolicy(
  agents: AgentConfig[],
  settings: SwarmEngineSettings | undefined,
): AgentConfig[] {
  return buildMorningSeatPlan(agents, settings);
}

function normalizeModelForProvider(provider: string, rawModel?: string): string {
  const chosen = (rawModel || DEFAULT_PROVIDER_MODELS[provider] || '').trim();
  if (provider === 'gemini') return remapDeprecatedGeminiModel(chosen);
  if (provider === 'cloudflare') return normalizeCloudflareModelId(chosen);
  return chosen;
}

function normalizeFallbackList(
  rawFallbacks: any[] | undefined,
  settings: SwarmEngineSettings | undefined,
  defaultAi?: GoogleGenAI,
): ProviderCredential[] {
  if (!Array.isArray(rawFallbacks)) return [];
  const out: ProviderCredential[] = [];
  for (const fb of rawFallbacks) {
    if (!fb || !fb.provider) continue;
    if (isRemovedProvider(String(fb.provider))) continue;
    const prov = fb.provider as Provider;
    const { key, client } = resolveProvider(prov, settings || ({} as SwarmEngineSettings), defaultAi);
    const fbKey = fb.apiKey ? sanitizeApiKey(fb.apiKey) : key;
    const fbModel = normalizeModelForProvider(prov, fb.modelName || fb.model);
    const isFbMock = prov === 'simulated' || prov === 'mock' || String(prov).includes('mock') || String(prov).includes('simulated');
    if (!fbKey && !isFbMock) continue;
    out.push({ provider: prov, modelName: fbModel, apiKey: fbKey, aiClient: fb.aiClient || client });
  }
  return out;
}

function appendUniqueFallbacks(
  base: ProviderCredential[],
  additions: ProviderCredential[],
): ProviderCredential[] {
  const out = [...base];
  const seen = new Set(base.map((f) => `${f.provider}::${String(f.modelName || '')}`));
  for (const fb of additions) {
    if (!fb || !fb.modelName) continue;
    const key = `${fb.provider}::${fb.modelName}`;
    if (seen.has(key)) continue;
    if (!globalProviderLimiter.isAvailable(String(fb.provider), fb.modelName)) continue;
    seen.add(key);
    out.push(fb);
  }
  return out;
}

function makeServerSafetyCredential(
  provider: Provider,
  model: string,
  settings: SwarmEngineSettings | undefined,
  defaultAi?: GoogleGenAI,
): ProviderCredential | null {
  if (isModelDead(provider, model)) return null;
  if (!globalProviderLimiter.isAvailable(provider, model)) return null;
  const { key, client } = resolveProvider(provider, settings || ({} as SwarmEngineSettings), defaultAi);
  const apiKey = sanitizeApiKey(key);
  if (!apiKey) return null;
  return { provider, modelName: model, apiKey, aiClient: client };
}

function rosterGroq120bFallbackFor(
  rawAgents: AgentConfig[],
  availableFallbacks: ProviderCredential[],
  settings: SwarmEngineSettings | undefined,
  defaultAi?: GoogleGenAI,
): ProviderCredential | null {
  const config = rawAgents.find(
    (a: AgentConfig) =>
      String(a.provider || '').toLowerCase() === 'groq' &&
      isGroqGptOss120bModel(normalizeModelForProvider('groq', a.model || (a as any).modelName)),
  );
  if (!config) return null;
  const existing = availableFallbacks.find(
    (f) => String(f.provider || '').toLowerCase() === 'groq' && isGroqGptOss120bModel(f.modelName),
  );
  if (existing) return existing;
  if (!globalProviderLimiter.isAvailable('groq', 'openai/gpt-oss-120b') || isModelDead('groq', 'openai/gpt-oss-120b')) {
    return null;
  }
  const { key, client } = resolveProvider('groq', settings || ({} as SwarmEngineSettings), defaultAi);
  const apiKey = config.apiKey ? sanitizeApiKey(config.apiKey) : key;
  if (!apiKey) return null;
  return { provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey, aiClient: client };
}

function preferRosterGroqCriticFallback(
  fallbacks: ProviderCredential[],
  primaryProvider: string,
  rosterFallback: ProviderCredential | null,
): ProviderCredential[] {
  if (!rosterFallback) return fallbacks;
  if (String(primaryProvider || '').toLowerCase() === 'groq') return fallbacks;
  const existingIdx = fallbacks.findIndex(
    (f) => String(f.provider || '').toLowerCase() === 'groq' && isGroqGptOss120bModel(f.modelName),
  );
  if (existingIdx >= 0) {
    const firstGroq = fallbacks.findIndex((f) => String(f.provider || '').toLowerCase() === 'groq');
    if (firstGroq < 0 || existingIdx <= firstGroq) return fallbacks;
    const reordered = [...fallbacks];
    const [preferred] = reordered.splice(existingIdx, 1);
    if (!preferred) return fallbacks;
    reordered.splice(firstGroq, 0, preferred);
    return reordered;
  }
  const firstGroq = fallbacks.findIndex((f) => String(f.provider || '').toLowerCase() === 'groq');
  if (firstGroq >= 0) {
    const withPreferred = [...fallbacks];
    withPreferred.splice(firstGroq, 0, rosterFallback);
    return withPreferred;
  }
  return [...fallbacks, rosterFallback];
}

export interface SeatTargetPrimary {
  provider: Provider;
  modelName: string;
  apiKey: string;
  aiClient?: GoogleGenAI;
}

export interface ResolveSeatTargetsInput {
  seat: string;
  role: string;
  seatKind: SeatRoleKind;
  dedicatedCritic?: boolean;
  primary: SeatTargetPrimary;
  rawConfigFallbacks?: any[] | undefined;
  rawAgents: AgentConfig[];
  settings?: SwarmEngineSettings;
  defaultAi?: GoogleGenAI;
  isMorningRun: boolean;
  seatIndependenceEnabled: boolean;
  managerLongContextEnabled: boolean;
  managerLongContextCandidates?: Resolved1MCandidate[];
  isQuantA1?: boolean;
  peerPrimaryModels?: string[];
  analystSeatOrdinal?: number;
}

export interface ResolveSeatTargetsResult {
  primary: SeatTargetPrimary;
  fallbacks: ProviderCredential[];
  preserveFallbackOrder: boolean;
  peerPrimaryTargets?: Array<{ seat?: string; role?: string; provider: string; model?: string }>;
}

export function resolveSeatTargets(input: ResolveSeatTargetsInput): ResolveSeatTargetsResult {
  const {
    primary,
    rawAgents,
    settings,
    defaultAi,
    isMorningRun,
    seatIndependenceEnabled,
    managerLongContextEnabled,
  } = input;
  const primaryProvider = String(primary.provider || '').toLowerCase();
  const explicitFallbacks = normalizeFallbackList(input.rawConfigFallbacks, settings, defaultAi);
  const fallbackPoolProviders = isMorningRun ? getMorningPoolProviders() : ALL_PROVIDERS;
  const availableFallbacks = buildAnalystPool(
    fallbackPoolProviders,
    settings,
    rawAgents,
    defaultAi,
    { seatModelsOnly: isMorningRun, includeSafetyFallbacks: false },
  );
  const analystAvailableFallbacks = isMorningRun
    ? availableFallbacks
    : buildAnalystPool(
        fallbackPoolProviders,
        settings,
        rawAgents,
        defaultAi,
        { seatModelsOnly: false, includeSafetyFallbacks: true },
      );

  if (input.seatKind === 'manager') {
    const managerLongContextFallbacks = managerLongContextEnabled
      ? (input.managerLongContextCandidates || []).filter(
          (c) => !(c.provider === primary.provider && c.modelName === primary.modelName),
        )
      : [];
    const rawManagerFallbacks = mergeFallbacks(
      explicitFallbacks,
      managerLongContextFallbacks,
      buildManagerChain(defaultAi, { provider: primary.provider, model: primary.modelName }),
      availableFallbacks,
    ).filter(
      (f) =>
        !isHydrogenModel(f.modelName) &&
        !(f.provider === primary.provider && (f.modelName || '') === primary.modelName),
    );
    return {
      primary,
      fallbacks: managerLongContextEnabled || seatIndependenceEnabled
        ? orderFallbacksForRole('manager', rawManagerFallbacks)
        : rawManagerFallbacks,
      preserveFallbackOrder: true,
    };
  }

  if (input.seatKind === 'critic' && input.dedicatedCritic) {
    const rosterFallback = rosterGroq120bFallbackFor(rawAgents, availableFallbacks, settings, defaultAi);
    const merged = mergeFallbacks(
      explicitFallbacks,
      buildCriticChain(defaultAi, { provider: primary.provider, model: primary.modelName }),
      availableFallbacks,
    ).filter((f) => f.provider !== primary.provider && !isHydrogenModel(f.modelName));
    const cFallbacks = preferRosterGroqCriticFallback(merged, String(primary.provider || ''), rosterFallback);
    return {
      primary,
      fallbacks: seatIndependenceEnabled ? orderFallbacksForRole('critic', cFallbacks) : cFallbacks,
      preserveFallbackOrder: true,
    };
  }

  const isQuantA1 = Boolean(input.isQuantA1);
  const isGeminiPrimary = String(primary.provider) === 'gemini';
  const a1GeminiSiblings: ProviderCredential[] =
    isQuantA1 && isGeminiPrimary
      ? (['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const)
          .filter((m) => m !== primary.modelName && globalProviderLimiter.isAvailable('gemini', m) && !isModelDead('gemini', m))
          .map((m) => ({
            provider: 'gemini' as Provider,
            modelName: m,
            apiKey: primary.apiKey,
            aiClient: primary.aiClient,
          }))
      : [];
  const nonSameProviderFallbacks = mergeFallbacks(explicitFallbacks, analystAvailableFallbacks).filter(
    (f) => f.provider !== primary.provider,
  );
  const peerPrimaryModels = isQuantA1 ? (input.peerPrimaryModels || []) : [];
  const peerPrimarySet = new Set(peerPrimaryModels.map((m) => m.toLowerCase()));
  const rawFallbacks = a1GeminiSiblings.length > 0
    ? mergeFallbacks(explicitFallbacks.filter((f) => f.provider === 'gemini'), nonSameProviderFallbacks)
    : nonSameProviderFallbacks;
  const aFallbacks = peerPrimarySet.size > 0
    ? rawFallbacks.filter((f) => !f.modelName || !peerPrimarySet.has(f.modelName.toLowerCase()))
    : rawFallbacks;
  const roleKind = input.seatKind;
  const rosterFallback = rosterGroq120bFallbackFor(rawAgents, availableFallbacks, settings, defaultAi);
  const criticFallbacks = roleKind === 'critic'
    ? preferRosterGroqCriticFallback(aFallbacks, String(primary.provider || ''), rosterFallback)
    : aFallbacks;
  const nsvIdx = criticFallbacks.findIndex(
    (f) => f.provider === 'nvidia' && /nemotron-3\.5-super|super-vl/i.test(String(f.modelName || '')),
  );
  const hasNonNvidiaAfterNsv =
    nsvIdx >= 0 && criticFallbacks.slice(nsvIdx + 1).some((f) => f.provider !== 'nvidia');
  const postNvidiaChain = nsvIdx >= 0 && !hasNonNvidiaAfterNsv
    ? buildManagerChain(defaultAi, { provider: primary.provider, model: primary.modelName }).filter((f) => f.provider !== 'nvidia')
    : [];
  const postNvidiaSafety = [
    ...postNvidiaChain.filter((f) => f.provider !== 'gemini'),
    ...postNvidiaChain.filter((f) => f.provider === 'gemini'),
  ];
  const withPostNvidiaSafety = postNvidiaSafety.length > 0
    ? appendUniqueFallbacks(criticFallbacks, postNvidiaSafety)
    : criticFallbacks;
  const roleOrderedFallbacks = seatIndependenceEnabled
    ? orderFallbacksForRole(roleKind, withPostNvidiaSafety)
    : withPostNvidiaSafety;
  const orderedFallbacks = a1GeminiSiblings.length > 0
    ? appendUniqueFallbacks(roleOrderedFallbacks, a1GeminiSiblings)
    : roleOrderedFallbacks;

  let diversifiedFallbacks = orderedFallbacks;
  const isMockAnalystSeat = /mock|simulated/i.test(String(primary.provider || ''));
  if (!isMorningRun && roleKind === 'analyst' && explicitFallbacks.length === 0 && !isMockAnalystSeat) {
    const seatKey = String(input.seat || input.role || '').toLowerCase();
    const analystSeatIndex = input.analystSeatOrdinal ?? 0;
    const isMarketSeat = seatKey === 'a2' || /market/i.test(seatKey) || /market/i.test(input.role || '');
    const isQuantSeat = isQuantA1 || seatKey === 'a1' || /quant/i.test(seatKey) || /quant/i.test(input.role || '');
    // Keep fast JSON providers and NVIDIA lightning ahead of NVIDIA super, whose long
    // market-proposer replies truncate at max_tokens. Super stays as the last NVIDIA safety
    // fallback. Market keeps Groq first ahead of lightning; Quant starts with lightning.
    const preferred: ProviderCredential[] = [];
    const nvidiaLightningCandidate = makeServerSafetyCredential('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', settings, defaultAi);
    const nvidiaSuperCandidate =
      makeServerSafetyCredential('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', settings, defaultAi) ||
      orderedFallbacks.find((f) => String(f.provider).toLowerCase() === 'nvidia') ||
      null;
    const groqJsonFallback = makeServerSafetyCredential('groq', 'openai/gpt-oss-120b', settings, defaultAi);
    const openrouterJsonFallback = makeServerSafetyCredential('openrouter', 'openrouter/free', settings, defaultAi);
    const pushPreferred = (candidate: ProviderCredential | null | undefined) => {
      if (
        candidate &&
        !preferred.some((f) => `${f.provider}::${f.modelName}` === `${candidate.provider}::${candidate.modelName}`)
      ) {
        preferred.push(candidate);
      }
    };
    if (isMarketSeat) {
      pushPreferred(groqJsonFallback);
      pushPreferred(nvidiaLightningCandidate);
      pushPreferred(openrouterJsonFallback);
      pushPreferred(nvidiaSuperCandidate);
    } else {
      pushPreferred(nvidiaLightningCandidate);
      pushPreferred(groqJsonFallback);
      pushPreferred(openrouterJsonFallback);
      pushPreferred(nvidiaSuperCandidate);
    }
    const preferredNonPrimary = preferred.filter(
      (f) => String(f.provider).toLowerCase() !== primaryProvider,
    );
    const remainingOrdered = orderedFallbacks.filter((f) => {
      if (String(f.provider).toLowerCase() === 'cloudflare') return false;
      if (
        isQuantSeat &&
        String(f.provider).toLowerCase() === 'nvidia' &&
        /super-vl|nemotron-3\.5-super/i.test(String(f.modelName || ''))
      ) {
        return false;
      }
      return true;
    });
    diversifiedFallbacks = appendUniqueFallbacks([], [...preferredNonPrimary, ...remainingOrdered]);
  }

  return {
    primary,
    fallbacks: diversifiedFallbacks,
    preserveFallbackOrder:
      explicitFallbacks.length > 0 || a1GeminiSiblings.length > 0 || seatIndependenceEnabled,
  };
}

// ---------------------------------------------------------------------------
// Runtime chain, target selection, verifier and JSON recovery
// ---------------------------------------------------------------------------

function rejectRemovedProvider(provider?: string): boolean {
  return !provider || isRemovedProvider(String(provider));
}

export function modelFamilyForDiversity(model?: string): string {
  return String(model || '').trim().toLowerCase().replace(/^(?:@cf\/)?[a-z0-9_-]+\//, '');
}

export function analystTargetsCollide(
  a: { provider: string; model: string },
  b: { provider: string; model: string },
): boolean {
  const aModel = modelFamilyForDiversity(a.model);
  const bModel = modelFamilyForDiversity(b.model);
  if (!aModel || !bModel) return false;
  if (aModel === bModel) return true;
  return String(a.provider || '').toLowerCase() === String(b.provider || '').toLowerCase() &&
    String(a.model || '').toLowerCase() === String(b.model || '').toLowerCase();
}

export interface ResolveAgentRuntimeChainInput {
  primary: ProviderCredential;
  fallbackProviders?: ProviderCredential[];
  preserveFallbackOrder: boolean;
  fallbackScore: (provider: string) => number;
  peerPrimarySet?: Set<string>;
  peerTargetsAtStart?: Array<{ seat?: string; role?: string; provider: string; model?: string }>;
  isAnalystSeat?: boolean;
  resolveModelName: (target: { provider: string; modelName?: string }, primaryProvider: string, defaultModelName: string) => string;
  forcedTarget?: ProviderCredential | null;
  forcedTargetChain?: ProviderCredential[] | null;
}

export interface ResolveAgentRuntimeChainResult {
  targets: ProviderCredential[];
  removedProviders: string[];
  forcedTargetChain: ProviderCredential[];
}

export function resolveAgentRuntimeChain(input: ResolveAgentRuntimeChainInput): ResolveAgentRuntimeChainResult {
  const { primary } = input;
  const removed = new Set<string>();
  const reject = (target?: ProviderCredential | null): boolean => {
    if (!target || !target.provider) return false;
    if (rejectRemovedProvider(target.provider)) {
      removed.add(String(target.provider).toLowerCase());
      return true;
    }
    return false;
  };

  const rawCandidateFallbacks = input.fallbackProviders || [];
  const candidateFallbacks = rawCandidateFallbacks.filter((fb) => !reject(fb));
  const sortedFallbacks = candidateFallbacks.length > 1 && !input.preserveFallbackOrder
    ? [...candidateFallbacks].sort((a, b) =>
        input.fallbackScore(String(b.provider)) - input.fallbackScore(String(a.provider)),
      )
    : candidateFallbacks;

  const peerSet = input.peerPrimarySet || new Set<string>();
  const filteredFallbacks = peerSet.size > 0
    ? sortedFallbacks.filter((fb) => {
        const model = input.resolveModelName(fb, String(primary.provider), String(primary.modelName || '')).toLowerCase();
        return !model || !peerSet.has(model);
      })
    : sortedFallbacks;

  const peerTargetsAtStart = input.peerTargetsAtStart || [];
  const diverseFallbacks = input.isAnalystSeat && peerTargetsAtStart.length > 0
    ? (() => {
        const nonColliding: ProviderCredential[] = [];
        const colliding: ProviderCredential[] = [];
        for (const fb of filteredFallbacks) {
          const fbModel = input.resolveModelName(fb, String(primary.provider), String(primary.modelName || ''));
          const isCollision = peerTargetsAtStart.some((peer) =>
            analystTargetsCollide({ provider: String(fb.provider), model: fbModel }, {
              provider: String(peer.provider || ''),
              model: String(peer.model || ''),
            }),
          );
          (isCollision ? colliding : nonColliding).push(fb);
        }
        return [...nonColliding, ...colliding];
      })()
    : filteredFallbacks;

  const forcedChainRaw = Array.isArray(input.forcedTargetChain)
    ? input.forcedTargetChain.filter((target): target is ProviderCredential => Boolean(target && target.provider) && !reject(target))
    : [];
  const forcedTarget = input.forcedTarget && !reject(input.forcedTarget) ? input.forcedTarget : undefined;
  const targets = forcedChainRaw.length > 0
    ? forcedChainRaw
    : forcedTarget
      ? [forcedTarget]
      : [primary, ...diverseFallbacks].filter((target) => !reject(target));

  return {
    targets,
    removedProviders: [...removed],
    forcedTargetChain: forcedChainRaw,
  };
}

export function resolveAgentTargets(
  agent: any,
  options: { includeFallbacks?: boolean; modelResolver?: (cand: ProviderCredential, provider: string) => string } = {},
): ProviderCredential[] {
  const out: ProviderCredential[] = [];
  const seen = new Set<string>();
  const push = (cred: ProviderCredential | undefined | null) => {
    if (!cred || !cred.provider) return;
    const provider = String(cred.provider).toLowerCase().trim();
    if (isRemovedProvider(provider)) return;
    const modelName = String(cred.modelName || '').trim();
    const key = `${provider}::${modelName}`;
    if (seen.has(key)) return;
    if (isModelDead(provider, modelName)) return;
    if (globalProviderLimiter.getSkipReason(provider, modelName)) return;
    seen.add(key);
    out.push({ ...cred, provider, ...(modelName ? { modelName } : {}) });
  };
  const primary = typeof agent?.getPrimaryCredential === 'function'
    ? agent.getPrimaryCredential()
    : { provider: agent?.provider, modelName: agent?.modelName, apiKey: 'mock' };
  push(primary as ProviderCredential);
  if (options.includeFallbacks !== false) {
    const fallbacks = typeof agent?.getFallbacks === 'function'
      ? agent.getFallbacks()
      : (Array.isArray(agent?.fallbacks) ? agent.fallbacks : []);
    for (const fb of fallbacks || []) push(fb as ProviderCredential);
  }
  return out;
}

export interface NextSeatTarget {
  index: number;
  target: ProviderCredential;
  model: string;
}

export interface FindNextSeatTargetInput {
  chain: ProviderCredential[];
  startIndex: number;
  scope?: object | null;
  seat?: string;
  skipProviders?: ReadonlyArray<string> | ReadonlySet<string>;
  checkSeatParking?: boolean;
  checkLimiterSkip?: boolean;
  modelResolver?: (cand: ProviderCredential) => string;
  predicate?: (cand: ProviderCredential, index: number, model: string) => boolean;
}

export function findNextSeatTarget(input: FindNextSeatTargetInput): NextSeatTarget | null {
  const chain = input.chain || [];
  const skipSet = input.skipProviders instanceof Set
    ? input.skipProviders
    : new Set(Array.from(input.skipProviders || [], (p) => String(p).toLowerCase()));
  for (let i = Math.max(0, input.startIndex); i < chain.length; i++) {
    const cand = chain[i];
    if (!cand || !cand.provider) continue;
    const provider = String(cand.provider).toLowerCase().trim();
    if (!provider || isRemovedProvider(provider)) continue;
    if (skipSet.has(provider)) continue;
    const model = String(
      input.modelResolver
        ? input.modelResolver(cand)
        : (cand.modelName || DEFAULT_PROVIDER_MODELS[provider] || ''),
    ).trim();
    if (isModelDead(provider, model)) continue;
    if (input.checkLimiterSkip !== false && !globalProviderLimiter.isAvailable(provider, model)) continue;
    if (input.checkSeatParking !== false && isSeatTargetParked(input.scope, input.seat, provider, model)) continue;
    if (input.predicate && !input.predicate(cand, i, model)) continue;
    return { index: i, target: cand, model };
  }
  return null;
}

export interface SelectSeatFailoverTargetInput {
  chain: ProviderCredential[];
  currentIndex: number;
  provider?: string;
  failure: CallFailure;
  hasNonSiblingFallback?: boolean;
  projectWideSiblingFailure?: boolean;
  scope?: object | null;
  seat?: string;
  modelResolver?: (cand: ProviderCredential) => string;
  isUsable?: (cand: ProviderCredential, index: number, model: string) => boolean;
}

export interface SeatFailoverSelection {
  nextIndex: number;
  targetIndex: number | null;
  target: ProviderCredential | null;
  model: string | null;
  skipSiblingProviders: string[];
  skippedCount: number;
}

export function selectSeatFailoverTarget(input: SelectSeatFailoverTargetInput): SeatFailoverSelection {
  const chain = input.chain || [];
  const currentProvider = input.provider || chain[input.currentIndex]?.provider || '';
  const hasNonSiblingFallback = input.hasNonSiblingFallback === undefined
    ? findNextSeatTarget({
        chain,
        startIndex: input.currentIndex + 1,
        scope: input.scope,
        seat: input.seat,
        skipProviders: SEAT_SIBLING_SKIP_PROVIDERS,
        modelResolver: input.modelResolver,
        predicate: input.isUsable,
      }) !== null
    : Boolean(input.hasNonSiblingFallback);
  const skipSiblings = shouldSkipSiblingTargets({
    provider: currentProvider,
    failure: input.failure,
    hasNonSiblingFallback,
    projectWideSiblingFailure: Boolean(input.projectWideSiblingFailure),
  });
  const skipSiblingProviders = skipSiblings ? [...SEAT_SIBLING_SKIP_PROVIDERS] : [];
  const found = findNextSeatTarget({
    chain,
    startIndex: input.currentIndex + 1,
    scope: input.scope,
    seat: input.seat,
    skipProviders: skipSiblingProviders,
    modelResolver: input.modelResolver,
    predicate: input.isUsable,
  });
  if (found) {
    let skippedCount = 0;
    if (skipSiblings) {
      const skipSet = new Set(skipSiblingProviders);
      for (let j = input.currentIndex + 1; j < found.index; j++) {
        const skippedCand = chain[j];
        if (skippedCand && skipSet.has(String(skippedCand.provider).toLowerCase())) skippedCount += 1;
      }
    }
    return {
      nextIndex: skipSiblings && found.index > input.currentIndex + 1
        ? found.index - 1
        : input.currentIndex,
      targetIndex: found.index,
      target: found.target,
      model: found.model,
      skipSiblingProviders,
      skippedCount,
    };
  }
  if (skipSiblings) {
    const skipSet = new Set(skipSiblingProviders);
    let lastSkipped = input.currentIndex;
    let skippedCount = 0;
    for (let j = input.currentIndex + 1; j < chain.length; j++) {
      const cand = chain[j];
      if (!cand || !skipSet.has(String(cand.provider).toLowerCase())) break;
      lastSkipped = j;
      skippedCount += 1;
    }
    return {
      nextIndex: lastSkipped,
      targetIndex: null,
      target: null,
      model: null,
      skipSiblingProviders,
      skippedCount,
    };
  }
  return {
    nextIndex: input.currentIndex,
    targetIndex: null,
    target: null,
    model: null,
    skipSiblingProviders,
    skippedCount: 0,
  };
}

export interface ResolveAnalystJsonRecoveryTargetsInput {
  analyst: any;
  settings?: SwarmEngineSettings;
  peerPrimaryModels?: string[];
  isQuantA1?: boolean;
  scope?: object | null;
  seat?: string;
}

export interface AnalystJsonRecoveryTarget {
  provider: Provider;
  modelName: string;
  key: string;
  client?: any;
}

export function resolveAnalystJsonRecoveryTargets(
  input: ResolveAnalystJsonRecoveryTargetsInput,
): AnalystJsonRecoveryTarget[] {
  const { analyst, settings } = input;
  const peerPrimarySet = new Set(
    (input.isQuantA1 ? (input.peerPrimaryModels || []) : [])
      .map((m) => String(m || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const analystProvider = String(analyst?.provider || '').toLowerCase();
  const analystModel = String(analyst?.modelName || '').toLowerCase();
  const candidates = ANALYST_JSON_BACKUP_CANDIDATES.filter((c) => !c.quantA1Only || input.isQuantA1);
  for (const cand of candidates) {
    if (String(cand.provider).toLowerCase() === analystProvider && cand.modelName.toLowerCase() === analystModel) continue;
    if (peerPrimarySet.has(cand.modelName.toLowerCase())) continue;
    if (isModelDead(cand.provider, cand.modelName)) continue;
    if (!globalProviderLimiter.isAvailable(cand.provider, cand.modelName)) continue;
    if (isSeatTargetParked(input.scope, input.seat, cand.provider, cand.modelName)) continue;
    const resolved = resolveProvider(cand.provider, settings || {});
    if (resolved.key || resolved.client) {
      return [{ provider: cand.provider, modelName: cand.modelName, key: resolved.key, client: resolved.client }];
    }
  }
  if (typeof analyst?.getFallbacks === 'function') {
    for (const fb of analyst.getFallbacks() || []) {
      const fbProv = String(fb.provider || '').toLowerCase();
      const fbModel = String(fb.modelName || '');
      if (fbProv === analystProvider && fbModel.toLowerCase() === analystModel) continue;
      if (fbModel && peerPrimarySet.has(fbModel.toLowerCase())) continue;
      if (fbModel && isModelDead(fbProv, fbModel)) continue;
      if (!globalProviderLimiter.isAvailable(fbProv, fbModel || undefined)) continue;
      if (isSeatTargetParked(input.scope, input.seat, fbProv, fbModel)) continue;
      if (fb.apiKey || fb.aiClient) {
        return [{ provider: fb.provider, modelName: fbModel, key: fb.apiKey || '', client: fb.aiClient }];
      }
    }
  }
  return [];
}

export interface ResolveVerifierSeatTargetsInput {
  baseCriticAgent: any;
  managerSawGemini503: boolean;
  pass1Provider: string;
  pass1ModelLower: string;
  settings?: SwarmEngineSettings;
  estimatedTokens: number;
}

export interface ResolveVerifierSeatTargetsResult {
  primary: ProviderCredential;
  fallbacks: ProviderCredential[];
}

export function resolveVerifierSeatTargets(
  input: ResolveVerifierSeatTargetsInput,
): ResolveVerifierSeatTargetsResult | null {
  const { baseCriticAgent, managerSawGemini503, settings } = input;
  const baseProvider = String(baseCriticAgent?.provider || '').toLowerCase();
  const baseModel = String(baseCriticAgent?.modelName || '').trim();
  const baseModelLower = baseModel.toLowerCase();
  const pass1Provider = input.pass1Provider || '';
  const pass1ModelLower = input.pass1ModelLower || '';
  const estTokens = input.estimatedTokens;
  const orderedCandidates = VERIFIER_SEAT_CANDIDATES.filter(
    (cand) => !(managerSawGemini503 && cand.provider === 'gemini' && cand.model === 'gemini-3.5-flash-lite'),
  );
  const readyZeroWait: Array<{ cred: ProviderCredential; waitMs: number }> = [];
  const readyFastWait: Array<{ cred: ProviderCredential; waitMs: number }> = [];
  const baseApiKey = String(baseCriticAgent?.apiKey || '').trim();

  for (const cand of orderedCandidates) {
    const candProv = String(cand.provider).toLowerCase();
    const candModelLower = cand.model.toLowerCase();
    if (candProv === pass1Provider && candModelLower === pass1ModelLower) continue;
    if (baseProvider === 'groq' && candProv === 'groq' && candModelLower === baseModelLower) continue;
    if (isModelDead(candProv, cand.model)) continue;
    if (!globalProviderLimiter.isAvailable(candProv, cand.model)) continue;
    const resolved = resolveProvider(cand.provider, (settings || {}) as SwarmEngineSettings);
    const key = resolved.key || (candProv === baseProvider ? baseApiKey : '');
    if (!key) continue;
    const cLimiterWait = globalProviderLimiter.budgetWaitMs(candProv, estTokens, cand.model);
    const cManagerWait = globalTokenBudgetManager.canAllocate(cand.provider, estTokens, cand.model)
      ? 0
      : globalTokenBudgetManager.estimateWaitMs(cand.provider, estTokens, cand.model);
    const cWait = Math.max(cLimiterWait, cManagerWait);
    if (!Number.isFinite(cWait) || cWait > FAILOVER_MAX_TPM_WAIT_MS) continue;
    const cred: ProviderCredential = {
      provider: cand.provider,
      modelName: cand.model,
      apiKey: key,
      ...(resolved.client ? { aiClient: resolved.client } : {}),
    };
    if (cWait === 0) readyZeroWait.push({ cred, waitMs: cWait });
    else readyFastWait.push({ cred, waitMs: cWait });
  }

  const readyPool = [...readyZeroWait, ...readyFastWait].map((r) => r.cred);
  const [primary, ...rest] = readyPool;
  if (primary === undefined) return null;

  const seen = new Set<string>([`${primary.provider}::${primary.modelName}`]);
  const fallbacks: ProviderCredential[] = [];
  const deferred31Fallbacks: ProviderCredential[] = [];
  const baseFallbacks = typeof baseCriticAgent?.getFallbacks === 'function' ? baseCriticAgent.getFallbacks() : [];
  for (const fb of [...rest, ...baseFallbacks]) {
    const fbProv = String(fb.provider).toLowerCase();
    const fbModelLower = String(fb.modelName || '').toLowerCase();
    const k = `${fb.provider}::${fb.modelName || ''}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (fbProv === 'gemini' && fbModelLower === VERIFIER_DEFERRED_FALLBACK_MODEL) {
      if (!managerSawGemini503) deferred31Fallbacks.push(fb);
      continue;
    }
    fallbacks.push(fb);
  }
  fallbacks.push(...deferred31Fallbacks);
  return { primary, fallbacks };
}

// ---------------------------------------------------------------------------
// Failure budget, parking, sibling skip, and call transition
// ---------------------------------------------------------------------------

export function resolveSeatAttemptBudget(input: {
  noRetry?: boolean;
  isQuantRole?: boolean;
  seatKind?: SeatRoleKind;
  role?: string;
  provider?: string;
  model?: string;
}): number {
  if (input.noRetry) return SEAT_ATTEMPT_BUDGET_SINGLE;
  const isQuant = input.isQuantRole === undefined
    ? /quant/i.test(String(input.role || '')) || /quant/i.test(String(input.seatKind || ''))
    : input.isQuantRole;
  return isQuant && String(input.provider || '').toLowerCase() === 'nvidia'
    ? SEAT_ATTEMPT_BUDGET_SINGLE
    : SEAT_ATTEMPT_BUDGET_DEFAULT;
}

export interface ProviderFailureBudget {
  readonly maxFailures: number;
  recordFailure(key: string): { failures: number; exhausted: boolean };
  getFailures(key: string): number;
  park(key: string): void;
  isParked(key: string): boolean;
  reset(): void;
}

export function createProviderFailureBudget(options: { maxFailures?: number } = {}): ProviderFailureBudget {
  const maxFailures = Math.max(1, Math.trunc(options.maxFailures ?? SEAT_CHAIN_FAILURE_BUDGET));
  const failures = new Map<string, number>();
  const parked = new Set<string>();
  return {
    maxFailures,
    recordFailure(key: string) {
      const next = (failures.get(key) || 0) + 1;
      failures.set(key, next);
      const exhausted = next >= maxFailures;
      if (exhausted) parked.add(key);
      return { failures: next, exhausted };
    },
    getFailures(key: string) {
      return failures.get(key) || 0;
    },
    park(key: string) {
      parked.add(key);
    },
    isParked(key: string) {
      return parked.has(key);
    },
    reset() {
      failures.clear();
      parked.clear();
    },
  };
}

export interface SeatChainRunState {
  readonly seat: string;
  readonly failureBudget: ProviderFailureBudget;
  readonly parked: Map<string, string>;
}

const seatChainStatesByScope = new WeakMap<object, Map<string, SeatChainRunState>>();
const schemaRejectedByScope = new WeakMap<object, Map<string, string>>();

function normSeat(value?: string): string {
  return String(value || '').trim().toLowerCase() || 'seat';
}

function targetModelKey(provider?: string, model?: string): string {
  return `${String(provider || '').trim().toLowerCase()}::${String(model || '').trim().toLowerCase()}`;
}

export function getSeatChainState(
  scope: object | undefined | null,
  seat?: string,
): SeatChainRunState | null {
  if (!scope || typeof scope !== 'object') return null;
  let bySeat = seatChainStatesByScope.get(scope);
  if (!bySeat) {
    bySeat = new Map();
    seatChainStatesByScope.set(scope, bySeat);
  }
  const key = normSeat(seat);
  let state = bySeat.get(key);
  if (!state) {
    state = {
      seat: key,
      failureBudget: createProviderFailureBudget({ maxFailures: SEAT_CHAIN_FAILURE_BUDGET }),
      parked: new Map(),
    };
    bySeat.set(key, state);
  }
  return state;
}

export function clearSeatChainState(scope: object | undefined | null): void {
  if (!scope || typeof scope !== 'object') return;
  seatChainStatesByScope.delete(scope);
  schemaRejectedByScope.delete(scope);
}

export function recordSeatTargetFailure(
  state: SeatChainRunState | null | undefined,
  provider?: string,
  model?: string,
): { failures: number; exhausted: boolean; key: string } {
  const key = targetModelKey(provider, model);
  if (!state) return { failures: 0, exhausted: false, key };
  const result = state.failureBudget.recordFailure(key);
  if (result.exhausted && !state.parked.has(key)) state.parked.set(key, 'seat_failure_budget');
  return { ...result, key };
}

export function parkSeatTarget(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined,
  reason: string,
): void {
  const state = getSeatChainState(scope, seat);
  if (!state) return;
  const key = targetModelKey(provider, model);
  state.parked.set(key, reason);
  state.failureBudget.park(key);
}

export function getSeatTargetParkReason(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined,
): string | null {
  const state = getSeatChainState(scope, seat);
  if (!state) return null;
  const key = targetModelKey(provider, model);
  return state.parked.get(key) ?? (state.failureBudget.isParked(key) ? 'seat_failure_budget' : null);
}

export function isSeatTargetParked(
  scope: object | undefined | null,
  seat: string | undefined,
  provider: string | undefined,
  model: string | undefined,
): boolean {
  return getSeatTargetParkReason(scope, seat, provider, model) !== null;
}

export function clearSeatTargetParks(scope: object | undefined | null): void {
  if (!scope || typeof scope !== 'object') return;
  schemaRejectedByScope.delete(scope);
  const bySeat = seatChainStatesByScope.get(scope);
  if (!bySeat) return;
  for (const state of bySeat.values()) {
    state.parked.clear();
    state.failureBudget.reset();
  }
}

/** Records a request-schema rejection as fatal for that provider for the rest of the run. */
export function markProviderSchemaRejected(
  scope: object | undefined | null,
  provider: string | undefined,
  reason: string,
): boolean {
  if (!scope || typeof scope !== 'object') return false;
  const key = String(provider || '').trim().toLowerCase();
  if (!key) return false;
  let byProvider = schemaRejectedByScope.get(scope);
  if (!byProvider) {
    byProvider = new Map();
    schemaRejectedByScope.set(scope, byProvider);
  }
  const normalizedReason = String(reason || 'schema_rejected').slice(0, 240);
  if (byProvider.has(key)) return false;
  byProvider.set(key, normalizedReason);
  return true;
}

export function getProviderSchemaRejectionReason(
  scope: object | undefined | null,
  provider: string | undefined,
): string | null {
  if (!scope || typeof scope !== 'object') return null;
  const key = String(provider || '').trim().toLowerCase();
  if (!key) return null;
  return schemaRejectedByScope.get(scope)?.get(key) ?? null;
}

export function isProviderSchemaRejected(
  scope: object | undefined | null,
  provider: string | undefined,
): boolean {
  return getProviderSchemaRejectionReason(scope, provider) !== null;
}

export interface SeatFailureParkingInput {
  seatKind: SeatRoleKind;
  failure: Pick<CallFailure, 'maxTokens' | 'emptyCompletion' | 'reasoningExhausted'> &
    Partial<Pick<CallFailure, 'timeout' | 'limiterSkip'>>;
  capOrTpm?: boolean;
  failures: number;
  maxFailures?: number;
}

export interface SeatFailureParkingDecision {
  parkNow: boolean;
  reason: string | null;
}

export function evaluateSeatFailureParking(input: SeatFailureParkingInput): SeatFailureParkingDecision {
  const maxFailures = Math.max(1, Math.trunc(input.maxFailures ?? SEAT_CHAIN_FAILURE_BUDGET));
  if (input.failure.maxTokens) return { parkNow: true, reason: 'max_tokens' };
  if (input.failure.reasoningExhausted) return { parkNow: true, reason: 'reasoning_exhausted' };
  if (input.failure.emptyCompletion) return { parkNow: true, reason: 'empty_completion' };
  if (input.seatKind === 'manager' && input.capOrTpm) return { parkNow: true, reason: 'cap_or_tpm' };
  // slot_wait_timeout (limiter skip) and call/seat timeouts use the same two-failure park rule.
  if (input.failure.timeout || input.failure.limiterSkip) {
    return input.failures >= maxFailures
      ? { parkNow: true, reason: 'seat_failure_budget' }
      : { parkNow: false, reason: null };
  }
  if (input.failures >= maxFailures) return { parkNow: true, reason: 'seat_failure_budget' };
  return { parkNow: false, reason: null };
}

export function shouldSkipSiblingTargets(input: {
  provider?: string;
  failure: Pick<CallFailure, 'timeout'>;
  hasNonSiblingFallback?: boolean;
  projectWideSiblingFailure?: boolean;
}): boolean {
  const provider = String(input.provider || '').trim().toLowerCase();
  if (!SEAT_SIBLING_SKIP_PROVIDERS.includes(provider)) return false;
  return Boolean(
    input.projectWideSiblingFailure ||
    (input.failure.timeout && input.hasNonSiblingFallback),
  );
}

export function isProjectWideSiblingFailure(provider: string | undefined, error: unknown): boolean {
  const p = String(provider || '').trim().toLowerCase();
  if (!SEAT_SIBLING_SKIP_PROVIDERS.includes(p)) return false;
  return isGeminiProjectWideFailure(error);
}

export type CallTransitionAction = 'retry' | 'failover' | 'stop';
export type CallTransitionReason =
  | 'validation_retry'
  | 'failover'
  | 'skip_gemini_siblings'
  | 'park_model'
  | 'fatal'
  | 'disable_fallback'
  | 'no_backup'
  | 'fit'
  | 'limiter_skip'
  | 'abort'
  | 'stop';

export interface DecideCallTransitionInput {
  failure: CallFailure;
  attempt: number;
  maxAttempts?: number;
  hasNextProvider: boolean;
  backupReady?: boolean;
  disableFallback?: boolean;
  transientRateLimitOrSkip?: boolean;
  validationRetryKind?: 'schema' | 'truncated_json' | null;
  noRetry?: boolean;
  provider?: string;
  hasNonGeminiFallback?: boolean;
  projectWideGeminiFailure?: boolean;
  finishReason?: string;
  remainingWindowMs?: number;
  ttftMs?: number;
  neededMs?: number;
  answerMs?: number;
  providerRequestsPerDay?: number;
}

export interface CallTransitionDecision {
  action: CallTransitionAction;
  reason: CallTransitionReason;
  retryDelayMs: number;
  skipGeminiSiblings: boolean;
  parkModel: boolean;
  cooldownEligible: boolean;
  failoverEvent: boolean;
}

export function decideCallTransition(input: DecideCallTransitionInput): CallTransitionDecision {
  const { failure } = input;
  const maxAttempts = Math.max(1, input.maxAttempts ?? SEAT_ATTEMPT_BUDGET_DEFAULT);
  const provider = String(input.provider || '').trim().toLowerCase();
  const hasNextProvider = Boolean(input.hasNextProvider);
  const backupReady = input.backupReady === undefined ? hasNextProvider : Boolean(input.backupReady);
  const transientRateLimitOrSkip = Boolean(
    input.transientRateLimitOrSkip ??
    (failure.capacity || failure.rateLimit429 || failure.limiterSkip),
  );
  const parkModel = Boolean(failure.maxTokens || failure.emptyCompletion || failure.reasoningExhausted);
  const hasNonGeminiFallback = input.hasNonGeminiFallback === undefined
    ? hasNextProvider
    : Boolean(input.hasNonGeminiFallback);
  const skipGeminiSiblings = shouldSkipSiblingTargets({
    provider,
    failure,
    hasNonSiblingFallback: hasNonGeminiFallback,
    projectWideSiblingFailure: Boolean(input.projectWideGeminiFailure),
  });
  const cooldownEligible = Boolean(
    !failure.abort &&
    !failure.timeout &&
    !failure.badOutput &&
    !failure.maxTokens &&
    !failure.emptyCompletion &&
    !failure.reasoningExhausted &&
    !failure.fit &&
    !failure.promptSize &&
    failure.kind !== 'limiter_skip',
  );

  const base = {
    retryDelayMs: 0,
    skipGeminiSiblings,
    parkModel,
    cooldownEligible,
    failoverEvent: false,
  };

  if (failure.abort) return { ...base, action: 'stop', reason: 'abort' };
  const lowRpdProvider = typeof input.providerRequestsPerDay === 'number' &&
    input.providerRequestsPerDay > 0 && input.providerRequestsPerDay <= 50;
  const lowRpdWithFallback = lowRpdProvider && hasNextProvider && backupReady;
  if (input.validationRetryKind && !input.noRetry && input.attempt < maxAttempts) {
    const validationKind = input.validationRetryKind;
    const finishReason = String(input.finishReason || '').trim().toLowerCase();
    const windowValues = [input.remainingWindowMs, input.ttftMs, input.neededMs, input.answerMs].map(Number);
    const hasWindowGate = windowValues.every((v) => Number.isFinite(v));
    const requiredWindowMs = hasWindowGate
      ? Math.ceil(Math.max(0, windowValues[1]!) + 1.25 * Math.max(0, windowValues[2]!) + Math.max(0, windowValues[3]!))
      : Number.POSITIVE_INFINITY;
    const windowAllows = hasWindowGate && windowValues[0]! >= requiredWindowMs;
    const schemaSlipAllowed = validationKind === 'schema' && finishReason === 'stop' && windowAllows;
    // Zero same-model retry on a <=50 RPD provider when a fallback exists. A
    // schema slip is only retried once (attempt 1) and only under the window gate.
    const truncatedAllowed = validationKind === 'truncated_json' && !lowRpdWithFallback;
    if (!lowRpdWithFallback && ((validationKind === 'schema' && schemaSlipAllowed) || truncatedAllowed)) {
      return { ...base, action: 'retry', reason: 'validation_retry' };
    }
  }
  if (parkModel) {
    if (hasNextProvider && !(input.disableFallback && !transientRateLimitOrSkip)) {
      return { ...base, action: 'failover', reason: 'park_model', failoverEvent: true };
    }
    return { ...base, action: 'stop', reason: 'park_model' };
  }
  if (failure.fit) {
    return { ...base, action: hasNextProvider ? 'failover' : 'stop', reason: 'fit' };
  }
  if (failure.limiterSkip) {
    return { ...base, action: hasNextProvider ? 'failover' : 'stop', reason: 'limiter_skip', failoverEvent: hasNextProvider };
  }
  if (input.disableFallback && !transientRateLimitOrSkip) {
    return { ...base, action: 'stop', reason: 'disable_fallback' };
  }
  if (hasNextProvider && backupReady) {
    return {
      ...base,
      action: 'failover',
      reason: skipGeminiSiblings ? 'skip_gemini_siblings' : 'failover',
      failoverEvent: true,
    };
  }
  return {
    ...base,
    action: 'stop',
    reason: failure.fatal ? 'fatal' : 'no_backup',
  };
}
