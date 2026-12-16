import { cleanToken, buildStandardMessages, isKnownReasoningModel, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';

export const QUANT_NVIDIA_TIMEOUT_MS = 15000;
export const NVIDIA_ULTRA_TIMEOUT_MS = 55000;
export const NVIDIA_ULTRA_MIN_TIMEOUT_MS = 45000;
export const NVIDIA_ULTRA_MAX_TIMEOUT_MS = 60000;

export class NvidiaAdapter implements ProviderAdapter {
    readonly providerName = 'nvidia';

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) throw new Error('Missing NVIDIA API Key.');

        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const isReasoning =
            isKnownReasoningModel(options.modelName) ||
            /nemotron|deepseek-r1|qwq/i.test(options.modelName || '');
        const isUltra = /nemotron.*ultra|550b/i.test(String(options.modelName || ''));
        const isQuant = /quant|\ba1\b/i.test(String(options.role || ''));
        const isQuantOrUltra = isQuant || isUltra;
        const requestedTimeout = options.timeoutMs || options.config?.timeoutMs || (isUltra ? NVIDIA_ULTRA_TIMEOUT_MS : (isQuant ? QUANT_NVIDIA_TIMEOUT_MS : 25000));
        // Ultra gets a slow-model budget (45-60s). Quant a1 on non-Ultra NVIDIA stays fast-failover at 15s.
        const timeoutMs = isUltra
            ? Math.min(Math.max(requestedTimeout, NVIDIA_ULTRA_MIN_TIMEOUT_MS), NVIDIA_ULTRA_MAX_TIMEOUT_MS)
            : (isQuant ? Math.min(requestedTimeout, QUANT_NVIDIA_TIMEOUT_MS) : requestedTimeout);
        const requestedMaxTokens = options.config?.maxTokens || (isReasoning ? 4096 : 2048);
        // S2: Never cap NVIDIA reasoning models below 4096 tokens so thinking streams cannot truncate JSON output
        const maxTokens = isReasoning
            ? Math.max(requestedMaxTokens, 4096)
            : (isQuantOrUltra ? Math.min(requestedMaxTokens, 1800) : requestedMaxTokens);

        const extraBody = isReasoning
            ? {
                reasoning_effort: isJson ? 'none' : 'low',
                ...(isJson ? { chat_template_kwargs: { enable_thinking: false } } : {})
            }
            : undefined;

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
            extraBody,
            // Retry a timeout once for Ultra (and other non-quant models); keep quant a1 single-attempt.
            retryOnTimeout: isUltra || !isQuant,
            format429Error: (_status, errorText) => `[RATE_LIMIT_429] NVIDIA rate limit: ${errorText}`,
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] NVIDIA: ${errorText}`
        });
    }
}
