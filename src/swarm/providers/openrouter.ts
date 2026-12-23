import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';

const DISABLED_REASONING = { enabled: false, exclude: true } as const;

function isReasoningLengthFailure(err: any, model: string, reasoning: any): boolean {
    if (reasoning && reasoning.enabled === false) return false;
    const finishReason = String(err?.finishReason ?? '');
    const message = String(err?.message || err || '');
    const isLength =
        /^length$/i.test(finishReason) ||
        /finish_reason=length\b/i.test(message);
    if (!isLength) return false;
    const reasoningTokens = Number(err?.reasoningTokens);
    if (Number.isFinite(reasoningTokens) && reasoningTokens > 0) return true;
    return /openrouter\/free|nemotron|deepseek-r1|qwq|gpt-oss|reason/i.test(String(model || ''));
}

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
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || 30000;
        const effectiveModel = options.modelName;

        const callWith = (model: string, callOptions: ProviderCallOptions = options) => {
            const reasoning = callOptions.config?.reasoning;
            return executeOpenAiCompatibleChat(callOptions, {
                providerName: this.providerName,
                providerLabel: 'OpenRouter',
                endpoint: 'https://openrouter.ai/api/v1/chat/completions',
                apiKey: key,
                modelName: options.modelName,
                effectiveModel: model,
                messages,
                maxTokens: callOptions.config?.maxTokens || 8192,
                isJson,
                timeoutMs,
                extraBody: reasoning !== undefined ? { reasoning } : undefined,
                headers: {
                    'HTTP-Referer': 'http://localhost:3000',
                    'X-Title': 'The Perfect Swarm'
                },
                format429Error: (_status, errorText, retryAfter) => {
                    const retrySuffix = retryAfter ? ` (retry-after: ${retryAfter}s)` : '';
                    return `[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: ${errorText}${retrySuffix}`;
                },
                format500Error: (status, errorText) => `[SERVER_ERROR_${status}] OpenRouter service error: ${errorText}`
            });
        };

        const callWithReasoningRetry = async (model: string, callOptions: ProviderCallOptions): Promise<string> => {
            try {
                return await callWith(model, callOptions);
            } catch (err: any) {
                if (isReasoningLengthFailure(err, model, callOptions.config?.reasoning)) {
                    console.warn(`[OpenRouter] ${model} hit a length cap with reasoning; retrying once with reasoning disabled`);
                    const retryOptions: ProviderCallOptions = {
                        ...callOptions,
                        config: {
                            ...(callOptions.config || {}),
                            reasoning: DISABLED_REASONING
                        }
                    };
                    return await callWith(model, retryOptions);
                }
                throw err;
            }
        };

        try {
            return await callWithReasoningRetry(effectiveModel, options);
        } catch (err: any) {
            const msg = String(err?.message || err || '');
            if (effectiveModel !== 'openrouter/free' && msg.includes('404') && /nvidia/i.test(msg)) {
                console.warn(`[OpenRouter] ${effectiveModel} returned Nvidia 404; retrying with openrouter/free`);
                return await callWithReasoningRetry('openrouter/free', options);
            }
            throw err;
        }
    }
}
