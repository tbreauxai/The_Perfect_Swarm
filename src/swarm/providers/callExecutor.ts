import { isBillingOrAuthError, isBadOutputError, isFreeTierZeroLimitError, assessProviderCapacityFailure, extractProviderErrorStatus, is503, isTransientGeminiRetryable, computeGemini503JitterMs, RETRY_503_BACKOFF_MS } from './limiter.ts';
import type { ProviderCallOptions } from './adapter.ts';
import { createAbortError, throwIfAborted } from '../utils/abort.ts';

export const MAX_CALL_ATTEMPTS = 2;
export const RETRY_429_MAX_WAIT_MS = 8_000;
export const RETRY_429_JITTER_MIN_MS = 200;
export const RETRY_429_JITTER_MAX_MS = 800;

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
  const maxAttempts = singleAttempt ? 1 : MAX_CALL_ATTEMPTS;
  const timeoutRetry = !singleAttempt && (input.timeoutRetry ?? provider === 'gemini');
  return {
    provider,
    maxAttempts,
    timeoutRetry,
    formatDowngrade: !singleAttempt && input.formatDowngrade !== false,
    retry429: !singleAttempt && input.retry429 !== false,
    retry429MaxWaitMs: RETRY_429_MAX_WAIT_MS,
    transientRetry: !singleAttempt && input.transientRetry !== false,
    transientBackoffMs: RETRY_503_BACKOFF_MS,
    transientBackoffKind: provider === 'gemini' ? 'gemini_jitter' : 'fixed',
    retry429JitterMinMs: RETRY_429_JITTER_MIN_MS,
    retry429JitterMaxMs: RETRY_429_JITTER_MAX_MS,
    ...(!singleAttempt && input.aliasFallbackModel ? { aliasFallbackModel: input.aliasFallbackModel } : {})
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
  const maxTokens = Boolean(
    err?.reason === 'max_tokens' ||
    /\[PARSE_FAILED:max_tokens\]/i.test(message) ||
    /\[MAX_TOKENS\]/i.test(message) ||
    /^MAX_TOKENS$/i.test(String(err?.finishReason || ''))
  );
  const emptyCompletion = /EMPTY_COMPLETION/i.test(message);
  const parseFailure = Boolean(err?.parseFailed) || /\[PARSE_FAILED:(?:unparsed_json|max_tokens)\]/i.test(message);
  const truncatedJson = !emptyCompletion && parseFailure && (
    Boolean(err?.truncatedJson) ||
    err?.reason === 'max_tokens' ||
    /\[PARSE_FAILED:max_tokens\]/i.test(message)
  );

  const fit = err?.name === 'SeatContentFitError' || lower.includes('seat_content_unfit_for_model');
  const limiterSkip = message.includes('[LIMITER_SKIP]');
  const promptSize = /prompt_exceeds_provider_limit|too many tokens|context.*(?:length|limit)/i.test(message);
  const capOrTpm = /prompt_exceeds_provider_limit|manager_fallback_evidence_loss|groq_short_prompt_only|skipped_tpm_wait|token budget remaining|exceeds.*(?:limit|budget|capacity)|context.*(?:length|limit)|too many tokens/i.test(message);

  const rawStatus = badOutput ? null : extractProviderErrorStatus(error);
  const status = rawStatus;
  const billingInfo = isBillingOrAuthError(error);
  const billingOrAuth = Boolean(billingInfo.match);
  const zeroLimit = isFreeTierZeroLimitError(message);
  const formatRejection = Boolean(
    !badOutput && (
      err?.formatRejection === true ||
      (status === 400 && (Boolean(context.isJson) || /response_format|responsemimetype|json_schema|responseformat/i.test(message)) &&
        /response_format|responsemimetype|json_schema|responseformat|unsupported parameter|invalid_argument.*(?:format|schema)|(?:format|schema).*(?:reject|unsupported|not supported)/i.test(message))
    )
  );
  const aliasEligible = Boolean(status === 404 && /nvidia/i.test(message) && (!provider || provider === 'openrouter'));

  const capacityAssessment = badOutput
    ? { capacity: false, status, kind: 'other' as const, reason: null }
    : assessProviderCapacityFailure(provider, error);
  const rateLimit429 = Boolean(!badOutput && !timeout && !fit && !limiterSkip && (status === 429 || /RATE_LIMIT_429|\b429\b|RESOURCE_EXHAUSTED|quota exceeded/i.test(message)));
  const capacity = Boolean(capacityAssessment.capacity && !billingOrAuth && !formatRejection);
  const rateLimit = Boolean(rateLimit429 || capacityAssessment.kind === 'rate_limit');

  const transientSignal = Boolean(
    !badOutput && !timeout && !formatRejection && !billingOrAuth && !aliasEligible && !fit && !limiterSkip && !promptSize &&
    (status === 503 || (provider === 'gemini' ? (status === 500 || isTransientGeminiRetryable(message)) : is503(message)))
  );
  const transient = transientSignal;

  const fatal = Boolean(
    !badOutput && !timeout && !aborted &&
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
  else if (emptyCompletion) kind = 'empty_completion';
  else if (maxTokens) kind = 'max_tokens';
  else if (fit) kind = 'fit';
  else if (limiterSkip) kind = 'limiter_skip';
  else if (formatRejection) kind = 'format_rejection';
  else if (aliasEligible) kind = 'alias_eligible';
  else if (billingOrAuth) kind = 'billing_auth';
  else if (rateLimit) kind = 'rate_limit';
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

export interface ProviderFailureBudget {
  readonly maxFailures: number;
  recordFailure(key: string): { failures: number; exhausted: boolean };
  getFailures(key: string): number;
  park(key: string): void;
  isParked(key: string): boolean;
  reset(): void;
}

export function createProviderFailureBudget(options: { maxFailures?: number } = {}): ProviderFailureBudget {
  const maxFailures = Math.max(1, Math.trunc(options.maxFailures ?? 2));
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
    }
  };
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
  const maxAttempts = Math.max(1, input.maxAttempts ?? 2);
  const provider = String(input.provider || '').trim().toLowerCase();
  const hasNextProvider = Boolean(input.hasNextProvider);
  const backupReady = input.backupReady === undefined ? hasNextProvider : Boolean(input.backupReady);
  const transientRateLimitOrSkip = Boolean(
    input.transientRateLimitOrSkip ??
    (failure.capacity || failure.rateLimit429 || failure.limiterSkip)
  );
  const parkModel = Boolean(failure.maxTokens || failure.emptyCompletion);
  const hasNonGeminiFallback = input.hasNonGeminiFallback === undefined
    ? hasNextProvider
    : Boolean(input.hasNonGeminiFallback);
  const skipGeminiSiblings = Boolean(
    provider === 'gemini' &&
    (input.projectWideGeminiFailure || (failure.timeout && hasNonGeminiFallback))
  );
  const cooldownEligible = Boolean(
    !failure.abort &&
    !failure.timeout &&
    !failure.badOutput &&
    !failure.maxTokens &&
    !failure.emptyCompletion &&
    !failure.fit &&
    !failure.promptSize &&
    failure.kind !== 'limiter_skip'
  );

  const base = {
    retryDelayMs: 0,
    skipGeminiSiblings,
    parkModel,
    cooldownEligible,
    failoverEvent: false
  };

  if (failure.abort) {
    return { ...base, action: 'stop', reason: 'abort' };
  }
  if (input.validationRetryKind && !input.noRetry && input.attempt < maxAttempts) {
    return { ...base, action: 'retry', reason: 'validation_retry' };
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
      failoverEvent: true
    };
  }
  return {
    ...base,
    action: 'stop',
    reason: failure.fatal ? 'fatal' : (hasNextProvider ? 'no_backup' : 'no_backup')
  };
}

export interface ExecuteProviderCallArgs<T, D = any> {
  options?: ProviderCallOptions;
  policy: CallPolicy;
  initialDirective: D;
  attempt: (directive: D, attempt: number) => Promise<T>;
  advanceDirective?: (directive: D, retryKind: CallRetryKind, policy: CallPolicy) => D;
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
  random: () => number
): CallRetryDecision | null {
  if (failure.abort || attempt >= policy.maxAttempts) return null;
  if (failure.badOutput || failure.maxTokens || failure.emptyCompletion || failure.fit || failure.limiterSkip) return null;
  if (failure.aliasEligible && policy.aliasFallbackModel) {
    return { kind: 'alias', delayMs: 0 };
  }
  if (failure.formatRejection && policy.formatDowngrade) {
    return { kind: 'format', delayMs: 0 };
  }
  if (failure.timeout && policy.timeoutRetry) {
    return { kind: 'timeout', delayMs: 0 };
  }
  const canRetry429 = Boolean(
    policy.retry429 &&
    !failure.billingOrAuth &&
    !failure.maxTokens &&
    !failure.emptyCompletion &&
    (failure.status === 429 || failure.rateLimit429 || failure.kind === 'rate_limit') &&
    typeof failure.retryAfterMs === 'number' &&
    failure.retryAfterMs > 0 &&
    failure.retryAfterMs <= policy.retry429MaxWaitMs
  );
  if (canRetry429) {
    const jitterRange = Math.max(0, policy.retry429JitterMaxMs - policy.retry429JitterMinMs);
    const clampedRandom = Math.min(0.999999999, Math.max(0, random()));
    const jitter = policy.retry429JitterMinMs + Math.floor(clampedRandom * (jitterRange + 1));
    return { kind: 'rate_limit', delayMs: (failure.retryAfterMs as number) + jitter };
  }
  if (failure.transient && policy.transientRetry) {
    const delayMs = policy.transientBackoffKind === 'gemini_jitter'
      ? computeGemini503JitterMs(() => Math.min(0.999999999, Math.max(0, random())))
      : policy.transientBackoffMs;
    return { kind: 'transient', delayMs };
  }
  return null;
}

export async function executeProviderCall<T, D = any>(args: ExecuteProviderCallArgs<T, D>): Promise<T> {
  const { policy, attempt, initialDirective, advanceDirective, random = Math.random, sleep = defaultSleep } = args;
  const signal = args.options?.signal;
  let directive = initialDirective;
  let timeoutRetried = false;
  let lastFailure: CallFailure | null = null;
  let lastError: unknown;

  for (let attemptNumber = 1; attemptNumber <= Math.max(1, policy.maxAttempts); attemptNumber++) {
    throwIfAborted(signal);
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

      const retry = chooseRetry(failure, policy, attemptNumber, random);
      if (!retry) {
        if (failure.kind === 'timeout' && timeoutRetried && error && typeof error === 'object') {
          if (policy.provider === 'gemini') (error as any).retryAttempted = true;
          (error as any).reason = (error as any).reason || 'timeout';
        }
        throw error;
      }

      if (retry.kind === 'timeout') timeoutRetried = true;
      if (retry.delayMs > 0) {
        await sleepWithAbort(retry.delayMs, sleep, signal);
      }
      if (advanceDirective) {
        directive = advanceDirective(directive, retry.kind, policy);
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
