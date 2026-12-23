import type { ProviderCallOptions } from './adapter.ts';
import type { GoogleGenAI } from '@google/genai';
import {
    BILLING_FAILURE_REASON,
    PROVIDER_ROSTER,
    classifyAuthOrBillingFailure,
    extractProviderErrorStatus,
    globalProviderLimiter,
    isBillingOrAuthError,
} from './limiter.ts';
import { ProviderRegistry } from './registry.ts';

export interface BillingEligibilityResult {
    ok: boolean;
    status: number | null;
    reason: string | null;
    billingFailure: boolean;
    exempt?: boolean;
    cached?: boolean;
}

function recordPreflightFailure(
    provider: string,
    model: string,
    message: string,
    fallbackStatus: number | null = null,
): BillingEligibilityResult {
    const billingInfo = isBillingOrAuthError(message);
    const authBillingReason = classifyAuthOrBillingFailure(message);
    const status = fallbackStatus ?? billingInfo.status ?? extractProviderErrorStatus(message);
    globalProviderLimiter.recordFailure(provider, model, message, true);
    const reason =
        globalProviderLimiter.getSkipReason(provider, model) ||
        `${authBillingReason || 'billing_preflight_failed'} (provider=${provider}) - preflight failed`;
    globalProviderLimiter.markBillingIneligible(provider, reason);
    return {
        ok: false,
        status,
        reason,
        billingFailure: billingInfo.match && authBillingReason === BILLING_FAILURE_REASON,
    };
}

/**
 * Run-scoped provider billing-eligibility guard.
 *
 * A real provider may only be selected for a seat after a small real call
 * returns HTTP 200. The result comes from the provider's own response:
 * HTTP 402 or billing code 2314 becomes a hard run-scoped billing_failure
 * with zero retries and blocks the provider for the rest of the run.
 */
export async function preflightProviderBillingEligibility(input: {
    provider: string;
    model: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    signal?: AbortSignal;
}): Promise<BillingEligibilityResult> {
    const provider = String(input.provider || '').trim().toLowerCase();
    if (!(PROVIDER_ROSTER as readonly string[]).includes(provider)) {
        // Simulated and test-only providers are not billable external accounts.
        return { ok: true, status: 200, reason: null, billingFailure: false, exempt: true };
    }

    const cached = globalProviderLimiter.getBillingEligibility(provider);
    if (cached === 'eligible') {
        return { ok: true, status: 200, reason: null, billingFailure: false, cached: true };
    }
    if (cached === 'ineligible') {
        const reason = globalProviderLimiter.getBillingEligibilityReason(provider) || `billing_preflight_failed (provider=${provider})`;
        return {
            ok: false,
            status: extractProviderErrorStatus(reason),
            reason,
            billingFailure: /billing_failure/i.test(reason),
        };
    }

    let adapter;
    try {
        adapter = ProviderRegistry.get(provider);
    } catch (err: any) {
        return recordPreflightFailure(provider, input.model, String(err?.message || err));
    }
    if (typeof adapter.preflightBilling !== 'function') {
        // Custom in-memory test adapters have no billable external account.
        return { ok: true, status: 200, reason: null, billingFailure: false, exempt: true };
    }

    const options: ProviderCallOptions = {
        modelName: input.model,
        prompt: '',
        apiKey: input.apiKey,
        ...(input.aiClient ? { aiClient: input.aiClient } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
    };

    try {
        const result = await adapter.preflightBilling(options);
        if (result?.ok === true && result.status === 200) {
            globalProviderLimiter.markBillingEligible(provider);
            return { ok: true, status: 200, reason: null, billingFailure: false };
        }
        const message = result?.message || `${provider} billing preflight returned HTTP ${result?.status ?? 'unknown'}`;
        return recordPreflightFailure(provider, input.model, message, result?.status ?? null);
    } catch (err: any) {
        return recordPreflightFailure(provider, input.model, String(err?.message || err), err?.status ?? null);
    }
}
