import type { GoogleGenAI } from '@google/genai';
import type { Provider, ProviderCredential, SwarmEngineSettings } from '../types.ts';
import { resolveProvider } from './utils.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { isRemovedProvider } from '../providers/registry.ts';
import { isModelDead } from '../server/modelsProvider.ts';
import { getModelCapabilities } from '../capabilityRegistry.ts';

/**
 * Stability audit PR #1: off-by-default config for seat independence and manager
 * long-context routing. Both flags stay off in production until validation passes.
 * Same env-value rule as the other feature flags: on only for exactly "1" or "true".
 */
export const SEAT_INDEPENDENCE_ENV = 'SWARM_SEAT_INDEPENDENCE';
export const MANAGER_1M_CONTEXT_ENV = 'SWARM_MANAGER_1M_CONTEXT';
export const MANAGER_1M_CONTEXT_TOKENS = 1_000_000;
export const MANAGER_1M_NVIDIA_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

export interface ManagerLongContextCandidate {
  provider: Provider;
  model: string;
  contextTokens: number;
}

/**
 * Free 1M-context manager candidates in priority order.
 * NVIDIA Nemotron 3.5 Super is primary; Gemini free-tier models are the fallback
 * when NVIDIA is not configured/available.
 */
export const MANAGER_1M_FREE_CANDIDATES: ReadonlyArray<ManagerLongContextCandidate> = [
  { provider: 'nvidia' as Provider, model: MANAGER_1M_NVIDIA_MODEL, contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.5-flash-lite', contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.8-flash', contextTokens: MANAGER_1M_CONTEXT_TOKENS },
  { provider: 'gemini' as Provider, model: 'gemini-3.1-flash-lite', contextTokens: MANAGER_1M_CONTEXT_TOKENS }
];

function readFeatureFlag(
  name: string,
  env?: Record<string, string | undefined>
): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  const value = String(e?.[name] ?? '').trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function isSeatIndependenceEnabled(
  env?: Record<string, string | undefined>
): boolean {
  return readFeatureFlag(SEAT_INDEPENDENCE_ENV, env);
}

export function isManagerLongContextRoutingEnabled(
  env?: Record<string, string | undefined>
): boolean {
  return readFeatureFlag(MANAGER_1M_CONTEXT_ENV, env);
}

export function normalizeProviderModelKey(provider?: string, model?: string): string {
  const p = String(provider || '').trim().toLowerCase();
  let m = String(model || '').trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) {
    m = m.slice(p.length + 1);
  }
  return `${p}::${m}`;
}

export function isFree1MContextModel(provider?: string, model?: string): boolean {
  const p = String(provider || '').trim().toLowerCase();
  if (!p) return false;
  const key = normalizeProviderModelKey(p, model);
  return MANAGER_1M_FREE_CANDIDATES.some(
    (candidate) =>
      normalizeProviderModelKey(String(candidate.provider), candidate.model) === key
  );
}

export function getManagerContextTokenCeiling(
  provider?: string,
  model?: string,
  env?: Record<string, string | undefined>
): number {
  if (
    isManagerLongContextRoutingEnabled(env) &&
    isFree1MContextModel(provider, model)
  ) {
    return MANAGER_1M_CONTEXT_TOKENS;
  }
  return getModelCapabilities(provider, model).managerContextTokens;
}

export interface Resolved1MCandidate extends ProviderCredential {
  modelName: string;
  contextTokens: number;
}

/**
 * Resolves the available free 1M-context manager targets (key present, circuit
 * closed, model not marked dead), preserving priority order.
 */
export function resolveAvailable1MCandidates(
  settings: SwarmEngineSettings | undefined,
  defaultAi?: GoogleGenAI,
  exclude?: { provider?: string; model?: string }
): Resolved1MCandidate[] {
  const excludeKey = exclude
    ? normalizeProviderModelKey(exclude.provider, exclude.model)
    : '';
  const out: Resolved1MCandidate[] = [];
  for (const candidate of MANAGER_1M_FREE_CANDIDATES) {
    const key = normalizeProviderModelKey(String(candidate.provider), candidate.model);
    if (excludeKey && key === excludeKey) continue;
    if (isModelDead(String(candidate.provider), candidate.model)) continue;
    if (!globalProviderLimiter.isAvailable(String(candidate.provider), candidate.model)) continue;
    const { key: apiKey, client } = resolveProvider(
      String(candidate.provider),
      settings,
      defaultAi
    );
    if (!apiKey) continue;
    out.push({
      provider: candidate.provider,
      modelName: candidate.model,
      apiKey,
      aiClient: client,
      contextTokens: candidate.contextTokens
    });
  }
  return out;
}

export type SeatRoleKind = 'manager' | 'critic' | 'analyst';

export function classifySeatRole(role?: string, id?: string): SeatRoleKind {
  const r = String(role || '').trim().toLowerCase();
  const seatId = String(id || '').trim().toLowerCase();
  if (
    seatId === 'manager' ||
    r.includes('manager') ||
    r.includes('compiler') ||
    r.includes('godview')
  ) {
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

/**
 * Role-specific fallback provider preference. Groq is last for every role;
 * manager prefers long-context providers, critic prefers strong audit providers,
 * analysts keep provider diversity first.
 */
export const ROLE_FALLBACK_PROVIDER_PRIORITY: Record<SeatRoleKind, readonly string[]> = {
  manager: ['nvidia', 'gemini', 'cloudflare', 'openrouter', 'cohere', 'groq'],
  critic: ['cloudflare', 'nvidia', 'gemini', 'openrouter', 'cohere', 'groq'],
  analyst: ['gemini', 'nvidia', 'cloudflare', 'openrouter', 'cohere', 'groq']
};

export function orderFallbacksForRole(
  roleKind: SeatRoleKind,
  fallbacks: ProviderCredential[]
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
      a.index - b.index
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

/**
 * Seat independence guard:
 * 1. If two seats share the same primary provider+model, move a duplicate seat
 *    to its first available alternative fallback when one exists.
 * 2. Allocate fallback candidates round-robin so each seat owns distinct
 *    provider+model backups when alternatives exist. A seat keeps its original
 *    shared fallback only when no unique alternative is available for it.
 */
export function applySeatIndependenceGuard<T extends SeatRoutingCandidate>(
  seats: T[]
): T[] {
  // Reserve every original primary up front so a duplicate seat never moves
  // onto a provider+model that another seat already uses as its primary.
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
    // Same logical seat (for example critic also present in the analyst list)
    // is not a cross-seat collision.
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
  // Scarcity-first order: seats with fewer usable non-primary fallbacks pick
  // before seats with many options, so one seat cannot starve another.
  const usableCounts = dedupedFallbacks.map(
    (list) => list.filter((fallback) => !reserved.has(fallbackEndpointKey(fallback))).length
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
    // When alternatives exist, keep only the seat-owned unique fallbacks.
    // With no unique alternative left, keep the original list as a last-resort
    // shared path so the seat is not left without any backup.
    seat.fallbacks = unique.length > 0 ? unique : (dedupedFallbacks[i] || []);
  }

  return seats;
}
