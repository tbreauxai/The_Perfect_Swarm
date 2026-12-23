import { BILLING_PREFLIGHT_ROLE, BILLING_PREFLIGHT_TIMEOUT_MS, buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, isKnownReasoningModel, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';

export const QUANT_NVIDIA_TIMEOUT_MS = 15000;
export const NVIDIA_ULTRA_TIMEOUT_MS = 75000;
export const NVIDIA_ULTRA_MIN_TIMEOUT_MS = 60000;
export const NVIDIA_ULTRA_MAX_TIMEOUT_MS = 90000;
// L42: Nemotron 3.5 Super is the manager/critic 1M route, but as an analyst
// fallback it must stay fast and must not burn its output cap on hidden thinking.
export const NVIDIA_SUPER_FALLBACK_TIMEOUT_MS = 18000;
export const NVIDIA_SUPER_FALLBACK_MAX_TOKENS = 2048;

export function isNvidiaSuperModel(modelName?: string): boolean {
    return /nemotron-3\.5-super|super-vl/i.test(String(modelName || ''));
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

function isNvidiaReasoningLengthFailure(err: any, modelName: string, thinkingDisabled: boolean): boolean {
    if (thinkingDisabled) return false;
    const finishReason = String(err?.finishReason ?? '');
    const message = String(err?.message || err || '');
    const isLength =
        /^length$/i.test(finishReason) ||
        /finish_reason=length\b/i.test(message) ||
        /\[PARSE_FAILED:max_tokens\]/i.test(message);
    if (!isLength) return false;
    const reasoningTokens = Number(err?.reasoningTokens);
    if (Number.isFinite(reasoningTokens) && reasoningTokens > 0) return true;
    if (message.includes('[EMPTY_COMPLETION]')) return true;
    return /nemotron|deepseek-r1|qwq/i.test(String(modelName || '')) && message.includes('finish_reason=length');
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
        const configDisablesReasoning = options.config?.reasoning?.enabled === false;
        const thinkingDisabled = isReasoning && (configDisablesReasoning || isSuperFallbackSeat);
        // Ultra/550b and Nemotron 3.5 Super on manager/critic seats get the slow-model budget.
        // A Nemotron 3.5 Super analyst fallback stays fast so the seat can reach its next backup.
        const isSlowModel = isUltraModel || (isSuperModel && !isSuperFallbackSeat);
        const isQuant = /quant|\ba1\b/i.test(String(options.role || ''));
        const isQuantOrUltra = isQuant || isSlowModel;
        const isBillingPreflight = options.role === BILLING_PREFLIGHT_ROLE;
        const requestedTimeout =
            options.timeoutMs ||
            options.config?.timeoutMs ||
            (isSlowModel
                ? NVIDIA_ULTRA_TIMEOUT_MS
                : (isSuperFallbackSeat
                    ? NVIDIA_SUPER_FALLBACK_TIMEOUT_MS
                    : (isQuant ? QUANT_NVIDIA_TIMEOUT_MS : 25000)));
        // Slow models (Ultra/550b, Manager/Critic Nemotron 3.5 Super) get 60-90s (default 75s).
        // Quant a1 on non-slow NVIDIA stays fast-failover at 15s; Super analyst fallback is capped at 18s.
        // Billing preflight always gets the small bounded probe timeout, never the slow-model budget.
        const timeoutMs = isBillingPreflight
            ? Math.min(requestedTimeout, BILLING_PREFLIGHT_TIMEOUT_MS)
            : (isSlowModel
                ? Math.min(Math.max(requestedTimeout, NVIDIA_ULTRA_MIN_TIMEOUT_MS), NVIDIA_ULTRA_MAX_TIMEOUT_MS)
                : (isSuperFallbackSeat
                    ? Math.min(requestedTimeout, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS)
                    : (isQuant ? Math.min(requestedTimeout, QUANT_NVIDIA_TIMEOUT_MS) : requestedTimeout)));
        const requestedMaxTokens = options.config?.maxTokens || (isReasoning ? 4096 : 2048);
        // S2: Never cap NVIDIA reasoning models below 4096 tokens so thinking streams cannot truncate JSON output.
        // L42: When thinking is explicitly disabled (or on a Super fallback seat), honor a low cap instead.
        const maxTokens = thinkingDisabled
            ? Math.min(requestedMaxTokens, NVIDIA_SUPER_FALLBACK_MAX_TOKENS)
            : isReasoning
                ? Math.max(requestedMaxTokens, 4096)
                : (isQuantOrUltra ? Math.min(requestedMaxTokens, 1800) : requestedMaxTokens);

        const buildExtraBody = (forceThinkingOff: boolean) => {
            if (!isReasoning) return undefined;
            if (isBillingPreflight) {
                return { chat_template_kwargs: { enable_thinking: false } };
            }
            if (thinkingDisabled || forceThinkingOff) {
                return (isSuperModel || isJson)
                    ? { chat_template_kwargs: { enable_thinking: false } }
                    : undefined;
            }
            // Keep thinking enabled where the model supports it, including JSON critic/manager
            // calls. Ultra/550b JSON calls must not silently disable reasoning.
            return {
                reasoning_effort: 'low',
                ...(isJson ? { chat_template_kwargs: { enable_thinking: true } } : {})
            };
        };

        const runCall = (forceThinkingOff: boolean, maxTokensOverride?: number) =>
            executeOpenAiCompatibleChat(options, {
                providerName: this.providerName,
                providerLabel: 'NVIDIA',
                endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
                apiKey: key,
                modelName: options.modelName,
                messages,
                maxTokens: maxTokensOverride ?? maxTokens,
                temperature: 0.2,
                isJson,
                timeoutMs,
                extraBody: buildExtraBody(forceThinkingOff),
                // Retry a timeout once for Ultra/manager/slow models (and other non-quant models);
                // keep quant a1, the fast Super fallback, and billing preflight single-attempt.
                retryOnTimeout: !isBillingPreflight && (isSlowModel || (!isQuant && !isSuperFallbackSeat)),
                format429Error: (_status, errorText) => `[RATE_LIMIT_429] NVIDIA rate limit: ${errorText}`,
                format500Error: (status, errorText) => `[SERVER_ERROR_${status}] NVIDIA: ${errorText}`
            });

        try {
            return await runCall(false);
        } catch (err: any) {
            if (options.signal?.aborted) throw err;
            if (isNvidiaReasoningLengthFailure(err, String(options.modelName || ''), thinkingDisabled)) {
                console.warn(`[NVIDIA] ${options.modelName} spent its cap on reasoning; retrying once with thinking disabled`);
                const retryMaxTokens = isSuperFallbackSeat
                    ? NVIDIA_SUPER_FALLBACK_MAX_TOKENS
                    : Math.max(Math.min(requestedMaxTokens, 4096), NVIDIA_SUPER_FALLBACK_MAX_TOKENS);
                return await runCall(true, retryMaxTokens);
            }
            throw err;
        }
    }
}
