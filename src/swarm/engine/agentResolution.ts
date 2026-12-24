import { GoogleGenAI } from '@google/genai';
import { Agent, isQuantOpenRouterReasoningEnabled } from '../agent.ts';
import { DEFAULT_PROVIDER_MODELS, remapDeprecatedGeminiModel, isModelDead } from '../server/modelsProvider.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from '../providers/registry.ts';
import type { ProviderCredential, Provider, AgentConfig } from '../types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig, AgentExperiment } from '../experiment.ts';
import { globalAgentExperimentManager } from '../experiment.ts';
import { SwarmContext } from '../context.ts';
import { sanitizeApiKey, validateProviderKey, resolveProvider } from './utils.ts';
import { buildManagerChain, buildAnalystPool, mergeFallbacks } from './managerChain.ts';
import { applyMorningProviderPolicy, getMorningPoolProviders } from './morningProviders.ts';
import {
    applySeatIndependenceGuard,
    classifySeatRole,
    isManagerLongContextRoutingEnabled,
    isSeatIndependenceEnabled,
    orderFallbacksForRole,
    resolveAvailable1MCandidates
} from './seatIndependence.ts';

const safeEnv = typeof process !== "undefined" ? process.env : {} as Record<string, string | undefined>;
// 'github' removed: GitHub Models was retired on 2026-07-30, so it can never be a fallback or a pool provider.
const ALL_PROVIDERS: Provider[] = ['gemini', 'openrouter', 'groq', 'cohere', 'nvidia', 'cloudflare'];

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
    // routing Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Gemini ahead of Groq last-resort fallback.
    const fallbackPoolProviders = isMorningRun ? getMorningPoolProviders() : ALL_PROVIDERS;
    // Manager/critic chains keep their existing pool; analyst seats get the L43
    // server-keyed NVIDIA Super + Cloudflare safety fallbacks appended.
    const availableFallbacks: ProviderCredential[] = buildAnalystPool(
        fallbackPoolProviders,
        settings,
        rawAgents,
        defaultAi,
        { seatModelsOnly: isMorningRun, includeSafetyFallbacks: false }
    );
    const analystAvailableFallbacks: ProviderCredential[] = isMorningRun
        ? availableFallbacks
        : buildAnalystPool(
              fallbackPoolProviders,
              settings,
              rawAgents,
              defaultAi,
              { seatModelsOnly: false, includeSafetyFallbacks: true }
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
            if (isRemovedProvider(String(fb.provider))) continue;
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

    const appendUniqueFallbacks = (
        base: ProviderCredential[],
        additions: ProviderCredential[]
    ): ProviderCredential[] => {
        const out = [...base];
        const seen = new Set(base.map((f) => `${f.provider}::${String(f.modelName || '')}`));
        for (const fb of additions) {
            if (!fb || !fb.modelName) continue;
            const key = `${fb.provider}::${fb.modelName}`;
            if (seen.has(key)) continue;
            if (!globalProviderLimiter.isAvailable(String(fb.provider), fb.modelName)) continue;
            seen.add(key);
            out.push(fb);
        }
        return out;
    };

    const makeServerSafetyCredential = (provider: Provider, model: string): ProviderCredential | null => {
        if (isModelDead(provider, model)) return null;
        if (!globalProviderLimiter.isAvailable(provider, model)) return null;
        const { key, client } = resolveProvider(provider, settings || ({} as SwarmEngineSettings), defaultAi);
        const apiKey = sanitizeApiKey(key);
        if (!apiKey) return null;
        return { provider, modelName: model, apiKey, aiClient: client };
    };

    const seatIndependenceEnabled = isSeatIndependenceEnabled();
    const managerLongContextEnabled = isManagerLongContextRoutingEnabled();
    const isHydrogenModel = (model?: string) => /gemini-4-hydrogen/i.test(String(model || ''));
    const isGroqGptOss120bModel = (model?: string) =>
        /^(?:groq\/)?openai\/gpt-oss-120b$/i.test(String(model || '').trim());
    const rosterGroq120bConfig = rawAgents.find(
        (a: AgentConfig) =>
            String(a.provider || '').toLowerCase() === 'groq' &&
            isGroqGptOss120bModel(normalizeModelForProvider('groq', a.model || (a as any).modelName))
    );
    const rosterGroq120bFallback: ProviderCredential | null = (() => {
        if (!rosterGroq120bConfig) return null;
        const existing = availableFallbacks.find(
            (f) =>
                String(f.provider || '').toLowerCase() === 'groq' &&
                isGroqGptOss120bModel(f.modelName)
        );
        if (existing) return existing;
        if (!globalProviderLimiter.isAvailable('groq', 'openai/gpt-oss-120b') || isModelDead('groq', 'openai/gpt-oss-120b')) {
            return null;
        }
        const { key, client } = resolveProvider('groq', settings || ({} as SwarmEngineSettings), defaultAi);
        const apiKey = rosterGroq120bConfig.apiKey ? sanitizeApiKey(rosterGroq120bConfig.apiKey) : key;
        if (!apiKey) return null;
        return {
            provider: 'groq',
            modelName: 'openai/gpt-oss-120b',
            apiKey,
            aiClient: client
        };
    })();
    // L39b: the critic roster prefers Groq gpt-oss-120b over the hardcoded qwen
    // manager-chain fallback when a Groq seat/fallback is present. Manager behavior
    // and the default roster stay unchanged.
    const preferRosterGroqCriticFallback = (
        fallbacks: ProviderCredential[],
        primaryProvider: string
    ): ProviderCredential[] => {
        if (!rosterGroq120bFallback) return fallbacks;
        if (String(primaryProvider || '').toLowerCase() === 'groq') return fallbacks;
        const existingIdx = fallbacks.findIndex(
            (f) =>
                String(f.provider || '').toLowerCase() === 'groq' &&
                isGroqGptOss120bModel(f.modelName)
        );
        if (existingIdx >= 0) {
            const firstGroq = fallbacks.findIndex((f) => String(f.provider || '').toLowerCase() === 'groq');
            if (firstGroq < 0 || existingIdx <= firstGroq) return fallbacks;
            const reordered = [...fallbacks];
            const [preferred] = reordered.splice(existingIdx, 1);
            if (!preferred) return fallbacks;
            reordered.splice(firstGroq, 0, preferred);
            return reordered;
        }
        const firstGroq = fallbacks.findIndex((f) => String(f.provider || '').toLowerCase() === 'groq');
        if (firstGroq >= 0) {
            const withPreferred = [...fallbacks];
            withPreferred.splice(firstGroq, 0, rosterGroq120bFallback);
            return withPreferred;
        }
        return [...fallbacks, rosterGroq120bFallback];
    };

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
    const explicitManagerFallbacks = normalizeFallbackList((managerConfig as any).fallbackProviders || (managerConfig as any).fallbacks);
    const managerLongContextFallbacks = managerLongContextEnabled
        ? longContextCandidates.filter(
            (c) => !(c.provider === effectiveManagerProvider && c.modelName === managerModel)
        )
        : [];
    const rawManagerFallbacks = mergeFallbacks(
        explicitManagerFallbacks,
        managerLongContextFallbacks,
        buildManagerChain(defaultAi, { provider: effectiveManagerProvider, model: managerModel }),
        availableFallbacks
    ).filter(f =>
        !isHydrogenModel(f.modelName) &&
        !(f.provider === effectiveManagerProvider && (f.modelName || '') === managerModel)
    );
    const managerSeat: PendingSeat = {
        seat: managerConfig.id || managerConfig.role || 'manager',
        role: 'Manager Node',
        kind: 'manager',
        provider: effectiveManagerProvider,
        modelName: managerModel,
        apiKey: finalMKey,
        aiClient: finalMClient,
        fallbacks: managerLongContextEnabled || seatIndependenceEnabled
            ? orderFallbacksForRole('manager', rawManagerFallbacks)
            : rawManagerFallbacks,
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
            const nonSameProviderFallbacks = mergeFallbacks(explicitFallbacks, analystAvailableFallbacks).filter(f => f.provider !== ac.provider);
            const peerPrimaryModels = isQuantA1 && isQuantOpenRouterReasoningEnabled()
                ? analystConfigs
                    .filter((other) => other !== ac)
                    .map((other) => normalizeModelForProvider(other.provider, other.model || (other as any).modelName))
                    .map((m) => String(m || '').trim())
                    .filter(Boolean)
                : [];
            const peerPrimarySet = new Set(peerPrimaryModels.map((m) => m.toLowerCase()));
            // L43b: explicit user Gemini fallbacks keep priority. Automatic a1
            // Gemini siblings are appended after non-Gemini safety fallbacks below
            // so slow Gemini 503/timeout loops cannot consume the 75s seat budget
            // before Groq, NVIDIA Super, or Cloudflare are tried.
            const rawFallbacks = a1GeminiSiblings.length > 0
                ? mergeFallbacks(explicitFallbacks.filter(f => f.provider === 'gemini'), nonSameProviderFallbacks)
                : nonSameProviderFallbacks;
            const aFallbacks = peerPrimarySet.size > 0
                ? rawFallbacks.filter((f) => !f.modelName || !peerPrimarySet.has(f.modelName.toLowerCase()))
                : rawFallbacks;
            const roleKind = classifySeatRole(ac.role, ac.id);
            const criticFallbacks = roleKind === 'critic'
                ? preferRosterGroqCriticFallback(aFallbacks, String(ac.provider || ''))
                : aFallbacks;
            // L42: if a reasoning NVIDIA Super fallback is the tail of an analyst
            // chain, append usable server-keyed fast backups (Cloudflare/Groq/etc.)
            // so one empty reasoning completion is never the end of the seat.
            const nsvIdx = criticFallbacks.findIndex(
                (f) => f.provider === 'nvidia' && /nemotron-3\.5-super|super-vl/i.test(String(f.modelName || ''))
            );
            const hasNonNvidiaAfterNsv =
                nsvIdx >= 0 && criticFallbacks.slice(nsvIdx + 1).some((f) => f.provider !== 'nvidia');
            const postNvidiaChain = nsvIdx >= 0 && !hasNonNvidiaAfterNsv
                ? buildManagerChain(defaultAi, { provider: ac.provider, model: aModel })
                      .filter((f) => f.provider !== 'nvidia')
                : [];
            const postNvidiaSafety = [
                ...postNvidiaChain.filter((f) => f.provider !== 'gemini'),
                ...postNvidiaChain.filter((f) => f.provider === 'gemini')
            ];
            const withPostNvidiaSafety = postNvidiaSafety.length > 0
                ? appendUniqueFallbacks(criticFallbacks, postNvidiaSafety)
                : criticFallbacks;
            const roleOrderedFallbacks = seatIndependenceEnabled
                ? orderFallbacksForRole(roleKind, withPostNvidiaSafety)
                : withPostNvidiaSafety;
            const orderedFallbacks = a1GeminiSiblings.length > 0
                ? appendUniqueFallbacks(roleOrderedFallbacks, a1GeminiSiblings)
                : roleOrderedFallbacks;
            // Keep a1 and a2 fallback chains distinct so one provider failure cannot empty both
            // analyst seats. Without explicit user fallbacks, a1 starts on NVIDIA Lightning/Super
            // and a2 starts on Cloudflare gpt-oss-120b, then NVIDIA Super. All keep thinking ON.
            let diversifiedFallbacks = orderedFallbacks;
            const isMockAnalystSeat = /mock|simulated/i.test(String(ac.provider || ''));
            if (!isMorningRun && roleKind === 'analyst' && explicitFallbacks.length === 0 && !isMockAnalystSeat) {
                const seatKey = String(ac.id || ac.role || '').toLowerCase();
                const analystSeatIndex = analystSeats.filter((seat) => seat.kind === 'analyst').length;
                const isMarketSeat = seatKey === 'a2' || /market/i.test(seatKey) || /market/i.test(ac.role || '');
                const isQuantSeat = isQuantA1 || seatKey === 'a1' || /quant/i.test(seatKey) || /quant/i.test(ac.role || '');
                const useCloudflareFirst = isMarketSeat || (!isQuantSeat && analystSeatIndex % 2 === 1);
                const preferred: ProviderCredential[] = [];
                const existingFor = (provider: string) => orderedFallbacks.find((f) => String(f.provider).toLowerCase() === provider) || null;
                const cloudflareCandidate = makeServerSafetyCredential('cloudflare', 'openai/gpt-oss-120b') || existingFor('cloudflare');
                const nvidiaLightningCandidate = makeServerSafetyCredential('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b');
                const nvidiaSuperCandidate = makeServerSafetyCredential('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')
                    || orderedFallbacks.find((f) => String(f.provider).toLowerCase() === 'nvidia')
                    || null;
                if (useCloudflareFirst) {
                    if (cloudflareCandidate) preferred.push(cloudflareCandidate);
                    if (nvidiaSuperCandidate) preferred.push(nvidiaSuperCandidate);
                    if (nvidiaLightningCandidate) preferred.push(nvidiaLightningCandidate);
                } else {
                    if (nvidiaLightningCandidate) preferred.push(nvidiaLightningCandidate);
                    if (nvidiaSuperCandidate && !preferred.some((f) => `${f.provider}::${f.modelName}` === `${nvidiaSuperCandidate.provider}::${nvidiaSuperCandidate.modelName}`)) {
                        preferred.push(nvidiaSuperCandidate);
                    }
                    if (cloudflareCandidate) preferred.push(cloudflareCandidate);
                }
                const preferredNonPrimary = preferred.filter((f) => String(f.provider).toLowerCase() !== String(ac.provider).toLowerCase());
                diversifiedFallbacks = appendUniqueFallbacks([], [...preferredNonPrimary, ...orderedFallbacks]);
            }
            analystSeats.push({
                seat: ac.id || ac.role || `analyst-${analystSeats.length + 1}`,
                role: ac.role || 'Analyst',
                kind: roleKind === 'critic' ? 'critic' : 'analyst',
                provider: ac.provider as Provider,
                modelName: aModel,
                apiKey: finalAKey,
                aiClient: aClient,
                fallbacks: diversifiedFallbacks,
                config: ac,
                isQuantA1,
                peerPrimaryModels: peerPrimaryModels.length > 0 ? peerPrimaryModels : undefined,
                preserveFallbackOrder:
                    explicitFallbacks.length > 0 || a1GeminiSiblings.length > 0 || seatIndependenceEnabled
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
            const explicitCriticFallbacks = normalizeFallbackList((dedicatedCriticConfig as any).fallbackProviders || (dedicatedCriticConfig as any).fallbacks);
            const cFallbacks = preferRosterGroqCriticFallback(
                mergeFallbacks(
                    explicitCriticFallbacks,
                    buildManagerChain(defaultAi, { provider: dedicatedCriticConfig.provider, model: cModel }),
                    availableFallbacks
                ).filter(f => f.provider !== dedicatedCriticConfig.provider && !isHydrogenModel(f.modelName)),
                String(dedicatedCriticConfig.provider || '')
            );
            criticSeat = {
                seat: dedicatedCriticConfig.id || dedicatedCriticConfig.role || 'critic',
                role: dedicatedCriticConfig.role || 'Verification Critic',
                kind: 'critic',
                provider: dedicatedCriticConfig.provider as Provider,
                modelName: cModel,
                apiKey: finalCKey,
                aiClient: cClient,
                fallbacks: seatIndependenceEnabled
                    ? orderFallbacksForRole('critic', cFallbacks)
                    : cFallbacks,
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
