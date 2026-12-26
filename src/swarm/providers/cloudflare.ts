import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_REQUEST_POLICY, getModelOutputProfile, getSeatOutputTokenCap } from '../capabilityRegistry.ts';
import { getPracticalMaxOutputTokens, getSeatOutputCap, isOutputProbeRole, resolveThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';

/**
 * Workers AI model IDs always start with `@cf/`. A bare `author/model` ID on
 * the account AI endpoint is routed as a third-party AI Gateway model and
 * fails with 402 payment error when no prepaid credits are configured.
 */
export function normalizeCloudflareModelId(modelName?: string | null): string {
    const model = String(modelName || '').trim();
    if (!model) return model;
    return model.startsWith('@cf/') ? model : `@cf/${model}`;
}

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
        const modelName = normalizeCloudflareModelId(options.modelName);
        const modelProfile = getModelOutputProfile('cloudflare', modelName);
        const practicalMax = getPracticalMaxOutputTokens('cloudflare', modelName, options.role, options.agentId);
        const seatMaxTokens = getSeatOutputTokenCap('cloudflare', modelName, options.agentId, options.role);
        let maxTokens: number;
        if (isOutputProbeRole(options.role)) {
            const probeTokens = Math.min(options.config?.maxTokens || seatMaxTokens, seatMaxTokens);
            maxTokens = Math.max(1, Math.min(probeTokens, modelProfile.realMaxOutputTokens));
        } else {
            const appliedWire = (options.config as any)?.__seatOutputCapApplied === true;
            const seatCap = getSeatOutputCap('cloudflare', modelName, options.role, options.agentId, {
                visibleAnswerCap: options.config?.maxTokens,
                thinkingLevel: resolveThinkingLevel(options.config ?? {})
            });
            const proposedTokens = appliedWire
                ? Math.max(1, Math.floor(Number(options.config?.maxTokens) || 0))
                : seatCap.cap;
            maxTokens = Math.max(1, Math.min(proposedTokens, modelProfile.realMaxOutputTokens, practicalMax));
        }
        // Cloudflare gpt-oss keeps reasoning on; reasoning tokens count inside max_tokens.
        const configuredEffort =
            options.config?.reasoning_effort ??
            (options.config as any)?.reasoningEffort ??
            (options.config as any)?.reasoning?.effort ??
            (options.config as any)?.thinkingLevel ??
            (options.config as any)?.thinking_level;
        const reasoningEffort =
            typeof configuredEffort === 'string' && configuredEffort.trim()
                ? configuredEffort.trim()
                : 'high';
        const extraBody = /gpt-oss/i.test(modelName)
            ? { reasoning_effort: reasoningEffort }
            : undefined;

        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'Cloudflare Workers AI',
            endpoint: url,
            apiKey: token,
            modelName,
            effectiveModel: modelName,
            messages,
            maxTokens,
            visibleAnswerCap: resolveVisibleAnswerCap(options.config as any),
            isJson,
            timeoutMs,
            ...(extraBody ? { extraBody } : {}),
            formatTimeoutError: (timeout) => `[TIMEOUT] Cloudflare Workers AI timed out after ${timeout}ms.`,
            format429Error: (_status, errorText) => `[RATE_LIMIT_429] Cloudflare Workers AI rate limit: ${errorText}`,
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] Cloudflare Workers AI: ${errorText}`
        });
    }
}
