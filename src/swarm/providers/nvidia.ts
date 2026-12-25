import { BILLING_PREFLIGHT_ROLE, BILLING_PREFLIGHT_TIMEOUT_MS, buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, isKnownReasoningModel, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { NVIDIA_REQUEST_POLICY, applyReasoningOutputReserve, getModelOutputProfile, getSeatOutputCap } from '../capabilityRegistry.ts';

export const QUANT_NVIDIA_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.quantTimeoutMs;
export const NVIDIA_ULTRA_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraTimeoutMs;
export const NVIDIA_ULTRA_MIN_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraMinTimeoutMs;
export const NVIDIA_ULTRA_MAX_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraMaxTimeoutMs;
// Critic calls get 150s per attempt so the 330s critic stage fits a timeout + fallback answer.
export const NVIDIA_CRITIC_MAX_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.criticMaxTimeoutMs;
// Analysts keep thinking ON on Nemotron fallbacks; the deadline fits a thinking reply.
export const NVIDIA_SUPER_FALLBACK_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.superFallbackTimeoutMs;
export const NVIDIA_SUPER_FALLBACK_MAX_TOKENS = NVIDIA_REQUEST_POLICY.superFallbackMaxOutputTokens;

export function isNvidiaSuperModel(modelName?: string): boolean {
    return /nemotron-3\.5-super|super-vl/i.test(String(modelName || ''));
}

export function isNvidiaCriticSeat(role?: string, agentId?: string): boolean {
    const r = String(role || '').toLowerCase();
    const id = String(agentId || '').toLowerCase();
    return r.includes('critic') || r.includes('risk') || id === 'critic' || id.includes('critic');
}

export function isNvidiaManagerOrCriticSeat(role?: string, agentId?: string): boolean {
    const r = String(role || '').toLowerCase();
    const id = String(agentId || '').toLowerCase();
    return (
        r.includes('manager') ||
        r.includes('compiler') ||
        r.includes('critic') ||
        r.includes('risk') ||
        r.includes('verifier') ||
        r.includes('verification') ||
        id === 'manager' ||
        id === 'critic' ||
        id.includes('critic') ||
        id.includes('manager')
    );
}

export class NvidiaAdapter implements ProviderAdapter {
    readonly providerName = 'nvidia';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) throw new Error('Missing NVIDIA API Key.');

        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const isReasoning =
            isKnownReasoningModel(options.modelName) ||
            /nemotron|deepseek-r1|qwq/i.test(options.modelName || '');
        const isUltraModel = /nemotron.*ultra|550b/i.test(String(options.modelName || ''));
        const isSuperModel = isNvidiaSuperModel(options.modelName);
        const isSuperFallbackSeat = isSuperModel && !isNvidiaManagerOrCriticSeat(options.role, options.agentId);
        // Ultra/550b and Nemotron 3.5 Super on manager/critic seats get the slow-model budget.
        // Nemotron 3.5 Super and Lightning analyst fallbacks get the raised 45s thinking deadline.
        const isSlowModel = isUltraModel || (isSuperModel && !isSuperFallbackSeat);
        const isQuant = /quant|\ba1\b/i.test(String(options.role || ''));
        const isBillingPreflight = options.role === BILLING_PREFLIGHT_ROLE;
        const requestedTimeout =
            options.timeoutMs ||
            options.config?.timeoutMs ||
            (isSlowModel
                ? NVIDIA_ULTRA_TIMEOUT_MS
                : (isSuperFallbackSeat
                    ? NVIDIA_SUPER_FALLBACK_TIMEOUT_MS
                    : (isQuant ? QUANT_NVIDIA_TIMEOUT_MS : NVIDIA_REQUEST_POLICY.defaultNonSlowTimeoutMs)));
        // Slow models (Ultra/550b, Manager/Critic Nemotron 3.5 Super) get 60-90s (default 75s).
        // Quant a1 on non-slow NVIDIA stays fast-failover at 15s; Super analyst fallback is capped at 18s.
        // Billing preflight always gets the small bounded probe timeout, never the slow-model budget.
        const slowModelMaxTimeoutMs = isNvidiaCriticSeat(options.role, options.agentId)
            ? NVIDIA_CRITIC_MAX_TIMEOUT_MS
            : NVIDIA_ULTRA_MAX_TIMEOUT_MS;
        const timeoutMs = isBillingPreflight
            ? Math.min(requestedTimeout, BILLING_PREFLIGHT_TIMEOUT_MS)
            : (isSlowModel
                ? Math.min(Math.max(requestedTimeout, NVIDIA_ULTRA_MIN_TIMEOUT_MS), slowModelMaxTimeoutMs)
                : (isSuperFallbackSeat
                    ? Math.min(requestedTimeout, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS)
                    : (isQuant ? Math.min(requestedTimeout, QUANT_NVIDIA_TIMEOUT_MS) : requestedTimeout)));
        const computedMaxTokens = getSeatOutputCap('nvidia', options.modelName, options.role, options.agentId).cap;
        const modelProfile = getModelOutputProfile('nvidia', options.modelName);
        const baseRequestedMaxTokens = options.config?.maxTokens || (isReasoning ? computedMaxTokens : NVIDIA_REQUEST_POLICY.nonReasoningDefaultOutputTokens);
        // Scorecard calls arrive with a tight maxTokensCap (default 800 visible tokens). Add the
        // model's hidden-reasoning reserve so thinking does not consume the whole answer budget.
        const requestedMaxTokens = !isBillingPreflight && (options.config?.maxTokensCap || baseRequestedMaxTokens <= 1024)
            ? applyReasoningOutputReserve('nvidia', options.modelName, baseRequestedMaxTokens)
            : baseRequestedMaxTokens;
        // Thinking stays ON for every seat. The cap from the seat/model profile includes the hidden
        // reasoning reserve, the answer budget, and a margin, bounded by the model's real max output.
        const maxTokens = Math.max(1, Math.min(requestedMaxTokens, modelProfile.realMaxOutputTokens));

        const buildExtraBody = () => {
            if (!isReasoning) return undefined;
            if (isBillingPreflight) {
                return { chat_template_kwargs: { enable_thinking: false } };
            }
            // Keep thinking enabled on every seat, including NVIDIA fallbacks and JSON calls.
            return {
                reasoning_effort: 'low',
                ...(isJson ? { chat_template_kwargs: { enable_thinking: true } } : {})
            };
        };

        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'NVIDIA',
            endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
            apiKey: key,
            modelName: options.modelName,
            messages,
            maxTokens,
            temperature: 0.2,
            isJson,
            timeoutMs,
            extraBody: buildExtraBody(),
            // Retry a timeout once for Ultra/manager/slow models; keep quant a1, the Super fallback,
            // and billing preflight single-attempt. MAX_TOKENS/EMPTY_COMPLETION fail over, never retry.
            retryOnTimeout: !isBillingPreflight && (isSlowModel || (!isQuant && !isSuperFallbackSeat)),
            format429Error: (_status, errorText) => `[RATE_LIMIT_429] NVIDIA rate limit: ${errorText}`,
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] NVIDIA: ${errorText}`
        });
    }
}
