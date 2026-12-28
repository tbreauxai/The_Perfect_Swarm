import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { getModelOutputProfile, getProviderRequestPolicy, getSeatOutputTokenCap } from './profiles/registry.ts';

/** Cohere json_schema rejects maxLength/maxItems; strip them at every nesting level. */
export function sanitizeCohereResponseSchema<T>(node: T): T {
    if (Array.isArray(node)) {
        return node.map((item) => sanitizeCohereResponseSchema(item)) as T;
    }
    if (!node || typeof node !== 'object') return node;
    const out: Record<string, any> = {};
    for (const [key, value] of Object.entries(node as Record<string, any>)) {
        if (key === 'maxLength' || key === 'maxItems') continue;
        out[key] = sanitizeCohereResponseSchema(value);
    }
    return out as T;
}

export const COHERE_DEFAULT_MODEL = 'command-a-03-2025';
export const COHERE_CHAT_ENDPOINT = 'https://api.cohere.ai/compatibility/v1/chat/completions';
export const COHERE_MODELS_ENDPOINT = 'https://api.cohere.com/v1/models';

/** Non-chat Cohere models (embed, rerank, speech, vision, transcribe, TTS, audio). */
const COHERE_MODELS_EXCLUDE_RE = /embed|rerank|transcribe|tts|vision|audio|speech|image/i;

export interface CohereModelInfo {
    id: string;
    label: string;
    inputTokenLimit?: number;
}

/**
 * Parses a Cohere GET /v1/models response into chat-capable model entries.
 * Keeps only models that advertise the `chat` endpoint (when endpoint metadata
 * is present) and excludes embed/rerank/transcribe/tts/vision/audio models.
 */
export function parseCohereChatModels(data: any): CohereModelInfo[] {
    const raw: any[] = Array.isArray(data?.models)
        ? data.models
        : (Array.isArray(data?.data) ? data.data : []);
    const out: CohereModelInfo[] = [];
    const seen = new Set<string>();

    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const id = String(entry.name ?? entry.id ?? '').trim();
        if (!id || seen.has(id) || COHERE_MODELS_EXCLUDE_RE.test(id)) continue;

        const endpointsRaw = Array.isArray(entry.endpoints)
            ? entry.endpoints
            : (typeof entry.endpoints === 'string'
                ? [entry.endpoints]
                : (Array.isArray(entry.default_endpoints)
                    ? entry.default_endpoints
                    : (typeof entry.default_endpoints === 'string' ? [entry.default_endpoints] : null)));
        if (endpointsRaw) {
            const endpoints = endpointsRaw.map((e: any) => String(e || '').trim().toLowerCase());
            if (!endpoints.includes('chat')) continue;
        }

        const contextLength = typeof entry.context_length === 'number'
            ? entry.context_length
            : (typeof entry.contextLength === 'number' ? entry.contextLength : undefined);
        const label = String(entry.display_name || entry.displayName || entry.name || id).trim() || id;
        seen.add(id);
        out.push({
            id,
            label,
            ...(contextLength !== undefined ? { inputTokenLimit: contextLength } : {})
        });
    }

    return out;
}

export class CohereAdapter implements ProviderAdapter {
    readonly providerName = 'cohere';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) {
            throw new Error('Missing Cohere API Key.');
        }

        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || getProviderRequestPolicy('cohere').defaultTimeoutMs;
        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const responseJsonSchema = options.config?.responseJsonSchema;
        const responseFormat = isJson && responseJsonSchema && typeof responseJsonSchema === 'object'
            ? { type: 'json_schema', json_schema: { name: 'swarm_response', schema: sanitizeCohereResponseSchema(responseJsonSchema) } }
            : undefined;

        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'Cohere',
            endpoint: COHERE_CHAT_ENDPOINT,
            apiKey: key,
            modelName: options.modelName,
            messages,
            maxTokens: Math.max(1, Math.min(options.config?.maxTokens || getSeatOutputTokenCap('cohere', options.modelName, options.agentId, options.role), getSeatOutputTokenCap('cohere', options.modelName, options.agentId, options.role), getModelOutputProfile('cohere', options.modelName).realMaxOutputTokens)),
            isJson,
            ...(responseFormat ? { responseFormat } : {}),
            timeoutMs,
            format429Error: (_status, errorText, retryAfter) => {
                const retrySuffix = retryAfter ? ` (retry-after: ${retryAfter}s)` : '';
                let detail = errorText;
                try {
                    const parsed = JSON.parse(errorText);
                    const parsedMessage = parsed?.message || parsed?.error?.message;
                    if (parsedMessage) detail = String(parsedMessage);
                } catch {
                    // Plain text 429 body: keep it as-is.
                }
                return `[RATE_LIMIT_429] Cohere API rate limit exceeded: ${detail}${retrySuffix}`;
            },
            format500Error: (status, errorText) => `[SERVER_ERROR_${status}] Cohere server error: ${errorText}`
        });
    }
}
