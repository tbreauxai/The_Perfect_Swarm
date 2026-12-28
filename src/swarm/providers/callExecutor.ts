import { isBillingOrAuthError, isBadOutputError, isFreeTierZeroLimitError, assessProviderCapacityFailure, extractProviderErrorStatus, is503, isTransientGeminiRetryable, computeGemini503JitterMs } from './limiter.ts';
import type { ProviderCallOptions } from './adapter.ts';
import { createAbortError, getSignalDeadlineAt, throwIfAborted } from '../utils/abort.ts';
import { RUN_CRITIC_STAGE_RESERVE_MS, RUN_AGGREGATION_RESERVE_MS } from '../seatRuntime.ts';
import { getModelCapabilities, getProviderProfile, resolveSeatProfile } from './profiles/registry.ts';
import { getObservedThinkingTokensPerSecond, getSeatOutputCap, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';

/** Tail budget kept for the critic stage and manager/aggregation before any timeout retry. */
export const TIMEOUT_RETRY_RESERVE_MS = RUN_CRITIC_STAGE_RESERVE_MS + RUN_AGGREGATION_RESERVE_MS;

export interface TimeoutRetryBudgetDecision {
  allowed: boolean;
  remainingMs: number;
  neededMs: number;
  reserveMs: number;
  seat: string;
  runId: string;
  estimatedAttemptMs: number;
  observedThinkingTokensPerSecond: number;
  thinkingTokensToFinish: number;
  seatRemainingMs?: number;
}

export interface TimeoutRetryBudgetInput {
  signal?: AbortSignal;
  retryTimeoutMs?: number;
  now?: number;
  seat?: string;
  runId?: string;
  /** Remaining time in the seat's own window, when known. */
  seatRemainingMs?: number;
  /** Observed thinking throughput for this provider/model, in tokens per second. */
  observedThinkingTokensPerSecond?: number;
  observedThinkingRate?: number;
  /** Raw first-attempt observations used to compute the real rate. */
  observedThinkingTokens?: number;
  observedAttemptMs?: number;
  /** Hidden thinking tokens still needed to finish the retry attempt. */
  thinkingTokensToFinish?: number;
  expectedThinkingTokens?: number;
  reserveMs?: number;
}

/**
 * Checks whether one timeout retry fits in the remaining seat/run window. The
 * attempt estimate uses the observed thinking rate and the remaining hidden
 * thinking tokens, not a fixed full-timeout-plus-reserve number.
 */
export function resolveTimeoutRetryBudget(input: TimeoutRetryBudgetInput): TimeoutRetryBudgetDecision | null {
  const runDeadlineAt = getSignalDeadlineAt(input.signal);
  const retryTimeoutMs = Number(input.retryTimeoutMs);
  if (runDeadlineAt === undefined || !Number.isFinite(retryTimeoutMs) || retryTimeoutMs <= 0) return null;
  const now = input.now ?? Date.now();
  const remainingMs = Math.max(0, Math.floor(runDeadlineAt - now));
  const reserveMs = Number.isFinite(Number(input.reserveMs))
    ? Math.max(0, Math.floor(Number(input.reserveMs)))
    : TIMEOUT_RETRY_RESERVE_MS;
  const seatRemainingRaw = Number(input.seatRemainingMs);
  const seatRemainingMs = Number.isFinite(seatRemainingRaw) && seatRemainingRaw >= 0
    ? Math.floor(seatRemainingRaw)
    : undefined;
  const observedTokens = Number(input.observedThinkingTokens);
  const observedAttemptMs = Number(input.observedAttemptMs);
  const measuredRate = observedTokens > 0 && observedAttemptMs > 0
    ? observedTokens / (observedAttemptMs / 1000)
    : 0;
  const explicitRate = Number(input.observedThinkingTokensPerSecond ?? input.observedThinkingRate);
  const observedRate = Number.isFinite(explicitRate) && explicitRate > 0
    ? explicitRate
    : measuredRate;
  const observedThinkingTokensPerSecond = observedRate > 0 ? observedRate : getObservedThinkingTokensPerSecond();
  const expectedRaw = Number(input.thinkingTokensToFinish ?? input.expectedThinkingTokens);
  const thinkingTokensToFinish = Number.isFinite(expectedRaw) && expectedRaw > 0
    ? Math.floor(expectedRaw)
    : 0;
  const estimatedAttemptMs = thinkingTokensToFinish > 0 && observedThinkingTokensPerSecond > 0
    ? Math.ceil((thinkingTokensToFinish / observedThinkingTokensPerSecond) * 1000)
    : Math.ceil(retryTimeoutMs);
  const neededMs = estimatedAttemptMs + reserveMs;
  const usableWindowMs = seatRemainingMs !== undefined ? Math.min(remainingMs, seatRemainingMs) : remainingMs;
  return {
    allowed: usableWindowMs >= neededMs,
    remainingMs,
    neededMs,
    reserveMs,
    estimatedAttemptMs,
    observedThinkingTokensPerSecond: Math.round(observedThinkingTokensPerSecond * 100) / 100,
    thinkingTokensToFinish,
    ...(seatRemainingMs !== undefined ? { seatRemainingMs } : {}),
    seat: String(input.seat || 'unknown'),
    runId: String(input.runId || 'unknown')
  };
}

export const SAME_MODEL_RETRY_GATE_MULTIPLIER = 1.25;
export const LOW_RPD_FALLBACK_THRESHOLD = 50;

export interface SameModelRetryGateInput {
  signal?: AbortSignal;
  now?: number;
  ttftMs?: number;
  neededMs?: number;
  answerMs?: number;
  thinkingTokens?: number;
  answerTokens?: number;
  observedThinkingTokensPerSecond?: number;
  seatRemainingMs?: number;
}

export interface SameModelRetryGateDecision {
  allowed: boolean;
  remainingMs: number;
  ttftMs: number;
  neededMs: number;
  answerMs: number;
  requiredMs: number;
}

/** True when a provider/model daily request cap is <= 50 RPD. */
export function isLowRpdProviderModel(provider?: string, model?: string): boolean {
  const caps = getModelCapabilities(provider, model);
  return typeof caps.requestsPerDay === 'number' && caps.requestsPerDay > 0 && caps.requestsPerDay <= LOW_RPD_FALLBACK_THRESHOLD;
}

/**
 * Stage B same-model retry gate: remaining window must hold
 * ttft + 1.25 * needed + answer. A schema slip or transient 502/503 may retry
 * at most once, and only when this gate passes.
 */
export function resolveSameModelRetryGate(input: SameModelRetryGateInput): SameModelRetryGateDecision {
  const now = input.now ?? Date.now();
  const deadlineAt = getSignalDeadlineAt(input.signal);
  const runRemainingMs = deadlineAt !== undefined ? Math.max(0, Math.floor(deadlineAt - now)) : Number.POSITIVE_INFINITY;
  const seatRemainingRaw = Number(input.seatRemainingMs);
  const seatRemainingMs = Number.isFinite(seatRemainingRaw) && seatRemainingRaw >= 0
    ? Math.floor(seatRemainingRaw)
    : undefined;
  const remainingMs = seatRemainingMs !== undefined ? Math.min(runRemainingMs, seatRemainingMs) : runRemainingMs;
  const rateRaw = Number(input.observedThinkingTokensPerSecond);
  const rate = Number.isFinite(rateRaw) && rateRaw > 0 ? rateRaw : 64;
  const thoughtRaw = Number(input.thinkingTokens);
  const thinkingTokens = Number.isFinite(thoughtRaw) && thoughtRaw > 0 ? Math.floor(thoughtRaw) : 0;
  const answerTokensRaw = Number(input.answerTokens);
  const answerTokens = Number.isFinite(answerTokensRaw) && answerTokensRaw > 0 ? Math.floor(answerTokensRaw) : 0;
  const neededRaw = Number(input.neededMs);
  const neededMs = Number.isFinite(neededRaw) && neededRaw >= 0
    ? Math.floor(neededRaw)
    : Math.ceil((thinkingTokens / rate) * 1000);
  const answerRaw = Number(input.answerMs);
  const answerMs = Number.isFinite(answerRaw) && answerRaw >= 0
    ? Math.floor(answerRaw)
    : Math.ceil((answerTokens / rate) * 1000);
  const ttftRaw = Number(input.ttftMs);
  const ttftMs = Number.isFinite(ttftRaw) && ttftRaw >= 0 ? Math.floor(ttftRaw) : 0;
  const requiredMs = Math.ceil(ttftMs + SAME_MODEL_RETRY_GATE_MULTIPLIER * neededMs + answerMs);
  return {
    allowed: remainingMs >= requiredMs,
    remainingMs,
    ttftMs,
    neededMs,
    answerMs,
    requiredMs
  };
}

// Test-facing aliases derived from the provider profiles.
const RETRY_PROFILE = getProviderProfile('gemini').retry;
export const MAX_CALL_ATTEMPTS = RETRY_PROFILE.maxAttempts;
export const RETRY_429_MAX_WAIT_MS = RETRY_PROFILE.retry429MaxWaitMs;
export const RETRY_429_JITTER_MIN_MS = RETRY_PROFILE.retry429JitterMinMs;
export const RETRY_429_JITTER_MAX_MS = RETRY_PROFILE.retry429JitterMaxMs;

export type CallFailureKind =
  | 'abort'
  | 'timeout'
  | 'format_rejection'
  | 'alias_eligible'
  | 'rate_limit'
  | 'transient'
  | 'bad_output'
  | 'max_tokens'
  | 'empty_completion'
  | 'reasoning_exhausted'
  | 'billing_auth'
  | 'fatal'
  | 'fit'
  | 'limiter_skip'
  | 'unknown';

export interface CallFailure {
  kind: CallFailureKind;
  status: number | null;
  message: string;
  timeout: boolean;
  formatRejection: boolean;
  aliasEligible: boolean;
  rateLimit: boolean;
  rateLimit429: boolean;
  capacity: boolean;
  transient: boolean;
  badOutput: boolean;
  maxTokens: boolean;
  emptyCompletion: boolean;
  reasoningExhausted: boolean;
  parseFailure: boolean;
  truncatedJson: boolean;
  billingOrAuth: boolean;
  fatal: boolean;
  fit: boolean;
  promptSize: boolean;
  capOrTpm: boolean;
  limiterSkip: boolean;
  abort: boolean;
  retryAfterMs: number | null;
  error: any;
}

export interface CallFailureContext {
  provider?: string;
  role?: string;
  signal?: AbortSignal;
  isJson?: boolean;
}

export interface CallPolicy {
  provider: string;
  maxAttempts: number;
  timeoutRetry: boolean;
  formatDowngrade: boolean;
  retry429: boolean;
  retry429MaxWaitMs: number;
  transientRetry: boolean;
  transientBackoffMs: number;
  transientBackoffKind: 'fixed' | 'gemini_jitter';
  retry429JitterMinMs: number;
  retry429JitterMaxMs: number;
  aliasFallbackModel?: string;
  /** Allow one request-shape retry (stream_options / extra-body field) even when noRetry is set. */
  shapeRetry?: boolean;
}

export interface ResolveCallPolicyInput {
  provider: string;
  role?: string;
  noRetry?: boolean;
  timeoutRetry?: boolean;
  formatDowngrade?: boolean;
  retry429?: boolean;
  transientRetry?: boolean;
  aliasFallbackModel?: string;
}

export function resolveCallPolicy(input: ResolveCallPolicyInput): CallPolicy {
  const provider = String(input.provider || '').trim().toLowerCase();
  const singleAttempt = Boolean(input.noRetry || input.role === 'billing-preflight' || provider === 'billing-preflight');
  const retryProfile = resolveSeatProfile(provider, undefined, { role: input.role }).retry;
  if (singleAttempt) {
    return {
      provider,
      maxAttempts: 1,
      timeoutRetry: false,
      formatDowngrade: false,
      // Any 429/quota is a run-level park signal for the provider, never a
      // same-provider backoff retry inside the same run.
      retry429: false,
      retry429MaxWaitMs: retryProfile.retry429MaxWaitMs,
      transientRetry: false,
      transientBackoffMs: retryProfile.transientBackoffMs,
      transientBackoffKind: retryProfile.transientBackoffKind,
      retry429JitterMinMs: retryProfile.retry429JitterMinMs,
      retry429JitterMaxMs: retryProfile.retry429JitterMaxMs
    };
  }
  const maxAttempts = retryProfile.maxAttempts;
  const timeoutRetry = input.timeoutRetry ?? retryProfile.timeoutRetry;
  return {
    provider,
    maxAttempts,
    timeoutRetry,
    formatDowngrade: input.formatDowngrade !== false && retryProfile.formatDowngrade,
    // Any 429/quota is a run-level park signal for the provider, never a
    // same-provider backoff retry inside the same run.
    retry429: retryProfile.retry429,
    retry429MaxWaitMs: retryProfile.retry429MaxWaitMs,
    transientRetry: input.transientRetry !== false && retryProfile.transientRetry,
    transientBackoffMs: retryProfile.transientBackoffMs,
    transientBackoffKind: retryProfile.transientBackoffKind,
    retry429JitterMinMs: retryProfile.retry429JitterMinMs,
    retry429JitterMaxMs: retryProfile.retry429JitterMaxMs,
    ...(input.aliasFallbackModel ? { aliasFallbackModel: input.aliasFallbackModel } : {})
  };
}

function asMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  return String((error as any)?.message || error || '');
}

export function classifyCallFailure(error: unknown, context: CallFailureContext = {}): CallFailure {
  const err: any = error;
  const message = asMessage(error);
  const lower = message.toLowerCase();
  const provider = String(context.provider || '').trim().toLowerCase();

  const aborted = Boolean(context.signal?.aborted) || (err?.name === 'AbortError' && !Boolean(err?.timeoutAbort));
  const timeout = !aborted && Boolean(
    err?.timeoutAbort === true ||
    err?.name === 'TimeoutError' ||
    err?.reason === 'timeout' ||
    /\[TIMEOUT\]|timed out|timeout/i.test(message)
  );

  const badOutput = isBadOutputError(error);
  const truncatedReasonSignal = Boolean(
    err?.reason === 'max_tokens' ||
    err?.reason === 'incomplete_stream' ||
    /\[PARSE_FAILED:(?:max_tokens|incomplete_stream)\]|\[MAX_TOKENS\]|MAX_TOKENS/i.test(message) ||
    /^MAX_TOKENS$/i.test(String(err?.finishReason || ''))
  );
  const truncatedOutput = Boolean(
    truncatedReasonSignal ||
    err?.truncatedJson === true ||
    /truncat(?:ed|ion)/i.test(message)
  );
  // Parser-level truncated JSON is retried as truncated_json; only an explicit
  // max-token/stream truncation signal is a seat model cap failure.
  const maxTokens = truncatedReasonSignal;
  const reasoningExhausted = Boolean(
    err?.reason === 'reasoning_exhausted' ||
    err?.emptyAtLength === true ||
    /\[EMPTY_REASONING\]/i.test(message)
  );
  const emptyCompletion = !reasoningExhausted && /EMPTY_COMPLETION/i.test(message);
  const parseFailure = Boolean(err?.parseFailed) || /\[PARSE_FAILED:(?:unparsed_json|max_tokens|incomplete_stream)\]/i.test(message);
  const truncatedJson = !emptyCompletion && (truncatedOutput || (parseFailure && (
    Boolean(err?.truncatedJson) ||
    err?.reason === 'max_tokens' ||
    /\[PARSE_FAILED:max_tokens\]/i.test(message)
  )));

  const fit = err?.name === 'SeatContentFitError' || lower.includes('seat_content_unfit_for_model');
  const limiterSkip = message.includes('[LIMITER_SKIP]');
  const promptSize = /prompt_exceeds_provider_limit|too many tokens|context.*(?:length|limit)/i.test(message);
  const capOrTpm = /prompt_exceeds_provider_limit|manager_fallback_evidence_loss|groq_short_prompt_only|skipped_tpm_wait|token budget remaining|exceeds.*(?:limit|budget|capacity)|context.*(?:length|limit)|too many tokens/i.test(message);

  const rawStatus = badOutput ? null : extractProviderErrorStatus(error);
  const status = rawStatus;
  const billingInfo = isBillingOrAuthError(error);
  const billingOrAuth = Boolean(billingInfo.match);
  const zeroLimit = isFreeTierZeroLimitError(message);
  const aliasEligible = Boolean(status === 404 && /nvidia/i.test(message) && (!provider || provider === 'openrouter'));

  const capacityAssessment = badOutput
    ? { capacity: false, status, kind: 'other' as const, reason: null }
    : assessProviderCapacityFailure(provider, error);
  const rateLimit429 = Boolean(!badOutput && !timeout && !fit && !limiterSkip && (status === 429 || /RATE_LIMIT_429|\b429\b|RESOURCE_EXHAUSTED|quota/i.test(message)));
  const rateLimit = Boolean(rateLimit429 || capacityAssessment.kind === 'rate_limit');
  // A 429, quota/rate-limit, or truncated output is never a response-format rejection.
  const formatRejection = Boolean(
    !badOutput && !truncatedOutput && !maxTokens && !rateLimit && status !== 429 && (
      err?.formatRejection === true ||
      (status === 400 && (Boolean(context.isJson) || /response_format|responsemimetype|json_schema|responseformat/i.test(message)) &&
        /response_format|responsemimetype|json_schema|responseformat|unsupported parameter|invalid_argument.*(?:format|schema)|(?:format|schema).*(?:reject|unsupported|not supported)/i.test(message))
    )
  );
  const capacity = Boolean(capacityAssessment.capacity && !billingOrAuth && !formatRejection);

  // Stage B: transient same-model retries are limited to HTTP 502/503 (or an
  // untagged overloaded signal). Gemini 500 is no longer retried on the same model.
  const transientSignal = Boolean(
    !badOutput && !timeout && !formatRejection && !billingOrAuth && !aliasEligible && !fit && !limiterSkip && !promptSize &&
    (status === 502 || status === 503 || (status === null && is503(message)))
  );
  const transient = transientSignal;

  const fatal = Boolean(
    !badOutput && !truncatedOutput && !maxTokens && !timeout && !aborted &&
    (billingOrAuth ||
      status === 400 || status === 401 || status === 402 || status === 403 || status === 404 ||
      /model_decommissioned|api key not valid|invalid api key|not found|does not exist|unsupported model/i.test(message))
  );

  const retryAfterRaw = err?.retryAfterMs;
  const retryAfterMs = typeof retryAfterRaw === 'number' && Number.isFinite(retryAfterRaw)
    ? Math.max(0, Math.round(retryAfterRaw))
    : null;

  let kind: CallFailureKind = 'unknown';
  if (aborted) kind = 'abort';
  else if (timeout) kind = 'timeout';
  else if (reasoningExhausted) kind = 'reasoning_exhausted';
  else if (emptyCompletion) kind = 'empty_completion';
  else if (maxTokens) kind = 'max_tokens';
  else if (fit) kind = 'fit';
  else if (limiterSkip) kind = 'limiter_skip';
  else if (billingOrAuth) kind = 'billing_auth';
  else if (rateLimit) kind = 'rate_limit';
  else if (aliasEligible) kind = 'alias_eligible';
  else if (formatRejection) kind = 'format_rejection';
  else if (transient) kind = 'transient';
  else if (badOutput) kind = 'bad_output';
  else if (fatal) kind = 'fatal';

  return {
    kind,
    status,
    message,
    timeout,
    formatRejection,
    aliasEligible,
    rateLimit,
    rateLimit429,
    capacity,
    transient,
    badOutput,
    maxTokens,
    emptyCompletion,
    reasoningExhausted,
    parseFailure,
    truncatedJson,
    billingOrAuth,
    fatal,
    fit,
    promptSize,
    capOrTpm,
    limiterSkip,
    abort: aborted,
    retryAfterMs,
    error
  };
}

export type CallRetryKind = 'alias' | 'format' | 'timeout' | 'rate_limit' | 'transient';

export interface CallRetryDecision {
  kind: CallRetryKind;
  delayMs: number;
}

export interface ExecuteProviderCallArgs<T, D = any> {
  options?: ProviderCallOptions;
  policy: CallPolicy;
  /** Request timeout of one retry attempt, used to check the remaining run budget. */
  retryTimeoutMs?: number;
  initialDirective: D;
  attempt: (directive: D, attempt: number) => Promise<T>;
  advanceDirective?: (directive: D, retryKind: CallRetryKind, policy: CallPolicy, error?: unknown) => D;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (info: { kind: CallRetryKind; attempt: number; delayMs: number; error: unknown; directive: D }) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sleepWithAbort(ms: number, sleep: (ms: number) => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (!signal) {
    await sleep(ms);
    return;
  }
  throwIfAborted(signal);
  let timer: any;
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(createAbortError('Run aborted')), Math.max(1, ms + 50));
        onAbort = () => reject(createAbortError('Run aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function chooseRetry(
  failure: CallFailure,
  policy: CallPolicy,
  attempt: number,
  random: () => number,
  guards?: { lowRpdWithFallback?: boolean; transientAllowed?: boolean }
): CallRetryDecision | null {
  if (failure.abort || attempt >= policy.maxAttempts) return null;
  // Stage B: zero same-model retry for exhausted/length-zero/timeout/429/401-403
  // classes and for a <=50 RPD provider when a fallback target exists.
  if (failure.badOutput || failure.maxTokens || failure.emptyCompletion || failure.reasoningExhausted || failure.fit || failure.limiterSkip) return null;
  if (failure.rateLimit || failure.rateLimit429 || failure.status === 429) return null;
  if (failure.status === 401 || failure.status === 402 || failure.status === 403) return null;
  if (guards?.lowRpdWithFallback) return null;
  if (failure.aliasEligible && policy.aliasFallbackModel) {
    return { kind: 'alias', delayMs: 0 };
  }
  const shapeRetryField = (failure.error as any)?.retryStripField;
  const formatAllowed = shapeRetryField
    ? Boolean(policy.shapeRetry)
    : Boolean(policy.formatDowngrade);
  if (failure.formatRejection && formatAllowed && failure.status !== 429 && !failure.rateLimit && !failure.rateLimit429) {
    return { kind: 'format', delayMs: 0 };
  }
  const streamTimeoutKind = String((failure.error as any)?.streamTimeoutKind || '');
  if (streamTimeoutKind === 'first_chunk' || streamTimeoutKind === 'chunk_idle') return null;
  if (failure.timeout && policy.timeoutRetry && !(failure.error as any)?.streamNoRetryTimeout) {
    return { kind: 'timeout', delayMs: 0 };
  }
  if (failure.transient && policy.transientRetry && guards?.transientAllowed !== false) {
    const delayMs = policy.transientBackoffKind === 'gemini_jitter'
      ? computeGemini503JitterMs(() => Math.min(0.999999999, Math.max(0, random())))
      : policy.transientBackoffMs;
    return { kind: 'transient', delayMs };
  }
  return null;
}

export interface SeatPageAttemptBudgetLike {
  limit: number;
  used: number;
  failures?: string[];
}

export async function executeProviderCall<T, D = any>(args: ExecuteProviderCallArgs<T, D>): Promise<T> {
  const { policy, attempt, initialDirective, advanceDirective, random = Math.random, sleep = defaultSleep } = args;
  const signal = args.options?.signal;
  const pageBudget = ((args.options?.config as any)?.__seatPageAttemptBudget || null) as SeatPageAttemptBudgetLike | null;
  let directive = initialDirective;
  let timeoutRetried = false;
  let lastFailure: CallFailure | null = null;
  let lastError: unknown;

  for (let attemptNumber = 1; attemptNumber <= Math.max(1, policy.maxAttempts); attemptNumber++) {
    throwIfAborted(signal);
    const attemptStartedAt = Date.now();
    try {
      return await attempt(directive, attemptNumber);
    } catch (error: any) {
      if (signal?.aborted) {
        throw createAbortError('Run aborted');
      }
      const failure = classifyCallFailure(error, { provider: policy.provider, signal });
      lastFailure = failure;
      lastError = error;
      if (failure.abort) throw error;

      const options = args.options;
      const config = (options?.config || {}) as Record<string, any>;
      const lowRpdWithFallback = Boolean(options?.hasFallbackTarget) && isLowRpdProviderModel(policy.provider, options?.modelName);
      let transientAllowed = true;
      if (failure.transient) {
        const seatCap = getSeatOutputCap(
          policy.provider,
          options?.modelName,
          options?.role,
          options?.agentId,
          {
            visibleAnswerCap: resolveVisibleAnswerCap(config),
            thinkingLevel: resolveSeatThinkingLevel(config, {
              provider: policy.provider,
              model: options?.modelName,
              seat: options?.agentId,
              role: options?.role
            })
          }
        );
        const observedRate = getObservedThinkingTokensPerSecond(policy.provider, options?.modelName);
        const expectedThinkingTokens = Number(config.__seatThinkingReserveTokens);
        const thinkingTokens = Number.isFinite(expectedThinkingTokens) && expectedThinkingTokens > 0
          ? expectedThinkingTokens
          : seatCap.thinkingTokens;
        const ttftCandidate = Number(error?.ttftMs ?? error?.timeToFirstTokenMs);
        const ttftMs = Number.isFinite(ttftCandidate) && ttftCandidate >= 0
          ? ttftCandidate
          : Math.max(0, Date.now() - attemptStartedAt);
        const gate = resolveSameModelRetryGate({
          signal,
          now: Date.now(),
          ttftMs,
          thinkingTokens,
          answerTokens: seatCap.answerTokens,
          observedThinkingTokensPerSecond: observedRate,
          seatRemainingMs: Number(error?.seatRemainingMs) || undefined
        });
        if (!gate.allowed) {
          transientAllowed = false;
          console.warn(
            `[retry-gate] seat=${String(config.seatName || options?.agentId || options?.role || 'unknown')} provider=${policy.provider} model=${options?.modelName || 'unknown'} retry skipped reason=window requiredMs=${gate.requiredMs} remainingMs=${gate.remainingMs} ttftMs=${gate.ttftMs} neededMs=${gate.neededMs} answerMs=${gate.answerMs} runId=${String(options?.runId || 'unknown')}`
          );
        }
      }
      if (lowRpdWithFallback) {
        console.warn(
          `[retry-gate] seat=${String(config.seatName || options?.agentId || options?.role || 'unknown')} provider=${policy.provider} model=${options?.modelName || 'unknown'} retry skipped reason=low_rpd_with_fallback runId=${String(options?.runId || 'unknown')}`
        );
      }

      const retry = chooseRetry(failure, policy, attemptNumber, random, { lowRpdWithFallback, transientAllowed });
      if (
        retry &&
        pageBudget &&
        Number.isFinite(Number(pageBudget.limit)) &&
        Number.isFinite(Number(pageBudget.used)) &&
        pageBudget.used >= pageBudget.limit
      ) {
        // No model attempt remains in this seat page budget: surface the provider failure.
        if (error && typeof error === 'object') {
          (error as any).seatPageBudgetExhausted = true;
        }
        throw error;
      }
      if (retry?.kind === 'timeout') {
        const options = args.options;
        const config = (options?.config || {}) as Record<string, any>;
        const seatCap = getSeatOutputCap(
          policy.provider,
          options?.modelName,
          options?.role,
          options?.agentId,
          {
            visibleAnswerCap: resolveVisibleAnswerCap(config),
            thinkingLevel: resolveSeatThinkingLevel(config, {
              provider: policy.provider,
              model: options?.modelName,
              seat: options?.agentId,
              role: options?.role
            })
          }
        );
        const expectedThinkingTokens = Number(config.__seatThinkingReserveTokens);
        const budget = resolveTimeoutRetryBudget({
          signal,
          retryTimeoutMs: args.retryTimeoutMs,
          now: Date.now(),
          seat: String(config.seatName || options?.agentId || options?.role || ''),
          runId: options?.runId,
          seatRemainingMs: Number((error as any)?.seatRemainingMs) || undefined,
          observedThinkingTokens: Number((error as any)?.observedThinkingTokens) || undefined,
          observedAttemptMs: Number((error as any)?.observedAttemptMs) || undefined,
          thinkingTokensToFinish: Number.isFinite(expectedThinkingTokens) && expectedThinkingTokens > 0
            ? expectedThinkingTokens
            : seatCap.thinkingTokens,
          observedThinkingTokensPerSecond: getObservedThinkingTokensPerSecond(policy.provider, options?.modelName)
        });
        if (budget && !budget.allowed) {
          if (error && typeof error === 'object') {
            (error as any).timeoutRetrySkippedForBudget = true;
            (error as any).reason = (error as any).reason || 'timeout';
          }
          console.warn(
            `[retry-budget] seat=${budget.seat} retry skipped remainingMs=${budget.remainingMs} seatRemainingMs=${budget.seatRemainingMs ?? 'unknown'} neededMs=${budget.neededMs} estimatedAttemptMs=${budget.estimatedAttemptMs} thinkingRate=${budget.observedThinkingTokensPerSecond} thinkingTokens=${budget.thinkingTokensToFinish} runId=${budget.runId}`
          );
          throw error;
        }
      }
      if (!retry) {
        if (failure.kind === 'timeout' && timeoutRetried && error && typeof error === 'object') {
          if (policy.provider === 'gemini') (error as any).retryAttempted = true;
          (error as any).reason = (error as any).reason || 'timeout';
        }
        throw error;
      }

      if (retry.kind === 'timeout') timeoutRetried = true;
      if (pageBudget && typeof pageBudget.used === 'number') {
        pageBudget.used += 1;
      }
      if (retry.delayMs > 0) {
        await sleepWithAbort(retry.delayMs, sleep, signal);
      }
      if (advanceDirective) {
        directive = advanceDirective(directive, retry.kind, policy, error);
      }
      args.onRetry?.({ kind: retry.kind, attempt: attemptNumber, delayMs: retry.delayMs, error, directive });
    }
  }

  if (lastFailure?.kind === 'timeout' && timeoutRetried && lastError && typeof lastError === 'object') {
    if (policy.provider === 'gemini') (lastError as any).retryAttempted = true;
    (lastError as any).reason = (lastError as any).reason || 'timeout';
  }
  throw lastError;
}
