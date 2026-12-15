import { GoogleGenAI } from '@google/genai';
import { Agent, isQuantOpenRouterReasoningEnabled } from '../agent.ts';
import { DEFAULT_PROVIDER_MODELS, remapDeprecatedGeminiModel, isModelDead } from '../server/modelsProvider.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import type { ProviderCredential, Provider, AgentConfig } from '../types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig, AgentExperiment } from '../experiment.ts';
import { globalAgentExperimentManager } from '../experiment.ts';
import { SwarmContext } from '../context.ts';
import { sanitizeApiKey, validateProviderKey, resolveProvider } from './utils.ts';
import { buildManagerChain, buildAnalystPool, mergeFallbacks } from './managerChain.ts';
import { applyMorningProviderPolicy, getMorningPoolProviders } from './morningProviders.ts';

const safeEnv = typeof process !== "undefined" ? process.env : {} as Record<string, string | undefined>;
// 'github' removed: GitHub Models was retired on 2026-07-30, so it can never be a fallback or a pool provider.
const ALL_PROVIDERS: Provider[] = ['gemini', 'openrouter', 'groq', 'mistral', 'nvidia', 'cloudflare'];

export interface ExperimentResolutionResult {
    activeExperiment?: AgentExperiment;
    activeVariant?: AgentVariantConfig;
}

export function resolveExperimentVariant(
    settings: SwarmEngineSettings | undefined,
    targetAppId: string,
    task: string,
    context: SwarmContext
): ExperimentResolutionResult {
    const experimentManager = settings?.experimentSettings?.experimentManager || globalAgentExperimentManager;
    const activeExperiment = settings?.experimentSettings?.experimentId
        ? experimentManager.getExperiment(settings.experimentSettings.experimentId)
        : experimentManager.getActiveExperiment();

    let activeVariant: AgentVariantConfig | undefined;
    const abRoutingKey = settings?.experimentSettings?.routingKey || `${targetAppId}:${task}`;

    if (activeExperiment && activeExperiment.status === 'active' && !settings?.experimentSettings?.disableABTesting) {
        const allocatedVariant = activeExperiment.allocateVariant(abRoutingKey);
        activeVariant = allocatedVariant;
        context.addEvent({
            agentRole: 'A/B Testing Engine',
            action: 'Agent A/B Variant Dispatched',
            modelName: 'Local/ExperimentManager',
            prompt: `Allocated variant '${allocatedVariant.variantId}' (${allocatedVariant.name}) for experiment '${activeExperiment.name}'`,
            output: {
                experimentId: activeExperiment.id,
                experimentName: activeExperiment.name,
                variantId: allocatedVariant.variantId,
                variantName: allocatedVariant.name,
                isBaseline: allocatedVariant.isBaseline ?? false,
                routingKey: abRoutingKey
            },
            durationMs: 0
        });
    }

    return { activeExperiment, activeVariant };
}

export interface AnalystGap {
    role: string;
    provider: string;
}

export type AnalystReadiness =
    // The declaration build compiles the staged copy with strictNullChecks off,
    // where `ok` does not narrow, so both sides declare the same fields.
    | { ok: true; reason?: undefined; message?: undefined; missing?: undefined }
    | {
          ok: false;
          reason: 'analyst_not_configured' | 'analyst_key_missing';
          message: string;
          missing: AnalystGap[];
      };

function isMockProvider(provider: string): boolean {
    const p = String(provider || '').toLowerCase();
    return p === 'simulated' || p === 'mock' || p === 'custom-mock' || p.includes('mock') || p.includes('simulated');
}

/**
 * Cheap preflight for a run route: can this run seat at least one analyst?
 *
 * A missing analyst or a missing provider key is a client configuration fault,
 * not a server fault, so the route must answer a named 4xx before it takes a
 * run slot. Mirrors the analyst filter in resolveSwarmAgents without building
 * the agents.
 */
export function checkAnalystReadiness(settings: SwarmEngineSettings | undefined): AnalystReadiness {
    const rawAgents: AgentConfig[] = Array.isArray(settings?.agents) ? settings.agents : [];
    const managerConfig = rawAgents.find(
        (a: AgentConfig) => a.id === 'manager' || a.role === 'Manager Node' || a.role === 'GodView Compiler'
    );
    const analystConfigs = rawAgents.filter(
        (a: AgentConfig) => a !== managerConfig && a.id !== 'manager' && a.provider !== 'none'
    );

    if (analystConfigs.length === 0) {
        return {
            ok: false,
            reason: 'analyst_not_configured',
            message:
                'No Analyst agents are configured for this app. Add at least one Analyst agent with a provider and model before starting a run.',
            missing: []
        };
    }

    const missing: AnalystGap[] = [];
    for (const ac of analystConfigs) {
        const { key } = resolveProvider(ac.provider, settings);
        const finalKey = ac.apiKey ? sanitizeApiKey(ac.apiKey) : key;
        if (!finalKey && !isMockProvider(ac.provider)) {
            missing.push({ role: String(ac.role || ac.id || 'Analyst'), provider: String(ac.provider || '') });
        }
    }

    if (missing.length === 0) return { ok: true };

    const named = missing.map((m) => `${m.role} (${m.provider})`).join(', ');
    return {
        ok: false,
        reason: 'analyst_key_missing',
        message: `Missing API key for analyst ${named}. Set the provider key on the server before starting a run.`,
        missing
    };
}

export interface ResolvedSwarmAgents {
    managerAgent: Agent;
    analysts: Agent[];
    dedicatedCriticAgent: Agent | null;
    managerModel: string;
    managerConfig: AgentConfig;
}

export function resolveSwarmAgents(
    settings: SwarmEngineSettings | undefined,
    activeVariant: AgentVariantConfig | undefined,
    defaultAi?: GoogleGenAI
): ResolvedSwarmAgents {
    const requestedAgents = (activeVariant?.agents && activeVariant.agents.length > 0)
        ? activeVariant.agents
        : (settings?.agents || []);
    // Morning runs (morning_judge): non-Groq primary with Groq last-resort fallback (see morningProviders.ts). Other runs unchanged.
    const isMorningRun = (settings as any)?.responseSchema === 'morning_judge';
    const rawAgents = isMorningRun ? applyMorningProviderPolicy(requestedAgents, settings) : requestedAgents;
    let managerConfig = rawAgents.find((a: AgentConfig) => a.id === 'manager' || a.role === 'Manager Node' || a.role === 'GodView Compiler');
    const dedicatedCriticConfig = rawAgents.find((a: AgentConfig) => a.id === 'critic' || a.role?.toLowerCase().includes('critic') || a.role?.toLowerCase().includes('verifier')) || settings?.critic;
    const analystConfigs = rawAgents.filter((a: AgentConfig) => a !== managerConfig && a.id !== 'manager' && a.provider !== 'none');

    const hasUserGemini = !!settings?.geminiApiKey;
    if (!managerConfig) {
        const defaultProvider = hasUserGemini || safeEnv.GEMINI_API_KEY ? 'gemini' : 'openrouter';
        managerConfig = {
            id: 'manager',
            role: 'Manager Node',
            provider: defaultProvider,
            model: ''
        };
    }
    // PS3: global analyst fallback pool. Any keyed, healthy provider can cover a failed seat,
    // not only providers that already have a seat in this run.
    // Morning runs (morning_judge) do NOT borrow from the global pool: seat-model providers only (pre-PS3 behavior),
    // routing Cloudflare -> NVIDIA -> OpenRouter -> Mistral -> Gemini ahead of Groq last-resort fallback.
    const availableFallbacks: ProviderCredential[] = buildAnalystPool(
        isMorningRun ? getMorningPoolProviders() : ALL_PROVIDERS,
        settings,
        rawAgents,
        defaultAi,
        { seatModelsOnly: isMorningRun }
    );

    const normalizeModelForProvider = (provider: string, rawModel?: string): string => {
        const chosen = (rawModel || DEFAULT_PROVIDER_MODELS[provider] || '').trim();
        return provider === 'gemini' ? remapDeprecatedGeminiModel(chosen) : chosen;
    };

    const normalizeFallbackList = (rawFallbacks: any[] | undefined): ProviderCredential[] => {
        if (!Array.isArray(rawFallbacks)) return [];
        const out: ProviderCredential[] = [];
        for (const fb of rawFallbacks) {
            if (!fb || !fb.provider) continue;
            const prov = fb.provider as Provider;
            const { key, client } = resolveProvider(prov, settings || ({} as SwarmEngineSettings), defaultAi);
            const fbKey = fb.apiKey ? sanitizeApiKey(fb.apiKey) : key;
            const fbModel = normalizeModelForProvider(prov, fb.modelName || fb.model);
            const isFbMock = prov === 'simulated' || prov === 'mock' || String(prov).includes('mock') || String(prov).includes('simulated');
            if (!fbKey && !isFbMock) continue;
            out.push({
                provider: prov,
                modelName: fbModel,
                apiKey: fbKey,
                aiClient: fb.aiClient || client
            });
        }
        return out;
    };

    const { key: mKey, client: mClient } = resolveProvider(managerConfig.provider, settings, defaultAi);
    const finalMKey = managerConfig.apiKey ? sanitizeApiKey(managerConfig.apiKey) : mKey;
    validateProviderKey(managerConfig.provider, finalMKey, managerConfig.role || 'Manager Node');
    const managerModel = normalizeModelForProvider(
        managerConfig.provider,
        managerConfig.model || (managerConfig as any).modelName
    );
    const explicitManagerFallbacks = normalizeFallbackList((managerConfig as any).fallbackProviders || (managerConfig as any).fallbacks);
    const isHydrogenModel = (model?: string) => /gemini-4-hydrogen/i.test(String(model || ''));
    const managerFallbacks = mergeFallbacks(
        explicitManagerFallbacks,
        buildManagerChain(defaultAi, { provider: managerConfig.provider, model: managerModel }),
        availableFallbacks
    ).filter(f =>
        !isHydrogenModel(f.modelName) &&
        !(f.provider === managerConfig.provider && (f.modelName || '') === managerModel)
    );
    const managerAgent = new Agent('Manager Node', managerModel, managerConfig.provider, finalMKey, mClient, managerFallbacks);
    managerAgent.preserveFallbackOrder = true;
    managerAgent.id = managerConfig.id || managerConfig.role || 'manager';
    managerAgent.maxTokens = managerConfig.maxTokens;
    managerAgent.disableFallback = !!settings?.disableFallback;

    const analysts: Agent[] = [];
    for (const ac of analystConfigs) {
        const { key: aKey, client: aClient } = resolveProvider(ac.provider, settings, defaultAi);
        const finalAKey = ac.apiKey ? sanitizeApiKey(ac.apiKey) : aKey;
        const isMock = ac.provider === 'simulated' || ac.provider === 'mock' || ac.provider === 'custom-mock' || ac.provider.includes('mock') || ac.provider.includes('simulated');
        if (finalAKey || isMock) {
            const aModel = normalizeModelForProvider(ac.provider, ac.model || (ac as any).modelName);
            const explicitFallbacks = normalizeFallbackList((ac as any).fallbackProviders || (ac as any).fallbacks);
            const isQuantA1 = ac.id === 'a1' || /\bquant\b/i.test(ac.role || '');
            const a1GeminiSiblings: ProviderCredential[] =
                isQuantA1 && ac.provider === 'gemini'
                    ? (['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'] as const)
                        .filter((m) => m !== aModel && globalProviderLimiter.isAvailable('gemini', m) && !isModelDead('gemini', m))
                        .map((m) => ({
                            provider: 'gemini' as Provider,
                            modelName: m,
                            apiKey: finalAKey,
                            aiClient: aClient
                        }))
                    : [];
            const nonSameProviderFallbacks = mergeFallbacks(explicitFallbacks, availableFallbacks).filter(f => f.provider !== ac.provider);
            const peerPrimaryModels = isQuantA1 && isQuantOpenRouterReasoningEnabled()
                ? analystConfigs
                    .filter((other) => other !== ac)
                    .map((other) => normalizeModelForProvider(other.provider, other.model || (other as any).modelName))
                    .map((m) => String(m || '').trim())
                    .filter(Boolean)
                : [];
            const peerPrimarySet = new Set(peerPrimaryModels.map((m) => m.toLowerCase()));
            const rawFallbacks = a1GeminiSiblings.length > 0
                ? mergeFallbacks(explicitFallbacks.filter(f => f.provider === 'gemini'), a1GeminiSiblings, nonSameProviderFallbacks)
                : nonSameProviderFallbacks;
            const aFallbacks = peerPrimarySet.size > 0
                ? rawFallbacks.filter((f) => !f.modelName || !peerPrimarySet.has(f.modelName.toLowerCase()))
                : rawFallbacks;
            const analyst = new Agent(ac.role || 'Analyst', aModel, ac.provider, finalAKey, aClient, aFallbacks);
            if (peerPrimaryModels.length > 0) {
                analyst.peerPrimaryModels = peerPrimaryModels;
            }
            analyst.id = ac.id || ac.role;
            analyst.maxTokens = ac.maxTokens;
            analyst.disableFallback = !!(settings?.disableFallback || (ac as any).disableFallback || (ac as any).strictProvider);
            if (explicitFallbacks.length > 0 || a1GeminiSiblings.length > 0) {
                analyst.preserveFallbackOrder = true;
            }
            analysts.push(analyst);
        } else {
            console.warn(`Skipping ${ac.role}: missing API key for ${ac.provider}`);
        }
    }

    let dedicatedCriticAgent: Agent | null = null;
    if (dedicatedCriticConfig) {
        const { key: cKey, client: cClient } = resolveProvider(dedicatedCriticConfig.provider, settings, defaultAi);
        const finalCKey = dedicatedCriticConfig.apiKey ? sanitizeApiKey(dedicatedCriticConfig.apiKey) : cKey;
        const isCriticMock = dedicatedCriticConfig.provider === 'simulated' || dedicatedCriticConfig.provider === 'mock' || dedicatedCriticConfig.provider === 'custom-mock' || dedicatedCriticConfig.provider.includes('mock') || dedicatedCriticConfig.provider.includes('simulated');
        if (finalCKey || isCriticMock) {
            const cModel = normalizeModelForProvider(dedicatedCriticConfig.provider, dedicatedCriticConfig.model || (dedicatedCriticConfig as any).modelName);
            const explicitCriticFallbacks = normalizeFallbackList((dedicatedCriticConfig as any).fallbackProviders || (dedicatedCriticConfig as any).fallbacks);
            const cFallbacks = mergeFallbacks(
                explicitCriticFallbacks,
                buildManagerChain(defaultAi, { provider: dedicatedCriticConfig.provider, model: cModel }),
                availableFallbacks
            ).filter(f => f.provider !== dedicatedCriticConfig.provider && !isHydrogenModel(f.modelName));
            dedicatedCriticAgent = new Agent(dedicatedCriticConfig.role || 'Verification Critic', cModel, dedicatedCriticConfig.provider, finalCKey, cClient, cFallbacks);
            dedicatedCriticAgent.id = dedicatedCriticConfig.id || dedicatedCriticConfig.role || 'critic';
            dedicatedCriticAgent.maxTokens = dedicatedCriticConfig.maxTokens;
            dedicatedCriticAgent.disableFallback = !!(dedicatedCriticConfig as any).strictProvider;
            dedicatedCriticAgent.preserveFallbackOrder = true;
        }
    }

    if (analysts.length === 0) {
        throw new Error('No active Analysts found. Please configure at least one Analyst agent in settings and ensure its API key is provided.');
    }

    return {
        managerAgent,
        analysts,
        dedicatedCriticAgent,
        managerModel,
        managerConfig
    };
}
