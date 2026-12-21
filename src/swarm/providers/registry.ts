import type { ProviderAdapter } from './adapter.ts';
import { GeminiAdapter } from './gemini.ts';
import { GroqAdapter } from './groq.ts';
import { OpenRouterAdapter } from './openrouter.ts';
import { MistralAdapter } from './mistral.ts';
import { CohereAdapter } from './cohere.ts';
import { GITHUB_MODELS_RETIRED_MESSAGE } from './github.ts';
import { CloudflareAdapter } from './cloudflare.ts';
import { NvidiaAdapter } from './nvidia.ts';
import { SimulatedAdapter } from './simulated.ts';

/**
 * The simulated adapter fabricates output instead of calling a model: it returns
 * a blanket `{ pass: true }` verdict to every critic prompt and a canned
 * dashboard to the manager. Once that output is stored it is indistinguishable
 * from a real analysis (a `judge_source: "swarm"` row, for example), so it must
 * never be reachable from a production run.
 *
 * Enabled for tests (`NODE_ENV=test`) and for explicit local/staging use via
 * `SWARM_ALLOW_SIMULATED=true`, which production always ignores.
 */
export function isSimulatedProviderEnabled(
    env: Record<string, string | undefined> = typeof process !== 'undefined'
        ? (process.env as Record<string, string | undefined>)
        : {}
): boolean {
    if (env.NODE_ENV === 'test') return true;
    if (env.NODE_ENV === 'production') return false;
    return env.SWARM_ALLOW_SIMULATED === 'true';
}

export function isRetiredProvider(providerName: string): boolean {
    return String(providerName || '').trim().toLowerCase() === 'github';
}

export class ProviderRegistry {
    private static adapters: Map<string, ProviderAdapter> = new Map();
    private static initialized = false;

    private static init() {
        if (this.initialized) return;
        this.initialized = true;
        this.register(new GeminiAdapter());
        this.register(new GroqAdapter());
        this.register(new OpenRouterAdapter());
        this.register(new MistralAdapter());
        this.register(new CohereAdapter());
        this.register(new CloudflareAdapter());
        this.register(new NvidiaAdapter());
        // GitHub Models was retired on 2026-07-30: never register it for runtime selection.
        if (isSimulatedProviderEnabled()) {
            this.register(new SimulatedAdapter());
        }
    }
    static register(adapter: ProviderAdapter): void {
        this.init();
        this.adapters.set(adapter.providerName.toLowerCase(), adapter);
    }

    static get(providerName: string): ProviderAdapter {
        this.init();
        const key = providerName.toLowerCase();
        if (isRetiredProvider(key)) {
            throw new Error(GITHUB_MODELS_RETIRED_MESSAGE);
        }
        const adapter = this.adapters.get(key);
        if (adapter) {
            return adapter;
        }
        if (key === 'simulated') {
            throw new Error(
                `The simulated provider ('${providerName}') is disabled outside tests: it fabricates analysis instead of calling a model. ` +
                `Use a real provider for this run, or set SWARM_ALLOW_SIMULATED=true for a local or staging run (ignored in production).`
            );
        }
        throw new Error(`Unsupported AI Provider: '${providerName}'. Registered providers: ${Array.from(this.adapters.keys()).join(', ')}`);
    }

    static list(): string[] {
        this.init();
        return Array.from(this.adapters.keys());
    }
}
