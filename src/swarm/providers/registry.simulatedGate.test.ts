import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGINAL_ENV = { ...process.env };

/**
 * The registry caches its adapter map in static state, so each case needs a
 * fresh module instance to observe a different environment.
 */
async function loadRegistry(env: Record<string, string | undefined>) {
    vi.resetModules();
    const nextEnv: NodeJS.ProcessEnv = { ...ORIGINAL_ENV };
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
            delete nextEnv[key];
        } else {
            nextEnv[key] = value;
        }
    }
    process.env = nextEnv;
    return import('./registry.ts');
}

describe('simulated provider gate', () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.resetModules();
        process.env = { ...ORIGINAL_ENV };
        vi.restoreAllMocks();
    });

    it('registers the simulated provider under NODE_ENV=test', async () => {
        const { ProviderRegistry } = await loadRegistry({ NODE_ENV: 'test' });

        expect(ProviderRegistry.list()).toContain('simulated');
        expect(ProviderRegistry.get('simulated').providerName).toBe('simulated');
        expect(ProviderRegistry.get('SIMULATED').providerName).toBe('simulated');
    });

    it('refuses the simulated provider in production', async () => {
        const { ProviderRegistry } = await loadRegistry({ NODE_ENV: 'production' });

        expect(ProviderRegistry.list()).not.toContain('simulated');
        expect(() => ProviderRegistry.get('simulated')).toThrow(/disabled outside tests/i);
        expect(() => ProviderRegistry.get('simulated')).toThrow(/SWARM_ALLOW_SIMULATED/);
    });

    it('keeps every live provider available in production and gates retired github out of selection', async () => {
        const { ProviderRegistry } = await loadRegistry({ NODE_ENV: 'production' });

        for (const provider of ['gemini', 'groq', 'openrouter', 'cohere', 'cloudflare', 'nvidia']) {
            expect(ProviderRegistry.get(provider).providerName).toBe(provider);
        }
        expect(ProviderRegistry.list()).not.toContain('github');
        expect(() => ProviderRegistry.get('github')).toThrow(/retired/i);
        expect(ProviderRegistry.list()).not.toContain('mistral');
        expect(() => ProviderRegistry.get('mistral')).toThrow(/removed|no_remaining_provider/i);
    });

    it('ignores SWARM_ALLOW_SIMULATED in production', async () => {
        const { ProviderRegistry } = await loadRegistry({
            NODE_ENV: 'production',
            SWARM_ALLOW_SIMULATED: 'true'
        });

        expect(() => ProviderRegistry.get('simulated')).toThrow(/disabled outside tests/i);
    });

    it('refuses the simulated provider in development unless explicitly opted in', async () => {
        const disabled = await loadRegistry({ NODE_ENV: undefined });
        expect(() => disabled.ProviderRegistry.get('simulated')).toThrow(/disabled outside tests/i);

        const optedIn = await loadRegistry({ NODE_ENV: undefined, SWARM_ALLOW_SIMULATED: 'true' });
        expect(optedIn.ProviderRegistry.get('simulated').providerName).toBe('simulated');
    });

    it('reports the gate state from isSimulatedProviderEnabled', async () => {
        const { isSimulatedProviderEnabled } = await import('./registry.ts');

        expect(isSimulatedProviderEnabled({ NODE_ENV: 'test' })).toBe(true);
        expect(isSimulatedProviderEnabled({ NODE_ENV: 'production' })).toBe(false);
        expect(isSimulatedProviderEnabled({ NODE_ENV: 'production', SWARM_ALLOW_SIMULATED: 'true' })).toBe(false);
        expect(isSimulatedProviderEnabled({})).toBe(false);
        expect(isSimulatedProviderEnabled({ SWARM_ALLOW_SIMULATED: 'true' })).toBe(true);
    });
});
