import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_REQUEST_POLICY, getModelOutputProfile, getSeatOutputTokenCap } from '../capabilityRegistry.ts';
import { getPracticalMaxOutputTokens, getSeatOutputCap, isOutputProbeRole, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';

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
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || DEFAULT_REQUEST_POLICY.defaultTimeoutMs;
        const effectiveModel = options.modelName;

        const reasoning = options.config?.reasoning;
        // No default reasoning override: OpenRouter keeps its provider default when unconfigured.
        // resolveSeatThinkingLevel uses the medium reserve for token accounting.
        const reasoningDisabled = Boolean(reasoning && typeof reasoning === 'object' && (reasoning as any).enabled === false);
        const modelProfile = getModelOutputProfile('openrouter', effectiveModel);
        const practicalMax = getPracticalMaxOutputTokens('openrouter', effectiveModel, options.role, options.agentId);
        const seatMaxTokens = getSeatOutputTokenCap('openrouter', effectiveModel, options.agentId, options.role);
        const isProbe = isOutputProbeRole(options.role);
        let maxTokens: number;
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
                thinkingLevel: resolveSeatThinkingLevel(options.config ?? {}, {
                    provider: this.providerName,
                    model: effectiveModel,
                    seat: options.agentId,
                    role: options.role
                })
            });
            const proposedTokens = appliedWire
                ? Math.max(1, Math.floor(Number(options.config?.maxTokens) || 0))
                : seatCap.cap;
            maxTokens = Math.max(1, Math.min(proposedTokens, modelProfile.realMaxOutputTokens, practicalMax));
        }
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
            extraBody: reasoning !== undefined ? { reasoning } : undefined,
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
