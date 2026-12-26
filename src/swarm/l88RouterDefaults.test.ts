import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
    ModelRouter,
    ROUTER_GEMINI_INSTANT_MODEL,
    ROUTER_GEMINI_STANDARD_MODEL,
    ROUTER_GROQ_INSTANT_MODEL,
    ROUTER_OPENROUTER_FREE_MODEL,
} from './router.ts';
import {
    DEFAULT_PROVIDER_MODELS,
    GEMINI_FREE_TIER_MODELS,
    remapDeprecatedGeminiModel,
} from './server/modelsProvider.ts';
import { MANAGER_CHAIN, buildManagerChain } from './seatChainPolicy.ts';
import { resolveSwarmAgents } from './engine/agentResolution.ts';
import {
    applyMorningProviderPolicy,
    MORNING_NO_GROQ_JUDGE_REPLACEMENTS,
    MORNING_NO_GROQ_SEAT_REPLACEMENTS,
} from './seatChainPolicy.ts';
import { buildDefaultAgents } from './morning/index.ts';
import { DEFAULT_SWARM_SETTINGS } from '../hooks/useSwarmSettings.ts';
import { WORKING_MODELS } from '../components/optimization/optimizationCaches.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import type { Provider } from './types.ts';

const STALE_MODEL_PATTERNS: RegExp[] = [
    /^gemini-(?:1\.|2\.0|2\.5)/i,
    /^gemini-3\.5-flash$/i,
    /llama-3\.1-8b-instant/i,
    /meta-llama\/llama-3\.(?:1-8b-instruct|3-70b-instruct):free/i,
    /@cf\/meta\/llama-3\.1-8b-instruct/i,
    /qwen2\.5-72b-instruct/i,
];

function expectNonStaleModel(model: string): void {
    expect(typeof model).toBe('string');
    expect(model.length).toBeGreaterThan(0);
    for (const pattern of STALE_MODEL_PATTERNS) {
        expect(model).not.toMatch(pattern);
    }
}

describe('L88 router and provider defaults', () => {
    beforeEach(() => {
        globalProviderLimiter.reset();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        globalProviderLimiter.reset();
    });

    it('router recommendations return current non-stale models for every provider and tier', () => {
        const providers: Provider[] = [
            'gemini',
            'groq',
            'openrouter',
            'mistral',
            'cohere',
            'nvidia',
            'cloudflare',
        ];
        const tiers = ['instant', 'simple', 'formatting', 'complex'] as const;

        for (const provider of providers) {
            for (const tier of tiers) {
                const model = ModelRouter.getRecommendedModel(provider, tier);
                expectNonStaleModel(model);
                expect(ModelRouter.isValidModel(model)).toBe(true);
                if (provider === 'openrouter') {
                    expect(model.endsWith(':free')).toBe(true);
                }
                if (provider === 'gemini') {
                    expect(GEMINI_FREE_TIER_MODELS).toContain(model);
                }
            }
        }

        expect(ROUTER_GEMINI_INSTANT_MODEL).toBe('gemini-3.5-flash-lite');
        expect(ROUTER_GEMINI_STANDARD_MODEL).toBe('gemini-3.8-flash');
        expect(ROUTER_GROQ_INSTANT_MODEL).toBe('openai/gpt-oss-20b');
        expect(ROUTER_OPENROUTER_FREE_MODEL).toBe('nvidia/nemotron-3.5-lightning:free');
        expect(ModelRouter.getRecommendedModel('gemini', 'instant')).toBe('gemini-3.5-flash-lite');
        expect(ModelRouter.getRecommendedModel('gemini', 'simple')).toBe('gemini-3.8-flash');
        expect(ModelRouter.getRecommendedModel('groq', 'instant')).toBe('openai/gpt-oss-20b');
        expect(ModelRouter.getRecommendedModel('groq', 'complex')).toBe('openai/gpt-oss-120b');
        expect(ModelRouter.getRecommendedModel('openrouter', 'complex')).toBe('nvidia/nemotron-3.5-lightning:free');
        expect(ModelRouter.getRecommendedModel('nvidia', 'simple')).toBe(DEFAULT_PROVIDER_MODELS.nvidia);
        expect(ModelRouter.getRecommendedModel('cloudflare', 'simple')).toBe(DEFAULT_PROVIDER_MODELS.cloudflare);
        expectNonStaleModel(ModelRouter.getRecommendedModel('unknown' as Provider, 'simple'));
    });

    it('tiered offload routes fast work to current non-stale models', () => {
        const scGroq = ModelRouter.classifyTieredModelOffload('Routine scorecard triage', 'groq', { isScorecard: true });
        expect(scGroq.modelName).toBe('openai/gpt-oss-20b');
        expectNonStaleModel(scGroq.modelName);

        const scOpenRouter = ModelRouter.classifyTieredModelOffload('Routine scorecard triage', 'openrouter', { isScorecard: true });
        expect(scOpenRouter.modelName).toBe('nvidia/nemotron-3.5-lightning:free');
        expect(scOpenRouter.modelName.endsWith(':free')).toBe(true);

        const mathGemini = ModelRouter.classifyTieredModelOffload('Deterministic math check', 'gemini', { isHeuristic: true });
        expect(mathGemini.modelName).toBe('gemini-3.5-flash-lite');

        const fastNvidia = ModelRouter.classifyTieredModelOffload('Routine scorecard triage', 'nvidia', { isScorecard: true });
        expect(fastNvidia.modelName).toBe(DEFAULT_PROVIDER_MODELS.nvidia);
        expectNonStaleModel(fastNvidia.modelName);

        const fastCloudflare = ModelRouter.classifyTieredModelOffload('Routine scorecard triage', 'cloudflare', { isScorecard: true });
        expect(fastCloudflare.modelName).toBe(DEFAULT_PROVIDER_MODELS.cloudflare);
        expectNonStaleModel(fastCloudflare.modelName);

        const complexTask = ModelRouter.classifyTieredModelOffload(
            'Deep cross-reference correlation and full multi-agent synthesis',
            'gemini',
            { chunkCount: 4 }
        );
        expect(complexTask.isOffloadedToFastTier).toBe(false);
        expect(complexTask.modelName).toBe('gemini-3.8-flash');
    });

    it('default provider maps, rosters, and working model lists have no stale IDs', () => {
        for (const [provider, model] of Object.entries(DEFAULT_PROVIDER_MODELS)) {
            expectNonStaleModel(model);
            if (provider === 'openrouter') {
                expect(model.endsWith(':free')).toBe(true);
            }
        }
        expect(DEFAULT_PROVIDER_MODELS.gemini).toBe('gemini-3.5-flash-lite');
        expect(remapDeprecatedGeminiModel(DEFAULT_PROVIDER_MODELS.gemini)).toBe(DEFAULT_PROVIDER_MODELS.gemini);
        expect(DEFAULT_PROVIDER_MODELS.cloudflare).toBe('@cf/meta/llama-3.3-70b-instruct-fp8-fast');
        expect(DEFAULT_PROVIDER_MODELS.nvidia).toBe('nvidia/nemotron-3.5-lightning-30b-a3b');

        for (const entry of [...MORNING_NO_GROQ_SEAT_REPLACEMENTS, ...MORNING_NO_GROQ_JUDGE_REPLACEMENTS]) {
            expectNonStaleModel(entry.model);
            if (entry.provider === 'openrouter') {
                expect(entry.model.endsWith(':free')).toBe(true);
            }
        }
        for (const entry of MANAGER_CHAIN) {
            expectNonStaleModel(entry.model);
        }
        for (const agent of DEFAULT_SWARM_SETTINGS.agents) {
            expectNonStaleModel(agent.model);
        }
        for (const entry of WORKING_MODELS) {
            expectNonStaleModel(entry.model);
        }
    });

    it('fallback chains still resolve with the current default models', () => {
        vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf-token');
        vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cf-acct');
        vi.stubEnv('NVIDIA_API_KEY', 'nvapi-key');
        vi.stubEnv('GEMINI_API_KEY', 'gemini-key');
        vi.stubEnv('GROQ_API_KEY', 'gsk-key');
        vi.stubEnv('MISTRAL_API_KEY', 'mistral-key');
        vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-key');

        const managerChain = buildManagerChain();
        expect(managerChain.length).toBeGreaterThan(0);
        const chainIds = managerChain.map((entry) => `${entry.provider}:${entry.modelName}`);
        expect(chainIds).toContain('cloudflare:@cf/openai/gpt-oss-120b');
        expect(chainIds).toContain('cloudflare:@cf/qwen/qwen3.8-27b');
        expect(chainIds).toContain('nvidia:nvidia/nemotron-3.5-lightning-30b-a3b');
        expect(chainIds).toContain('gemini:gemini-3.5-flash-lite');
        for (const entry of managerChain) {
            expect(entry.apiKey).toBeTruthy();
            expectNonStaleModel(String(entry.modelName));
        }

        const agents = [
            { id: 'manager', role: 'Manager Node', provider: 'gemini', model: DEFAULT_PROVIDER_MODELS.gemini },
            { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: DEFAULT_PROVIDER_MODELS.gemini },
            { id: 'a2', role: 'Market Proposer', provider: 'groq', model: DEFAULT_PROVIDER_MODELS.groq },
            { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: DEFAULT_PROVIDER_MODELS.openrouter },
        ];
        const resolved = resolveSwarmAgents({ agents } as any, undefined);
        expectNonStaleModel(resolved.managerAgent.modelName);
        const seats = [...resolved.analysts, resolved.dedicatedCriticAgent!].filter(Boolean);
        expect(seats.length).toBeGreaterThanOrEqual(3);
        for (const seat of seats) {
            expectNonStaleModel(seat.modelName);
            const fallbacks = seat.getFallbacks();
            expect(fallbacks.length).toBeGreaterThan(0);
            for (const fallback of fallbacks) {
                expectNonStaleModel(String(fallback.modelName));
            }
            expect(fallbacks.some((fallback) => fallback.provider === 'nvidia')).toBe(true);
        }
        // Role-specific chains: manager/critic paths keep reasoning Cloudflare, automatic analyst chains omit it.
        expect(resolved.managerAgent.getFallbacks().some((fallback) => fallback.provider === 'cloudflare')).toBe(true);

        const routed = ModelRouter.createRoutedAgent({
            complexity: 'simple',
            role: 'Routed',
            apiKey: 'k',
            provider: 'gemini',
        });
        expectNonStaleModel(routed.modelName);
        expect(routed.provider).toBe('gemini');

        const morningEnv = {
            GEMINI_API_KEY: 'g-key',
            GROQ_API_KEY: 'gsk-key',
            OPENROUTER_API_KEY: 'sk-or-key',
            MISTRAL_API_KEY: 'm-key',
        };
        const morningSettings = {
            responseSchema: 'morning_judge',
            geminiApiKey: morningEnv.GEMINI_API_KEY,
            groqApiKey: morningEnv.GROQ_API_KEY,
            openRouterApiKey: morningEnv.OPENROUTER_API_KEY,
            mistralApiKey: morningEnv.MISTRAL_API_KEY,
        } as any;
        const morning = applyMorningProviderPolicy(buildDefaultAgents(morningEnv), morningSettings);
        expect(morning.length).toBeGreaterThan(0);
        for (const agent of morning) {
            expectNonStaleModel(agent.model);
            if (agent.provider === 'openrouter') {
                expect(agent.model.endsWith(':free')).toBe(true);
            }
        }
    });

    it('does not blacklist user-supplied stale model IDs (isValidModel remains non-empty check)', () => {
        expect(ModelRouter.isValidModel('gemini-2.5-flash')).toBe(true);
        expect(ModelRouter.isValidModel('llama-3.1-8b-instant')).toBe(true);
        const agent = ModelRouter.createRoutedAgent({
            complexity: 'simple',
            role: 'User Model',
            apiKey: 'k',
            provider: 'gemini',
            modelName: 'gemini-2.5-flash',
        });
        expect(agent.modelName).toBe('gemini-2.5-flash');
    });
});
