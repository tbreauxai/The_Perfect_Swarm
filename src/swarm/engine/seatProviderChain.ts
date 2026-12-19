import type { GoogleGenAI } from '@google/genai';
import type { Provider, ProviderCredential, SwarmEngineSettings } from '../types.ts';
import { resolveProvider } from './utils.ts';

/** A single ordered target in a test-profile seat fallback chain. */
export interface SeatProviderTarget {
    readonly provider: Provider;
    readonly model: string;
}

/**
 * Resolve an ordered seat chain to concrete provider credentials.
 * - Keeps the declared order.
 * - Skips providers without a configured key instead of calling them with an empty key.
 * - Never includes the same provider+model twice.
 */
export function resolveSeatProviderChain(
    targets: readonly SeatProviderTarget[],
    settings?: SwarmEngineSettings,
    defaultAi?: GoogleGenAI
): ProviderCredential[] {
    const out: ProviderCredential[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
        const id = `${target.provider}::${target.model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const resolved = resolveProvider(target.provider, settings, defaultAi);
        if (!resolved.key) continue;
        out.push({
            provider: target.provider,
            apiKey: resolved.key,
            modelName: target.model,
            ...(resolved.client ? { aiClient: resolved.client } : {})
        });
    }
    return out;
}

/** Parse an Agent completion modelName ("provider / model") into its parts. */
export function parseSeatProviderModel(modelName: string | null | undefined): {
    provider: string;
    model: string;
} | null {
    const raw = String(modelName || '').trim();
    if (!raw) return null;
    const match = raw.match(/^([A-Za-z0-9_-]+)\s*\/\s*(.+)$/);
    if (!match) return null;
    const provider = match[1];
    const model = match[2];
    if (!provider || !model) return null;
    return { provider: provider.toLowerCase(), model: model.trim() };
}
