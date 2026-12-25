import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_REQUEST_POLICY, applyReasoningOutputReserve, getModelOutputProfile } from '../capabilityRegistry.ts';

export function resolveCloudflareCredentials(key: string | undefined | null): { account: string; token: string } {
    let token = cleanToken(key);
    let account = '';
    if (token.includes(':')) {
        const idx = token.indexOf(':');
        account = token.substring(0, idx).trim();
        token = token.substring(idx + 1).trim();
    }
    if (!account && typeof process !== 'undefined') {
        account = String(process.env?.CLOUDFLARE_ACCOUNT_ID || process.env?.CF_ACCOUNT_ID || '').trim();
    }
    return { account, token };
}

export class CloudflareAdapter implements ProviderAdapter {
    readonly providerName = 'cloudflare';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const { account, token } = resolveCloudflareCredentials(options.apiKey);
        if (!token) throw new Error('Missing Cloudflare Workers AI token.');
        if (!account) throw new Error('Missing CLOUDFLARE_ACCOUNT_ID.');

        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || DEFAULT_REQUEST_POLICY.defaultTimeoutMs;
        const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/v1/chat/completions`;
        const modelProfile = getModelOutputProfile('cloudflare', options.modelName);
        const baseMaxTokens = options.config?.maxTokens || modelProfile.realMaxOutputTokens;
        const requestedMaxTokens = options.role !== 'billing-preflight'
            ? applyReasoningOutputReserve('cloudflare', options.modelName, baseMaxTokens)
            : baseMaxTokens;
        const maxTokens = Math.max(1, Math.min(requestedMaxTokens, modelProfile.realMaxOutputTokens));
        // Cloudflare gpt-oss keeps reasoning on; reasoning tokens count inside max_tokens.
        const extraBody = /gpt-oss/i.test(String(options.modelName || ''))
            ? { reasoning_effort: 'low' }
            : undefined;

        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'Cloudflare Workers AI',
            endpoint: url,
            apiKey: token,
            modelName: options.modelName,
            messages,
            maxTokens,
            isJson,
            timeoutMs,
            ...(extraBody ? { extraBody } : {}),
            formatTimeoutError: (timeout) => `[TIMEOUT] Cloudflare Workers AI timed out after ${timeout}ms.`,
            format429Error: (_status, errorText) => `[RATE_LIMIT_429] Cloudflare Workers AI rate limit: ${errorText}`,
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] Cloudflare Workers AI: ${errorText}`
        });
    }
}
