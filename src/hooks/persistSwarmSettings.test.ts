// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { persistSwarmSettings } from './useSwarmSettings.ts';

describe('persistSwarmSettings', () => {
    beforeEach(() => {
        localStorage.clear();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('sanitizes settings before writing and dispatches a storage event', () => {
        const listener = vi.fn();
        window.addEventListener('storage', listener);

        try {
            persistSwarmSettings({
                appId: 'duelodds',
                geminiApiKey: 'secret-gemini',
                openRouterApiKey: 'secret-openrouter',
                qdrantApiKey: 'secret-qdrant',
                ephemeralKeys: false,
                appToken: 'secret-app-token',
                agents: [
                    {
                        id: 'manager',
                        role: 'Manager Node',
                        provider: 'gemini',
                        model: 'gemini-3.5-flash-lite',
                        apiKey: 'secret-agent-key'
                    }
                ]
            } as any);

            const stored = JSON.parse(localStorage.getItem('swarm_settings') || '{}');
            expect(stored.appId).toBe('duelodds');
            expect(stored.geminiApiKey).toBe('');
            expect(stored.openRouterApiKey).toBe('');
            expect(stored.qdrantApiKey).toBe('');
            expect(stored.ephemeralKeys).toBe(true);
            expect(stored.appToken).toBeUndefined();
            expect(stored.agents[0].apiKey).toBeUndefined();
            expect(stored.agents[0].model).toBe('gemini-3.5-flash-lite');
            expect(listener).toHaveBeenCalledTimes(1);
        } finally {
            window.removeEventListener('storage', listener);
        }
    });
});
