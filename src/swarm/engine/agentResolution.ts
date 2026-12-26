import { GoogleGenAI } from '@google/genai';
import { Agent, isQuantOpenRouterReasoningEnabled } from '../agent.ts';
import { DEFAULT_PROVIDER_MODELS, remapDeprecatedGeminiModel } from '../server/modelsProvider.ts';
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from '../providers/registry.ts';
import { normalizeCloudflareModelId } from '../providers/cloudflare.ts';
import type { ProviderCredential, Provider, AgentConfig } from '../types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig, AgentExperiment } from '../experiment.ts';
import { globalAgentExperimentManager } from '../experiment.ts';
import { SwarmContext } from '../context.ts';
import { sanitizeApiKey, validateProviderKey, resolveProvider } from './utils.ts';
import {
    applyMorningProviderPolicy,
    applySeatIndependenceGuard,
    classifySeatRole,
    isManagerLongContextRoutingEnabled,
    isSeatIndependenceEnabled,
    resolveAvailable1MCandidates,
    resolveSeatTargets
} from '../seatChainPolicy.ts';

const safeEnv = typeof process !== "undefined" ? process.env : {} as Record<string, string | undefined>;

/** Carry configured thinking level/effort from the agent profile into Agent.run without changing it. */
function applyAgentThinkingDefaults(agent: Agent, config?: AgentConfig): void {
    if (!config) return;
    const cfg = config as Record<string, any>;
    const defaults: Record<string, any> = {};
    for (const key of ['thinkingLevel', 'thinking_level', 'thinkingConfig', 'reasoning_effort', 'reasoningEffort', 'reasoning']) {
        if (cfg[key] !== undefined) defaults[key] = cfg[key];
    }
    if (Object.keys(defaults).length > 0) {
        agent.defaultRunConfig = defaults;
    }
}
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
    // Morning runs (morning_judge): non-Groq primary with Groq last-resort fallback (see seatChainPolicy.ts). Other runs unchanged.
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
            model: defaultProvider === 'gemini' ? 'gemini-3.5-flash-lite' : ''
        };
    }
    const normalizeModelForProvider = (provider: string, rawModel?: string): string => {
        const chosen = (rawModel || DEFAULT_PROVIDER_MODELS[provider] || '').trim();
        if (provider === 'gemini') return remapDeprecatedGeminiModel(chosen);
        if (provider === 'cloudflare') return normalizeCloudflareModelId(chosen);
        return chosen;
    };

    const seatIndependenceEnabled = isSeatIndependenceEnabled();
    const managerLongContextEnabled = isManagerLongContextRoutingEnabled();

    interface PendingSeat {
        seat: string;
        role: string;
        kind: 'manager' | 'critic' | 'analyst';
        provider: Provider;
        modelName: string;
        apiKey: string;
        aiClient?: GoogleGenAI;
        fallbacks: ProviderCredential[];
        config?: AgentConfig;
        isQuantA1?: boolean;
        peerPrimaryModels?: string[];
        peerPrimaryTargets?: Array<{ seat?: string; role?: string; provider: string; model?: string }>;
        preserveFallbackOrder?: boolean;
    }

    // Manager seat: with the off-by-default long-context flag, route to the first
    // available free 1M-context model (NVIDIA Nemotron 3.5 Super, else best free 1M).
    let effectiveManagerConfig: AgentConfig = { ...managerConfig };
    const originalManagerModel = normalizeModelForProvider(
        managerConfig.provider,
        managerConfig.model || (managerConfig as any).modelName
    );
    let managerModel = originalManagerModel;
    let effectiveManagerProvider = managerConfig.provider as Provider;
    let longContextCandidates = isManagerLongContextRoutingEnabled()
        ? resolveAvailable1MCandidates(settings, defaultAi)
        : [];
    if (managerLongContextEnabled && longContextCandidates.length > 0) {
        const primaryLong = longContextCandidates[0]!;
        effectiveManagerProvider = primaryLong.provider;
        managerModel = primaryLong.modelName;
        effectiveManagerConfig = {
            ...managerConfig,
            provider: String(primaryLong.provider),
            model: primaryLong.modelName
        };
        delete (effectiveManagerConfig as any).apiKey;
    }
    const managerRerouted = managerModel !== originalManagerModel || effectiveManagerProvider !== managerConfig.provider;
    if (isRemovedProvider(String(effectiveManagerProvider))) {
        throw new Error(
            `${NO_REMAINING_PROVIDER_OUTCOME}: manager provider '${effectiveManagerProvider}' was removed from the provider roster`
        );
    }
    const { key: mKey, client: mClient } = resolveProvider(effectiveManagerProvider, settings, defaultAi);
    const managerLongCandidate = managerRerouted
        ? longContextCandidates.find((c) => c.provider === effectiveManagerProvider && c.modelName === managerModel)
        : undefined;
    const finalMKey = managerRerouted
        ? (managerLongCandidate?.apiKey || mKey)
        : (managerConfig.apiKey ? sanitizeApiKey(managerConfig.apiKey) : mKey);
    const finalMClient = managerLongCandidate?.aiClient || mClient;
    validateProviderKey(effectiveManagerProvider, finalMKey, managerConfig.role || 'Manager Node');
    const resolvedManager = resolveSeatTargets({
        seat: managerConfig.id || managerConfig.role || 'manager',
        role: 'Manager Node',
        seatKind: 'manager',
        primary: {
            provider: effectiveManagerProvider,
            modelName: managerModel,
            apiKey: finalMKey,
            aiClient: finalMClient
        },
        rawConfigFallbacks: (managerConfig as any).fallbackProviders || (managerConfig as any).fallbacks,
        rawAgents,
        settings,
        defaultAi,
        isMorningRun,
        seatIndependenceEnabled,
        managerLongContextEnabled,
        managerLongContextCandidates: longContextCandidates
    });
    const managerSeat: PendingSeat = {
        seat: managerConfig.id || managerConfig.role || 'manager',
        role: 'Manager Node',
        kind: 'manager',
        provider: effectiveManagerProvider,
        modelName: managerModel,
        apiKey: finalMKey,
        aiClient: finalMClient,
        fallbacks: resolvedManager.fallbacks,
        config: managerConfig
    };

    const analystSeats: PendingSeat[] = [];
    let removedAnalystSeats = 0;
    for (const ac of analystConfigs) {
        if (isRemovedProvider(String(ac.provider))) {
            removedAnalystSeats += 1;
            console.warn(`Skipping ${ac.role}: provider ${ac.provider} was removed from the provider roster`);
            continue;
        }
        const { key: aKey, client: aClient } = resolveProvider(ac.provider, settings, defaultAi);
        const finalAKey = ac.apiKey ? sanitizeApiKey(ac.apiKey) : aKey;
        const isMock = ac.provider === 'simulated' || ac.provider === 'mock' || ac.provider === 'custom-mock' || ac.provider.includes('mock') || ac.provider.includes('simulated');
        if (finalAKey || isMock) {
            const aModel = normalizeModelForProvider(ac.provider, ac.model || (ac as any).modelName);
            const isQuantA1 = ac.id === 'a1' || /\bquant\b/i.test(ac.role || '');
            const peerPrimaryModels = isQuantA1 && isQuantOpenRouterReasoningEnabled()
                ? analystConfigs
                    .filter((other) => other !== ac)
                    .map((other) => normalizeModelForProvider(other.provider, other.model || (other as any).modelName))
                    .map((m) => String(m || '').trim())
                    .filter(Boolean)
                : [];
            const roleKind = classifySeatRole(ac.role, ac.id);
            const resolvedAnalyst = resolveSeatTargets({
                seat: String(ac.id || ac.role || ''),
                role: ac.role || 'Analyst',
                seatKind: roleKind === 'critic' ? 'critic' : 'analyst',
                primary: {
                    provider: ac.provider as Provider,
                    modelName: aModel,
                    apiKey: finalAKey,
                    aiClient: aClient
                },
                rawConfigFallbacks: (ac as any).fallbackProviders || (ac as any).fallbacks,
                rawAgents,
                settings,
                defaultAi,
                isMorningRun,
                seatIndependenceEnabled,
                managerLongContextEnabled,
                isQuantA1,
                peerPrimaryModels,
                analystSeatOrdinal: analystSeats.filter((seat) => seat.kind === 'analyst').length
            });
            analystSeats.push({
                seat: ac.id || ac.role || `analyst-${analystSeats.length + 1}`,
                role: ac.role || 'Analyst',
                kind: roleKind === 'critic' ? 'critic' : 'analyst',
                provider: ac.provider as Provider,
                modelName: aModel,
                apiKey: finalAKey,
                aiClient: aClient,
                fallbacks: resolvedAnalyst.fallbacks,
                config: ac,
                isQuantA1,
                peerPrimaryModels: peerPrimaryModels.length > 0 ? peerPrimaryModels : undefined,
                preserveFallbackOrder: resolvedAnalyst.preserveFallbackOrder
            });
        } else {
            console.warn(`Skipping ${ac.role}: missing API key for ${ac.provider}`);
        }
    }

    const analystOnlySeats = analystSeats.filter((seat) => seat.kind === 'analyst');
    for (const seat of analystOnlySeats) {
        seat.peerPrimaryTargets = analystOnlySeats
            .filter((other) => other !== seat)
            .map((other) => ({
                seat: other.seat,
                role: other.role,
                provider: other.provider,
                model: other.modelName
            }));
    }

    let criticSeat: PendingSeat | null = null;
    if (dedicatedCriticConfig && !isRemovedProvider(String(dedicatedCriticConfig.provider))) {
        const { key: cKey, client: cClient } = resolveProvider(dedicatedCriticConfig.provider, settings, defaultAi);
        const finalCKey = dedicatedCriticConfig.apiKey ? sanitizeApiKey(dedicatedCriticConfig.apiKey) : cKey;
        const isCriticMock = dedicatedCriticConfig.provider === 'simulated' || dedicatedCriticConfig.provider === 'mock' || dedicatedCriticConfig.provider === 'custom-mock' || dedicatedCriticConfig.provider.includes('mock') || dedicatedCriticConfig.provider.includes('simulated');
        if (finalCKey || isCriticMock) {
            const cModel = normalizeModelForProvider(dedicatedCriticConfig.provider, dedicatedCriticConfig.model || (dedicatedCriticConfig as any).modelName);
            const resolvedCritic = resolveSeatTargets({
                seat: dedicatedCriticConfig.id || dedicatedCriticConfig.role || 'critic',
                role: dedicatedCriticConfig.role || 'Verification Critic',
                seatKind: 'critic',
                dedicatedCritic: true,
                primary: {
                    provider: dedicatedCriticConfig.provider as Provider,
                    modelName: cModel,
                    apiKey: finalCKey,
                    aiClient: cClient
                },
                rawConfigFallbacks: (dedicatedCriticConfig as any).fallbackProviders || (dedicatedCriticConfig as any).fallbacks,
                rawAgents,
                settings,
                defaultAi,
                isMorningRun,
                seatIndependenceEnabled,
                managerLongContextEnabled
            });
            criticSeat = {
                seat: dedicatedCriticConfig.id || dedicatedCriticConfig.role || 'critic',
                role: dedicatedCriticConfig.role || 'Verification Critic',
                kind: 'critic',
                provider: dedicatedCriticConfig.provider as Provider,
                modelName: cModel,
                apiKey: finalCKey,
                aiClient: cClient,
                fallbacks: resolvedCritic.fallbacks,
                config: dedicatedCriticConfig
            };
        }
    }

    const pendingSeats: PendingSeat[] = [
        managerSeat,
        ...analystSeats,
        ...(criticSeat ? [criticSeat] : [])
    ];
    if (seatIndependenceEnabled) {
        applySeatIndependenceGuard(pendingSeats);
        if (managerSeat.provider !== effectiveManagerProvider || managerSeat.modelName !== managerModel) {
            effectiveManagerProvider = managerSeat.provider;
            managerModel = managerSeat.modelName;
            effectiveManagerConfig = {
                ...effectiveManagerConfig,
                provider: String(managerSeat.provider),
                model: managerSeat.modelName
            };
        }
    }

    const managerAgent = new Agent('Manager Node', managerSeat.modelName, managerSeat.provider, managerSeat.apiKey, managerSeat.aiClient, managerSeat.fallbacks);
    managerAgent.preserveFallbackOrder = true;
    managerAgent.id = managerConfig.id || managerConfig.role || 'manager';
    managerAgent.maxTokens = managerConfig.maxTokens;
    applyAgentThinkingDefaults(managerAgent, managerConfig);
    managerAgent.disableFallback = !!settings?.disableFallback;

    const analysts: Agent[] = [];
    for (const desc of analystSeats) {
        const ac = desc.config!;
        const analyst = new Agent(desc.role, desc.modelName, desc.provider, desc.apiKey, desc.aiClient, desc.fallbacks);
        if (desc.isQuantA1 && isQuantOpenRouterReasoningEnabled()) {
            const peerModels = analystSeats
                .filter((other) => other !== desc)
                .map((other) => other.modelName)
                .map((m) => String(m || '').trim())
                .filter(Boolean);
            if (peerModels.length > 0) analyst.peerPrimaryModels = peerModels;
        } else if (desc.peerPrimaryModels && desc.peerPrimaryModels.length > 0) {
            analyst.peerPrimaryModels = desc.peerPrimaryModels;
        }
        if (desc.peerPrimaryTargets && desc.peerPrimaryTargets.length > 0) {
            analyst.peerPrimaryTargets = desc.peerPrimaryTargets;
        }
        analyst.id = ac.id || ac.role;
        analyst.maxTokens = ac.maxTokens;
        applyAgentThinkingDefaults(analyst, ac);
        analyst.disableFallback = !!(settings?.disableFallback || (ac as any).disableFallback || (ac as any).strictProvider);
        if (desc.preserveFallbackOrder) {
            analyst.preserveFallbackOrder = true;
        }
        analysts.push(analyst);
    }

    let dedicatedCriticAgent: Agent | null = null;
    if (criticSeat) {
        dedicatedCriticAgent = new Agent(criticSeat.role, criticSeat.modelName, criticSeat.provider, criticSeat.apiKey, criticSeat.aiClient, criticSeat.fallbacks);
        dedicatedCriticAgent.id = criticSeat.config?.id || criticSeat.role || 'critic';
        dedicatedCriticAgent.maxTokens = criticSeat.config?.maxTokens;
        applyAgentThinkingDefaults(dedicatedCriticAgent, criticSeat.config);
        dedicatedCriticAgent.disableFallback = !!(criticSeat.config as any)?.strictProvider;
        dedicatedCriticAgent.preserveFallbackOrder = true;
    }

    if (analysts.length === 0) {
        const message = removedAnalystSeats > 0
            ? `${NO_REMAINING_PROVIDER_OUTCOME}: all analyst seats used removed providers`
            : 'No active Analysts found. Please configure at least one Analyst agent in settings and ensure its API key is provided.';
        const error: any = new Error(message);
        if (removedAnalystSeats > 0) error.outcome = NO_REMAINING_PROVIDER_OUTCOME;
        throw error;
    }

    return {
        managerAgent,
        analysts,
        dedicatedCriticAgent,
        managerModel,
        managerConfig: effectiveManagerConfig
    };
}
