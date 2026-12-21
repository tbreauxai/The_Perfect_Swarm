import { GoogleGenAI } from "@google/genai";
import type { Provider, SwarmEngineSettings } from "../types.ts";
import { isRemovedProvider } from "../providers/registry.ts";
export interface ProviderResolution {
    key: string;
    client?: GoogleGenAI;
}

/**
 * Sanitizes raw API keys by stripping 'Bearer ', 'Token ', redundant whitespace, quotes, and backticks.
 */
export function sanitizeApiKey(k: string | undefined | null): string {
    if (!k || typeof k !== 'string') return '';
    return k
        .replace(/^(?:Bearer\s*:?|Token\s*:?)+/i, '')
        .replace(/["'`<>]/g, '')
        .trim();
}

/**
 * Validates provider-specific key conventions and throws descriptive errors.
 */
export function validateProviderKey(provider: Provider, key: string, role: string = 'Agent'): void {
    const p = String(provider || '').toLowerCase();
    if (p === 'simulated' || p === 'mock' || p === 'custom-mock' || p.includes('mock') || p.includes('simulated')) {
        return;
    }

    if (!key) {
        throw new Error(`Missing API Key for ${role} provider (${provider}). Please configure it in settings.`);
    }

    if (provider === 'openrouter' && !key.startsWith('sk-or-v1-')) {
        throw new Error(`Invalid OpenRouter key format for ${role}. OpenRouter keys must begin with 'sk-or-v1-'. If you entered an OpenAI key (sk-...), please obtain a valid OpenRouter key from openrouter.ai/keys.`);
    }
}

const safeEnv = typeof process !== 'undefined' ? process.env : {} as Record<string, string | undefined>;

/**
 * Resolves credentials and SDK clients for supported LLM providers from settings or process.env.
 */
export function resolveProvider(
    provider: string,
    settings: SwarmEngineSettings | undefined,
    defaultAi?: GoogleGenAI
): ProviderResolution {
    let key = '';
    let client: GoogleGenAI | undefined = undefined;
    const providerKey = String(provider || '').trim().toLowerCase();

    // Removed providers never resolve a key, even from legacy settings or environment values.
    if (isRemovedProvider(providerKey)) {
        return { key: '', client: undefined };
    }

    switch (providerKey) {
        case 'gemini': {
            key = sanitizeApiKey(settings?.geminiApiKey || safeEnv.GEMINI_API_KEY);
            client = key
                ? new GoogleGenAI({ apiKey: key })
                : defaultAi;
            break;
        }
        case 'groq': {
            key = sanitizeApiKey(settings?.groqApiKey || safeEnv.GROQ_API_KEY);
            break;
        }
        case 'openrouter': {
            key = sanitizeApiKey(settings?.openRouterApiKey || safeEnv.OPENROUTER_API_KEY);
            break;
        }
        case 'cohere': {
            key = sanitizeApiKey(settings?.cohereApiKey || safeEnv.COHERE_API_KEY);
            break;
        }
        case 'cloudflare': {
            const rawKey = sanitizeApiKey(settings?.cloudflareApiToken || safeEnv.CLOUDFLARE_API_TOKEN || safeEnv.CLOUDFLARE_WORKERS_AI_TOKEN);
            const account = sanitizeApiKey(settings?.cloudflareAccountId || safeEnv.CLOUDFLARE_ACCOUNT_ID || safeEnv.CF_ACCOUNT_ID);
            if (rawKey && account && !rawKey.includes(':')) {
                key = `${account}:${rawKey}`;
            } else {
                key = rawKey;
            }
            break;
        }
        case 'nvidia': {
            key = sanitizeApiKey(settings?.nvidiaApiKey || safeEnv.NVIDIA_API_KEY);
            break;
        }
        case 'github': {
            key = sanitizeApiKey(settings?.githubToken || safeEnv.GITHUB_TOKEN);
            break;
        }
        default: {
            const dynamicKey = settings?.[`${provider}ApiKey`] || settings?.[provider] || safeEnv[`${provider.toUpperCase()}_API_KEY`];
            key = sanitizeApiKey(dynamicKey);
            break;
        }
    }

    return { key, client };
}
