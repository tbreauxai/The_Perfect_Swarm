/**
 * Per-provider limiter + circuit breaker (process memory only).
 * Every provider call made through Agent.run goes through globalProviderLimiter.run().
 * Providers not listed in PROVIDER_LIMITS (simulated, test mocks) pass straight through.
 */

export interface ProviderLimitConfig {
  concurrency: number;
  minSpacingMs: number;
  tokensPerMinute?: number;
  /** Pre-call request cap per minute (provider and model counters). */
  requestsPerMinute?: number;
  /** Pre-call request cap per provider day (provider-specific reset boundary). */
  requestsPerDay?: number;
  /** Pre-call request cap per provider month (monthly quotas only). */
  requestsPerMonth?: number;
  /** Max input tokens a single seat call should send. The seat trims data to fit. */
  maxInputTokens?: number;
  /** Max milliseconds to wait for sliding token budget before skipping. Default: 65,000ms (strict backpressure). */
  maxBudgetWaitMs?: number;
}

import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from "./registry.ts";
import {
  buildProviderLimits,
  getGroqModelTpmLimits,
  getModelTokensPerMinute,
  getModelCapabilities,
  getProviderDailyResetName,
  getProviderProfile,
  nextProviderDailyReset,
  nextProviderMonthlyReset,
  providerDayStart,
  providerMonthStart,
} from "./profiles/registry.ts";
import { DEFAULT_PROVIDER_CALL_TIMEOUT_MS } from "../seatRuntime.ts";

// Provider limiter configs come from the model capability profiles.
export const PROVIDER_LIMITS: Record<string, ProviderLimitConfig> = buildProviderLimits();

export const BREAKER_FAILURE_THRESHOLD = 3;
export const BREAKER_OPEN_MS = 5 * 60 * 1000;
export const MODEL_COOLDOWN_MS = 60_000;
/** Short rate-limit cooldown (never until tomorrow). */
export const RATE_LIMIT_COOLDOWN_MS = MODEL_COOLDOWN_MS;
export const DEAD_MODEL_MS = 24 * 60 * 60 * 1000;
export const DAILY_CAP_REASON = "daily_cap_reached";
export const RATE_LIMIT_REASON = "rate_limited";
export const AUTH_FAILURE_REASON = "auth_failure";
export const BILLING_FAILURE_REASON = "billing_failure";
export const DEFAULT_STRICT_BUDGET_WAIT_MS = 65_000;
export const INTERACTIVE_MAX_BUDGET_WAIT_MS = 10_000;
export const MAX_BUDGET_WAIT_MS = 10_000;
/** Hard cap for failover TPM bucket waits when another healthy provider has <= 5s wait. */
export const FAILOVER_MAX_TPM_WAIT_MS = 5_000;
export const GROQ_MODEL_TPM_LIMITS: Record<string, number> = getGroqModelTpmLimits();
export const UNSATISFIABLE_BUDGET_WAIT_MS = DEFAULT_STRICT_BUDGET_WAIT_MS + 1;
export const PROMPT_EXCEEDS_LIMIT_REASON = "prompt_exceeds_provider_limit";
export const PROVIDER_CALL_TIMEOUT_MS = DEFAULT_PROVIDER_CALL_TIMEOUT_MS;
export const RETRY_503_BACKOFF_MS = 1_000;
export const GEMINI_503_RETRY_MIN_MS = 1_200;
export const GEMINI_503_RETRY_MAX_MS = 2_000;
const TOKEN_WINDOW_MS = 60_000;

export class LimiterSkipError extends Error {
  public readonly provider: string;
  public readonly model: string;
  public readonly reason: string;

  constructor(
    provider: string,
    model: string,
    reason: string,
  ) {
    super(
      `[LIMITER_SKIP] ${provider}/${model || "default"} unavailable: ${reason}`,
    );
    this.name = "LimiterSkipError";
    this.provider = provider;
    this.model = model;
    this.reason = reason;
  }
}

import { TokenEstimator } from "../compression/tokenEstimator.ts";

/**
 * Estimates token count for numeric character counts, text strings, or structured payload objects.
 * Numeric character counts fall back to chars/4 for backwards compatibility.
 * Text strings and structured objects use syntax-aware parsing with a 1.12x JSON safety buffer.
 */
export function estimateTokens(input: number | string | object | unknown): number {
  if (typeof input === "number") {
    return TokenEstimator.estimateFromChars(input);
  }
  return TokenEstimator.estimatePayloadTokens(input);
}

export function nextUtcMidnight(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
}

export type ProviderFailureKind =
  | "daily_cap"
  | "model_dead"
  | "rate_limit"
  | "server_error"
  | "rate_or_server"
  | "other";

export function isExplicitDailyRpdError(message: string): boolean {
  return /free-models-per-day|per[\s_-]*day|daily\s+(?:limit|quota|cap|free\s+allocation)|requests?\s+per\s+day|\brpd\b|["']?(?:internalCode|code)["']?\s*[:=]\s*["']?(?:3036|4006)\b/i.test(
    message || "",
  );
}

/**
 * S3.1: Returns true when a Gemini error is project-wide / auth / bad-request
 * (HTTP 400, 401, 403, or project-wide 429 such as `limit: 0` / daily quota exhausted)
 * so sibling Gemini models should be skipped immediately in 1 hop.
 * Returns false for model-specific 503 / 500 / 404 / per-model RPM 429.
 */
export function isGeminiProjectWideFailure(err: unknown): boolean {
  if (!err) return false;
  let status: number | null = null;
  if (typeof err === "object") {
    const obj = err as Record<string, any>;
    const raw = obj.status ?? obj.statusCode ?? obj.code ?? obj.response?.status;
    if (typeof raw === "number" && raw >= 100 && raw <= 599) status = raw;
    else if (typeof raw === "string" && /^\d{3}$/.test(raw.trim())) status = Number(raw.trim());
  }
  const msg = typeof err === "string" ? err : String((err as any)?.message || err || "");
  if (status === null) {
    const tagged = msg.match(/(?:RATE_LIMIT_|SERVER_ERROR_|BAD_REQUEST_|AUTH_ERROR_|HTTP\s+|status[=:\s]+|Error\s*\()([1-5]\d{2})\b/i);
    if (tagged) status = Number(tagged[1]);
    else {
      const generic = msg.match(/\b(400|401|402|403|404|429|500|502|503|504)\b/);
      if (generic) status = Number(generic[1]);
    }
  }

  // Model-specific 404 / 503 / 500 should still try Gemini siblings
  if (status === 404 || status === 503 || status === 500 || status === 502 || status === 504) {
    return false;
  }

  if (status === 400 || status === 401 || status === 403) {
    return true;
  }

  if (
    /INVALID_ARGUMENT|BAD_REQUEST|API_KEY_INVALID|PERMISSION_DENIED|UNAUTHENTICATED|api\s+key\s+not\s+valid|invalid\s+api\s+key|billing\s+(?:not\s+enabled|disabled|required)/i.test(
      msg,
    )
  ) {
    return true;
  }

  const is429 =
    status === 429 ||
    msg.includes("RATE_LIMIT") ||
    /resource_exhausted|quota\s+exceeded|rate\s+limit/i.test(msg);
  if (is429) {
    if (isFreeTierZeroLimitError(msg)) {
      return false;
    }
    // A per-model daily quota (quotaId ...PerProjectPerModel...) only cools that model.
    if (/per[\s_-]*model/i.test(msg)) {
      return false;
    }
    // Explicit project-wide / daily evidence wins, even when a zero limit is quoted.
    if (isExplicitDailyRpdError(msg) || /project.*(?:quota|limit|exhaust)/i.test(msg)) {
      return true;
    }
    // A zero limit for one model is model-scoped. It must not lock every Gemini
    // model for the rest of the day; other models on the same key still work.
    if (/\blimit\s*:\s*0\b/i.test(msg) || /quota_limit_value["']?\s*[:=]\s*["']?0\b/i.test(msg)) {
      return false;
    }
    if (
      isExplicitDailyRpdError(msg) ||
      /\blimit\s*:\s*0\b/i.test(msg) ||
      /quota_limit_value["']?\s*[:=]\s*["']?0\b/i.test(msg) ||
      /project.*quota.*exhausted/i.test(msg)
    ) {
      return true;
    }
    // Per-model RPM 429 -> allow trying Gemini siblings
    return false;
  }

  return false;
}

export function isFreeTierZeroLimitError(message: string): boolean {
  const msg = message || "";
  return /free[-_ ]tier/i.test(msg) && /\blimit\s*:\s*0\b/i.test(msg);
}

export interface BillingOrAuthErrorInfo {
  match: boolean;
  status: number | null;
  scope: "provider" | "model" | null;
  reason: string;
}

export function isBillingOrAuthError(errOrMsg: unknown): BillingOrAuthErrorInfo {
  if (!errOrMsg) {
    return { match: false, status: null, scope: null, reason: "" };
  }
  let status: number | null = null;
  if (typeof errOrMsg === "object") {
    const obj = errOrMsg as Record<string, any>;
    const raw = obj.status ?? obj.statusCode ?? obj.code ?? obj.response?.status;
    if (typeof raw === "number" && raw >= 100 && raw <= 599) status = raw;
    else if (typeof raw === "string" && /^\d{3}$/.test(raw.trim())) status = Number(raw.trim());
  }
  const msg = typeof errOrMsg === "string" ? errOrMsg : String((errOrMsg as any)?.message || errOrMsg || "");
  if (status === null) {
    const tagged = msg.match(/(?:AUTH_ERROR_|BILLING_ERROR_|RATE_LIMIT_|SERVER_ERROR_|BAD_REQUEST_|HTTP\s+|status[=:\s]+|API Error\s*\()([1-5]\d{2})\b/i);
    if (tagged) status = Number(tagged[1]);
    else {
      const generic = msg.match(/\b(401|402|403|429)\b/);
      if (generic) status = Number(generic[1]);
    }
  }

  // Billing code 2314 (no API budget/subscription) is account-wide billing
  // denial even when the adapter did not parse a numeric HTTP 402 status.
  const hasBillingCode2314 =
    /"code"\s*:\s*"?2314"?/i.test(msg) ||
    /\bcode[\s:=]+2314\b/i.test(msg) ||
    /billing_no_api_budget_configured/i.test(msg) ||
    /you need a subscription to access this api/i.test(msg);
  if (hasBillingCode2314) {
    return {
      match: true,
      status: 402,
      scope: "provider",
      reason: "billing code 2314 / no API budget configured",
    };
  }

  if (status === 401 || status === 402) {
    return {
      match: true,
      status,
      scope: "provider",
      reason: status === 402 ? "HTTP 402 billing/payment required" : "HTTP 401 unauthorized/invalid API key",
    };
  }

  if (status === 403) {
    const isAccountWide = /billing|credit|quota|payment|plan|spend|tier|subscription|account|permission_denied|unauthenticated|api[_\s]*key|unauthorized|forbidden/i.test(msg);
    return {
      match: true,
      status: 403,
      scope: isAccountWide ? "provider" : "model",
      reason: "HTTP 403 forbidden/auth or billing error",
    };
  }

  const isZeroLimitOrBillingExhausted =
    /\blimit\s*:\s*0\b/i.test(msg) ||
    /quota_limit_value["']?\s*[:=]\s*["']?0\b/i.test(msg) ||
    /\b(?:insufficient[_\s]+(?:balance|credits?|funds?|quota)|payment[_\s]+required|billing[_\s]+(?:not\s+enabled|disabled|required|exhausted|hard\s*limit)|credits?\s+(?:exhausted|depleted|balance\s+too\s+low)|spending[_\s]+limit|hard[_\s]+limit)\b/i.test(msg);

  if (isZeroLimitOrBillingExhausted) {
    const isFreeTierZero = isFreeTierZeroLimitError(msg);
    return {
      match: true,
      status: status ?? (isZeroLimitZeroStatus(msg) ? 429 : null),
      scope: isFreeTierZero ? "model" : "provider",
      reason: isFreeTierZero ? "free_tier limit: 0 exhausted" : "billing/quota limit: 0 exhausted",
    };
  }

  if (/\b(?:invalid[_\s]+api[_\s]*key|api[_\s]*key[_\s]+(?:invalid|not[_\s]+valid|expired|revoked)|permission_denied|unauthenticated)\b/i.test(msg)) {
    return {
      match: true,
      status,
      scope: "provider",
      reason: "auth/invalid API key error",
    };
  }

  return { match: false, status, scope: null, reason: "" };
}

function isZeroLimitZeroStatus(msg: string): boolean {
  return /\b429\b|RATE_LIMIT|RESOURCE_EXHAUSTED/i.test(msg);
}

/** L50: malformed/truncated/empty model output is a content failure, not provider ill health. */
export function isBadOutputError(errOrMsg: unknown): boolean {
  if (!errOrMsg) return false;
  const obj = typeof errOrMsg === "object" ? (errOrMsg as Record<string, any>) : null;
  if (obj?.parseFailed === true) return true;
  const reason = typeof obj?.reason === "string" ? obj.reason.trim().toLowerCase() : "";
  if (reason === "unparsed_json" || reason === "max_tokens" || reason === "reasoning_exhausted") return true;
  const msg = typeof errOrMsg === "string" ? errOrMsg : String(obj?.message || errOrMsg || "");
  return /\[PARSE_FAILED:[^\]]*\]|\[EMPTY_COMPLETION\]|\[EMPTY_REASONING\]|SCHEMA_VALIDATION_FAILED/i.test(msg);
}

export type AuthOrBillingFailureReason = "auth_failure" | "billing_failure";

/** Named auth/billing classification used for run-scoped route cooldowns. */
export function classifyAuthOrBillingFailure(errOrMsg: unknown): AuthOrBillingFailureReason | null {
  const info = isBillingOrAuthError(errOrMsg);
  if (!info.match) return null;
  const msg = typeof errOrMsg === "string" ? errOrMsg : String((errOrMsg as any)?.message || errOrMsg || "");
  const lower = msg.toLowerCase();
  if (info.status === 401) return AUTH_FAILURE_REASON;
  if (info.status === 402) return BILLING_FAILURE_REASON;
  if (info.status === 403) {
    return /billing|credit|quota|payment|plan|spend|tier|subscription|limit\s*:\s*0|exhausted/.test(lower)
      ? BILLING_FAILURE_REASON
      : AUTH_FAILURE_REASON;
  }
  const billingSignal = `${info.reason} ${msg}`.toLowerCase();
  if (/billing|credit|quota|payment|spend|insufficient|balance|subscription|limit\s*:\s*0|exhausted/.test(billingSignal)) {
    return BILLING_FAILURE_REASON;
  }
  return AUTH_FAILURE_REASON;
}

export function classifyProviderError(
  provider: string,
  message: string,
): ProviderFailureKind {
  const msg = message || "";
  const lower = msg.toLowerCase();
  if (provider === "openrouter" && lower.includes("free-models-per-day"))
    return "daily_cap";
  if (
    /\b404\b/.test(msg) ||
    msg.includes("NOT_FOUND") ||
    lower.includes("model_not_found")
  )
    return "model_dead";
  const is429Signal =
    msg.includes("RATE_LIMIT") ||
    /\b429\b/.test(msg) ||
    lower.includes("resource_exhausted") ||
    lower.includes("rate limit") ||
    lower.includes("quota exceeded");
  // Daily caps and short RPM/TPM rate limits have different cooldowns.
  if (is429Signal && isExplicitDailyRpdError(msg)) return "daily_cap";
  if (is429Signal) {
    return "rate_limit";
  }
  if (
    msg.includes("SERVER_ERROR") ||
    /\b50[0234]\b/.test(msg) ||
    /\b500\b/.test(msg) ||
    lower.includes("overloaded") ||
    lower.includes("high demand")
  ) {
    return "server_error";
  }
  return "other";
}

/** Named terminal outcome: every provider for a seat failed or was exhausted. */
export const ALL_PROVIDERS_EXHAUSTED_OUTCOME = "all_providers_exhausted";

/** Extracts a numeric HTTP status from an adapter error object or message. */
export function extractProviderErrorStatus(errOrMsg: unknown): number | null {
  if (!errOrMsg) return null;
  if (typeof errOrMsg === "object") {
    const obj = errOrMsg as Record<string, any>;
    const direct = obj.status ?? obj.statusCode ?? obj.code ?? obj.response?.status;
    if (typeof direct === "number" && direct >= 100 && direct <= 599) return direct;
    if (typeof direct === "string" && /^\d{3}$/.test(direct.trim())) {
      const parsed = Number(direct.trim());
      if (parsed >= 100 && parsed <= 599) return parsed;
    }
  }
  const msg = typeof errOrMsg === "string" ? errOrMsg : String((errOrMsg as any)?.message || errOrMsg || "");
  const tagged = msg.match(/(?:RATE_LIMIT_|SERVER_ERROR_|BAD_REQUEST_|AUTH_ERROR_|BILLING_ERROR_|HTTP\s+|status[=:\s]+|API Error\s*\()([1-5]\d{2})\b/i);
  if (tagged) return Number(tagged[1]);
  const generic = msg.match(/\b(400|401|402|403|404|408|409|422|429|500|502|503|504)\b/);
  if (generic) return Number(generic[1]);
  return null;
}

export interface ProviderCapacityAssessment {
  /** True for HTTP 429 and provider quota/rate-limit exhaustion. */
  capacity: boolean;
  status: number | null;
  kind: ProviderFailureKind;
  /** Named reason (daily_cap_reached / rate_limited) when capacity is true. */
  reason: string | null;
}

/**
 * A 429 or quota/rate-limit error is a provider capacity failure: the seat's
 * content is unchanged and another provider may answer it. Non-429 hard 4xx
 * errors (bad request, auth, billing, missing model) are never capacity.
 */
export function assessProviderCapacityFailure(
  provider: string,
  errOrMsg: unknown,
): ProviderCapacityAssessment {
  const msg = typeof errOrMsg === "string" ? errOrMsg : String((errOrMsg as any)?.message || errOrMsg || "");
  let status = extractProviderErrorStatus(errOrMsg);
  let kind = classifyProviderError(provider, msg);
  if (status !== null && status !== 429 && status >= 400 && status < 500) {
    return { capacity: false, status, kind, reason: null };
  }
  const dailyText =
    isExplicitDailyRpdError(msg) ||
    /daily_cap_reached|free[-_ ]models?[-_ ]per[-_ ]day/i.test(msg) ||
    kind === "daily_cap";
  const rateOrQuotaText =
    kind === "rate_limit" ||
    /\b429\b|rate_limit_429|rate[\s_-]*limit|too many requests|resource[_ ]exhausted|insufficient[_ ]quota|\bquota\b|quota[\s_-]*(?:exceeded|exhausted)/i.test(msg);
  const capacity =
    dailyText ||
    status === 429 ||
    kind === "rate_limit" ||
    (status === null && rateOrQuotaText);
  if (!capacity) {
    return { capacity: false, status, kind, reason: null };
  }
  if (dailyText) kind = "daily_cap";
  else if (kind !== "rate_limit") kind = "rate_limit";
  return {
    capacity: true,
    status,
    kind,
    reason: kind === "daily_cap" ? DAILY_CAP_REASON : RATE_LIMIT_REASON,
  };
}

export function is503(message: string): boolean {
  const msg = message || "";
  const lower = msg.toLowerCase();
  return (
    msg.includes("SERVER_ERROR_503") ||
    /\b503\b/.test(msg) ||
    lower.includes("overloaded") ||
    lower.includes("high demand")
  );
}

export function isTransientGeminiRetryable(message: string): boolean {
  const msg = message || "";
  return is503(msg) || msg.includes("SERVER_ERROR_500") || /\b500\b/.test(msg);
}

export function computeGemini503JitterMs(rand: () => number = Math.random): number {
  const span = GEMINI_503_RETRY_MAX_MS - GEMINI_503_RETRY_MIN_MS;
  return GEMINI_503_RETRY_MIN_MS + Math.floor(Math.max(0, Math.min(1, rand())) * (span + 1));
}

interface ProviderState {
  active: number;
  waiters: Array<() => void>;
  lastStartAt: number;
  activeExpectedFreeAt: number;
  consecutiveFailures: number;
  openUntil: number;
  openReason: string;
  /** Non-expiring route cooldown for the current run (auth/billing failures). */
  runCooldownReason: string;
  tokenLog: Array<{ at: number; tokens: number; agentId?: string }>;
}

export type ProviderRouteStatus = "active" | "unreliable" | "retired";

export interface ProviderRouteInfo {
  status: ProviderRouteStatus;
  statusLabel: string;
  selectable: boolean;
  note: string;
}

/** Roster visibility only for registered providers; retired routes are named but never listed in reports. */
export const PROVIDER_ROUTES: Record<string, ProviderRouteInfo> = {
  gemini: { status: "active", statusLabel: "active_gemini_route", selectable: true, note: "active route" },
  groq: { status: "active", statusLabel: "active_groq_route", selectable: true, note: "active route" },
  openrouter: { status: "active", statusLabel: "active_openrouter_route", selectable: true, note: "active route" },
  cloudflare: { status: "active", statusLabel: "active_cloudflare_route", selectable: true, note: "active route" },
  nvidia: { status: "active", statusLabel: "active_nvidia_route", selectable: true, note: "active route" },
  cohere: {
    status: "unreliable",
    statusLabel: "unreliable_cohere_route",
    selectable: true,
    note: "unreliable free-trial route kept on roster; paced and capped before calls",
  },
  github: {
    status: "retired",
    statusLabel: "retired_github_adapter",
    selectable: false,
    note: "GitHub Models retired 2026-07-30; adapter is gated out of runtime selection",
  },
};

/** Providers that appear in run reports: registered runtime providers only. */
export const PROVIDER_ROSTER = [
  "gemini",
  "groq",
  "openrouter",
  "cohere",
  "cloudflare",
  "nvidia",
] as const;

export function getProviderRouteInfo(provider: string): ProviderRouteInfo {
  const p = String(provider || "").trim().toLowerCase();
  if (isRemovedProvider(p)) {
    return {
      status: "retired",
      statusLabel: `removed_${p}_provider`,
      selectable: false,
      note: `removed from provider roster; never selectable (${NO_REMAINING_PROVIDER_OUTCOME})`,
    };
  }
  return PROVIDER_ROUTES[p] || { status: "active", statusLabel: `active_${p || "unknown"}_route`, selectable: true, note: "active route" };
}

export type ProviderCooldownKind =
  | "rate_limited"
  | "daily_cap_reached"
  | "auth_failure"
  | "billing_failure"
  | "circuit_open"
  | "model_dead"
  | "model_cooldown";

export interface ProviderCooldownInfo {
  provider: string;
  model?: string;
  scope: "provider" | "model";
  kind: ProviderCooldownKind;
  reason: string;
  message: string;
  until: number | null;
  untilIso: string | null;
  runScoped: boolean;
}

export interface ProviderUsageReportEntry {
  provider: string;
  status: ProviderRouteStatus;
  statusLabel: string;
  selectable: boolean;
  note: string;
  calls: number;
  callsLastMinute: number;
  callsToday: number;
  capHits: number;
  rateLimitHits: number;
  dailyCapHits: number;
  lastFailureReason: string | null;
  skipReason: string | null;
  dailyResetBoundary: string;
  dailyResetAt: string;
  limits: {
    requestsPerMinute?: number;
    requestsPerDay?: number;
    requestsPerMonth?: number;
    tokensPerMinute?: number;
    maxInputTokens?: number;
  };
  cooldowns: ProviderCooldownInfo[];
}

export interface ProviderLimiterReport {
  generatedAt: string;
  providers: ProviderUsageReportEntry[];
}

interface ProviderReportStats {
  calls: number;
  capHits: number;
  rateLimitHits: number;
  dailyCapHits: number;
  lastFailureReason: string | null;
}

interface QuotaLimitSet {
  providerRpm?: number;
  providerRpd?: number;
  providerRpMonth?: number;
  modelRpm?: number;
  modelRpd?: number;
  modelRpMonth?: number;
}

export interface LimiterRunRequest {
  provider: string;
  model: string;
  estTokens: number;
  maxBudgetWaitMs?: number;
  /** Seat/agent key for per-seat pacing; omitted callers pace against the latest provider call. */
  agentId?: string;
}

export class ProviderLimiter {
  private states = new Map<string, ProviderState>();
  private modelTokenLogs = new Map<string, Array<{ at: number; tokens: number; agentId?: string }>>();
  private deadModels = new Map<string, number>();
  private modelCooldowns = new Map<string, { until: number; reason: string }>();
  /** Pre-call request timestamps keyed by provider and provider::model. */
  private quotaLogs = new Map<string, number[]>();
  private reportStats = new Map<string, ProviderReportStats>();
  private capHitKeys = new Set<string>();
  /** Run-scoped provider billing eligibility proven by a real preflight call. */
  private billingEligibility = new Map<string, { status: "eligible" | "ineligible"; reason: string }>();
  /** Run/context object that owns the current billing-eligibility state. */
  private billingRunScope: object | null = null;
  /** Abort controllers for in-flight calls per provider; aborted when the provider parks for the run. */
  private parkControllers = new Map<string, AbortController>();

  private readonly limits: Record<string, ProviderLimitConfig>;
  private readonly hasCustomLimits: boolean;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    limits?: Record<string, ProviderLimitConfig>,
    now: () => number = () => Date.now(),
    sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise<void>((r) => setTimeout(r, ms)),
  ) {
    this.hasCustomLimits = limits !== undefined;
    this.limits = limits ?? PROVIDER_LIMITS;
    this.now = now;
    this.sleep = sleep;
  }

  isManaged(provider: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.limits, provider);
  }

  private state(provider: string): ProviderState {
    let s = this.states.get(provider);
    if (!s) {
      s = {
        active: 0,
        waiters: [],
        lastStartAt: 0,
        activeExpectedFreeAt: 0,
        consecutiveFailures: 0,
        openUntil: 0,
        openReason: "",
        runCooldownReason: "",
        tokenLog: [],
      };
      this.states.set(provider, s);
    }
    return s;
  }

  private stats(provider: string): ProviderReportStats {
    const p = String(provider || "").toLowerCase();
    let st = this.reportStats.get(p);
    if (!st) {
      st = { calls: 0, capHits: 0, rateLimitHits: 0, dailyCapHits: 0, lastFailureReason: null };
      this.reportStats.set(p, st);
    }
    return st;
  }

  private getQuotaLimits(provider: string, model?: string): QuotaLimitSet | null {
    const cfg = this.limits[provider];
    if (!cfg) return null;
    let modelRpm = cfg.requestsPerMinute;
    let modelRpd = cfg.requestsPerDay;
    let modelRpMonth = cfg.requestsPerMonth;
    if (!this.hasCustomLimits && model && model.trim()) {
      const caps = getModelCapabilities(provider, model.trim());
      if (typeof caps.requestsPerMinute === "number") modelRpm = caps.requestsPerMinute;
      if (typeof caps.requestsPerDay === "number") modelRpd = caps.requestsPerDay;
      if (typeof caps.requestsPerMonth === "number") modelRpMonth = caps.requestsPerMonth;
    }
    const quotaScope = !this.hasCustomLimits
      ? getProviderProfile(provider).capabilities.quotaScope ?? "provider"
      : "provider";
    return {
      providerRpm: quotaScope === "model" ? undefined : cfg.requestsPerMinute,
      providerRpd: quotaScope === "model" ? undefined : cfg.requestsPerDay,
      providerRpMonth: quotaScope === "model" ? undefined : cfg.requestsPerMonth,
      modelRpm,
      modelRpd,
      modelRpMonth,
    };
  }

  private quotaKey(provider: string, model?: string): string {
    const m = String(model || "").trim().toLowerCase();
    return m ? `${provider}::${m}` : provider;
  }

  private pruneQuotaLog(key: string, provider: string, t: number): number[] {
    // Keep the whole quota month so daily and monthly counters can share one log.
    const monthStart = providerMonthStart(provider, t);
    const existing = this.quotaLogs.get(key) || [];
    const fresh = existing.filter((at) => at >= monthStart);
    this.quotaLogs.set(key, fresh);
    return fresh;
  }

  private recordQuotaRequest(provider: string, model: string, t: number): void {
    for (const key of [provider, this.quotaKey(provider, model)]) {
      const log = this.pruneQuotaLog(key, provider, t);
      log.push(t);
    }
  }

  private recordCapHitOnce(
    provider: string,
    model: string | undefined,
    kind: "daily_cap_reached" | "rate_limited",
    t: number,
  ): void {
    const bucket = kind === DAILY_CAP_REASON ? providerDayStart(provider, t) : Math.floor(t / TOKEN_WINDOW_MS);
    // One cap hit per provider and window; repeated skip/report reads must not inflate the count.
    const key = `${provider}|${kind}|${bucket}`;
    if (this.capHitKeys.has(key)) return;
    this.capHitKeys.add(key);
    const st = this.stats(provider);
    st.capHits += 1;
    if (kind === DAILY_CAP_REASON) st.dailyCapHits += 1;
    else st.rateLimitHits += 1;
    st.lastFailureReason = kind;
  }

  private quotaSkipReason(
    provider: string,
    model: string | undefined,
    t: number,
  ): { reason: string; kind: "daily_cap_reached" | "rate_limited"; scope: "provider" | "model" } | null {
    const limits = this.getQuotaLimits(provider, model);
    if (!limits) return null;
    const providerLog = this.pruneQuotaLog(provider, provider, t);
    const resetName = getProviderDailyResetName(provider);
    const dayStart = providerDayStart(provider, t);
    const monthStart = providerMonthStart(provider, t);
    const resetAt = new Date(nextProviderDailyReset(provider, t)).toISOString();
    const monthResetName = `${provider}_${getProviderDailyResetName(provider).slice(provider.length + 1).replace(/daily|midnight/gi, '').replace(/_+$/g, '') || 'utc'}_month`.replace(/__/g, '_');
    const monthResetAt = new Date(nextProviderMonthlyReset(provider, t)).toISOString();
    const today = providerLog.filter((at) => at >= dayStart).length;
    const thisMonth = providerLog.filter((at) => at >= monthStart).length;
    const minute = providerLog.filter((at) => t - at < TOKEN_WINDOW_MS).length;
    if (limits.providerRpd !== undefined && today >= limits.providerRpd) {
      return {
        kind: DAILY_CAP_REASON,
        scope: "provider",
        reason: `${DAILY_CAP_REASON}: ${provider} provider requests/day cap reached (${today}/${limits.providerRpd}, reset ${resetName} at ${resetAt})`,
      };
    }
    if (limits.providerRpMonth !== undefined && thisMonth >= limits.providerRpMonth) {
      return {
        kind: DAILY_CAP_REASON,
        scope: "provider",
        reason: `${DAILY_CAP_REASON}: ${provider} provider requests/month cap reached (${thisMonth}/${limits.providerRpMonth}, reset ${monthResetName} at ${monthResetAt})`,
      };
    }
    if (limits.providerRpm !== undefined && minute >= limits.providerRpm) {
      return {
        kind: RATE_LIMIT_REASON,
        scope: "provider",
        reason: `${RATE_LIMIT_REASON}: ${provider} provider requests/minute cap reached (${minute}/${limits.providerRpm})`,
      };
    }
    const m = String(model || "").trim();
    if (!m) return null;
    const modelLog = this.pruneQuotaLog(this.quotaKey(provider, m), provider, t);
    const modelToday = modelLog.filter((at) => at >= dayStart).length;
    const modelThisMonth = modelLog.filter((at) => at >= monthStart).length;
    const modelMinute = modelLog.filter((at) => t - at < TOKEN_WINDOW_MS).length;
    if (limits.modelRpd !== undefined && modelToday >= limits.modelRpd) {
      return {
        kind: DAILY_CAP_REASON,
        scope: "model",
        reason: `${DAILY_CAP_REASON}: ${provider}/${m} model requests/day cap reached (${modelToday}/${limits.modelRpd}, reset ${resetName} at ${resetAt})`,
      };
    }
    if (limits.modelRpMonth !== undefined && modelThisMonth >= limits.modelRpMonth) {
      return {
        kind: DAILY_CAP_REASON,
        scope: "model",
        reason: `${DAILY_CAP_REASON}: ${provider}/${m} model requests/month cap reached (${modelThisMonth}/${limits.modelRpMonth}, reset ${monthResetName} at ${monthResetAt})`,
      };
    }
    if (limits.modelRpm !== undefined && modelMinute >= limits.modelRpm) {
      return {
        kind: RATE_LIMIT_REASON,
        scope: "model",
        reason: `${RATE_LIMIT_REASON}: ${provider}/${m} model requests/minute cap reached (${modelMinute}/${limits.modelRpm})`,
      };
    }
    return null;
  }

  /** null = callable now; otherwise why the provider/model is skipped instantly. */
  getSkipReason(provider: string, model?: string): string | null {
    if (isRemovedProvider(provider)) {
      return `${NO_REMAINING_PROVIDER_OUTCOME}: provider '${provider}' was removed from the provider roster`;
    }
    const eligibility = this.billingEligibility.get(String(provider || "").trim().toLowerCase());
    if (eligibility?.status === "ineligible") {
      return eligibility.reason || `billing_preflight_failed (provider=${provider}) - route cooled for run`;
    }
    const t = this.now();
    if (this.isManaged(provider)) {
      const s = this.state(provider);
      if (s.runCooldownReason) return s.runCooldownReason;
      if (s.openUntil > t) {
        if (s.openReason.startsWith(DAILY_CAP_REASON)) {
          return `${s.openReason}; available at ${new Date(s.openUntil).toISOString()}`;
        }
        return `circuit open until ${new Date(s.openUntil).toISOString()} (${s.openReason})`;
      }
    }
    if (model) {
      const key = `${provider}::${model}`;
      const deadUntil = this.deadModels.get(key);
      if (deadUntil && deadUntil > t) {
        return `model marked dead until ${new Date(deadUntil).toISOString()} (404 model-not-found)`;
      }
      const cooldown = this.modelCooldowns.get(key);
      if (cooldown && cooldown.until > t) {
        const until = Number.isFinite(cooldown.until)
          ? new Date(cooldown.until).toISOString()
          : "end of run";
        return `model on cooldown until ${until} (${cooldown.reason})`;
      }
    }
    if (this.isManaged(provider)) {
      const quota = this.quotaSkipReason(provider, model, t);
      if (quota) {
        this.recordCapHitOnce(provider, model, quota.kind, t);
        return quota.reason;
      }
    }
    return null;
  }

  /** True when a seat holds this provider's slot. Probes check this and wait. */
  isBusy(provider: string): boolean {
    if (!this.isManaged(provider)) return false;
    return this.state(provider).active > 0;
  }

  isAvailable(provider: string, model?: string): boolean {
    return this.getSkipReason(provider, model) === null;
  }

  /** True when the provider/model is unavailable, its concurrency slot is full, or its TPM budget requires waiting. */
  isContended(provider: string, model?: string, estTokens: number = 0): boolean {
    if (!this.isAvailable(provider, model)) return true;
    if (!this.isManaged(provider)) return false;
    const s = this.state(provider);
    const cfg = this.limits[provider];
    if (!cfg) return false;
    if (s.active >= cfg.concurrency) return true;
    if (estTokens > 0 && this.budgetWaitMs(provider, estTokens, model) > 0) return true;
    return false;
  }

  getBillingEligibility(provider: string): "pending" | "eligible" | "ineligible" {
    const p = String(provider || "").trim().toLowerCase();
    return this.billingEligibility.get(p)?.status || "pending";
  }

  getBillingEligibilityReason(provider: string): string | null {
    const p = String(provider || "").trim().toLowerCase();
    return this.billingEligibility.get(p)?.reason || null;
  }

  /** Clears billing/auth eligibility when a new run starts so a 402 never leaks across runs. */
  beginBillingRunScope(scope: object): void {
    if (this.billingRunScope === scope) return;
    this.billingRunScope = scope;
    this.billingEligibility.clear();
    // Do not abort controllers from another scope: separate contexts can run in
    // parallel (e.g. per-game morning seats). New calls get fresh controllers.
    this.parkControllers.clear();
    for (const s of this.states.values()) {
      if (s.runCooldownReason) {
        s.runCooldownReason = "";
      }
    }
    for (const [key, cd] of [...this.modelCooldowns.entries()]) {
      if ((cd.reason.includes(AUTH_FAILURE_REASON) || cd.reason.includes(BILLING_FAILURE_REASON)) && /run/i.test(cd.reason)) {
        this.modelCooldowns.delete(key);
      }
    }
  }

  markBillingEligible(provider: string): void {
    const p = String(provider || "").trim().toLowerCase();
    if (!p) return;
    this.billingEligibility.set(p, { status: "eligible", reason: "" });
  }

  markBillingIneligible(provider: string, reason: string): void {
    const p = String(provider || "").trim().toLowerCase();
    if (!p) return;
    this.billingEligibility.set(p, {
      status: "ineligible",
      reason: reason || `billing_preflight_failed (provider=${p}) - route cooled for run`,
    });
    this.abortProviderCalls(p, reason);
  }

  /** Signal for in-flight calls to this provider. Aborted when the provider parks for the run. */
  getProviderParkSignal(provider: string): AbortSignal {
    const p = String(provider || '').trim().toLowerCase();
    let controller = this.parkControllers.get(p);
    if (!controller) {
      controller = new AbortController();
      this.parkControllers.set(p, controller);
    }
    return controller.signal;
  }

  private abortProviderCalls(provider: string, reason?: string): void {
    const p = String(provider || '').trim().toLowerCase();
    const controller = this.parkControllers.get(p);
    if (controller) {
      if (!controller.signal.aborted) controller.abort(reason || `${RATE_LIMIT_REASON}: provider parked for run`);
      this.parkControllers.delete(p);
    }
  }

  /** Signal for in-flight calls to one provider::model. Aborted when that model parks for the run. */
  getModelParkSignal(provider: string, model: string): AbortSignal {
    const p = String(provider || '').trim().toLowerCase();
    const m = String(model || '').trim();
    const key = `${p}::${m}`;
    let controller = this.parkControllers.get(key);
    if (!controller) {
      controller = new AbortController();
      this.parkControllers.set(key, controller);
    }
    return controller.signal;
  }

  private abortModelCalls(provider: string, model: string, reason?: string): void {
    const key = `${String(provider || '').trim().toLowerCase()}::${String(model || '').trim()}`;
    const controller = this.parkControllers.get(key);
    if (controller) {
      if (!controller.signal.aborted) controller.abort(reason || `${RATE_LIMIT_REASON}: model parked for run`);
      this.parkControllers.delete(key);
    }
  }

  /** Parks one provider::model for the rest of the run; sibling models stay callable. */
  markModelUnavailableForRun(provider: string, model: string, reason: string): void {
    const p = String(provider || '').trim().toLowerCase();
    const m = String(model || '').trim();
    if (!p || !m) {
      this.markProviderUnavailableForRun(p, reason);
      return;
    }
    const parkReason = reason || `${RATE_LIMIT_REASON} (provider=${p}/${m}) - model cooled for run`;
    this.modelCooldowns.set(`${p}::${m}`, {
      until: Number.POSITIVE_INFINITY,
      reason: parkReason,
    });
    this.abortModelCalls(p, m, parkReason);
  }

  /** Marks a provider unavailable for the rest of the current run (e.g. 429/quota or preflight skip). */
  markProviderUnavailableForRun(provider: string, reason: string): void {
    const p = String(provider || "").trim().toLowerCase();
    if (!p || !this.isManaged(p)) return;
    const s = this.state(p);
    s.runCooldownReason = reason || `${RATE_LIMIT_REASON} (provider=${p}) - route cooled for run`;
    s.consecutiveFailures = 0;
    this.abortProviderCalls(p, s.runCooldownReason);
  }

  recordSuccess(provider: string, model?: string): void {
    if (model) {
      const key = `${provider}::${model}`;
      this.modelCooldowns.delete(key);
    }
    if (!this.isManaged(provider)) return;
    this.state(provider).consecutiveFailures = 0;
  }

  /** Opens a per-model cooldown immediately (e.g., rate-limit/overload cooldowns). */
  openModelCooldown(provider: string, model: string, durationMs: number, reason: string): void {
    const p = String(provider || "").toLowerCase();
    const m = String(model || "").trim();
    if (!p || !m) return;
    const t = this.now();
    const key = `${p}::${m}`;
    const existing = this.modelCooldowns.get(key);
    const until = Math.max(existing?.until ?? 0, t + Math.max(1000, durationMs));
    this.modelCooldowns.set(key, { until, reason });
  }

  /** Opens a provider-level cooldown immediately (e.g., Gemini 400/401/403/project-wide 429). */
  openProviderCooldown(provider: string, durationMs: number, reason: string): void {
    if (!this.isManaged(provider)) return;
    const s = this.state(provider);
    const until = this.now() + Math.max(0, durationMs);
    if (until > s.openUntil) {
      s.openUntil = until;
      s.openReason = reason;
    }
  }

  recordFailure(
    provider: string,
    model: string,
    message: string,
    isFinalAttempt: boolean = true,
    inputTokens: number = 0,
  ): void {
    if (isBadOutputError(message)) return;
    const p = String(provider || "").toLowerCase();
    const m = String(model || "").trim();
    const t = this.now();
    const msg = String(message || "");
    const st = this.stats(p);
    // Any 429/quota/rate-limit failure parks the whole provider for the rest of
    // the run at once, before billing handling so a 429 quota signal is rate_limited.
    const earlyBilling = isBillingOrAuthError(msg);
    const earlyCapacity = assessProviderCapacityFailure(p, msg);
    // Billing/auth errors keep their named billing_failure/auth_failure park; a
    // plain 429/quota (and Gemini free-tier limit: 0) parks as rate_limited.
    if (earlyCapacity.capacity && (!earlyBilling.match || (p === "gemini" && isFreeTierZeroLimitError(msg)))) {
      const parkReason = earlyCapacity.kind === "daily_cap" ? DAILY_CAP_REASON : RATE_LIMIT_REASON;
      const parkModelOnly = p === "gemini" && Boolean(m) && !isGeminiProjectWideFailure(msg);
      if (parkModelOnly) {
        this.markModelUnavailableForRun(
          p,
          m,
          `${parkReason} (provider=${p}, model=${m}) - model cooled for run after HTTP 429`
        );
      } else {
        this.markProviderUnavailableForRun(
          p,
          `${parkReason} (provider=${p}) - route cooled for run after HTTP 429`
        );
      }
      console.warn(`[seat-park] provider=${p} model=${m || 'default'} scope=${parkModelOnly ? 'model' : 'run'} reason=${parkReason} status=429`);
      st.capHits += 1;
      if (earlyCapacity.kind === "daily_cap") st.dailyCapHits += 1;
      else st.rateLimitHits += 1;
      st.lastFailureReason = parkReason;
      return;
    }
    // Timeouts never open a model cooldown: failover/retry owns them. Cooldowns stay
    // scoped to rate-limit, overload/5xx, auth/billing, daily cap, and dead-model failures below.
    const billing = isBillingOrAuthError(msg);
    if (billing.match) {
      if (p === "gemini" && isFreeTierZeroLimitError(msg)) {
        // A free-tier limit: 0 quota error parks that Gemini model for the run at once.
        const parkModelOnly = Boolean(m) && !isGeminiProjectWideFailure(msg);
        if (parkModelOnly) {
          this.markModelUnavailableForRun(
            p,
            m,
            `${RATE_LIMIT_REASON} (provider=${p}, model=${m}) - model cooled for run after quota limit: 0`
          );
        } else {
          this.markProviderUnavailableForRun(
            p,
            `${RATE_LIMIT_REASON} (provider=${p}) - route cooled for run after quota limit: 0`
          );
        }
        console.warn(`[seat-park] provider=${p} model=${m || 'default'} scope=${parkModelOnly ? 'model' : 'run'} reason=${RATE_LIMIT_REASON} status=429`);
        st.capHits += 1;
        st.rateLimitHits += 1;
        st.lastFailureReason = RATE_LIMIT_REASON;
        return;
      }
      // Auth/billing failures cool the route for the run; never a timed 30-minute retry.
      const reason = classifyAuthOrBillingFailure(msg) || AUTH_FAILURE_REASON;
      const coolReason = `${reason} (provider=${p}) - route cooled for run`;
      if (this.isManaged(p)) {
        const s = this.state(p);
        s.runCooldownReason = coolReason;
        s.consecutiveFailures = 0;
        this.abortProviderCalls(p);
      } else if (m) {
        this.modelCooldowns.set(`${p}::${m}`, {
          until: Number.POSITIVE_INFINITY,
          reason: coolReason,
        });
      }
      this.billingEligibility.set(p, { status: "ineligible", reason: coolReason });
      st.lastFailureReason = reason;
      return;
    }

    if (!this.isManaged(p)) return;
    const s = this.state(p);
    const kind = classifyProviderError(p, msg);
    const capacity = assessProviderCapacityFailure(p, msg);
    // Any 429/quota/rate-limit failure parks the whole provider for the rest of
    // the run at once: no same-provider retry, backoff, or timeout wait.
    if (capacity.capacity) {
      const parkReason = capacity.kind === "daily_cap" ? DAILY_CAP_REASON : RATE_LIMIT_REASON;
      const parkModelOnly = p === "gemini" && Boolean(m) && !isGeminiProjectWideFailure(msg);
      if (parkModelOnly) {
        this.markModelUnavailableForRun(
          p,
          m,
          `${parkReason} (provider=${p}, model=${m}) - model cooled for run after HTTP 429`
        );
      } else {
        this.markProviderUnavailableForRun(
          p,
          `${parkReason} (provider=${p}) - route cooled for run after HTTP 429`
        );
      }
      console.warn(`[seat-park] provider=${p} model=${m || 'default'} scope=${parkModelOnly ? 'model' : 'run'} reason=${parkReason} status=429`);
      st.capHits += 1;
      if (capacity.kind === "daily_cap") st.dailyCapHits += 1;
      else st.rateLimitHits += 1;
      st.lastFailureReason = parkReason;
      return;
    }
    if (kind === "model_dead") {
      if (m) this.deadModels.set(`${p}::${m}`, t + DEAD_MODEL_MS);
      st.lastFailureReason = "model_dead";
      return;
    }
    if (p === "gemini" && isGeminiProjectWideFailure(msg)) {
      // Project-wide bad request: fast-abort siblings for 60s.
      const until = t + MODEL_COOLDOWN_MS;
      if (until > s.openUntil) {
        s.openUntil = until;
        s.openReason = `bad_request_fast_abort (provider=gemini)`;
      }
      s.consecutiveFailures = 0;
      st.lastFailureReason = "bad_request_fast_abort";
      return;
    }
    if (kind === "server_error" || kind === "rate_or_server") {
      if (p === "gemini" && m) {
        // S3: Per-model runtime cooldown on Gemini 503/500 without marking unrelated siblings unhealthy.
        const until = Math.max(this.modelCooldowns.get(`${p}::${m}`)?.until ?? 0, t + MODEL_COOLDOWN_MS);
        this.modelCooldowns.set(`${p}::${m}`, {
          until,
          reason: `server_error (provider=${p}, model=${m})`,
        });
      } else {
        s.consecutiveFailures += 1;
        if (s.consecutiveFailures >= BREAKER_FAILURE_THRESHOLD) {
          s.openUntil = t + BREAKER_OPEN_MS;
          s.openReason = `${s.consecutiveFailures} consecutive 5xx server errors`;
          s.consecutiveFailures = 0;
        }
      }
      st.lastFailureReason = kind === "server_error" ? "server_error" : "rate_or_server";
      return;
    }
    st.lastFailureReason = kind;
    // 'other' (timeouts, 400s, parse errors) leaves the breaker untouched.
  }

  private cooldownKindFromReason(reason: string): ProviderCooldownKind {
    const r = String(reason || "").toLowerCase();
    if (r.includes(DAILY_CAP_REASON)) return "daily_cap_reached";
    if (r.includes(BILLING_FAILURE_REASON) || r.includes("billing")) return "billing_failure";
    if (r.includes(AUTH_FAILURE_REASON)) return "auth_failure";
    if (r.includes(RATE_LIMIT_REASON)) return "rate_limited";
    if (r.includes("model-not-found") || r.includes("404")) return "model_dead";
    if (r.includes("circuit") || r.includes("consecutive")) return "circuit_open";
    return "model_cooldown";
  }

  /** Per-provider report: call counts, cap hits, cooldowns and named route status. */
  getProviderReport(): ProviderLimiterReport {
    const now = this.now();
    // Reports only ever list registered roster providers. Stats/cooldowns for removed
    // or unregistered providers are intentionally omitted (no placeholder entries).
    const roster = new Set<string>(PROVIDER_ROSTER);
    const names = new Set<string>([...PROVIDER_ROSTER]);
    for (const name of [
      ...Object.keys(this.limits),
      ...this.states.keys(),
      ...this.reportStats.keys(),
      ...[...this.modelCooldowns.keys(), ...this.deadModels.keys()].map((key) => key.split("::")[0]),
    ]) {
      if (name && roster.has(name)) names.add(name);
    }
    for (const name of [...names]) {
      if (isRemovedProvider(name)) names.delete(name);
    }
    const rosterIndex = new Map<string, number>(PROVIDER_ROSTER.map((p, i) => [p, i]));
    const ordered = Array.from(names).sort((a, b) => {
      const ai = rosterIndex.get(a as any) ?? 999;
      const bi = rosterIndex.get(b as any) ?? 999;
      return ai - bi || a.localeCompare(b);
    });
    const providers = ordered.map((provider) => {
      const route = getProviderRouteInfo(provider);
      const skipReason = this.getSkipReason(provider);
      const st = this.stats(provider);
      const cfg = this.limits[provider];
      const providerLog = this.quotaLogs.get(provider) || [];
      const callsToday = providerLog.filter((at) => at >= providerDayStart(provider, now)).length;
      const callsLastMinute = providerLog.filter((at) => now - at < TOKEN_WINDOW_MS).length;
      const cooldowns: ProviderCooldownInfo[] = [];
      const s = this.states.get(provider);
      if (s) {
        if (s.runCooldownReason) {
          const kind = this.cooldownKindFromReason(s.runCooldownReason);
          cooldowns.push({
            provider,
            scope: "provider",
            kind,
            reason: kind,
            message: s.runCooldownReason,
            until: null,
            untilIso: null,
            runScoped: true,
          });
        }
        if (s.openUntil > now) {
          const kind = this.cooldownKindFromReason(s.openReason);
          cooldowns.push({
            provider,
            scope: "provider",
            kind,
            reason: kind,
            message: s.openReason,
            until: s.openUntil,
            untilIso: new Date(s.openUntil).toISOString(),
            runScoped: false,
          });
        }
      }
      for (const [key, cd] of this.modelCooldowns.entries()) {
        if (!key.startsWith(`${provider}::`) || cd.until <= now) continue;
        const kind = this.cooldownKindFromReason(cd.reason);
        cooldowns.push({
          provider,
          model: key.slice(provider.length + 2),
          scope: "model",
          kind,
          reason: kind,
          message: cd.reason,
          until: Number.isFinite(cd.until) ? cd.until : null,
          untilIso: Number.isFinite(cd.until) ? new Date(cd.until).toISOString() : null,
          runScoped: !Number.isFinite(cd.until) || /run/i.test(cd.reason),
        });
      }
      for (const [key, until] of this.deadModels.entries()) {
        if (!key.startsWith(`${provider}::`) || until <= now) continue;
        cooldowns.push({
          provider,
          model: key.slice(provider.length + 2),
          scope: "model",
          kind: "model_dead",
          reason: "model_dead",
          message: "404 model-not-found",
          until,
          untilIso: new Date(until).toISOString(),
          runScoped: false,
        });
      }
      return {
        provider,
        status: route.status,
        statusLabel: route.statusLabel,
        selectable: route.selectable,
        note: route.note,
        calls: st.calls,
        callsLastMinute,
        callsToday,
        capHits: st.capHits,
        rateLimitHits: st.rateLimitHits,
        dailyCapHits: st.dailyCapHits,
        lastFailureReason: st.lastFailureReason,
        skipReason,
        dailyResetBoundary: getProviderDailyResetName(provider),
        dailyResetAt: new Date(nextProviderDailyReset(provider, now)).toISOString(),
        limits: {
          ...(cfg?.requestsPerMinute !== undefined ? { requestsPerMinute: cfg.requestsPerMinute } : {}),
          ...(cfg?.requestsPerDay !== undefined ? { requestsPerDay: cfg.requestsPerDay } : {}),
          ...(cfg?.requestsPerMonth !== undefined ? { requestsPerMonth: cfg.requestsPerMonth } : {}),
          ...(cfg?.tokensPerMinute !== undefined ? { tokensPerMinute: cfg.tokensPerMinute } : {}),
          ...(cfg?.maxInputTokens !== undefined ? { maxInputTokens: cfg.maxInputTokens } : {}),
        },
        cooldowns,
      };
    });
    return { generatedAt: new Date(now).toISOString(), providers };
  }

  /** Alias for callers that treat the provider snapshot as the limiter report. */
  getReport(): ProviderLimiterReport {
    return this.getProviderReport();
  }

  getMaxBudgetWaitMs(provider: string, requestWaitMs?: number): number {
    if (typeof requestWaitMs === "number" && requestWaitMs > 0) {
      return requestWaitMs;
    }
    const cfgWait = this.limits[provider]?.maxBudgetWaitMs;
    if (typeof cfgWait === "number" && cfgWait > 0) {
      return cfgWait;
    }
    return MAX_BUDGET_WAIT_MS;
  }

  private getTokenLimit(provider: string, model?: string): number | undefined {
    const cfg = this.limits[provider];
    if (!cfg || cfg.tokensPerMinute === undefined) return undefined;
    if (provider === "groq" && model && !this.hasCustomLimits) {
      // Model profile carries the conservative 7,000 TPM floor for 8K-TPM Groq
      // models and the 12,000 TPM budget for llama-3.3-70b-versatile.
      return getModelTokensPerMinute(provider, model) ?? cfg.tokensPerMinute;
    }
    return cfg.tokensPerMinute;
  }

  private getTokenLog(provider: string, model?: string): Array<{ at: number; tokens: number; agentId?: string }> {
    if (provider === "groq" && model && model.trim()) {
      const key = `groq::${model.trim().toLowerCase()}`;
      let log = this.modelTokenLogs.get(key);
      if (!log) {
        log = [];
        this.modelTokenLogs.set(key, log);
      }
      return log;
    }
    return this.state(provider).tokenLog;
  }

  private setTokenLog(provider: string, model: string | undefined, log: Array<{ at: number; tokens: number; agentId?: string }>): void {
    if (provider === "groq" && model && model.trim()) {
      this.modelTokenLogs.set(`groq::${model.trim().toLowerCase()}`, log);
      return;
    }
    this.state(provider).tokenLog = log;
  }

  /** True when the request can never fit into the provider's bucket capacity or refill rate <= 0. */
  exceedsTokenBudgetCapacity(provider: string, estTokens: number, model?: string): boolean {
    const limit = this.getTokenLimit(provider, model);
    if (limit === undefined) return false;
    const tokensPerMs = limit / TOKEN_WINDOW_MS;
    if (!Number.isFinite(limit) || limit <= 0 || tokensPerMs <= 0) return true;
    return !Number.isFinite(estTokens) || estTokens > limit;
  }

  private tokensUsed(provider: string, model: string | undefined, t: number): number {
    const fresh = this.getTokenLog(provider, model).filter((e) => t - e.at < TOKEN_WINDOW_MS);
    this.setTokenLog(provider, model, fresh);
    return fresh.reduce((sum, e) => sum + e.tokens, 0);
  }

  /** True when the provider/model has its own TPM limit that the limiter paces up front. */
  hasUpfrontTokenPacing(provider: string, model?: string): boolean {
    return this.isManaged(provider) && this.getTokenLimit(provider, model) !== undefined;
  }

  /**
   * Up-front spacing wait so calls from the provider's own TPM rate do not burst
   * the window and then stall for ~60s when the oldest token expires.
   */
  pacingWaitMs(provider: string, estTokens: number, model?: string, agentId?: string): number {
    const limit = this.getTokenLimit(provider, model);
    if (limit === undefined) return 0;
    if (!Number.isFinite(limit) || limit <= 0) return UNSATISFIABLE_BUDGET_WAIT_MS;
    if (!Number.isFinite(estTokens) || estTokens <= 0 || estTokens > limit) return 0;
    const log = this.getTokenLog(provider, model);
    let last: { at: number; tokens: number; agentId?: string } | undefined;
    if (agentId !== undefined) {
      for (let i = log.length - 1; i >= 0; i -= 1) {
        if (log[i]!.agentId === agentId) {
          last = log[i];
          break;
        }
      }
    } else {
      last = log.length > 0 ? log[log.length - 1] : undefined;
    }
    if (!last) return 0;
    const intervalMs = Math.ceil((TOKEN_WINDOW_MS * estTokens) / limit);
    const wait = last.at + intervalMs - this.now();
    return wait > 0 ? Math.ceil(wait) : 0;
  }

  /**
   * Finite ms until estTokens fits the per-minute budget (0 = fits now).
   * Never returns Infinity or NaN; returns UNSATISFIABLE_BUDGET_WAIT_MS when
   * requestedTokens > bucketCapacity or tokensPerMs <= 0.
   * Includes up-front pacing from the provider/model TPM so sequential calls are
   * spaced instead of consuming the burst and waiting ~58s for the window to clear.
   * For Groq, token windows are tracked independently per `(provider, model)`.
   */
  budgetWaitMs(provider: string, estTokens: number, model?: string, agentId?: string): number {
    const limit = this.getTokenLimit(provider, model);
    if (limit === undefined) return 0;
    const tokensPerMs = limit / TOKEN_WINDOW_MS;
    if (!Number.isFinite(limit) || limit <= 0 || tokensPerMs <= 0) {
      return UNSATISFIABLE_BUDGET_WAIT_MS;
    }
    if (!Number.isFinite(estTokens) || estTokens > limit) {
      return UNSATISFIABLE_BUDGET_WAIT_MS;
    }
    const t = this.now();
    const used = this.tokensUsed(provider, model, t);
    let slidingWait = 0;
    if (used + estTokens > limit) {
      const mustFree = used + estTokens - limit;
      let freed = 0;
      const log = this.getTokenLog(provider, model);
      slidingWait = TOKEN_WINDOW_MS;
      for (const e of log) {
        freed += e.tokens;
        if (freed >= mustFree) {
          slidingWait = Math.max(0, e.at + TOKEN_WINDOW_MS - t);
          break;
        }
      }
    }
    return Math.max(slidingWait, this.pacingWaitMs(provider, estTokens, model, agentId));
  }

  private async acquireSlot(
    provider: string,
    model: string = "default",
    maxWaitMs: number = 60_000,
    estTokens: number = 0,
  ): Promise<void> {
    const s = this.state(provider);
    // Unmanaged providers carry no configured limits: no concurrency cap, no spacing.
    const cfg = this.limits[provider] ?? { concurrency: Number.POSITIVE_INFINITY, minSpacingMs: 0 };
    while (s.active >= cfg.concurrency) {
      // S3.2: Check estimated wait UPFRONT before sleeping for maxWaitMs (avoid 5s slot_wait_timeout stall)
      const now = this.now();
      const slotEstWaitMs = s.activeExpectedFreeAt > now ? s.activeExpectedFreeAt - now : 0;
      const tpmEstWaitMs = estTokens > 0 ? this.budgetWaitMs(provider, estTokens, model) : 0;
      const estimatedWaitMs = Math.max(slotEstWaitMs, tpmEstWaitMs);
      if (maxWaitMs <= 0 || estimatedWaitMs > maxWaitMs) {
        throw new LimiterSkipError(
          provider,
          model,
          tpmEstWaitMs > maxWaitMs
            ? `skipped_tpm_wait: ${Math.ceil(tpmEstWaitMs)}ms (max ${maxWaitMs}ms); skipping to next fallback`
            : `slot_wait_timeout (est ${Math.ceil(estimatedWaitMs)}ms > max ${maxWaitMs}ms)`,
        );
      }

      console.info(`[LimiterWait] provider=${provider} model=${model} waitMs=${Math.ceil(estimatedWaitMs)} kind=slot`);
      let timer: any;
      let waiterResolve: (() => void) | null = null;
      try {
        await new Promise<void>((resolve, reject) => {
          waiterResolve = resolve;
          s.waiters.push(resolve);
          timer = setTimeout(() => {
            const idx = s.waiters.indexOf(waiterResolve!);
            if (idx !== -1) s.waiters.splice(idx, 1);
            reject(new LimiterSkipError(provider, model, 'slot_wait_timeout'));
          }, maxWaitMs);
        });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    s.active += 1;
    const isTest = typeof process !== "undefined" && !!process.env.VITEST;
    const effectiveSpacing = isTest ? 0 : cfg.minSpacingMs;
    const spacingWait = s.lastStartAt + effectiveSpacing - this.now();
    if (effectiveSpacing > 0 && spacingWait > 0) {
      console.info(`[LimiterWait] provider=${provider} model=${model} waitMs=${Math.ceil(spacingWait)} kind=slot`);
      await this.sleep(spacingWait);
    }
    s.lastStartAt = this.now();
  }

  private releaseSlot(provider: string): void {
    const s = this.state(provider);
    s.active = Math.max(0, s.active - 1);
    if (s.active === 0) {
      s.activeExpectedFreeAt = 0;
    }
    const next = s.waiters.shift();
    if (next) next();
  }

  async run<T>(req: LimiterRunRequest, fn: () => Promise<T>): Promise<T> {
    const { provider, model, estTokens, agentId } = req;
    if (isRemovedProvider(provider)) {
      throw new LimiterSkipError(provider, model, `${NO_REMAINING_PROVIDER_OUTCOME}: provider '${provider}' was removed from the provider roster`);
    }
    if (!this.isManaged(provider)) return fn();

    const skip = this.getSkipReason(provider, model);
    if (skip) throw new LimiterSkipError(provider, model, skip);

    if (this.exceedsTokenBudgetCapacity(provider, estTokens, model)) {
      // Prompt size is a model-fit result, never a provider-switch reason.
      throw new LimiterSkipError(provider, model, "seat_content_unfit_for_model");
    }

    // S3.2: Compute estimatedWaitMs BEFORE sleeping or waiting for a concurrency slot.
    // If estimatedWaitMs > maxBudgetWait, skip immediately in 0ms instead of stalling 5,000ms.
    const maxBudgetWait = this.getMaxBudgetWaitMs(provider, req.maxBudgetWaitMs);
    const preWait = this.budgetWaitMs(provider, estTokens, model, agentId);
    if (!Number.isFinite(preWait) || preWait >= UNSATISFIABLE_BUDGET_WAIT_MS) {
      throw new LimiterSkipError(provider, model, "seat_content_unfit_for_model");
    }
    if (preWait > maxBudgetWait) {
      throw new LimiterSkipError(
        provider,
        model,
        `skipped_tpm_wait: ${Math.ceil(preWait)}ms (max ${maxBudgetWait}ms); skipping to next fallback`,
      );
    }

    await this.acquireSlot(provider, model, maxBudgetWait, estTokens);
    try {
      const wait = this.budgetWaitMs(provider, estTokens, model, agentId);
      if (!Number.isFinite(wait) || wait >= UNSATISFIABLE_BUDGET_WAIT_MS) {
        throw new LimiterSkipError(provider, model, "seat_content_unfit_for_model");
      }
      if (wait > maxBudgetWait) {
        throw new LimiterSkipError(
          provider,
          model,
          `skipped_tpm_wait: ${Math.ceil(wait)}ms (max ${maxBudgetWait}ms); skipping to next fallback`,
        );
      }
      if (wait > 0) {
        console.info(`[LimiterWait] provider=${provider} model=${model} waitMs=${Math.ceil(wait)} kind=TPM`);
        const s = this.state(provider);
        s.activeExpectedFreeAt = this.now() + wait;
        await this.sleep(wait);
        s.activeExpectedFreeAt = 0;
      }
      const callSkip = this.getSkipReason(provider, model);
      if (callSkip) throw new LimiterSkipError(provider, model, callSkip);
      // Pre-call quota counters (provider and model) increment before the provider call.
      this.recordQuotaRequest(provider, model, this.now());
      this.stats(provider).calls += 1;
      try {
        const out = await fn();
        this.recordSuccess(provider, model);
        if (this.getTokenLimit(provider, model) !== undefined) {
          this.getTokenLog(provider, model).push({
            at: this.now(),
            tokens: estTokens,
            ...(agentId !== undefined ? { agentId } : {}),
          });
        }
        return out;
      } catch (err: any) {
        const msg = err?.message || String(err);
        if (isBadOutputError(err)) {
          // Bad model output does not hurt provider health and must not be retried here.
          this.recordSuccess(provider, model);
          throw err;
        }
        if (err instanceof LimiterSkipError || err?.name === 'LimiterSkipError') {
          // A parked/skipped seat call is not a new provider failure; keep the park reason.
          throw err;
        }
        this.recordFailure(provider, model, msg, true, estTokens);
        throw err;
      }
    } finally {
      this.releaseSlot(provider);
    }
  }

  /** Drop sliding TPM windows only (keep circuits / dead-model marks). Morning clears between games. */
  clearTokenLogs(): void {
    for (const st of this.states.values()) {
      st.tokenLog.length = 0;
    }
    this.modelTokenLogs.clear();
  }

  /** Clears all breaker/budget/cooldown state (tests). */
  reset(): void {
    this.states.clear();
    this.modelTokenLogs.clear();
    this.deadModels.clear();
    this.modelCooldowns.clear();
    this.quotaLogs.clear();
    this.reportStats.clear();
    this.capHitKeys.clear();
    this.billingEligibility.clear();
    this.billingRunScope = null;
    this.parkControllers.clear();
  }
}

export const globalProviderLimiter = new ProviderLimiter();
