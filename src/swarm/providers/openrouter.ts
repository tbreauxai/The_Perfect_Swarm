import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_REQUEST_POLICY, getModelOutputProfile, getSeatOutputTokenCap } from '../capabilityRegistry.ts';
import { getPracticalMaxOutputTokens, getSeatOutputCap, isOutputProbeRole, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';

export const OPENROUTER_REASONING_TIMEOUT_MS = 120_000;

export class OpenRouterAdapter implements ProviderAdapter {
    readonly providerName = 'openrouter';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) {
            throw new Error('Missing OpenRouter API key. Please configure a valid key starting with "sk-or-v1-".');
        }

        if (!key.startsWith('sk-or-v1-')) {
            throw new Error("Invalid OpenRouter key format. OpenRouter keys must begin with 'sk-or-v1-'. If you entered an OpenAI key (sk-...), please obtain a key from openrouter.ai/keys.");
        }

        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const effectiveModel = options.modelName;
        const seatThinkingLevel = resolveSeatThinkingLevel(options.config ?? {}, {
            provider: this.providerName,
            model: effectiveModel,
            seat: options.agentId,
            role: options.role
        });

        const reasoning = options.config?.reasoning;
        const reasoningDisabled = Boolean(reasoning && typeof reasoning === 'object' && (reasoning as any).enabled === false);
        const modelProfile = getModelOutputProfile('openrouter', effectiveModel);
        const practicalMax = getPracticalMaxOutputTokens('openrouter', effectiveModel, options.role, options.agentId);
        const seatMaxTokens = getSeatOutputTokenCap('openrouter', effectiveModel, options.agentId, options.role);
        const isProbe = isOutputProbeRole(options.role);
        const requestedTimeoutMs = options.timeoutMs || options.config?.timeoutMs || DEFAULT_REQUEST_POLICY.defaultTimeoutMs;
        // Reasoning calls get at least 120s; probes and explicitly disabled reasoning keep the caller timeout.
        const timeoutMs = !isProbe && !reasoningDisabled
            ? Math.max(requestedTimeoutMs, OPENROUTER_REASONING_TIMEOUT_MS)
            : requestedTimeoutMs;
        let maxTokens: number;
        let thinkingTokens = 0;
        if (isProbe) {
            const probeTokens = Math.min(options.config?.maxTokens || seatMaxTokens, seatMaxTokens);
            maxTokens = Math.max(1, Math.min(probeTokens, modelProfile.realMaxOutputTokens));
        } else if (reasoningDisabled) {
            const requested = Math.min(options.config?.maxTokens || seatMaxTokens, seatMaxTokens);
            maxTokens = Math.max(1, Math.min(requested, modelProfile.realMaxOutputTokens, practicalMax));
        } else {
            const appliedWire = (options.config as any)?.__seatOutputCapApplied === true;
            const seatCap = getSeatOutputCap('openrouter', effectiveModel, options.role, options.agentId, {
                visibleAnswerCap: options.config?.maxTokens,
                thinkingLevel: seatThinkingLevel
            });
            thinkingTokens = seatCap.thinkingTokens;
            const proposedTokens = appliedWire
                ? Math.max(1, Math.floor(Number(options.config?.maxTokens) || 0))
                : seatCap.cap;
            maxTokens = Math.max(1, Math.min(proposedTokens, modelProfile.realMaxOutputTokens, practicalMax));
        }
        const useReasoningBudget = !isProbe && !reasoningDisabled && thinkingTokens > 0;
        const reasoningBody = reasoning !== undefined
            ? (useReasoningBudget && typeof reasoning === 'object' && reasoning !== null &&
                (reasoning as any).max_tokens === undefined && (reasoning as any).effort === undefined
                ? { ...(reasoning as Record<string, any>), max_tokens: thinkingTokens }
                : reasoning)
            : (useReasoningBudget ? { max_tokens: thinkingTokens } : undefined);
        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'OpenRouter',
            endpoint: 'https://openrouter.ai/api/v1/chat/completions',
            apiKey: key,
            modelName: options.modelName,
            effectiveModel,
            messages,
            // Thinking stays ON. A MAX_TOKENS or EMPTY_COMPLETION reply fails over to the
            // next provider in the seat chain; it is never retried with reasoning disabled.
            maxTokens,
            visibleAnswerCap: resolveVisibleAnswerCap(options.config as any),
            isJson,
            timeoutMs,
            extraBody: reasoningBody !== undefined ? { reasoning: reasoningBody } : undefined,
            ...(useReasoningBudget ? { extraBodyOn400Fallback: { reasoning: { effort: seatThinkingLevel } } } : {}),
            headers: {
                'HTTP-Referer': 'http://localhost:3000',
                'X-Title': 'The Perfect Swarm'
            },
            ...(effectiveModel !== 'openrouter/free' ? { aliasFallbackModel: 'openrouter/free' } : {}),
            format429Error: (_status, errorText, retryAfter) => {
                const retrySuffix = retryAfter ? ` (retry-after: ${retryAfter}s)` : '';
                return `[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: ${errorText}${retrySuffix}`;
            },
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] OpenRouter service error: ${errorText}`
        });
    }
}
