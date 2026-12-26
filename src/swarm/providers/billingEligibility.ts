import type { ProviderCallOptions } from './adapter.ts';
import { BILLING_PREFLIGHT_TIMEOUT_MS } from './adapter.ts';
import type { GoogleGenAI } from '@google/genai';
import {
    PROVIDER_ROSTER,
    extractProviderErrorStatus,
    globalProviderLimiter,
} from './limiter.ts';
import { ProviderRegistry } from './registry.ts';
import { combineAbortSignals } from '../utils/abort.ts';

export type BillingPreflightDecision =
    | 'eligible'
    | 'billing_failure'
    | 'auth_failure'
    | 'preflight_unavailable'
    | 'preflight_pending'
    | 'exempt';

export interface BillingEligibilityResult {
    ok: boolean;
    status: number | null;
    reason: string | null;
    billingFailure: boolean;
    unavailable?: boolean;
    exempt?: boolean;
    cached?: boolean;
    decision: BillingPreflightDecision;
    errorCode: string | null;
    elapsedMs: number;
    /** True when this preflight result blocks/skips the provider for the rest of the run. */
    blocking?: boolean;
}

const BILLING_CODE_2314_RE =
    /"code"\s*:\s*"?2314"?|\\?"code\\?"\s*:\s*\\?"?2314\\?"?|\bcode[\s:=]+2314\b|billing_no_api_budget_configured|you need a subscription to access this api/i;

interface PreflightCacheEntry {
    promise: Promise<BillingEligibilityResult>;
    settled?: BillingEligibilityResult;
}

/** Per-run preflight cache: one result per provider per run, shared by all seats. */
const runPreflightCache = new WeakMap<object, Map<string, PreflightCacheEntry>>();
/** Fallback scope for direct helper calls that do not supply a run object. */
const fallbackRunScope: object = {};

export function extractBillingErrorCode(errOrMsg: unknown): string | null {
    if (!errOrMsg) return null;
    const obj = typeof errOrMsg === 'object' ? (errOrMsg as Record<string, any>) : null;
    const directCode = obj?.code ?? obj?.error?.code ?? obj?.response?.data?.code;
    if (directCode !== undefined && directCode !== null && String(directCode).trim()) {
        return String(directCode).trim();
    }
    const msg = typeof errOrMsg === 'string' ? errOrMsg : String(obj?.message || errOrMsg || '');
    const codeMatch = msg.match(/"code"\s*:\s*"?([A-Za-z0-9_.-]+)"?/i)
        || msg.match(/\bcode[\s:=]+([A-Za-z0-9_.-]+)/i);
    if (codeMatch?.[1]) return codeMatch[1];
    if (/billing_no_api_budget_configured/i.test(msg)) return '2314';
    return null;
}

function classifyPreflightDenial(
    status: number | null,
    errorCode: string | null,
    message: string,
): 'billing' | 'auth' | null {
    if (status === 402) return 'billing';
    if (errorCode && /^2314$/i.test(errorCode.trim())) return 'billing';
    if (BILLING_CODE_2314_RE.test(message || '')) return 'billing';
    if (status === 401 || status === 403) return 'auth';
    return null;
}

function logPreflight(
    provider: string,
    status: number | null,
    errorCode: string | null,
    elapsedMs: number,
    decision: BillingPreflightDecision,
    cached: boolean,
    blocked: boolean,
): void {
    const blocking =
        blocked ||
        decision === 'billing_failure' ||
        decision === 'auth_failure';
    console.info(
        `[BillingPreflight] provider=${provider} status=${status ?? 'none'} code=${errorCode ?? 'none'} elapsedMs=${elapsedMs} decision=${decision}${cached ? ' cached=true' : ''} blocking=${blocking ? 'true' : 'false'}`,
    );
}

/**
 * A Gemini preflight timeout/unavailable result must not let the seat burn the
 * 120s first-chunk timeout. Park Gemini for the run at once and report blocking=true
 * so the in-flight call aborts and the seat fails over to its next provider.
 */
function blockGeminiOnPreflightUnavailable(
    provider: string,
    status: number | null,
    message: string,
): { blocking: boolean; reason: string } | null {
    if (provider !== 'gemini') return null;
    const quotaEvidence =
        status === 429 ||
        /\b429\b|RESOURCE_EXHAUSTED|quota|daily|per[-_ ]?day|rate[_ -]?limit|free[-_ ]tier/i.test(message || '');
    const reason = quotaEvidence
        ? `rate_limited (provider=gemini) - route cooled for run after preflight ${status ?? 'quota'} error`
        : 'preflight_unavailable (provider=gemini) - skipped for run by BillingPreflight';
    globalProviderLimiter.markProviderUnavailableForRun(provider, reason);
    return { blocking: true, reason };
}

function buildResult(
    provider: string,
    partial: Partial<BillingEligibilityResult> & { decision: BillingPreflightDecision },
    startedAt: number,
    cached = false,
): BillingEligibilityResult {
    const elapsedMs = Math.max(0, Date.now() - startedAt);
    const blocking = partial.blocking ?? (partial.decision === 'billing_failure' || partial.decision === 'auth_failure');
    const result: BillingEligibilityResult = {
        ok: true,
        status: 200,
        reason: null,
        billingFailure: false,
        errorCode: null,
        elapsedMs,
        ...(cached ? { cached: true } : {}),
        ...partial,
        blocking,
    };
    logPreflight(provider, result.status, result.errorCode, result.elapsedMs, result.decision, Boolean(result.cached), blocking);
    return result;
}

async function runPreflightOnce(input: {
    provider: string;
    model: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    signal?: AbortSignal;
    timeoutMs: number;
}): Promise<BillingEligibilityResult> {
    const provider = input.provider;
    const startedAt = Date.now();
    const timeoutMs = Math.max(1, input.timeoutMs);

    let adapter;
    try {
        adapter = ProviderRegistry.get(provider);
    } catch (err: any) {
        const message = String(err?.message || err || '');
        return classifyException(provider, input.model, err, message, startedAt);
    }
    if (typeof adapter.preflightBilling !== 'function') {
        // Custom in-memory test adapters have no billable external account.
        return buildResult(provider, { decision: 'exempt', exempt: true }, startedAt);
    }

    const options: ProviderCallOptions = {
        modelName: input.model,
        prompt: '',
        apiKey: input.apiKey,
        ...(input.aiClient ? { aiClient: input.aiClient } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        timeoutMs,
    };
    const preflightOptions: ProviderCallOptions = {
        ...options,
        timeoutMs,
        signal: combineAbortSignals(timeoutMs, input.signal),
    };

    let timer: any;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            const err: any = new Error(`[TIMEOUT] ${provider} billing preflight timed out after ${timeoutMs}ms`);
            err.name = 'TimeoutError';
            reject(err);
        }, timeoutMs);
        if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
    });

    try {
        const result = await Promise.race([adapter.preflightBilling(preflightOptions), timeoutPromise]);
        if (result?.ok === true && result.status === 200) {
            globalProviderLimiter.markBillingEligible(provider);
            return buildResult(provider, { decision: 'eligible', status: 200 }, startedAt);
        }
        const status = result?.status ?? null;
        const message = result?.message || `${provider} billing preflight returned HTTP ${status ?? 'unknown'}`;
        const errorCode = extractBillingErrorCode(message);
        const denial = classifyPreflightDenial(status, errorCode, message);
        if (denial === 'billing') {
            return recordBillingFailure(provider, input.model, message, status, startedAt, errorCode);
        }
        if (denial === 'auth') {
            return recordAuthFailure(provider, input.model, message, status, startedAt, errorCode);
        }
        const geminiBlock = blockGeminiOnPreflightUnavailable(provider, status, message);
        return buildResult(
            provider,
            {
                decision: 'preflight_unavailable',
                unavailable: true,
                status,
                errorCode,
                reason: geminiBlock?.reason ?? `preflight_unavailable (provider=${provider}, status=${status ?? 'unknown'}) - preflight unavailable, run continues`,
                ...(geminiBlock ? { blocking: true } : {}),
            },
            startedAt,
        );
    } catch (err: any) {
        const message = String(err?.message || err || '');
        return classifyException(provider, input.model, err, message, startedAt);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function classifyException(
    provider: string,
    model: string,
    err: any,
    message: string,
    startedAt: number,
): BillingEligibilityResult {
    const status = extractProviderErrorStatus(err) ?? extractProviderErrorStatus(message);
    const errorCode = extractBillingErrorCode(err) ?? extractBillingErrorCode(message);
    const denial = classifyPreflightDenial(status, errorCode, message);
    if (denial === 'billing') {
        return recordBillingFailure(provider, model, message, status ?? 402, startedAt, errorCode);
    }
    if (denial === 'auth') {
        return recordAuthFailure(provider, model, message, status, startedAt, errorCode);
    }
    const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /\[TIMEOUT\]|timed out|timeout/i.test(message);
    const kind = isTimeout ? 'timeout' : (status ? `HTTP ${status}` : 'error');
    const geminiBlock = blockGeminiOnPreflightUnavailable(provider, status, message);
    return buildResult(
        provider,
        {
            decision: 'preflight_unavailable',
            unavailable: true,
            status,
            errorCode,
            reason: geminiBlock?.reason ?? `preflight_unavailable (provider=${provider}) - ${kind}; run continues`,
            ...(geminiBlock ? { blocking: true } : {}),
        },
        startedAt,
    );
}

function recordAuthFailure(
    provider: string,
    model: string,
    message: string,
    status: number | null,
    startedAt: number,
    errorCode?: string | null,
): BillingEligibilityResult {
    // Use a neutral auth message so a 403 body with billing wording never becomes billing_failure.
    const authMessage = status === 403 ? `HTTP 403 auth_failure (provider=${provider})` : message;
    globalProviderLimiter.recordFailure(provider, model, authMessage, true);
    const reason = `auth_failure (provider=${provider}) - route cooled for run`;
    globalProviderLimiter.markBillingIneligible(provider, reason);
    return buildResult(
        provider,
        {
            ok: false,
            billingFailure: false,
            decision: 'auth_failure',
            status: status ?? 401,
            errorCode: errorCode ?? extractBillingErrorCode(message),
            reason,
        },
        startedAt,
    );
}

function recordBillingFailure(
    provider: string,
    model: string,
    message: string,
    status: number | null,
    startedAt: number,
    errorCode?: string | null,
): BillingEligibilityResult {
    globalProviderLimiter.recordFailure(provider, model, message, true);
    const reason =
        globalProviderLimiter.getSkipReason(provider, model) ||
        `billing_failure (provider=${provider}) - route cooled for run`;
    globalProviderLimiter.markBillingIneligible(provider, reason);
    return buildResult(
        provider,
        {
            ok: false,
            billingFailure: true,
            decision: 'billing_failure',
            status: status ?? 402,
            errorCode: errorCode ?? extractBillingErrorCode(message),
            reason,
        },
        startedAt,
    );
}

/**
 * Run-scoped provider billing-eligibility guard.
 *
 * A real provider is probed once per run with the smallest real call and a
 * short timeout. Only HTTP 402 or billing code 2314 is a hard billing_failure
 * that blocks the provider for the rest of the run (zero retries). A timeout,
 * 5xx, 429 or any other non-402 response is preflight_unavailable and never
 * blocks the run.
 */
export async function preflightProviderBillingEligibility(input: {
    provider: string;
    model: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    signal?: AbortSignal;
    /** Run/context object used to scope the per-run cache and eligibility state. */
    runScope?: object;
    /** Test-only override for the preflight timeout. */
    timeoutMs?: number;
}): Promise<BillingEligibilityResult> {
    const provider = String(input.provider || '').trim().toLowerCase();
    const startedAt = Date.now();
    const runScope = input.runScope ?? fallbackRunScope;
    globalProviderLimiter.beginBillingRunScope(runScope);
    if (isBillingPreflightExemptProvider(provider)) {
        // Gemini is exempt: a concurrent generateContent probe burns the same free-tier
        // request bucket and can park the model before the real seat call starts.
        return buildResult(provider, { decision: 'exempt', exempt: true, status: 200 }, startedAt);
    }
    if (!(PROVIDER_ROSTER as readonly string[]).includes(provider)) {
        // Simulated and test-only providers are not billable external accounts.
        return buildResult(provider, { decision: 'exempt', exempt: true, status: 200 }, startedAt);
    }

    let cache = runPreflightCache.get(runScope);
    if (!cache) {
        cache = new Map();
        runPreflightCache.set(runScope, cache);
    }
    const existing = cache.get(provider);
    if (existing) {
        const cachedResult = await existing.promise;
        return toCachedResult(provider, cachedResult, startedAt);
    }

    const entry = createPreflightEntry(input);
    cache.set(provider, entry);
    const result = await entry.promise;
    // Cache all outcomes for the run. A hard billing failure also clears the
    // provider from the roster through globalProviderLimiter.
    return result;
}

function toCachedResult(
    provider: string,
    cachedResult: BillingEligibilityResult,
    startedAt: number,
): BillingEligibilityResult {
    return buildResult(
        provider,
        {
            ...cachedResult,
            reason: cachedResult.reason,
            ...(cachedResult.billingFailure
                ? { ok: false, billingFailure: true, decision: 'billing_failure' }
                : cachedResult.decision === 'auth_failure'
                    ? { ok: false, billingFailure: false, decision: 'auth_failure' }
                    : cachedResult.unavailable
                        ? { ok: true, unavailable: true, decision: 'preflight_unavailable' }
                        : cachedResult.exempt
                            ? { ok: true, decision: 'exempt' }
                            : { ok: true, decision: 'eligible' }),
        },
        startedAt,
        true,
    );
}

function createPreflightEntry(input: {
    provider: string;
    model: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    signal?: AbortSignal;
    timeoutMs?: number;
}): PreflightCacheEntry {
    const entry = {} as PreflightCacheEntry;
    entry.promise = runPreflightOnce({
        provider: input.provider,
        model: input.model,
        apiKey: input.apiKey,
        aiClient: input.aiClient,
        signal: input.signal,
        timeoutMs: input.timeoutMs ?? BILLING_PREFLIGHT_TIMEOUT_MS,
    }).then((result) => {
        entry.settled = result;
        return result;
    });
    return entry;
}

/**
 * Non-blocking preflight starter for seat calls.
 *
 * Starts the provider probe in the background (once per provider per run) and
 * returns at once. A settled billing/auth failure still returns ok=false; a
 * probe in flight returns preflight_pending and the seat call proceeds. A late
 * 402/2314 still marks the provider ineligible for the rest of the run.
 */
/** Providers that must never run a concurrent generation billing probe. */
const BILLING_PREFLIGHT_EXEMPT_PROVIDERS = new Set(['gemini']);

function isBillingPreflightExemptProvider(provider: string): boolean {
    return BILLING_PREFLIGHT_EXEMPT_PROVIDERS.has(String(provider || '').trim().toLowerCase());
}

export function startProviderBillingPreflightEligibility(input: {
    provider: string;
    model: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    signal?: AbortSignal;
    runScope?: object;
    timeoutMs?: number;
}): BillingEligibilityResult {
    const provider = String(input.provider || '').trim().toLowerCase();
    const startedAt = Date.now();
    const runScope = input.runScope ?? fallbackRunScope;
    globalProviderLimiter.beginBillingRunScope(runScope);
    if (isBillingPreflightExemptProvider(provider)) {
        return buildResult(provider, { decision: 'exempt', exempt: true, status: 200 }, startedAt);
    }
    if (!(PROVIDER_ROSTER as readonly string[]).includes(provider)) {
        return buildResult(provider, { decision: 'exempt', exempt: true, status: 200 }, startedAt);
    }

    let cache = runPreflightCache.get(runScope);
    if (!cache) {
        cache = new Map();
        runPreflightCache.set(runScope, cache);
    }
    const existing = cache.get(provider);
    if (existing) {
        if (existing.settled) {
            return toCachedResult(provider, existing.settled, startedAt);
        }
        return buildResult(provider, { decision: 'preflight_pending', status: null }, startedAt);
    }

    const entry = createPreflightEntry({ ...input, provider });
    cache.set(provider, entry);
    return buildResult(provider, { decision: 'preflight_pending', status: null }, startedAt);
}

/** Waits for the run's background probe for a provider (tests and callers that need the settled result). */
export async function waitForProviderBillingPreflightEligibility(
    runScope: object,
    provider: string,
): Promise<BillingEligibilityResult | null> {
    const normalized = String(provider || '').trim().toLowerCase();
    const entry = runPreflightCache.get(runScope)?.get(normalized);
    if (!entry) return null;
    if (entry.settled) return entry.settled;
    return await entry.promise;
}

/** Clears the per-run preflight cache (tests). */
export function resetBillingPreflightCache(runScope?: object): void {
    if (runScope) {
        runPreflightCache.delete(runScope);
        return;
    }
    // WeakMap has no clear(); tests pass a new scope or reset the limiter scope.
}
