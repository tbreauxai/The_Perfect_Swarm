/**
 * Profile lookup and resolved profile helpers.
 *
 * There is no shared default profile. A missing provider throws
 * `UnknownProviderProfileError`. A model that matches no model entry uses the
 * provider's explicit `unknownModel` entry.
 *
 * Resolution precedence:
 *   provider base -> model entry -> role patch -> role+model patch
 */

import { geminiProfile } from './gemini.ts';
import { groqProfile } from './groq.ts';
import { nvidiaProfile } from './nvidia.ts';
import { openrouterProfile } from './openrouter.ts';
import { cohereProfile } from './cohere.ts';
import { cloudflareProfile } from './cloudflare.ts';
import { simulatedProfile } from './simulated.ts';
export type {
  ModelCapabilities,
  ModelOutputProfile,
  ProviderCapabilities,
  ProviderProfile,
  ProviderProfileId,
  ProviderProfilePatch,
  ProviderRequestPolicy,
  ProviderRetryPolicy,
  ProviderSeatOutputPolicy,
  ProviderStreamingPolicy,
  ResolvedProviderProfile,
  ProfileRoleKey,
  SeatTimeoutBudget,
  ThinkingLevel,
} from './types.ts';

import type {
  ModelCapabilities,
  ModelOutputProfile,
  ProfileRoleKey,
  ProviderCapabilities,
  ProviderDailyResetDef,
  ProviderFallbackPolicy,
  ProviderProfile,
  ProviderProfileId,
  ProviderProfilePatch,
  ProviderRequestPolicy,
  ProviderRetryPolicy,
  ProviderSeatOutputPolicy,
  ProviderStreamingPolicy,
  ResolvedProviderProfile,
  SeatTimeoutBudget,
  ThinkingLevel,
} from './types.ts';

export class UnknownProviderProfileError extends Error {
  readonly provider: string;
  constructor(provider: unknown) {
    super(`No provider profile for '${String(provider ?? '')}'.`);
    this.name = 'UnknownProviderProfileError';
    this.provider = String(provider ?? '');
  }
}

const PROFILES: Readonly<Record<ProviderProfileId, ProviderProfile>> = {
  gemini: geminiProfile,
  groq: groqProfile,
  nvidia: nvidiaProfile,
  openrouter: openrouterProfile,
  cohere: cohereProfile,
  cloudflare: cloudflareProfile,
  simulated: simulatedProfile,
};

/** Real hosted providers in limiter order. */
export const HOSTED_PROVIDER_IDS: readonly ProviderProfileId[] = [
  'groq',
  'gemini',
  'cohere',
  'openrouter',
  'nvidia',
  'cloudflare',
];

/** All profiles, including the test-only simulated provider. */
export const ALL_PROVIDER_PROFILE_IDS: readonly ProviderProfileId[] = [
  'gemini',
  'groq',
  'nvidia',
  'openrouter',
  'cohere',
  'cloudflare',
  'simulated',
];

export function normalizeProfileProvider(provider?: string): string {
  return String(provider ?? '').trim().toLowerCase();
}

export function normalizeProfileModel(provider?: string, model?: string): string {
  const p = normalizeProfileProvider(provider);
  let m = String(model ?? '').trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) m = m.slice(p.length + 1);
  if (p === 'cloudflare' && m.startsWith('@cf/')) m = m.slice(4);
  return m;
}

const testProfiles = new Map<string, ProviderProfile>();

/** Test-only: register an explicit profile for a mock provider name. */
export function registerTestProviderProfile(provider: string, profile: ProviderProfile): void {
  const key = normalizeProfileProvider(provider);
  if (!key) throw new UnknownProviderProfileError(provider);
  testProfiles.set(key, profile);
}

/** Test-only: clear explicit test profiles. */
export function clearTestProviderProfiles(): void {
  testProfiles.clear();
}

export function getProviderProfile(provider: string): ProviderProfile {
  const key = normalizeProfileProvider(provider);
  const profile = testProfiles.get(key)
    ?? (PROFILES as Record<string, ProviderProfile | undefined>)[key];
  if (!profile) throw new UnknownProviderProfileError(provider);
  return profile;
}

export function resolveProfileRoleKey(seat?: string, role?: string): ProfileRoleKey {
  const seatText = String(seat ?? '');
  const roleText = String(role ?? '');
  const isQuant =
    /\ba1\b/i.test(seatText) ||
    /\bquant\b/i.test(seatText) ||
    /\b(?:quant|a1)\b/i.test(roleText);
  if (isQuant) return 'quantProposer';
  const isMarket =
    /\ba2\b/i.test(seatText) ||
    /\bmarket\b/i.test(seatText) ||
    /\bmarket\b/i.test(roleText);
  if (isMarket) return 'marketProposer';
  const text = `${seatText} ${roleText}`;
  if (/\bcritic\b|\brisk\b|verifier|verification/i.test(text)) return 'critic';
  if (/\bmanager\b|compiler|godview|\bjudge\b/i.test(text)) return 'manager';
  if (/\banalyst\b|\bproposer\b|\bquant\b|\bmarket\b/i.test(text)) return 'proposer';
  return 'default';
}

function roleMatches(patchRole: ProfileRoleKey | readonly ProfileRoleKey[], roleKey: ProfileRoleKey): boolean {
  return Array.isArray(patchRole) ? patchRole.includes(roleKey) : patchRole === roleKey;
}

export interface SeatProfileContext {
  role?: string;
  seat?: string;
}

export function resolveSeatProfile(
  provider: string,
  model?: string,
  context: SeatProfileContext = {},
): ResolvedProviderProfile {
  const profile = getProviderProfile(provider);
  const providerKey = normalizeProfileProvider(provider);
  const normalizedModel = normalizeProfileModel(providerKey, model);
  const modelOverride = normalizedModel ? profile.modelOverrides[normalizedModel] : undefined;
  const outputRule = normalizedModel
    ? profile.modelOutputProfiles.find((rule) => rule.match.test(normalizedModel))
    : undefined;
  const useUnknown = !modelOverride && !outputRule;
  const entryCapabilities: Partial<ProviderCapabilities> = modelOverride
    ?? (useUnknown ? profile.unknownModel.capabilities : {});
  const outputProfile: ModelOutputProfile = outputRule
    ? { ...outputRule.outputProfile }
    : { ...profile.unknownModel.outputProfile };

  let capabilities: ProviderCapabilities = { ...profile.capabilities, ...entryCapabilities };
  let requestPolicy: ProviderRequestPolicy = { ...profile.requestPolicy };
  let streaming: ProviderStreamingPolicy = { ...profile.streaming };
  let retry: ProviderRetryPolicy = { ...profile.retry };
  let fallback: ProviderFallbackPolicy = { ...profile.fallback };
  let seatOutput: ProviderSeatOutputPolicy = { ...profile.seatOutput };
  let defaultThinkingLevel: ThinkingLevel | undefined;

  const applyPatch = (patch: ProviderProfilePatch | undefined): void => {
    if (!patch) return;
    if (patch.capabilities) capabilities = { ...capabilities, ...patch.capabilities };
    if (patch.requestPolicy) requestPolicy = { ...requestPolicy, ...patch.requestPolicy };
    if (patch.retry) retry = { ...retry, ...patch.retry };
    if (patch.fallback) fallback = { ...fallback, ...patch.fallback };
    if (patch.seatOutput) seatOutput = { ...seatOutput, ...patch.seatOutput };
    if (patch.defaultThinkingLevel) defaultThinkingLevel = patch.defaultThinkingLevel;
  };

  const roleKey = resolveProfileRoleKey(context.seat, context.role);
  applyPatch(profile.rolePatches[roleKey]);
  for (const roleModelPatch of profile.roleModelPatches) {
    if (!roleMatches(roleModelPatch.role, roleKey)) continue;
    if (!roleModelPatch.match.test(normalizedModel)) continue;
    applyPatch(roleModelPatch.patch);
  }

  const modelCapabilities: ModelCapabilities = {
    ...capabilities,
    provider: providerKey,
    model: normalizedModel,
    contextTokens: capabilities.contextSize,
    supportsTools: capabilities.tools,
    supportsJsonSchema: capabilities.jsonSchema,
  };

  return {
    profile,
    provider: providerKey,
    model: normalizedModel,
    capabilities: modelCapabilities,
    outputProfile,
    requestPolicy,
    streaming,
    retry,
    fallback,
    seatOutput,
    roleKey,
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
  };
}

/** Profile for the provider/model pair (provider base when model is omitted). */
export function getModelCapabilities(provider?: string, model?: string): ModelCapabilities {
  return resolveSeatProfile(String(provider ?? ''), model).capabilities;
}

export function getModelOutputProfile(provider?: string, model?: string): ModelOutputProfile {
  return resolveSeatProfile(String(provider ?? ''), model).outputProfile;
}

export function getProviderRequestPolicy(provider?: string): ProviderRequestPolicy {
  return getProviderProfile(String(provider ?? '')).requestPolicy;
}

/** Profile-derived seat output cap for a provider call. */
export function getSeatOutputTokenCap(
  provider?: string,
  model?: string,
  seat?: string,
  role?: string,
): number {
  return resolveSeatProfile(String(provider ?? ''), model, { seat, role }).seatOutput.seatCapTokens;
}

/**
 * Caller output token floor for proposer seats with hidden thinking.
 */
export function getProposerOutputTokenFloor(
  provider?: string,
  model?: string,
  seat?: string,
  role?: string,
): number {
  const providerKey = normalizeProfileProvider(provider);
  if (!providerKey) return 0;
  const resolved = resolveSeatProfile(providerKey, model, { seat, role });
  const floor = resolved.seatOutput.proposerOutputFloor;
  if (!floor) return 0;
  if (resolved.roleKey !== 'quantProposer' && resolved.roleKey !== 'marketProposer') return 0;
  return floor.match.test(resolved.model) ? floor.tokens : 0;
}

/** Real provider maximum output tokens for the model (no seat-invented cap). */
export function getProviderMaxOutputTokens(provider?: string, model?: string): number {
  return getModelOutputProfile(provider, model).realMaxOutputTokens;
}

/** Bounds an explicit caller cap only by the real model maximum. */
export function boundExplicitOutputCap(
  provider: string | undefined,
  model: string | undefined,
  requested: number,
): number {
  const profile = getModelOutputProfile(provider, model);
  const finite = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : profile.realMaxOutputTokens;
  return Math.max(1, Math.min(finite, profile.realMaxOutputTokens));
}

/**
 * Adds the model's hidden-reasoning reserve only when a caller cap still binds
 * below the provider's real maximum. At the provider max, clamping to the real
 * maximum leaves the budget unchanged. Non-reasoning models keep the cap.
 */
export function applyReasoningOutputReserve(
  provider: string | undefined,
  model: string | undefined,
  requestedMaxTokens: number,
  options: { reasoningDisabled?: boolean } = {},
): number {
  const finite = Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0 ? Math.floor(requestedMaxTokens) : 0;
  if (finite <= 0) return requestedMaxTokens;
  const profile = getModelOutputProfile(provider, model);
  if (options.reasoningDisabled || profile.reasoningReserveTokens <= 0) {
    return Math.min(finite, profile.realMaxOutputTokens);
  }
  const withReserve = finite + profile.reasoningReserveTokens;
  return Math.max(1, Math.min(withReserve, profile.realMaxOutputTokens));
}

/** Time-derived wire-cap floor for shared-counter streaming seats. */
export function getTimeDerivedWireCapFloor(provider?: string, model?: string, role?: string, seat?: string): number {
  const providerKey = normalizeProfileProvider(provider);
  if (!providerKey) return 0;
  const resolved = resolveSeatProfile(providerKey, model, { role, seat });
  const match = resolved.seatOutput.timeDerivedWireCaps.find((entry) => entry.match.test(resolved.model));
  return match ? match.tokens : 0;
}

/** Seed thinking rate for one provider/model pair. */
export function getProfileThinkingRateSeed(provider: string, model?: string, fallback: number = 64): number {
  const providerKey = normalizeProfileProvider(provider);
  if (!providerKey) return fallback;
  const resolved = resolveSeatProfile(providerKey, model);
  const seed = resolved.seatOutput.thinkingRateSeeds.find((entry) => !entry.match || entry.match.test(resolved.model));
  return seed ? seed.tokensPerSecond : resolved.seatOutput.defaultThinkingRate;
}

export interface ProviderDailyResetBoundary {
  name: string;
  timeZone: string;
  description: string;
}

export function getProviderDailyResetBoundary(provider?: string): ProviderDailyResetBoundary {
  const p = normalizeProfileProvider(provider);
  const profile = getProviderProfile(p);
  const def: ProviderDailyResetDef = profile.dailyReset;
  return {
    name: `${p}_${def.name}`,
    timeZone: def.timeZone,
    description: def.description,
  };
}

export function getProviderDailyResetName(provider?: string): string {
  return getProviderDailyResetBoundary(provider).name;
}

function zonedParts(
  ms: number,
  timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const value = (type: string): number => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string): number {
  if (timeZone === 'UTC') return Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const targetWallAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let guess = targetWallAsUtc;
  for (let i = 0; i < 4; i += 1) {
    const p = zonedParts(guess, timeZone);
    const actualWallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetWallAsUtc - actualWallAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** Start (local midnight) of the provider's current quota day. */
export function providerDayStart(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  if (timeZone === 'UTC') {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
  }
  const p = zonedParts(nowMs, timeZone);
  return zonedMidnightUtc(p.year, p.month, p.day, timeZone);
}

/** Next provider-specific daily reset instant in epoch ms. */
export function nextProviderDailyReset(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  if (timeZone === 'UTC') {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  }
  const p = zonedParts(nowMs, timeZone);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
}

/** Start of the provider's current quota month in epoch ms. */
export function providerMonthStart(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  const p = zonedParts(nowMs, timeZone);
  return zonedMidnightUtc(p.year, p.month, 1, timeZone);
}

/** Next provider-specific monthly reset instant in epoch ms. */
export function nextProviderMonthlyReset(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  const p = zonedParts(nowMs, timeZone);
  const year = p.month === 12 ? p.year + 1 : p.year;
  const month = p.month === 12 ? 1 : p.month + 1;
  return zonedMidnightUtc(year, month, 1, timeZone);
}

/** Provider defaults as managed limiter configs. */
export function buildProviderLimits(): Record<
  string,
  {
    concurrency: number;
    minSpacingMs: number;
    tokensPerMinute?: number;
    requestsPerMinute?: number;
    requestsPerDay?: number;
    requestsPerMonth?: number;
    maxInputTokens?: number;
  }
> {
  const out: Record<
    string,
    {
      concurrency: number;
      minSpacingMs: number;
      tokensPerMinute?: number;
      requestsPerMinute?: number;
      requestsPerDay?: number;
      requestsPerMonth?: number;
      maxInputTokens?: number;
    }
  > = {};
  for (const provider of HOSTED_PROVIDER_IDS) {
    const caps = getModelCapabilities(provider);
    const tokensPerMinute = caps.effectiveTpm ?? caps.tokensPerMinute;
    out[provider] = {
      concurrency: caps.concurrency,
      minSpacingMs: caps.minSpacingMs,
      ...(tokensPerMinute !== undefined ? { tokensPerMinute } : {}),
      ...(caps.requestsPerMinute !== undefined ? { requestsPerMinute: caps.requestsPerMinute } : {}),
      ...(caps.requestsPerDay !== undefined ? { requestsPerDay: caps.requestsPerDay } : {}),
      ...(caps.requestsPerMonth !== undefined ? { requestsPerMonth: caps.requestsPerMonth } : {}),
      maxInputTokens: caps.maxInputTokens,
    };
  }
  return out;
}

/** Legacy Groq published model TPM map, derived from the Groq profile. */
export function getGroqModelTpmLimits(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [model, caps] of Object.entries(getProviderProfile('groq').modelOverrides)) {
    if (typeof caps.tokensPerMinute === 'number') out[model] = caps.tokensPerMinute;
  }
  return out;
}

/** Enforced TPM for a provider/model (the tested floor when the profile sets one). */
export function getModelTokensPerMinute(provider?: string, model?: string): number | undefined {
  const caps = getModelCapabilities(provider, model);
  return caps.effectiveTpm ?? caps.tokensPerMinute;
}

/** Page-aware seat call timeout from profile capability fields. */
export function getSeatTimeoutBudget(
  provider?: string,
  model?: string,
  pageCount?: number,
): SeatTimeoutBudget {
  const caps = getModelCapabilities(provider, model);
  const rawPages = Number(pageCount);
  const pages = Number.isFinite(rawPages) && rawPages >= 1 ? Math.ceil(rawPages) : 1;
  const baseMs = caps.seatTimeoutBaseMs;
  const perPageMs = caps.seatTimeoutPerPageMs;
  return {
    baseMs,
    perPageMs,
    pageCount: pages,
    timeoutMs: Math.max(baseMs, perPageMs * pages),
  };
}

// ---------------------------------------------------------------------------
// Seat role classifiers used for provider-specific proposer seats
// ---------------------------------------------------------------------------

/** True when the seat is quant a1 and the provider called on this attempt is NVIDIA. */
export function isNvidiaQuantSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = normalizeProfileProvider(provider);
  if (providerKey !== 'nvidia') return false;
  const seatText = String(seat ?? '');
  const roleText = String(role ?? '');
  return /\ba1\b/i.test(seatText) || /\bquant\b/i.test(seatText) || /\b(?:quant|a1)\b/i.test(roleText);
}

/** True when the seat is the a2 Market Proposer and the provider called on this attempt is NVIDIA. */
export function isNvidiaMarketProposerSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = normalizeProfileProvider(provider);
  if (providerKey !== 'nvidia') return false;
  const seatText = String(seat ?? '');
  const roleText = String(role ?? '');
  return /\ba2\b/i.test(seatText) || /\bmarket\b/i.test(seatText) || /\bmarket\b/i.test(roleText);
}

/** True when an NVIDIA proposer seat (a1 Quant, a2 Market) keeps thinking on with a long call deadline. */
export function isNvidiaLongThinkingProposerSeat(provider: string, seat?: string, role?: string): boolean {
  return isNvidiaQuantSeat(provider, seat, role) || isNvidiaMarketProposerSeat(provider, seat, role);
}

/** True when the seat is a Gemini quant or market proposer seat (a1 / a2). */
export function isGeminiProposerSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = normalizeProfileProvider(provider);
  if (providerKey !== 'gemini') return false;
  const seatText = String(seat ?? '');
  const roleText = String(role ?? '');
  return /\b(?:a1|a2)\b/i.test(seatText) || /\b(?:quant|market)\b/i.test(seatText) || /\b(?:quant|market)\b/i.test(roleText);
}

// ---------------------------------------------------------------------------
// Provider call deadlines derived from profiles
// ---------------------------------------------------------------------------

const providerCallDeadlineOverrides = new Map<string, number>();

/** Test-only override so a timeout test can force a short call deadline. */
export function setProviderCallDeadlineForTest(provider: string, deadlineMs: number): void {
  providerCallDeadlineOverrides.set(normalizeProfileProvider(provider), deadlineMs);
}

/** Clear all test-only provider call deadline overrides. */
export function resetProviderCallDeadlinesForTest(): void {
  providerCallDeadlineOverrides.clear();
}

export function getProviderCallDeadlineMs(provider: string): number {
  const key = normalizeProfileProvider(provider);
  const override = providerCallDeadlineOverrides.get(key);
  if (override !== undefined) return override;
  return getProviderProfile(key).requestPolicy.toolLoopCallDeadlineMs;
}

const geminiPolicy = getProviderProfile('gemini').requestPolicy;
const nvidiaPolicy = getProviderProfile('nvidia').requestPolicy;

export const GEMINI_PROPOSER_CALL_DEADLINE_MS = geminiPolicy.proposerCallDeadlineMs!;
export const NVIDIA_REASONING_SEAT_TIMEOUT_MS = nvidiaPolicy.quantTimeoutMs!;
export const QUANT_NVIDIA_CALL_DEADLINE_MS = nvidiaPolicy.quantTimeoutMs! + nvidiaPolicy.cleanupReserveMs!;
export const QUANT_NVIDIA_SEAT_DEADLINE_MS = QUANT_NVIDIA_CALL_DEADLINE_MS + nvidiaPolicy.seatOverheadMs!;
export const MARKET_NVIDIA_CALL_DEADLINE_MS = nvidiaPolicy.marketTimeoutMs! + nvidiaPolicy.cleanupReserveMs!;
export const MARKET_NVIDIA_SEAT_DEADLINE_MS = MARKET_NVIDIA_CALL_DEADLINE_MS + nvidiaPolicy.seatOverheadMs!;

// Test-facing aliases derived from profile seat output caps.
export const GEMINI_SEAT_MAX_OUTPUT_TOKENS = getProviderProfile('gemini').seatOutput.seatCapTokens;
export const NVIDIA_SEAT_MAX_OUTPUT_TOKENS = getProviderProfile('nvidia').seatOutput.seatCapTokens;
export const DEFAULT_SEAT_MAX_OUTPUT_TOKENS = getProviderProfile('simulated').seatOutput.seatCapTokens;
export const GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS =
  getProviderProfile('gemini').seatOutput.proposerOutputFloor!.tokens;
export const NVIDIA_SUPER_VL_PROPOSER_MIN_MAX_TOKENS =
  getProviderProfile('nvidia').seatOutput.proposerOutputFloor!.tokens;
