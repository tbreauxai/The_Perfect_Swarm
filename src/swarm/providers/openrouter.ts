import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_REQUEST_POLICY } from '../capabilityRegistry.ts';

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
                // Thinking stays ON. A MAX_TOKENS or EMPTY_COMPLETION reply fails over to the
                // next provider in the seat chain; it is never retried with reasoning disabled.
                maxTokens: callOptions.config?.maxTokens || DEFAULT_REQUEST_POLICY.defaultMaxOutputTokens,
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

        try {
            return await callWith(effectiveModel, options);
        } catch (err: any) {
            const msg = String(err?.message || err || '');
            if (effectiveModel !== 'openrouter/free' && msg.includes('404') && /nvidia/i.test(msg)) {
                console.warn(`[OpenRouter] ${effectiveModel} returned Nvidia 404; retrying with openrouter/free`);
                return await callWith('openrouter/free', options);
            }
            throw err;
        }
    }
}
