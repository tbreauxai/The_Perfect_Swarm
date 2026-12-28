import type { GoogleGenAI } from '@google/genai';
import type { Provider, AgentRunConfig, ProviderCredential } from './types.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry, NO_REMAINING_PROVIDER_OUTCOME } from './providers/registry.ts';
import { sanitizeModelOutput, extractLargestValidJson } from './providers/adapter.ts';
import { recordRunDebugFailover } from './engine/runDebugRecord.ts';
import { getContextSeatCallTracker } from './engine/seatCallTracker.ts';
import { normalizeInjurySummary } from './injuryState.ts';
import {
    fitSeatContent,
    getSeatFitBounds,
    seatContentFits,
    SeatContentFitError,
    type SeatFitRecord,
    fitCriticPayloadToProvider,
    criticPromptFitsProvider,
    fitManagerPromptForFallback,
    findPromptSection,
    PROMPT_TRIM_MARKER,
    trimPromptToLimit,
    seatBudget
} from './promptFitPolicy.ts';
import { SwarmTracer } from './profiler.ts';
import { globalLoadBalancer, type AdaptiveLoadBalancer } from './loadBalancer.ts';
import { globalTokenBudgetManager } from './loadBalancer/tokenBudgetManager.ts';
import {
    globalProviderLimiter,
    estimateTokens,
    PROVIDER_CALL_TIMEOUT_MS,
    MAX_BUDGET_WAIT_MS,
    DEFAULT_STRICT_BUDGET_WAIT_MS,
    INTERACTIVE_MAX_BUDGET_WAIT_MS,
    FAILOVER_MAX_TPM_WAIT_MS,
    UNSATISFIABLE_BUDGET_WAIT_MS,
    MODEL_COOLDOWN_MS,
    BREAKER_OPEN_MS,
    isBillingOrAuthError,
    classifyAuthOrBillingFailure,
    classifyProviderError,
    assessProviderCapacityFailure,
    ALL_PROVIDERS_EXHAUSTED_OUTCOME,
    isBadOutputError,
    isGeminiProjectWideFailure,
    LimiterSkipError
} from './providers/limiter.ts';
import { startProviderBillingPreflightEligibility } from './providers/billingEligibility.ts';
import { NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_MAX_TIMEOUT_MS, NVIDIA_CRITIC_MAX_TIMEOUT_MS, isNvidiaSuperModel } from './providers/nvidia.ts';
import { parseRetryAfterMs } from './utils/httpTimeouts.ts';
import { isModelDead, DEFAULT_PROVIDER_MODELS } from './server/modelsProvider.ts';
import { isManagerSeatRole } from './providers/groq.ts';
import {
    analystTargetsCollide,
    classifySeatRole,
    decideCallTransition,
    evaluateSeatFailureParking,
    findNextSeatTarget,
    getSeatChainState,
    getSeatTargetParkReason,
    getProviderSchemaRejectionReason,
    isFree1MContextModel,
    isManagerLongContextRoutingEnabled,
    markProviderSchemaRejected,
    parkSeatTarget,
    recordSeatTargetFailure,
    resolveAgentRuntimeChain,
    resolveSeatAttemptBudget,
    SEAT_PAGE_ATTEMPT_BUDGET,
    selectSeatFailoverTarget
} from './seatChainPolicy.ts';
import type { SeatPageAttemptBudgetLike } from './providers/callExecutor.ts';
import { globalPayloadCache, PayloadCache } from './cache.ts';
import { parseJsonSafe, parseJsonSafeWithStatus, parseStrictJsonObject, guardManagerResponse, guardAnalystResponse, isUsableManagerOutput, wrapBareManagerArrayReply } from './parser.ts';
import { COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION, COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION, CRITIC_VERDICT_SYSTEM_INSTRUCTION } from './engine/constants.ts';
import { ManagerResponseSchema, AnalystResponseSchema } from './schemas.ts';
import { isBlockedBuiltinTool } from './tools/registry.ts';
import { throwIfAborted, isAbortError, combineSignals, getSignalDeadlineAt } from './utils/abort.ts';
import { getSeatRuntimeBudget } from './seatRuntime.ts';
import {
  getModelCapabilities,
  getProviderRequestPolicy,
  QUANT_NVIDIA_CALL_DEADLINE_MS,
  MARKET_NVIDIA_CALL_DEADLINE_MS,
  isNvidiaQuantSeat,
  isNvidiaMarketProposerSeat,
  isNvidiaLongThinkingProposerSeat
} from './providers/profiles/registry.ts';
import { getObservedThinkingTokensPerSecond, getSeatOutputCap, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from './seatOutputBudget.ts';
import { classifyCallFailure } from './providers/callExecutor.ts';

export { DEFAULT_PROVIDER_MODELS } from './server/modelsProvider.ts';

/** L42: bounded Gemini fallback timeout for proposer seats (was an arbitrary 12s cap). */
export const GEMINI_PROPOSER_TIMEOUT_MS = getProviderRequestPolicy('gemini').proposerTimeoutCapMs!;

/**
 * Autonomous Swarm Agent decoupled from specific LLM provider implementations.
 * Features:
 * - Dynamic execution via ProviderRegistry adapters
 * - Multi-provider failover cascades on free-tier rate limits (429), timeouts, and 5xx errors
 * - Robust reasoning model sanitization (<think> tag stripping)
 */
/**
 * Extracts a numeric HTTP status code (e.g. 400, 429, 503) from an adapter error object or message.
 */
/** True when an object/array reply stops before its JSON closes (string open or bracket depth > 0). */
function looksLikeUnclosedJson(text: unknown): boolean {
    const raw = String(text || '').trim();
    if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return false;
    const last = raw[raw.length - 1];
    if ((raw[0] === '{' && last === '}') || (raw[0] === '[' && last === ']')) return false;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (const ch of raw) {
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{' || ch === '[') depth += 1;
        else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    }
    return inString || depth > 0;
}

export function extractHttpStatus(err: unknown): number | null {
    if (!err) return null;
    if (typeof err === 'object') {
        const obj = err as Record<string, any>;
        const direct = obj.status ?? obj.statusCode ?? obj.code ?? obj.response?.status;
        if (typeof direct === 'number' && direct >= 100 && direct <= 599) {
            return direct;
        }
        if (typeof direct === 'string' && /^\d{3}$/.test(direct.trim())) {
            const parsed = Number(direct.trim());
            if (parsed >= 100 && parsed <= 599) return parsed;
        }
    }
    const msg = typeof err === 'string' ? err : String((err as any)?.message || err || '');
    const tagged = msg.match(/(?:RATE_LIMIT_|SERVER_ERROR_|HTTP\s+|status[=:\s]+|API Error\s*\()([1-5]\d{2})\b/i);
    if (tagged) return Number(tagged[1]);
    const generic = msg.match(/\b(400|401|402|403|404|408|409|422|429|500|502|503|504)\b/);
    if (generic) return Number(generic[1]);
    return null;
}

/**
 * Redacts API keys/tokens and truncates error text to <= maxLen (default 160 chars) for Flight Recorder / SSE telemetry.
 */
export function redactErrorSnippet(err: unknown, maxLen: number = 160): string {
    const raw = typeof err === 'string' ? err : String((err as any)?.message || err || '');
    const redacted = raw
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s'"]+/gi, '$1[REDACTED]')
        .replace(/\b(?:AIza[0-9A-Za-z_-]{8,}|gsk_[0-9A-Za-z_-]{8,}|sk-(?:or-v1-)?[0-9A-Za-z_-]{8,}|ghp_[0-9A-Za-z_-]{8,}|nvapi-[0-9A-Za-z_-]{8,})\b/g, '[REDACTED]')
        .replace(/\s+/g, ' ')
        .trim();
    if (redacted.length <= maxLen) return redacted;
    return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

export type SeatAttemptErrorType = 'timeout' | 'empty_completion' | 'reasoning_exhausted' | '429' | 'other';

function classifyAttemptErrorType(err: any, message: string, status: number | null): SeatAttemptErrorType {
    const text = `${message || ''} ${String(err?.code || '')} ${String(err?.name || '')}`;
    if (err?.name === 'TimeoutError' || status === 408 || /timed out|timeout|\[TIMEOUT\]|AbortError/i.test(text)) {
        return 'timeout';
    }
    if (/EMPTY_REASONING|reasoning_exhausted|empty at length/i.test(text)) {
        return 'reasoning_exhausted';
    }
    if (/EMPTY_COMPLETION|empty completion/i.test(text)) {
        return 'empty_completion';
    }
    if (status === 429 || err?.status === 429 || err?.statusCode === 429 || /\b429\b|RATE_LIMIT_429/i.test(text)) {
        return '429';
    }
    return 'other';
}

function extractAttemptTokenFields(
    err: any,
    captured?: { promptTokens?: number; completionTokens?: number; reasoningTokens?: number; totalTokens?: number }
): { promptTokens?: number; completionTokens?: number; reasoningTokens?: number; totalTokens?: number } | undefined {
    const source = captured || err?.tokenUsage || err?.usage || err?.usageMetadata || err;
    const promptRaw = captured?.promptTokens ?? err?.tokenUsage?.promptTokens ?? err?.usage?.prompt_tokens ?? err?.usageMetadata?.promptTokenCount ?? err?.promptTokens ?? err?.prompt_tokens;
    const completionRaw = captured?.completionTokens ?? err?.tokenUsage?.completionTokens ?? err?.usage?.completion_tokens ?? err?.usageMetadata?.candidatesTokenCount ?? err?.completionTokens ?? err?.completion_tokens;
    const reasoningRaw = captured?.reasoningTokens ?? err?.reasoningTokens ?? err?.reasoning_tokens ?? err?.usage?.completion_tokens_details?.reasoning_tokens ?? err?.usageMetadata?.thoughtsTokenCount;
    const totalRaw = captured?.totalTokens ?? source?.totalTokens ?? err?.total_tokens;
    const promptTokens = typeof promptRaw === 'number' && Number.isFinite(promptRaw) ? Math.max(0, Math.round(promptRaw)) : undefined;
    const completionTokens = typeof completionRaw === 'number' && Number.isFinite(completionRaw) ? Math.max(0, Math.round(completionRaw)) : undefined;
    const reasoningTokens = typeof reasoningRaw === 'number' && Number.isFinite(reasoningRaw) ? Math.max(0, Math.round(reasoningRaw)) : undefined;
    const computedTotal = promptTokens !== undefined || completionTokens !== undefined
        ? (promptTokens ?? 0) + (completionTokens ?? 0)
        : undefined;
    const totalTokens = typeof totalRaw === 'number' && Number.isFinite(totalRaw) ? Math.max(0, Math.round(totalRaw)) : computedTotal;
    if (promptTokens === undefined && completionTokens === undefined && reasoningTokens === undefined && totalTokens === undefined) return undefined;
    return {
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(completionTokens !== undefined ? { completionTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {})
    };
}

function extractAttemptErrorBody(err: any): string | undefined {
    const candidates = [
        err?.responseBody,
        err?.body,
        err?.responseText,
        err?.errorBody,
        err?.rawBody,
        err?.details,
        err?.data,
        err?.response?.body,
        err?.response?.data,
        err?.cause?.responseBody,
        err?.cause?.body,
        err?.rawSnippet
    ];
    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        let text: string;
        if (typeof candidate === 'string') {
            text = candidate;
        } else {
            try {
                text = JSON.stringify(candidate);
            } catch {
                text = String(candidate);
            }
        }
        if (!text || !text.trim()) continue;
        return redactErrorSnippet(text, 400);
    }
    return undefined;
}

function normalizeExplicitModelName(modelName?: string): string {
    const trimmed = String(modelName || '').trim();
    return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : '';
}

function resolveTargetModelName(
    target: { provider: string; modelName?: string },
    primaryProvider: string,
    defaultModelName: string
): string {
    const provider = String(target.provider || '').toLowerCase();
    const providerDefault = DEFAULT_PROVIDER_MODELS[provider] || '';
    const explicitModelName = normalizeExplicitModelName(target.modelName);
    if (explicitModelName) return explicitModelName;
    if (provider === String(primaryProvider || '').toLowerCase()) {
        const primaryModelName = normalizeExplicitModelName(defaultModelName);
        if (primaryModelName) return primaryModelName;
    }
    return providerDefault || defaultModelName;
}

function checkTargetLimits(
    target: { provider: string; modelName?: string },
    defaultModelName: string,
    prompt: string,
    systemInstruction: string | undefined,
    maxBudgetWait: number,
    groqMode?: 'chat' | 'morning',
    primaryProvider?: string,
    criticMode?: boolean,
    agentId?: string
): {
    ok: boolean;
    targetModel: string;
    reason?: string;
    needsBudgetWait?: boolean;
    estimatedTokens: number;
    estimatedWaitMs: number;
} {
    const targetModel = primaryProvider
        ? resolveTargetModelName(target, primaryProvider, defaultModelName)
        : (target.modelName || defaultModelName);
    const knownSkip = globalProviderLimiter.getSkipReason(String(target.provider), targetModel);
    // Content is already fitted to this model by the capability layer. Prompt size
    // never skips a target here; capacity overflow returns a named fit result.
    const payloadToEstimate = systemInstruction
        ? `${systemInstruction}\n${prompt}`
        : prompt;
    const estimatedTokens = estimateTokens(payloadToEstimate);
    if (globalProviderLimiter.exceedsTokenBudgetCapacity(String(target.provider), estimatedTokens, targetModel)) {
        return {
            ok: false,
            targetModel,
            reason: knownSkip || 'seat_content_unfit_for_model',
            needsBudgetWait: false,
            estimatedTokens,
            estimatedWaitMs: UNSATISFIABLE_BUDGET_WAIT_MS
        };
    }
    const limiterWait = globalProviderLimiter.budgetWaitMs(String(target.provider), estimatedTokens, targetModel, agentId);
    // A provider/model with its own TPM limit is paced by the limiter up front;
    // provider response-header remaining counts must not force a ~58s window stall.
    // Locally recorded usage (recordUsage) is still enforced.
    const limiterPaces = globalProviderLimiter.hasUpfrontTokenPacing(String(target.provider), targetModel) &&
        !globalTokenBudgetManager.hasRecordedUsage(String(target.provider), targetModel);
    const canAlloc = limiterPaces ? true : globalTokenBudgetManager.canAllocate(target.provider as any, estimatedTokens, targetModel);
    const managerWait = canAlloc
        ? 0
        : globalTokenBudgetManager.estimateWaitMs(target.provider as any, estimatedTokens, targetModel);
    const estimatedWaitMs = Math.max(limiterWait, managerWait);

    if (knownSkip || !Number.isFinite(limiterWait) || limiterWait >= UNSATISFIABLE_BUDGET_WAIT_MS || limiterWait > maxBudgetWait) {
        const waitReason = !Number.isFinite(limiterWait) || limiterWait >= UNSATISFIABLE_BUDGET_WAIT_MS
            ? 'seat_content_unfit_for_model'
            : `skipped_tpm_wait: ${Math.ceil(limiterWait)}ms`;
        return {
            ok: false,
            targetModel,
            reason: knownSkip || waitReason,
            needsBudgetWait: false,
            estimatedTokens,
            estimatedWaitMs
        };
    }
    const remainingBudget = limiterPaces
        ? Number.MAX_SAFE_INTEGER
        : globalTokenBudgetManager.getRemainingBudget(target.provider as any, targetModel);
    if (!canAlloc || remainingBudget < estimatedTokens) {
        if (managerWait > maxBudgetWait) {
            return {
                ok: false,
                targetModel,
                reason: `skipped_tpm_wait: ${Math.ceil(managerWait)}ms`,
                needsBudgetWait: false,
                estimatedTokens,
                estimatedWaitMs
            };
        }
        return {
            ok: false,
            targetModel,
            reason: `token budget remaining ${remainingBudget} < ${estimatedTokens}; shifting seat`,
            needsBudgetWait: true,
            estimatedTokens,
            estimatedWaitMs
        };
    }
    return { ok: true, targetModel, estimatedTokens, estimatedWaitMs };
}

function hasHealthyFastAlternative(
    targetChain: ProviderCredential[],
    currentIndex: number,
    primaryProvider: string,
    defaultModelName: string,
    prompt: string,
    systemInstruction: string | undefined,
    groqMode?: 'chat' | 'morning',
    criticMode?: boolean,
    agentId?: string,
    scope?: object | null,
    seat?: string
): boolean {
    return findNextSeatTarget({
        chain: targetChain,
        startIndex: currentIndex + 1,
        scope,
        seat,
        modelResolver: (cand) => resolveTargetModelName(cand, primaryProvider, defaultModelName),
        predicate: (cand) => {
            const candCheck = checkTargetLimits(
                cand,
                defaultModelName,
                prompt,
                systemInstruction,
                FAILOVER_MAX_TPM_WAIT_MS,
                groqMode,
                primaryProvider,
                criticMode,
                agentId
            );
            return candCheck.ok && candCheck.estimatedWaitMs <= FAILOVER_MAX_TPM_WAIT_MS;
        }
    }) !== null;
}

export function isQuantOpenRouterReasoningEnabled(): boolean {
    return typeof process !== 'undefined' && process.env?.SWARM_QUANT_OPENROUTER_REASONING === 'true';
}

export interface AnalystPeerTarget {
    seat?: string;
    role?: string;
    provider: string;
    model?: string;
}

interface ActiveAnalystTarget {
    seat: string;
    role?: string;
    provider: string;
    model: string;
}

const analystActiveTargetsByContext = new WeakMap<object, Map<string, ActiveAnalystTarget>>();

function getAnalystActiveMap(context: SwarmContext): Map<string, ActiveAnalystTarget> {
    let map = analystActiveTargetsByContext.get(context as object);
    if (!map) {
        map = new Map<string, ActiveAnalystTarget>();
        analystActiveTargetsByContext.set(context as object, map);
    }
    return map;
}

export class Agent {
    public role: string;
    public modelName: string;
    public provider: Provider;
    public id?: string;
    public maxTokens?: number;
    private apiKey: string;
    private aiClient?: GoogleGenAI;
    private systemInstruction?: string;
    private fallbacks: ProviderCredential[] = [];
    private loadBalancer?: AdaptiveLoadBalancer;
    /** PS3: when true, fallbacks run in the given order (manager chain) instead of load-balancer score order. */
    public preserveFallbackOrder = false;
    public disableFallback = false;
    public peerPrimaryModels?: string[];
    public peerPrimaryTargets?: AnalystPeerTarget[];
    public defaultRunConfig?: Partial<AgentRunConfig>;

    constructor(
        role: string,
        modelName: string,
        provider: Provider,
        apiKey: string,
        aiClient?: GoogleGenAI,
        fallbacks: ProviderCredential[] = [],
        loadBalancer?: AdaptiveLoadBalancer,
        id?: string,
        maxTokens?: number
    ) {
        this.role = role;
        const providerKey = String(provider || '').toLowerCase();
        this.modelName = normalizeExplicitModelName(modelName) || DEFAULT_PROVIDER_MODELS[providerKey] || modelName;
        this.provider = provider;
        this.apiKey = apiKey;
        this.aiClient = aiClient;
        this.fallbacks = [...fallbacks];
        this.loadBalancer = loadBalancer;
        this.id = id;
        this.maxTokens = maxTokens;
    }

    setSystemInstruction(instruction: string): void {
        this.systemInstruction = instruction;
    }

    getSystemInstruction(): string | undefined {
        return this.systemInstruction;
    }

    /** Public credential snapshot for provider-aware page dispatch. */
    getPrimaryCredential(): ProviderCredential {
        return {
            provider: this.provider,
            modelName: this.modelName,
            apiKey: this.apiKey,
            ...(this.aiClient ? { aiClient: this.aiClient } : {})
        };
    }

    setFallbacks(fallbacks: ProviderCredential[]): void {
        this.fallbacks = [...fallbacks];
    }

    addFallback(fallback: ProviderCredential): void {
        this.fallbacks.push(fallback);
    }

    getFallbacks(): ProviderCredential[] {
        return [...this.fallbacks];
    }

    async run(prompt: string, context: SwarmContext, config?: AgentRunConfig): Promise<any> {
        if (this.defaultRunConfig) {
            config = { ...this.defaultRunConfig, ...(config || {}) } as AgentRunConfig;
        }
        const startTime = Date.now();
        const runSignal = config?.signal || ((context as any)?.abortSignal as AbortSignal | undefined);
        throwIfAborted(runSignal);
        const suppliedPageBudget = (config as any)?.__seatPageAttemptBudget as SeatPageAttemptBudgetLike | undefined;
        const pageAttemptBudget: SeatPageAttemptBudgetLike = suppliedPageBudget &&
            Number.isFinite(Number(suppliedPageBudget.limit)) &&
            Number.isFinite(Number(suppliedPageBudget.used))
            ? suppliedPageBudget
            : { limit: SEAT_PAGE_ATTEMPT_BUDGET, used: 0, failures: [] };
        if (!Array.isArray(pageAttemptBudget.failures)) pageAttemptBudget.failures = [];
        const pageAttemptLimit = Math.max(1, Math.trunc(Number(pageAttemptBudget.limit) || SEAT_PAGE_ATTEMPT_BUDGET));
        const eventRole = config?.agentRoleOverride || this.role;
        const seatCallTracker = config?.seatCallTracker ?? getContextSeatCallTracker(context);
        const promptGameIdMatch = /\[PER-GAME DOSSIER event=([^\]\s]+)\]/.exec(prompt);
        const attemptGameId = config?.attemptGameId || (promptGameIdMatch ? promptGameIdMatch[1] : undefined);
        const roleNorm = this.role.toLowerCase();
        const seatHint = String((config as any)?.seatName || this.id || this.role || '');
        const isCriticRole =
            roleNorm.includes('critic') ||
            roleNorm.includes('risk') ||
            /critic/i.test(String(this.id || '')) ||
            /^You are the Swarm Scorecard Critic\./i.test(String(this.systemInstruction || '').trim());
        const isQuantRole = roleNorm.includes('quant') || this.id === 'a1' || /\ba1\b|\bquant\b/i.test(seatHint);
        // Page-aware seat budget from the capability profile is authoritative for the call timeout.
        const seatTimeoutBudgetMs =
            typeof config?.seatTimeoutBudgetMs === 'number' &&
            Number.isFinite(config.seatTimeoutBudgetMs) &&
            config.seatTimeoutBudgetMs > 0
                ? Math.floor(config.seatTimeoutBudgetMs)
                : undefined;
        const seatRuntime = getSeatRuntimeBudget(this.role, this.id);
        const rawTimeoutMs = seatTimeoutBudgetMs ?? (config?.timeoutMs || seatRuntime.callDeadlineMs || PROVIDER_CALL_TIMEOUT_MS);
        const timeoutMs = seatTimeoutBudgetMs ?? rawTimeoutMs; // Fresh per-target budget; analysts fit a thinking reply.

        const lb = (config?.loadBalancer as AdaptiveLoadBalancer) || this.loadBalancer || globalLoadBalancer;
        const primaryCredential: ProviderCredential = {
            provider: this.provider,
            modelName: this.modelName,
            apiKey: this.apiKey,
            aiClient: this.aiClient
        };
        const selfSeatKey = String(this.id || this.role);
        const isAnalystSeat =
            !isCriticRole &&
            !/manager|compiler|grader|verifier/i.test(roleNorm) &&
            !/manager|critic|grader|verifier/i.test(String(this.id || ''));
        const activeAnalystTargets = isAnalystSeat ? getAnalystActiveMap(context) : null;
        const primaryResolvedModel = resolveTargetModelName(primaryCredential, String(this.provider), this.modelName);
        if (activeAnalystTargets) {
            activeAnalystTargets.set(selfSeatKey, {
                seat: selfSeatKey,
                role: this.role,
                provider: String(this.provider),
                model: primaryResolvedModel
            });
        }
        const currentPeerTargets = (): ActiveAnalystTarget[] => {
            if (!isAnalystSeat) return [];
            const bySeat = new Map<string, ActiveAnalystTarget>();
            if (activeAnalystTargets) {
                for (const [key, target] of activeAnalystTargets) {
                    if (key !== selfSeatKey) bySeat.set(key, target);
                }
            }
            for (const peer of this.peerPrimaryTargets || []) {
                const key = String(peer.seat || peer.role || '').trim();
                if (!key || key === selfSeatKey || bySeat.has(key)) continue;
                bySeat.set(key, {
                    seat: key,
                    ...(peer.role ? { role: peer.role } : {}),
                    provider: String(peer.provider || ''),
                    model: String(peer.model || '')
                });
            }
            return Array.from(bySeat.values());
        };
        const peerTargetsAtStart = isAnalystSeat ? currentPeerTargets() : [];
        const rawCandidateFallbacks =
            Array.isArray(config?.fallbackProviders) && config.fallbackProviders.length > 0
                ? config.fallbackProviders
                : this.fallbacks;
        const peerPrimarySet = isQuantRole && isQuantOpenRouterReasoningEnabled()
            ? new Set((this.peerPrimaryModels || []).map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
            : new Set<string>();
        const runtimeChain = resolveAgentRuntimeChain({
            primary: primaryCredential,
            fallbackProviders: rawCandidateFallbacks,
            preserveFallbackOrder: this.preserveFallbackOrder,
            fallbackScore: (provider) => lb.calculateScore(provider),
            peerPrimarySet,
            peerTargetsAtStart,
            isAnalystSeat,
            resolveModelName: resolveTargetModelName,
            forcedTarget: (config as any)?.forceTarget as ProviderCredential | undefined,
            forcedTargetChain: (config as any)?.forceTargetChain as ProviderCredential[] | undefined
        });
        const removedProvidersSeen = new Set<string>(runtimeChain.removedProviders);
        const forcedTargetChain = runtimeChain.forcedTargetChain;
        const targetChain: ProviderCredential[] = runtimeChain.targets;
        if (targetChain.length === 0) {
            const removed = Array.from(removedProvidersSeen);
            const message = `${NO_REMAINING_PROVIDER_OUTCOME}: no provider target remains in the chain${removed.length > 0 ? ` (removed: ${removed.join(', ')})` : ''}`;
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${this.provider} / ${this.modelName}`,
                prompt: 'No provider target remains in the chain.',
                output: {
                    outcome: NO_REMAINING_PROVIDER_OUTCOME,
                    ...(removed.length > 0 ? { removedProviders: removed } : {}),
                    remainingProviders: 0
                },
                error: message,
                durationMs: 0
            });
            const emptyChainError: any = new Error(message);
            emptyChainError.outcome = NO_REMAINING_PROVIDER_OUTCOME;
            throw emptyChainError;
        }
        // Critic prompt may be compacted only when no remaining target can take the raw prompt.
        let activePrompt = prompt;

        context.addEvent({
            agentRole: eventRole,
            action: 'Started execution',
            modelName: `${this.provider} / ${this.modelName}`,
            prompt
        });

        let lastError: any = null;
        let lastFailedProvider = this.provider;
        let lastFailedModel = this.modelName;
        let truncatedJsonRetryUsed = false;
        const seatLabel = String(this.id || this.role);
        const seatState = getSeatChainState(context, seatLabel);
        let pageBudgetReported = false;
        const pageBudgetFailures = pageAttemptBudget.failures as string[];
        const reportPageBudgetExhausted = (): string => {
            const reason = `seat_page_attempt_budget_exhausted: seat ${seatLabel} used ${pageAttemptBudget.used}/${pageAttemptLimit} attempts; failures: ${pageBudgetFailures.length > 0 ? pageBudgetFailures.join(' | ') : 'none'}`;
            if (!pageBudgetReported) {
                pageBudgetReported = true;
                context.addEvent({
                    agentRole: config?.agentRoleOverride || this.role,
                    action: 'Seat Page Attempt Budget Exhausted',
                    modelName: `${lastFailedProvider} / ${lastFailedModel}`,
                    prompt: `Seat ${seatLabel} stopped after ${pageAttemptBudget.used}/${pageAttemptLimit} attempts for this page.`,
                    error: reason,
                    output: {
                        seat: seatLabel,
                        attempts: pageAttemptBudget.used,
                        limit: pageAttemptLimit,
                        reason,
                        failures: [...pageBudgetFailures]
                    },
                    durationMs: 0
                });
                console.warn(`[SeatPageBudget] seat=${seatLabel} attempts=${pageAttemptBudget.used}/${pageAttemptLimit} reason=${reason}`);
            }
            return reason;
        };
        let capacityChainActive = false;
        let nonCapacityFailureSeen = false;
        const capacityFailures: Array<{
            provider: string;
            model: string;
            status: number | null;
            attempt: number;
            kind: 'capacity' | 'unfit' | 'unavailable';
            reason: string;
        }> = [];
        const recordProviderFailure = (failure: {
            provider: string;
            model: string;
            status: number | null;
            attempt: number;
            kind: 'capacity' | 'unfit' | 'unavailable';
            reason: string;
        }) => {
            capacityFailures.push(failure);
            const outcome = failure.kind === 'unfit'
                ? 'unfit_skipped'
                : (failure.kind === 'unavailable' ? 'provider_unavailable' : 'capacity_failure');
            console.warn(`[ProviderCapacity] seat=${seatLabel} provider=${failure.provider} model=${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} outcome=${outcome} reason=${JSON.stringify(redactErrorSnippet(failure.reason, 180))}`);
        };

        targetLoop: for (let targetIdx = 0; targetIdx < targetChain.length; targetIdx++) {
            throwIfAborted(runSignal);
            const currentTarget = targetChain[targetIdx];
            if (currentTarget === undefined) continue;
            const isFallback = targetIdx > 0;
            const targetModel = resolveTargetModelName(currentTarget, String(this.provider), this.modelName);
            const schemaRejectedReason = getProviderSchemaRejectionReason(context, String(currentTarget.provider));
            if (schemaRejectedReason) {
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = targetModel;
                lastError = new Error(`${NO_REMAINING_PROVIDER_OUTCOME}: provider ${currentTarget.provider} rejected the request schema earlier in this run (${schemaRejectedReason})`);
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${targetModel}`,
                    prompt: `Skipped provider ${currentTarget.provider}: request schema rejected earlier in this run.`,
                    durationMs: 0,
                    output: {
                        provider: String(currentTarget.provider),
                        model: targetModel,
                        fromProvider: String(currentTarget.provider),
                        fromModel: targetModel,
                        reason: 'schema_rejected_for_run',
                        failureReason: schemaRejectedReason,
                        seat: seatLabel,
                        durationMs: 0
                    }
                });
                continue;
            }
            // A model the probe proved dead (404) is skipped, even if it is assigned
            // to this seat. The probe never opens the seat circuit; seats read its mark.
            if (isModelDead(String(currentTarget.provider), targetModel)) {
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = targetModel;
                lastError = new Error(`model marked dead by catalog probe`);
                const deadNext = findNextSeatTarget({
                    chain: targetChain,
                    startIndex: targetIdx + 1,
                    scope: context,
                    seat: seatLabel,
                    modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName)
                });
                const deadFallback = deadNext?.target;
                const deadFallbackModel = deadNext?.model || '';
                if (deadFallback) {
                    recordRunDebugFailover(
                        (context as any)?.id,
                        this.role,
                        String(deadFallback.provider),
                        seatBudget(String(deadFallback.provider)).maxPromptChars
                    );
                }
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${targetModel}`,
                    prompt: `Skipped provider target: model marked dead by catalog probe`,
                    durationMs: 0,
                    failover: {
                        fromProvider: String(currentTarget.provider),
                        fromModel: targetModel,
                        ...(deadFallback ? { toProvider: String(deadFallback.provider), toModel: deadFallbackModel } : {}),
                        status: null,
                        reason: 'dead_model',
                        errorSnippet: 'model marked dead by catalog probe',
                        durationMs: 0
                    },
                    output: {
                        provider: currentTarget.provider,
                        model: targetModel,
                        fromProvider: String(currentTarget.provider),
                        fromModel: targetModel,
                        ...(deadFallback ? { toProvider: String(deadFallback.provider), toModel: deadFallbackModel } : {}),
                        reason: 'model marked dead by catalog probe',
                        errorSnippet: 'model marked dead by catalog probe',
                        durationMs: 0
                    }
                });
                continue;
            }
            const failedSeatReason = getSeatTargetParkReason(context, seatLabel, String(currentTarget.provider), targetModel);
            if (failedSeatReason) {
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = targetModel;
                lastError = new Error(`${NO_REMAINING_PROVIDER_OUTCOME}: model ${currentTarget.provider}/${targetModel} already failed seat ${seatLabel} in this run (${failedSeatReason})`);
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${targetModel}`,
                    prompt: `Skipped seat model: already failed this seat in this run (${failedSeatReason})`,
                    durationMs: 0,
                    output: {
                        provider: currentTarget.provider,
                        model: targetModel,
                        fromProvider: currentTarget.provider,
                        fromModel: targetModel,
                        reason: 'seat_model_failed_in_run',
                        failureReason: failedSeatReason,
                        seat: seatLabel,
                        durationMs: 0
                    }
                });
                continue;
            }
            // Manager fallback safety (behind SWARM_MANAGER_1M_CONTEXT): record safe trims and
            // refuse any fallback that would drop evidence. Groq only accepts short prompts.
            if (isManagerSeatRole(this.role, this.id) && isManagerLongContextRoutingEnabled() && targetIdx > 0) {
                const fallbackFit = fitManagerPromptForFallback(
                    activePrompt,
                    this.systemInstruction,
                    String(currentTarget.provider),
                    targetModel,
                    config?.groqMode
                );
                if (!fallbackFit.ok) {
                    const reason = fallbackFit.reason || 'manager_fallback_refused';
                    const message = reason === 'manager_fallback_evidence_loss'
                        ? 'Refused manager fallback: trimming would lose evidence'
                        : (reason === 'groq_short_prompt_only'
                            ? 'Refused Groq manager fallback: prompt is not a narrow short prompt'
                            : 'Refused manager fallback: prompt exceeds provider ceiling');
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Manager Fallback Refused',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: message,
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            reason,
                            fromChars: activePrompt.length
                        },
                        durationMs: 0
                    });
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: `Skipped provider target: ${message}`,
                        durationMs: 0,
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: null,
                            reason,
                            errorSnippet: message,
                            durationMs: 0
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            reason,
                            errorSnippet: message,
                            durationMs: 0
                        }
                    });
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = targetModel;
                    lastError = reason === 'seat_content_unfit_for_model'
                        ? new SeatContentFitError(
                            String(currentTarget.provider),
                            targetModel,
                            fallbackFit.fit || {
                                strategy: 'unfit',
                                droppedBlocks: [],
                                pages: 1,
                                originalChars: activePrompt.length,
                                sentChars: 0
                            },
                            'manager'
                        )
                        : new Error(reason);
                    // Prompt fit failure stops this seat. Only hard failures move on.
                    break;
                }
                if (fallbackFit.trimmed) {
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Manager Prompt Trimmed for Fallback',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: `Manager prompt trimmed from ${activePrompt.length} to ${fallbackFit.prompt.length} chars for fallback ${currentTarget.provider}/${targetModel}; evidence preserved.`,
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            beforeChars: activePrompt.length,
                            afterChars: fallbackFit.prompt.length,
                            reason: 'fallback_context_ceiling',
                            evidencePreserved: true,
                            ...(fallbackFit.fit ? { fit: fallbackFit.fit } : {})
                        },
                        durationMs: 0
                    });
                    activePrompt = fallbackFit.prompt;
                }
            }
            // Prompt-aware critic failover: fit prompt and system instruction together per
            // target. A tighter provider swaps in the compact verdict system and refits the
            // prompt against that system so Groq is called instead of skipped for size.
            let targetPrompt = activePrompt;
            let targetSystemInstruction = this.systemInstruction;
            if (isCriticRole) {
                const providerName = String(currentTarget.provider);
                if (!criticPromptFitsProvider(providerName, targetPrompt, targetSystemInstruction, targetModel)) {
                    const originalPromptChars = targetPrompt.length;
                    const originalSystemChars = targetSystemInstruction?.length || 0;
                    if (capacityChainActive) {
                        // A capacity failure moved the seat off its primary provider. Keep the
                        // seat content unchanged (no trim, no shorter prompt, no capability
                        // downgrade for the backup); skip unfit backups and try the next one.
                        const fitRecord = {
                            strategy: 'unfit' as const,
                            droppedBlocks: [] as string[],
                            pages: 1,
                            originalChars: originalPromptChars + originalSystemChars,
                            sentChars: 0
                        };
                        lastFailedProvider = providerName;
                        lastFailedModel = targetModel;
                        lastError = new SeatContentFitError(providerName, targetModel, fitRecord, 'critic');
                        recordProviderFailure({
                            provider: providerName,
                            model: targetModel,
                            status: null,
                            attempt: 1,
                            kind: 'unfit',
                            reason: `seat_content_unfit_for_model: content kept unchanged for backup ${providerName}/${targetModel}`
                        });
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: `Critic content does not fit ${currentTarget.provider}/${targetModel} unchanged; skipped backup without trimming or capability downgrade.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fit: fitRecord,
                                reason: 'critic_content_unfit_for_model',
                                capacityFallback: true
                            },
                            durationMs: 0
                        });
                        if (targetIdx < targetChain.length - 1) continue;
                        break;
                    }
                    const payloadFit = fitCriticPayloadToProvider(
                        providerName,
                        targetPrompt,
                        targetSystemInstruction,
                        targetModel
                    );
                    if (!payloadFit.fits) {
                        // A seat asks for the same content on every model. If the
                        // configured model cannot take it after fit, record a named
                        // unfit result and stop; never switch provider on prompt size.
                        const fitRecord = {
                            strategy: 'unfit' as const,
                            droppedBlocks: [] as string[],
                            pages: 1,
                            originalChars: originalPromptChars + originalSystemChars,
                            sentChars: 0
                        };
                        lastFailedProvider = providerName;
                        lastFailedModel = targetModel;
                        lastError = new SeatContentFitError(providerName, targetModel, fitRecord, 'critic');
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: `Critic content does not fit ${currentTarget.provider}/${targetModel} after fit; seat stopped without provider switch.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fit: fitRecord,
                                reason: 'critic_content_unfit_for_model'
                            },
                            durationMs: 0
                        });
                        break;
                    }
                    if (payloadFit.compacted || payloadFit.systemSwapped) {
                        const nextSystem = payloadFit.systemInstruction ?? targetSystemInstruction;
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Critic Prompt Compacted for Provider Budget',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: payloadFit.systemSwapped
                                ? `Compacted critic prompt from ${originalPromptChars} to ${payloadFit.prompt.length} chars and swapped system instruction ${originalSystemChars} to ${(nextSystem?.length || 0)} chars (${payloadFit.estimatedTokens} est tokens) to fit ${currentTarget.provider} budget before retry.`
                                : `Compacted critic prompt from ${originalPromptChars} to ${payloadFit.prompt.length} chars (${payloadFit.estimatedTokens} est tokens) to fit ${currentTarget.provider} budget before retry.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fromChars: originalPromptChars,
                                toChars: payloadFit.prompt.length,
                                ...(payloadFit.systemSwapped
                                    ? {
                                        fromSystemChars: originalSystemChars,
                                        toSystemChars: nextSystem?.length || 0,
                                        systemSwapped: true
                                    }
                                    : { systemSwapped: false }),
                                estimatedTokens: payloadFit.estimatedTokens,
                                fits: payloadFit.fits
                            },
                            durationMs: 0
                        });
                    }
                    targetPrompt = payloadFit.prompt;
                    targetSystemInstruction = payloadFit.systemInstruction ?? targetSystemInstruction;
                }
            }
            // Don't call a provider the limiter already knows will refuse. A circuit,
            // a dead model, or a token budget that needs more than the wait cap is not
            // an error worth logging: move to the next target.
            // Hard failover wait cap (5000ms): if this candidate needs > 5s of TPM wait AND
            // another healthy failover provider has <= 5s wait, immediately skip without sleeping.
            const baseMaxBudgetWait = config?.interactive
                ? INTERACTIVE_MAX_BUDGET_WAIT_MS
                : (config?.maxBudgetWaitMs ?? DEFAULT_STRICT_BUDGET_WAIT_MS);
            const hasFastBackup = (!this.preserveFallbackOrder || targetIdx > 0 || forcedTargetChain.length > 0) && hasHealthyFastAlternative(
                targetChain,
                targetIdx,
                String(this.provider),
                this.modelName,
                targetPrompt,
                targetSystemInstruction,
                config?.groqMode,
                isCriticRole,
                this.id || this.role,
                context,
                seatLabel
            );
            const maxBudgetWait = hasFastBackup
                ? Math.min(baseMaxBudgetWait, FAILOVER_MAX_TPM_WAIT_MS)
                : baseMaxBudgetWait;
            const preCheck = checkTargetLimits(
                currentTarget,
                this.modelName,
                targetPrompt,
                targetSystemInstruction,
                maxBudgetWait,
                config?.groqMode,
                String(this.provider),
                isCriticRole,
                this.id || this.role
            );
            if (!preCheck.ok) {
                if (!preCheck.needsBudgetWait) {
                    const skipReason = preCheck.reason || 'skipped by limiter/budget';
                    if (skipReason.includes('seat_content_unfit_for_model')) {
                        lastFailedProvider = String(currentTarget.provider);
                        lastFailedModel = preCheck.targetModel;
                        lastError = new SeatContentFitError(
                            String(currentTarget.provider),
                            preCheck.targetModel,
                            {
                                strategy: 'unfit',
                                droppedBlocks: [],
                                pages: 1,
                                originalChars: targetPrompt.length + (targetSystemInstruction?.length || 0),
                                sentChars: 0
                            }
                        );
                        const capacityBackupSkip = capacityChainActive;
                        if (capacityBackupSkip) {
                            recordProviderFailure({
                                provider: String(currentTarget.provider),
                                model: preCheck.targetModel,
                                status: null,
                                attempt: 1,
                                kind: 'unfit',
                                reason: `seat_content_unfit_for_model: content kept unchanged for backup ${currentTarget.provider}/${preCheck.targetModel}`
                            });
                        }
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                            prompt: capacityBackupSkip
                                ? `Seat content does not fit ${currentTarget.provider}/${preCheck.targetModel} unchanged; skipped backup without trimming or capability downgrade.`
                                : `Seat content does not fit ${currentTarget.provider}/${preCheck.targetModel}; stopped without provider switch.`,
                            output: {
                                provider: currentTarget.provider,
                                model: preCheck.targetModel,
                                reason: 'seat_content_unfit_for_model',
                                ...(capacityBackupSkip ? { capacityFallback: true } : {})
                            },
                            durationMs: 0
                        });
                        if (capacityBackupSkip && targetIdx < targetChain.length - 1) continue;
                        break;
                    }
                    if (skipReason.startsWith('skipped_tpm_wait:')) {
                        console.warn(`[${this.role}][${currentTarget.provider}/${preCheck.targetModel}] ${skipReason}`);
                    }
                    if (String(currentTarget.provider).toLowerCase() === 'gemini' && skipReason.includes('preflight_unavailable')) {
                        console.warn(`[BillingPreflight] Skipped gemini for runId=${(context as any)?.id || 'unknown'}: preflight decision=preflight_unavailable; moving to fallback chain`);
                    }
                    const authBillingSkipMatch = skipReason.match(/\b(auth_failure|billing_failure)\b/);
                    const namedSkipReason = authBillingSkipMatch
                        ? authBillingSkipMatch[1]
                        : (skipReason.includes('daily_cap_reached')
                            ? 'daily_cap_reached'
                            : (skipReason.includes('rate_limited') ? 'rate_limited' : null));
                    const isBillingCooldownSkip = Boolean(authBillingSkipMatch) || skipReason.includes('[BILLING_COOLDOWN_SKIP]');
                    const isCooldownSkip = isBillingCooldownSkip || skipReason.includes('[COOLDOWN_SKIP]') || skipReason.includes('model on cooldown') || Boolean(namedSkipReason);
                    const nextHealthy = findNextSeatTarget({
                        chain: targetChain,
                        startIndex: targetIdx + 1,
                        scope: context,
                        seat: seatLabel,
                        modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName),
                        predicate: (cand) => !isCriticRole || criticPromptFitsProvider(String(cand.provider), targetPrompt, targetSystemInstruction)
                    });
                    const nextHealthyFallback = nextHealthy?.target;
                    const nextHealthyFallbackModel = nextHealthy?.model || '';
                    if (nextHealthyFallback) {
                        recordRunDebugFailover(
                            (context as any)?.id,
                            this.role,
                            String(nextHealthyFallback.provider),
                            seatBudget(String(nextHealthyFallback.provider)).maxPromptChars
                        );
                    }
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = preCheck.targetModel;
                    lastError = new Error(skipReason);
                    const skipCapacity = assessProviderCapacityFailure(String(currentTarget.provider), skipReason);
                    if (skipCapacity.capacity) {
                        capacityChainActive = true;
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: preCheck.targetModel,
                            status: skipCapacity.status,
                            attempt: 1,
                            kind: 'capacity',
                            reason: `limiter skip: ${skipReason}`
                        });
                    } else if (capacityChainActive) {
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: preCheck.targetModel,
                            status: skipCapacity.status,
                            attempt: 1,
                            kind: 'unavailable',
                            reason: `limiter skip: ${skipReason}`
                        });
                    }
                    const redactedSkipReason = redactErrorSnippet(skipReason);
                    const resolvedReason = namedSkipReason
                        || (isBillingCooldownSkip
                            ? '[BILLING_COOLDOWN_SKIP]'
                            : (isCooldownSkip ? '[COOLDOWN_SKIP]' : skipReason));
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                        prompt: `Skipped provider target: ${skipReason}`,
                        durationMs: 0,
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                            status: null,
                            reason: resolvedReason,
                            errorSnippet: redactedSkipReason,
                            durationMs: 0
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: preCheck.targetModel,
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                            reason: resolvedReason,
                            errorSnippet: redactedSkipReason,
                            durationMs: 0,
                            ...(skipReason.startsWith('skipped_tpm_wait:')
                                ? { skipped_tpm_wait: Math.ceil(preCheck.estimatedWaitMs) }
                                : {})
                        }
                    });
                    continue;
                }
            }

            // Billing-eligibility guard: probe the provider once per run with a small real call.
            // The probe runs in the background so a seat never waits on it. HTTP 402/code 2314
            // is a hard run-scoped billing_failure (zero retries, blocks the roster for this
            // run, including late probe results). Timeouts/5xx/429 never block.
            const billingGate = startProviderBillingPreflightEligibility({
                provider: String(currentTarget.provider),
                model: preCheck.targetModel,
                apiKey: currentTarget.apiKey,
                aiClient: currentTarget.aiClient,
                signal: runSignal,
                runScope: context,
            });
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Billing Preflight',
                modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                prompt: `Billing preflight decision=${billingGate.decision} status=${billingGate.status ?? 'none'} code=${billingGate.errorCode ?? 'none'} elapsedMs=${billingGate.elapsedMs}${billingGate.cached ? ' cached=true' : ''}`,
                durationMs: billingGate.elapsedMs,
                output: {
                    provider: String(currentTarget.provider),
                    model: preCheck.targetModel,
                    status: billingGate.status,
                    errorCode: billingGate.errorCode,
                    elapsedMs: billingGate.elapsedMs,
                    decision: billingGate.decision,
                    cached: Boolean(billingGate.cached),
                },
            });
            const currentProviderKey = String(currentTarget.provider).trim().toLowerCase();
            const preflightSkipGemini =
                currentProviderKey === 'gemini' &&
                billingGate.decision === 'preflight_unavailable' &&
                billingGate.cached === true;
            if (!billingGate.ok || preflightSkipGemini) {
                const skipReason = preflightSkipGemini
                    ? 'preflight_unavailable (provider=gemini) - skipped Gemini for this run by cached BillingPreflight'
                    : (billingGate.reason || 'billing_preflight_failed');
                const authBillingSkipMatch = preflightSkipGemini ? null : skipReason.match(/\b(auth_failure|billing_failure)\b/);
                const resolvedReason = preflightSkipGemini
                    ? 'preflight_unavailable'
                    : (billingGate.billingFailure
                        ? 'billing_failure'
                        : (authBillingSkipMatch ? authBillingSkipMatch[1] || skipReason : skipReason));
                if (preflightSkipGemini) {
                    console.warn(`[BillingPreflight] Skipped gemini for runId=${(context as any)?.id || 'unknown'}: cached preflight decision=preflight_unavailable; moving to fallback chain`);
                    globalProviderLimiter.markProviderUnavailableForRun(
                        'gemini',
                        'preflight_unavailable (provider=gemini) - skipped for run by cached BillingPreflight'
                    );
                }
                const nextHealthy = findNextSeatTarget({
                    chain: targetChain,
                    startIndex: targetIdx + 1,
                    scope: context,
                    seat: seatLabel,
                    modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName),
                    predicate: (cand) => !isCriticRole || criticPromptFitsProvider(String(cand.provider), targetPrompt, targetSystemInstruction)
                });
                const nextHealthyFallback = nextHealthy?.target;
                const nextHealthyFallbackModel = nextHealthy?.model || '';
                if (nextHealthyFallback) {
                    recordRunDebugFailover(
                        (context as any)?.id,
                        this.role,
                        String(nextHealthyFallback.provider),
                        seatBudget(String(nextHealthyFallback.provider)).maxPromptChars
                    );
                }
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = preCheck.targetModel;
                lastError = new Error(skipReason);
                const redactedSkipReason = redactErrorSnippet(skipReason);
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                    prompt: `Skipped provider target: ${skipReason}`,
                    durationMs: 0,
                    failover: {
                        fromProvider: String(currentTarget.provider),
                        fromModel: preCheck.targetModel,
                        ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                        status: billingGate.status,
                        reason: resolvedReason,
                        errorSnippet: redactedSkipReason,
                        durationMs: 0
                    },
                    output: {
                        provider: currentTarget.provider,
                        model: preCheck.targetModel,
                        fromProvider: String(currentTarget.provider),
                        fromModel: preCheck.targetModel,
                        ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                        status: billingGate.status,
                        reason: resolvedReason,
                        errorSnippet: redactedSkipReason,
                        billingPreflightFailed: true,
                        preflightDecision: billingGate.decision,
                        ...(preflightSkipGemini ? { preflightSkipped: true, cached: true } : {}),
                        errorCode: billingGate.errorCode,
                        elapsedMs: billingGate.elapsedMs,
                        durationMs: 0
                    }
                });
                continue;
            }

            {
                const rawWaitMs = Math.min(
                    maxBudgetWait,
                    Math.max(
                        globalProviderLimiter.budgetWaitMs(String(currentTarget.provider), preCheck.estimatedTokens, preCheck.targetModel, this.id || this.role),
                        preCheck.estimatedWaitMs || 0
                    )
                );
                // L43: when a healthy fallback can take the call now, do not sleep on a
                // budget wait (for example Groq TPM exhaustion) before shifting seat.
                const waitMs = hasFastBackup ? 0 : rawWaitMs;
                if (Number.isFinite(waitMs) && waitMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                }
                const limiterPaces = globalProviderLimiter.hasUpfrontTokenPacing(currentTarget.provider, preCheck.targetModel) &&
                    !globalTokenBudgetManager.hasRecordedUsage(currentTarget.provider, preCheck.targetModel);
                const canAllocateAfterWait = limiterPaces || globalTokenBudgetManager.canAllocate(currentTarget.provider, preCheck.estimatedTokens, preCheck.targetModel);
                const remainingAfterWait = limiterPaces
                    ? Number.MAX_SAFE_INTEGER
                    : globalTokenBudgetManager.getRemainingBudget(currentTarget.provider, preCheck.targetModel);
                if (!canAllocateAfterWait || remainingAfterWait < preCheck.estimatedTokens) {
                    const reason = `token budget remaining ${remainingAfterWait} < ${preCheck.estimatedTokens}; shifting seat`;
                    const budgetNext = findNextSeatTarget({
                        chain: targetChain,
                        startIndex: targetIdx + 1,
                        scope: context,
                        seat: seatLabel,
                        modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName)
                    });
                    const budgetFallback = budgetNext?.target;
                    const budgetFallbackModel = budgetNext?.model || '';
                    if (budgetFallback) {
                        recordRunDebugFailover(
                            (context as any)?.id,
                            this.role,
                            String(budgetFallback.provider),
                            seatBudget(String(budgetFallback.provider)).maxPromptChars
                        );
                    }
                    const redactedBudgetReason = redactErrorSnippet(reason);
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = preCheck.targetModel;
                    lastError = new Error(reason);
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                        prompt: `Skipped provider target: ${reason}`,
                        durationMs: Math.max(0, Math.round(waitMs || 0)),
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(budgetFallback ? { toProvider: String(budgetFallback.provider), toModel: budgetFallbackModel } : {}),
                            status: null,
                            reason: 'LIMITER_SKIP',
                            errorSnippet: redactedBudgetReason,
                            durationMs: Math.max(0, Math.round(waitMs || 0))
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: preCheck.targetModel,
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(budgetFallback ? { toProvider: String(budgetFallback.provider), toModel: budgetFallbackModel } : {}),
                            reason,
                            errorSnippet: redactedBudgetReason,
                            durationMs: Math.max(0, Math.round(waitMs || 0))
                        }
                    });
                    continue;
                }
            }
            // Two attempts max: fail fast on free-tier stalls. Fatal (4xx) errors
            // never recover by retrying; transient (429/5xx/timeout) errors either
            // fail over immediately (when a backup exists) or get one quick retry.
            // NVIDIA adapter gives quant a1 one bounded timeout retry with the same call deadline;
            // Agent transport timeouts fail over to the next provider after adapter retries.
            // L42: Gemini gets one bounded retry on timeout when a non-Gemini backup exists.
            // config.noRetry (startup benchmark): one attempt per target, so a 429 is never retried.
            const maxRetries = resolveSeatAttemptBudget({
                noRetry: Boolean(config?.noRetry),
                isQuantRole,
                role: this.role,
                provider: String(currentTarget.provider),
                model: targetModel
            });

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                throwIfAborted(runSignal);
                if (pageAttemptBudget.used >= pageAttemptLimit) {
                    const budgetReason = reportPageBudgetExhausted();
                    if (lastError && typeof lastError === 'object') {
                        lastError.seatPageAttemptBudgetExhausted = true;
                        lastError.seatPageAttemptLimit = pageAttemptLimit;
                        lastError.giveUpReason = budgetReason;
                        const existingMessage = String(lastError.message || '');
                        if (!existingMessage.includes('seat_page_attempt_budget_exhausted')) {
                            lastError.message = `${existingMessage} [${budgetReason}]`;
                        }
                    }
                    break targetLoop;
                }
                pageAttemptBudget.used += 1;
                const attemptStartTime = Date.now();
                const attemptPromptText = targetSystemInstruction
                    ? `${targetSystemInstruction}\n${targetPrompt}`
                    : targetPrompt;
                const attemptPromptChars = attemptPromptText.length;
                const attemptEstimatedPromptTokens = estimateTokens(attemptPromptText);
                let attemptCacheFingerprint = '';
                let attemptEffectiveMaxTokens = 0;
                let attemptTokenUsage: { promptTokens: number; completionTokens: number; reasoningTokens?: number; totalTokens: number } | undefined;
                let attemptInFlightSeatCalls: number | undefined;
                let attemptInFlightProviderCalls: number | undefined;
                let attemptProviderElapsedMs: number | undefined;
                let callMeta: { finishReason?: string; ttftMs?: number; visibleTokens?: number; thinkingTokens?: number; completionTokens?: number; stopTrigger?: string; elapsedMs?: number } | undefined;
                try {
                    const adapter = ProviderRegistry.get(currentTarget.provider);
                    
                    const explicitTokens = config?.maxTokens ?? this.maxTokens;
                    const visibleAnswerCap = typeof explicitTokens === 'number' && Number.isFinite(explicitTokens) && explicitTokens > 0
                        ? Math.floor(explicitTokens)
                        : undefined;
                    const thinkingLevel = resolveSeatThinkingLevel(config ?? {}, {
                        provider: String(currentTarget.provider),
                        model: targetModel,
                        seat: this.id || seatHint,
                        role: this.role
                    });
                    const seatOutputCap = getSeatOutputCap(
                        String(currentTarget.provider),
                        targetModel,
                        this.role,
                        this.id || seatHint,
                        { visibleAnswerCap, thinkingLevel }
                    );
                    const effectiveMaxTokens = Math.max(
                        1,
                        Math.min(
                            seatOutputCap.cap,
                            seatOutputCap.realMaxOutputTokens,
                            seatOutputCap.practicalMaxOutputTokens
                        )
                    );
                    attemptEffectiveMaxTokens = effectiveMaxTokens;
                    const responseSchemaForProvider = typeof (config as any)?.responseJsonSchemaForProvider === 'function'
                        ? (config as any).responseJsonSchemaForProvider as (provider: string, model: string) => Record<string, any> | undefined
                        : undefined;
                    const { responseJsonSchemaForProvider: _discardSchemaBuilder, ...baseEffectiveConfig } = (config || {}) as any;
                    const targetResponseJsonSchema = responseSchemaForProvider
                        ? responseSchemaForProvider(String(currentTarget.provider), targetModel)
                        : baseEffectiveConfig.responseJsonSchema;
                    if (responseSchemaForProvider) {
                        if (targetResponseJsonSchema !== undefined) baseEffectiveConfig.responseJsonSchema = targetResponseJsonSchema;
                        else delete baseEffectiveConfig.responseJsonSchema;
                    }
                    const effectiveConfig: AgentRunConfig = {
                        ...baseEffectiveConfig,
                        maxTokens: effectiveMaxTokens,
                        ...({
                            __seatOutputCapApplied: true,
                            __visibleAnswerCap: visibleAnswerCap ?? seatOutputCap.answerTokens,
                            __seatThinkingReserveTokens: seatOutputCap.thinkingTokens,
                            __seatThinkingLevel: thinkingLevel,
                            __seatPageAttemptBudget: pageAttemptBudget
                        } as any)
                    };
                    // Dispatch-only provider override never goes to provider adapters.
                    delete (effectiveConfig as any).forceTarget;
                    delete (effectiveConfig as any).forceTargetChain;
                    const isStrictJsonRequest =
                        effectiveConfig.responseMimeType === 'application/json' ||
                        Boolean(effectiveConfig.zodSchema || (effectiveConfig as any)?.responseSchema || (effectiveConfig as any)?.schema);

                    let effectiveRuntimeConfig: AgentRunConfig;
                    if (isStrictJsonRequest) {
                        const { tools: _discardTools, toolChoice: _discardToolChoice, toolRegistry: _discardRegistry, ...restConfig } = effectiveConfig as any;
                        effectiveRuntimeConfig = restConfig;
                    } else {
                        const rawNativeTools = Array.isArray(effectiveConfig.tools)
                            ? effectiveConfig.tools
                            : (effectiveConfig.toolRegistry && typeof (effectiveConfig.toolRegistry as any).toOpenAiTools === 'function'
                                ? (effectiveConfig.toolRegistry as any).toOpenAiTools()
                                : undefined);
                        const nativeTools = Array.isArray(rawNativeTools)
                            ? rawNativeTools.filter((t: any) => !isBlockedBuiltinTool(t?.function?.name ?? t?.name ?? ''))
                            : undefined;
                        const requestedToolChoice = effectiveConfig.toolChoice;
                        const resolvedToolChoice = !requestedToolChoice || String(requestedToolChoice).toLowerCase().trim() === 'none'
                            ? 'auto'
                            : requestedToolChoice;
                        if (nativeTools && nativeTools.length > 0) {
                            effectiveRuntimeConfig = {
                                ...effectiveConfig,
                                tools: nativeTools,
                                toolChoice: resolvedToolChoice
                            };
                        } else {
                            const { tools: _discardTools, toolChoice: _discardToolChoice, ...restConfig } = effectiveConfig as any;
                            effectiveRuntimeConfig = restConfig;
                        }
                    }

                    const cacheFingerprint = PayloadCache.computeFingerprint(
                        `agent_run:${this.role}`,
                        targetPrompt,
                        { model: currentTarget.modelName || this.modelName, maxTokens: effectiveConfig.maxTokens }
                    );
                    attemptCacheFingerprint = cacheFingerprint;
                    
                    let textOutput: string;
                    const cachedText = effectiveConfig.bypassCache ? null : globalPayloadCache.get<string>(cacheFingerprint);
                    
                    if (cachedText) {
                        textOutput = cachedText;
                        
                        const cacheHitEvent = {
                            agentRole: eventRole,
                            action: 'Cache Hit',
                            modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                            prompt: `[CACHE HIT] ${prompt.substring(0, 100)}...`
                        };
                        context.addEvent(cacheHitEvent);
                        SwarmTracer.getInstance().logEvent(cacheHitEvent);
                    } else {
                        const targetModel = resolveTargetModelName(currentTarget, String(this.provider), this.modelName);
                        // Budget estimate uses the content already fitted to this model.
                        const payloadToEstimate = targetSystemInstruction
                            ? `${targetSystemInstruction}\n${targetPrompt}`
                            : targetPrompt;
                        // Hard cap check: never send a critic prompt over the provider's
                        // configured char or input-token limit.
                        if (isCriticRole && !criticPromptFitsProvider(String(currentTarget.provider), targetPrompt, targetSystemInstruction, targetModel)) {
                            const payload = targetSystemInstruction ? `${targetSystemInstruction}\n${targetPrompt}` : targetPrompt;
                            throw new SeatContentFitError(
                                String(currentTarget.provider),
                                targetModel,
                                {
                                    strategy: 'unfit',
                                    droppedBlocks: [],
                                    pages: 1,
                                    originalChars: payload.length,
                                    sentChars: 0
                                },
                                'critic'
                            );
                        }
                        textOutput = await globalProviderLimiter.run(
                            {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                estTokens: estimateTokens(payloadToEstimate),
                                maxBudgetWaitMs: maxBudgetWait,
                                agentId: this.id || this.role
                            },
                            () => lb.executeWithTelemetry(
                                currentTarget.provider,
                                async () => {
                                    let capturedHeaders: any = null;
                                    // Ultra/550b and Nemotron 3.5 Super get the slow-model timeout on manager/critic
                                    // seats. Analysts keep their raised per-seat call deadline (45s) with thinking ON.
                                    const isSlowNvidiaTarget =
                                        currentTarget.provider === 'nvidia' &&
                                        (/nemotron.*ultra|550b/i.test(targetModel) ||
                                            (isNvidiaSuperModel(targetModel) &&
                                                (isManagerSeatRole(this.role, this.id) || isCriticRole)));
                                    const isProposerGeminiTarget =
                                        currentTarget.provider === 'gemini' &&
                                        (this.id === 'a1' || this.id === 'a2' || /\b(?:quant|market)\s*proposer\b|\bquant\b|\bmarket\s*analyst\b/i.test(this.role || ''));
                                    const slowNvidiaMaxMs = isCriticRole ? NVIDIA_CRITIC_MAX_TIMEOUT_MS : NVIDIA_ULTRA_MAX_TIMEOUT_MS;
                                    // The a1/a2 NVIDIA deadline follows the provider called on this attempt,
                                    // so a Gemini-primary a1 seat keeps its own budget on Gemini and gets 100s/150s on NVIDIA.
                                    // An explicit timeout from a direct caller (not the seat loop) stays authoritative.
                                    const isLongThinkingNvidiaTarget = isNvidiaLongThinkingProposerSeat(String(currentTarget.provider), seatHint, this.role);
                                    const isMarketNvidiaTarget = isNvidiaMarketProposerSeat(String(currentTarget.provider), seatHint, this.role);
                                    const fromSeatLoop = Boolean((config as any)?.seatName);
                                    const explicitCallTimeout = !fromSeatLoop && (seatTimeoutBudgetMs !== undefined || config?.timeoutMs !== undefined);
                                    const quantNvidiaRequestTimeoutMs = isMarketNvidiaTarget
                                        ? MARKET_NVIDIA_CALL_DEADLINE_MS - 2_000
                                        : QUANT_NVIDIA_CALL_DEADLINE_MS - 2_000;
                                    const seatTargetTimeoutsMs = (config as any)?.seatTargetTimeoutsMs as Record<string, number> | undefined;
                                    const loopTargetTimeoutMs = fromSeatLoop
                                        ? seatTargetTimeoutsMs?.[String(currentTarget.provider || '').trim().toLowerCase()]
                                        : undefined;
                                    const pageBudgetMs = seatTimeoutBudgetMs ?? 0;
                                    const thinkingFloorMs = seatRuntime.callDeadlineMs;
                                    const slowNvidiaFloorMs = Math.min(
                                        Math.max(thinkingFloorMs, NVIDIA_ULTRA_TIMEOUT_MS),
                                        slowNvidiaMaxMs
                                    );
                                    const geminiProposerFloorMs = Math.min(
                                        Math.max(thinkingFloorMs, GEMINI_PROPOSER_TIMEOUT_MS),
                                        GEMINI_PROPOSER_TIMEOUT_MS
                                    );
                                    const explicitDirectTimeout = explicitCallTimeout && seatTimeoutBudgetMs === undefined;
                                    const targetTimeoutMs = isLongThinkingNvidiaTarget && !explicitCallTimeout
                                        ? Math.max(pageBudgetMs, quantNvidiaRequestTimeoutMs)
                                        : loopTargetTimeoutMs !== undefined && !explicitCallTimeout
                                            ? Math.max(pageBudgetMs, loopTargetTimeoutMs, thinkingFloorMs)
                                            : explicitDirectTimeout
                                                ? (isSlowNvidiaTarget
                                                    ? Math.min(Math.max(timeoutMs, NVIDIA_ULTRA_TIMEOUT_MS), slowNvidiaMaxMs)
                                                    : timeoutMs)
                                                : isSlowNvidiaTarget
                                                    ? Math.min(Math.max(pageBudgetMs, slowNvidiaFloorMs), slowNvidiaMaxMs)
                                                    : isProposerGeminiTarget
                                                        ? Math.min(Math.max(pageBudgetMs, geminiProposerFloorMs), GEMINI_PROPOSER_TIMEOUT_MS)
                                                        : Math.max(pageBudgetMs, thinkingFloorMs);
                                    const effectiveCallConfig = effectiveRuntimeConfig;
                                    const providerRequestHook = effectiveConfig?.onProviderRequest || config?.onProviderRequest;
                                    if (providerRequestHook) {
                                        const plannedResponseFormat = (effectiveCallConfig as any).responseFormat ??
                                            ((effectiveCallConfig as any).strictJsonSchema && (effectiveCallConfig as any).responseJsonSchema
                                                ? {
                                                    type: 'json_schema',
                                                    json_schema: {
                                                        name: 'swarm_response',
                                                        strict: true,
                                                        schema: (effectiveCallConfig as any).responseJsonSchema
                                                    }
                                                }
                                                : ((effectiveCallConfig as any).responseJsonSchema ? { type: 'json_object' } : undefined));
                                        providerRequestHook({
                                            source: 'agent',
                                            provider: String(currentTarget.provider),
                                            model: targetModel,
                                            maxTokens: (effectiveCallConfig as any).maxTokens,
                                            systemPrompt: targetSystemInstruction,
                                            userPrompt: targetPrompt,
                                            responseFormat: plannedResponseFormat,
                                            responseJsonSchema: (effectiveCallConfig as any).responseJsonSchema
                                        });
                                    }
                                    const callStartedAt = Date.now();
                                    const seatCallTicket = seatCallTracker.beginSeatCall({
                                        seat: seatLabel,
                                        provider: String(currentTarget.provider),
                                        model: targetModel
                                    });
                                    // A provider or provider::model park by any sibling seat aborts this
                                    // in-flight call at once; sibling models on the same provider keep running.
                                    const providerParkSignal = globalProviderLimiter.getProviderParkSignal(String(currentTarget.provider));
                                    const modelParkSignal = globalProviderLimiter.getModelParkSignal(String(currentTarget.provider), targetModel);
                                    const parkAbortController = new AbortController();
                                    const attemptSignal = combineSignals(runSignal, parkAbortController.signal) ?? runSignal;
                                    const parkListeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
                                    const parkPromise = new Promise<never>((_, reject) => {
                                        const rejectParked = () => {
                                            const why = String((providerParkSignal as any)?.reason?.message || providerParkSignal?.reason || 'provider parked for run');
                                            if (!parkAbortController.signal.aborted) parkAbortController.abort();
                                            reject(new LimiterSkipError(String(currentTarget.provider), targetModel, why));
                                        };
                                        const rejectModelParked = () => {
                                            const why = String((modelParkSignal as any)?.reason?.message || modelParkSignal?.reason || 'model parked for run');
                                            if (!parkAbortController.signal.aborted) parkAbortController.abort();
                                            reject(new LimiterSkipError(String(currentTarget.provider), targetModel, why));
                                        };
                                        if (providerParkSignal.aborted) {
                                            rejectParked();
                                            return;
                                        }
                                        if (modelParkSignal.aborted) {
                                            rejectModelParked();
                                            return;
                                        }
                                        parkListeners.push({ signal: providerParkSignal, listener: rejectParked });
                                        parkListeners.push({ signal: modelParkSignal, listener: rejectModelParked });
                                        providerParkSignal.addEventListener('abort', rejectParked, { once: true });
                                        modelParkSignal.addEventListener('abort', rejectModelParked, { once: true });
                                    });
                                    try {
                                        const out = await Promise.race([parkPromise, adapter.call({
                                            modelName: targetModel,
                                            prompt: targetPrompt,
                                            systemInstruction: targetSystemInstruction,
                                            apiKey: currentTarget.apiKey,
                                            aiClient: currentTarget.aiClient || this.aiClient,
                                            config: effectiveCallConfig,
                                            timeoutMs: targetTimeoutMs,
                                            role: this.role,
                                            agentId: this.id ?? (config as any)?.seatName,
                                            ...((context as any)?.id ? { runId: String((context as any).id) } : {}),
                                            signal: attemptSignal,
                                            hasFallbackTarget: targetIdx < targetChain.length - 1,
                                            onCallMeta: (meta) => {
                                                callMeta = meta;
                                            },
                                            onRequest: providerRequestHook,
                                            onTokenUsage: (usage) => {
                                                attemptTokenUsage = usage;
                                            },
                                            onHeaders: (headers) => {
                                                capturedHeaders = headers;
                                                globalTokenBudgetManager.applyProviderHeaders(currentTarget.provider, headers, targetModel);
                                            },
                                            onTimeoutAttempt: (timeout) => {
                                                const timeoutProvider = String(timeout.provider || currentTarget.provider);
                                                const timeoutModel = String(timeout.model || targetModel);
                                                const timeoutEarlierAnswer = seatCallTracker.findEarlierAnswer({
                                                    provider: timeoutProvider,
                                                    model: timeoutModel,
                                                    ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                                                });
                                                const timeoutElapsedMs = Math.max(0, Math.round(
                                                    typeof timeout.elapsedMs === 'number' && Number.isFinite(timeout.elapsedMs) ? timeout.elapsedMs : 0
                                                ));
                                                const timeoutAttemptEvent = {
                                                    agentRole: eventRole,
                                                    action: 'Seat Attempt',
                                                    modelName: `${timeoutProvider} / ${timeoutModel}`,
                                                    prompt: `Seat attempt ${attempt} timed out inside ${timeoutProvider}/${timeoutModel}; adapter retried.`,
                                                    error: timeout.errorMessage || 'Request timed out',
                                                    output: {
                                                        seat: seatLabel,
                                                        provider: timeoutProvider,
                                                        model: timeoutModel,
                                                        attempt,
                                                        outcome: 'error',
                                                        elapsedMs: timeoutElapsedMs,
                                                        errorType: 'timeout',
                                                        failover: isFallback,
                                                        httpStatus: timeout.httpStatus ?? null,
                                                        ...(timeout.errorMessage ? { errorMessage: timeout.errorMessage } : {}),
                                                        ...(timeout.errorBody ? { errorBody: timeout.errorBody } : {}),
                                                        earlierProviderOrModelAnswered: Boolean(timeoutEarlierAnswer),
                                                        earlierProviderOrModelAnswer: timeoutEarlierAnswer,
                                                        inFlightSeatCalls: seatCallTracker.inFlightCount(),
                                                        inFlightProviderCalls: seatCallTracker.inFlightCount(timeoutProvider),
                                                        promptChars: timeout.promptChars ?? attemptPromptChars,
                                                        estimatedPromptTokens: timeout.estimatedPromptTokens ?? attemptEstimatedPromptTokens,
                                                        ...(extractAttemptTokenFields(timeout) || {})
                                                    },
                                                    durationMs: timeoutElapsedMs
                                                };
                                                const timeoutTokens = extractAttemptTokenFields(timeout);
                                                console.warn(`[${this.role}][${timeoutProvider}] Attempt ${attempt} inside ${timeoutProvider}/${timeoutModel} failed elapsedMs=${timeoutElapsedMs} errorType=timeout promptChars=${timeout.promptChars ?? attemptPromptChars} completionTokens=${timeoutTokens?.completionTokens ?? '?'} reasoningTokens=${timeoutTokens?.reasoningTokens ?? '?'}`);
                                                context.addEvent(timeoutAttemptEvent);
                                                SwarmTracer.getInstance().logEvent(timeoutAttemptEvent);
                                            }
                                        })]);
                                        if (capturedHeaders) {
                                            globalTokenBudgetManager.applyProviderHeaders(currentTarget.provider, capturedHeaders, targetModel);
                                        }
                                        return out;
                                    } finally {
                                        for (const { signal, listener } of parkListeners) signal.removeEventListener('abort', listener);
                                        attemptProviderElapsedMs = Math.max(0, Date.now() - callStartedAt);
                                        attemptInFlightSeatCalls = seatCallTracker.inFlightCount();
                                        attemptInFlightProviderCalls = seatCallTracker.inFlightCount(String(currentTarget.provider));
                                        seatCallTracker.endSeatCall(seatCallTicket);
                                    }
                                }
                            )
                        );
                    }

                    if (textOutput.trim() === '') {
                        if (!effectiveConfig.bypassCache) {
                            globalPayloadCache.invalidate(cacheFingerprint);
                        }
                        throw new Error(`[EMPTY_COMPLETION] ${currentTarget.provider}/${targetModel} returned blank output`);
                    }
                    const durationMs = Date.now() - startTime;
                    let parsedOutput: any = textOutput;
                    let validationSuccess = true;

                    if (config?.responseMimeType === 'application/json' || config?.zodSchema) {
                        if (textOutput.includes('```tool_call') || textOutput.includes('[TOOL_CALL') || textOutput.includes('[TOOL_EXECUTION')) {
                            parsedOutput = textOutput;
                        } else {
                            const isManagerSeat = isManagerSeatRole(this.role, this.id);
                            if (isCriticRole) {
                                const strictCriticJson = parseStrictJsonObject(textOutput);
                                if (!strictCriticJson.ok) {
                                    const rawSnippet = redactErrorSnippet(String(textOutput || 'empty response'), 120);
                                    const parseErr: any = new Error(
                                        `[PARSE_FAILED:unparsed_json] critic reply is not a strict JSON object (${strictCriticJson.error || 'invalid JSON'}): ${rawSnippet}`
                                    );
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                            }
                            if (isManagerSeat) {
                                // L44: never repair malformed/quoted/truncated manager JSON or null-field shells.
                                // Rejecting here triggers the normal retry/failover chain to a usable manager provider.
                                const wrappedManagerArray = wrapBareManagerArrayReply(textOutput);
                                const strictManagerJson = wrappedManagerArray.wrapped
                                    ? { ok: true, data: wrappedManagerArray.value as Record<string, any> }
                                    : parseStrictJsonObject(textOutput);
                                const managerError = !strictManagerJson.ok
                                    ? (strictManagerJson.error || 'invalid JSON')
                                    : (!isUsableManagerOutput(strictManagerJson.data)
                                        ? 'reply has no usable manager fields (null or empty payload)'
                                        : '');
                                if (managerError) {
                                    const rawSnippet = redactErrorSnippet(String(textOutput || 'empty response'), 120);
                                    const parseErr: any = new Error(
                                        `[PARSE_FAILED:unparsed_json] manager reply is not a strict usable JSON object (${managerError}): ${rawSnippet}`
                                    );
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                                parsedOutput = strictManagerJson.data;
                            } else {
                                const { data: candidate, repaired: parseRepaired } = parseJsonSafeWithStatus(textOutput);
                                const hasParsedKeys = candidate && typeof candidate === 'object' && (
                                    Array.isArray(candidate) ? candidate.length > 0 : Object.keys(candidate).length > 0
                                );
                                // S2/S3: Treat unparsed/truncated non-JSON output on proposer seats (a1/a2) as parse_failed
                                // and trigger failover/retry instead of returning status: "ok" with truncated prose & picks: [].
                                const isProposerSeat =
                                    this.id === 'a1' ||
                                    this.id === 'a2' ||
                                    /\b(?:quant|market)\s*proposer\b|\bquant\b|\bmarket\s*analyst\b/i.test(this.role || '');
                                const hasNativeToolCallInText =
                                    typeof textOutput === 'string' &&
                                    /"tool"\s*:|"tool_calls"\s*:|get_(?:matchup|injury|market|environment|player_prop|historical)/i.test(textOutput);
                                const rawTrimmedForTrunc = typeof textOutput === 'string' ? textOutput.trim() : '';
                                const hasTruncatedJson =
                                    Boolean(rawTrimmedForTrunc) &&
                                    (rawTrimmedForTrunc.startsWith('{') || rawTrimmedForTrunc.startsWith('[')) &&
                                    extractLargestValidJson(rawTrimmedForTrunc) === null;
                                const missingProposerFieldsAfterRepair =
                                    parseRepaired &&
                                    !Array.isArray((candidate as any)?.scorecards) &&
                                    (
                                        (hasTruncatedJson && (!Array.isArray((candidate as any)?.picks) || (candidate as any).picks.length === 0)) ||
                                        (
                                            !Array.isArray((candidate as any)?.picks) &&
                                            (!Array.isArray((candidate as any)?.insights) || (candidate as any).insights.length === 0)
                                        )
                                    );
                                const hasAlternateTarget = targetIdx < targetChain.length - 1;
                                const isTinyUnparsedReply =
                                    rawTrimmedForTrunc.length > 0 && rawTrimmedForTrunc.length <= 4;
                                const shouldFailUnparsed =
                                    (!hasParsedKeys && !hasNativeToolCallInText) &&
                                    (isProposerSeat || hasAlternateTarget || isTinyUnparsedReply);
                                const shouldFailRepairedProposer =
                                    missingProposerFieldsAfterRepair && isProposerSeat && !hasNativeToolCallInText;
                                if (shouldFailUnparsed || shouldFailRepairedProposer) {
                                    const rawSnippet = redactErrorSnippet(textOutput || 'empty response', 120);
                                    const parseErr: any = new Error(`[PARSE_FAILED:unparsed_json] ${rawSnippet}`);
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = hasTruncatedJson || looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                                parsedOutput = hasParsedKeys ? candidate : textOutput;
                            }
                            
                            if (config?.zodSchema) {
                                let parsed = config.zodSchema.safeParse(parsedOutput);
                                if (!parsed.success) {
                                    // Resilient schema repair before declaring validation failure
                                    if (
                                        config.zodSchema === ManagerResponseSchema ||
                                        (parsedOutput && typeof parsedOutput === 'object' && ('components' in (parsedOutput as any) || 'ui_title' in (parsedOutput as any)))
                                    ) {
                                        try {
                                            const repaired = guardManagerResponse(parsedOutput);
                                            parsed = config.zodSchema.safeParse(repaired);
                                        } catch {
                                            // Fall through to error reporting
                                        }
                                    } else if (
                                        config.zodSchema === AnalystResponseSchema ||
                                        (parsedOutput && typeof parsedOutput === 'object' && ('insights' in (parsedOutput as any) || 'anomalies' in (parsedOutput as any) || 'findings' in (parsedOutput as any)))
                                    ) {
                                        try {
                                            const repaired = guardAnalystResponse(parsedOutput, this.role);
                                            parsed = config.zodSchema.safeParse(repaired);
                                        } catch {
                                            // Fall through to error reporting
                                        }
                                    }
                                }

                                if (!parsed.success) {
                                    const errors = parsed.error.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`).join(', ');
                                    validationSuccess = false;
                                    
                                    // Tracing the validation error
                                    const valErrorEvent = {
                                        agentRole: eventRole,
                                        action: 'Schema Validation Failed',
                                        modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                                        prompt,
                                        error: `Zod Error: ${errors}`
                                    };
                                    context.addEvent(valErrorEvent);
                                    SwarmTracer.getInstance().logEvent(valErrorEvent);

                                    const schemaErr: any = new Error(`SCHEMA_VALIDATION_FAILED: ${errors}`);
                                    schemaErr.finishReason = callMeta?.finishReason ?? 'stop';
                                    if (callMeta?.ttftMs !== undefined) schemaErr.ttftMs = callMeta.ttftMs;
                                    if (callMeta?.visibleTokens !== undefined) schemaErr.visibleTokens = callMeta.visibleTokens;
                                    throw schemaErr;
                                } else {
                                    parsedOutput = parsed.data;
                                }
                            }
                        }
                    }

                    // L44: only cache output after strict JSON/manager validation succeeds.
                    if (!cachedText && !effectiveConfig.bypassCache) {
                        globalPayloadCache.set(cacheFingerprint, textOutput);
                    }

                    if (isAnalystSeat) {
                        const resolvedSelf = {
                            seat: selfSeatKey,
                            role: this.role,
                            provider: String(currentTarget.provider),
                            model: targetModel
                        };
                        if (isFallback) {
                            const collided = currentPeerTargets().filter((peer) => analystTargetsCollide(resolvedSelf, peer));
                            if (collided.length > 0) {
                                const peerSummary = collided.map((p) => `${p.seat}(${p.provider}/${p.model})`).join(', ');
                                const note = `diversity_degraded: ${selfSeatKey} fell back to ${resolvedSelf.provider}/${resolvedSelf.model}, already used by ${peerSummary}`;
                                const diversityEventBase = {
                                    agentRole: eventRole,
                                    action: 'diversity_degraded',
                                    modelName: `${currentTarget.provider} / ${targetModel}`,
                                    prompt: note,
                                    output: {
                                        note: 'diversity_degraded',
                                        seat: selfSeatKey,
                                        provider: resolvedSelf.provider,
                                        model: resolvedSelf.model,
                                        peerSeats: collided.map((p) => p.seat),
                                        peerTargets: collided.map((p) => ({ seat: p.seat, provider: p.provider, model: p.model })),
                                        detail: note
                                    },
                                    durationMs
                                };
                                context.addEvent(diversityEventBase);
                                SwarmTracer.getInstance().logEvent(diversityEventBase);
                                console.warn(`[DiversityGuard] ${note}`);
                            }
                        }
                        activeAnalystTargets?.set(selfSeatKey, resolvedSelf);
                    }

                    const eventBase = {
                        agentRole: eventRole,
                        action: isFallback ? `Completed execution via failover (${currentTarget.provider})` : 'Completed execution',
                        modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                        prompt,
                        output: parsedOutput,
                        durationMs
                    };
                    context.addEvent(eventBase);
                    SwarmTracer.getInstance().logEvent(eventBase);
                    if (attemptProviderElapsedMs !== undefined) {
                        seatCallTracker.recordAnswer({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            elapsedMs: attemptProviderElapsedMs,
                            ...(attemptGameId ? { gameId: attemptGameId } : {}),
                            answerSnippet: redactErrorSnippet(textOutput, 160)
                        });
                    }
                    const attemptTokenFields = extractAttemptTokenFields(null, attemptTokenUsage);
                    const attemptElapsedMs = Math.max(0, Date.now() - attemptStartTime);
                    console.info(`[${this.role}][${currentTarget.provider}] Attempt ${attempt}/${maxRetries} served elapsedMs=${attemptElapsedMs} errorType=none completionTokens=${attemptTokenFields?.completionTokens ?? '?'} reasoningTokens=${attemptTokenFields?.reasoningTokens ?? '?'}`);
                    const attemptEvent = {
                        agentRole: eventRole,
                        action: 'Seat Attempt',
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt: `Seat attempt ${attempt} served by ${currentTarget.provider}/${targetModel}`,
                        output: {
                            seat: seatLabel,
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            attempt,
                            outcome: 'success',
                            elapsedMs: attemptElapsedMs,
                            failover: isFallback,
                            promptChars: attemptPromptChars,
                            estimatedPromptTokens: attemptEstimatedPromptTokens,
                            ...(attemptTokenFields || {})
                        },
                        durationMs: attemptElapsedMs
                    };
                    context.addEvent(attemptEvent);
                    SwarmTracer.getInstance().logEvent(attemptEvent);
                    if (capacityChainActive) {
                        console.info(`[ProviderCapacity] seat=${seatLabel} provider=${currentTarget.provider} model=${targetModel} status=200 attempt=${attempt} answeredBy=${currentTarget.provider}/${targetModel}`);
                    }

                    return parsedOutput;
                } catch (err: any) {
                    // An aborted run never retries or fails over.
                    if (runSignal?.aborted || isAbortError(err)) {
                        const abortDurationMs = Math.max(0, Date.now() - attemptStartTime);
                        const abortMessage = err?.message || String(err || 'Run aborted');
                        const abortHttpStatus = extractHttpStatus(err);
                        const abortErrorBody = extractAttemptErrorBody(err);
                        const abortEarlierAnswer = seatCallTracker.findEarlierAnswer({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                        });
                        const abortAttemptEvent = {
                            agentRole: eventRole,
                            action: 'Seat Attempt',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Seat attempt ${attempt} aborted on ${currentTarget.provider}/${targetModel}`,
                            output: {
                                seat: seatLabel,
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                attempt,
                                outcome: 'error',
                                elapsedMs: abortDurationMs,
                                errorType: classifyAttemptErrorType(err, abortMessage, abortHttpStatus),
                                failover: isFallback,
                                httpStatus: abortHttpStatus,
                                errorMessage: redactErrorSnippet(abortMessage, 400),
                                ...(abortErrorBody ? { errorBody: abortErrorBody } : {}),
                                earlierProviderOrModelAnswered: Boolean(abortEarlierAnswer),
                                earlierProviderOrModelAnswer: abortEarlierAnswer,
                                inFlightSeatCalls: attemptInFlightSeatCalls ?? seatCallTracker.inFlightCount(),
                                inFlightProviderCalls: attemptInFlightProviderCalls ?? seatCallTracker.inFlightCount(String(currentTarget.provider)),
                                promptChars: attemptPromptChars,
                                estimatedPromptTokens: attemptEstimatedPromptTokens,
                                ...(extractAttemptTokenFields(err, attemptTokenUsage) || {})
                            },
                            durationMs: abortDurationMs
                        };
                        context.addEvent(abortAttemptEvent);
                        SwarmTracer.getInstance().logEvent(abortAttemptEvent);
                        const abortEvent = {
                            agentRole: eventRole,
                            action: 'Failed execution',
                            modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                            prompt,
                            error: abortMessage,
                            durationMs: abortDurationMs
                        };
                        context.addEvent(abortEvent);
                        SwarmTracer.getInstance().logEvent(abortEvent);
                        throwIfAborted(runSignal);
                        throw err;
                    }
                    lastError = err;
                    lastFailedProvider = currentTarget.provider;
                    lastFailedModel = currentTarget.modelName || this.modelName;
                    const errMsg = err?.message || String(err);
                    const errLower = errMsg.toLowerCase();
                    const failure = classifyCallFailure(err, {
                        provider: String(currentTarget.provider),
                        role: this.role,
                        signal: runSignal,
                        isJson: config?.responseMimeType === 'application/json'
                    });
                    const isBadOutputFailure = failure.badOutput;
                    const effectiveDisableFallback = Boolean(
                        this.disableFallback ||
                        config?.disableFallback ||
                        (config as any)?.disableFallback
                    );
                    // L44: invalidate any cached malformed manager/JSON output before retry or failover.
                    if (attemptCacheFingerprint && (err?.parseFailed || errMsg.includes('SCHEMA_VALIDATION_FAILED'))) {
                        globalPayloadCache.invalidate(attemptCacheFingerprint);
                    }
                    const attemptElapsedForLog = Math.max(0, Date.now() - attemptStartTime);
                    const attemptErrorTypeForLog = classifyAttemptErrorType(err, errMsg, failure.status);
                    const attemptTokensForLog = extractAttemptTokenFields(err, attemptTokenUsage);
                    const tokenLog = attemptTokensForLog
                        ? ` tokens=${attemptTokensForLog.promptTokens ?? '?'}/${attemptTokensForLog.completionTokens ?? '?'} completionTokens=${attemptTokensForLog.completionTokens ?? '?'} reasoningTokens=${attemptTokensForLog.reasoningTokens ?? '?'}`
                        : ' completionTokens=? reasoningTokens=?';
                    console.warn(`[${this.role}][${currentTarget.provider}] Attempt ${attempt}/${maxRetries} failed elapsedMs=${attemptElapsedForLog} errorType=${attemptErrorTypeForLog} promptChars=${attemptPromptChars} estimatedPromptTokens=${attemptEstimatedPromptTokens}${tokenLog}:`, errMsg);

                    const isMaxTokensFailure = failure.maxTokens;
                    const isReasoningExhaustedFailure = failure.reasoningExhausted;
                    const isEmptyCompletionFailure = failure.emptyCompletion;
                    const isSeatModelCapFailure = isMaxTokensFailure || isReasoningExhaustedFailure || isEmptyCompletionFailure;
                    if (isSeatModelCapFailure) {
                        const capFailureReason = isMaxTokensFailure
                            ? 'max_tokens'
                            : isReasoningExhaustedFailure
                              ? 'reasoning_exhausted'
                              : 'empty_completion';
                        const capFailureRecord = recordSeatTargetFailure(seatState, String(currentTarget.provider), targetModel);
                        if (err && typeof err === 'object') {
                            (err as any).seatTargetFailureRecorded = true;
                            (err as any).seatTargetFailureRecord = capFailureRecord;
                        }
                        parkSeatTarget(context, seatLabel, String(currentTarget.provider), targetModel, capFailureReason);
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Model Skipped for Run',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Marked ${currentTarget.provider}/${targetModel} failed for seat ${seatLabel} for the rest of this run (${capFailureReason}); moving to the next provider.`,
                            error: redactErrorSnippet(err?.rawSnippet || errMsg, 160),
                            output: {
                                seat: seatLabel,
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                reason: capFailureReason,
                                maxTokens: attemptEffectiveMaxTokens,
                                nextAction: 'next_provider'
                            },
                            durationMs: Math.max(0, Date.now() - attemptStartTime)
                        });
                    }

                    if (failure.formatRejection) {
                        const rejectedProvider = String(currentTarget.provider);
                        const rejectionSnippet = redactErrorSnippet(errMsg, 240);
                        const firstRejection = markProviderSchemaRejected(context, rejectedProvider, rejectionSnippet);
                        parkSeatTarget(context, seatLabel, rejectedProvider, targetModel, 'schema_rejected');
                        if (firstRejection) {
                            console.warn(`[SchemaRejected] seat=${seatLabel} provider=${rejectedProvider} model=${targetModel} fatal for run: ${rejectionSnippet}`);
                            context.addEvent({
                                agentRole: eventRole,
                                action: 'Schema Rejected Provider Parked',
                                modelName: `${rejectedProvider} / ${targetModel}`,
                                prompt: `Provider ${rejectedProvider} rejected the request schema; marked fatal for this run and logged once.`,
                                error: rejectionSnippet,
                                output: {
                                    seat: seatLabel,
                                    provider: rejectedProvider,
                                    model: targetModel,
                                    reason: 'schema_rejected',
                                    fatalForRun: true,
                                    attempts: pageAttemptBudget.used,
                                    limit: pageAttemptLimit,
                                    errorSnippet: rejectionSnippet
                                },
                                durationMs: Math.max(0, Date.now() - attemptStartTime)
                            });
                        }
                    }

                    const retrySeatCap = getSeatOutputCap(
                        String(currentTarget.provider),
                        targetModel,
                        this.role,
                        this.id || seatHint,
                        {
                            visibleAnswerCap: resolveVisibleAnswerCap(config as Record<string, any> | undefined),
                            thinkingLevel: resolveSeatThinkingLevel(config ?? {}, {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                seat: this.id || seatHint,
                                role: this.role
                            })
                        }
                    );
                    const retryObservedRate = getObservedThinkingTokensPerSecond(String(currentTarget.provider), targetModel);
                    const retryDeadlineAt = getSignalDeadlineAt(runSignal);
                    const remainingWindowMs = retryDeadlineAt !== undefined
                        ? Math.max(0, Math.floor(retryDeadlineAt - Date.now()))
                        : undefined;
                    const retryGateBase = {
                        finishReason: String(callMeta?.finishReason ?? err?.finishReason ?? 'stop'),
                        ...(remainingWindowMs !== undefined ? { remainingWindowMs } : {}),
                        ttftMs: Math.max(0, Math.floor(Number(callMeta?.ttftMs ?? err?.ttftMs ?? 0) || 0)),
                        neededMs: Math.ceil((retrySeatCap.thinkingTokens / Math.max(1, retryObservedRate)) * 1000),
                        answerMs: Math.ceil((retrySeatCap.answerTokens / Math.max(1, retryObservedRate)) * 1000),
                        providerRequestsPerDay: getModelCapabilities(String(currentTarget.provider), targetModel).requestsPerDay
                    };
                    const validationBase = {
                        failure,
                        attempt,
                        maxAttempts: maxRetries,
                        hasNextProvider: targetIdx < targetChain.length - 1,
                        disableFallback: effectiveDisableFallback,
                        noRetry: Boolean(config?.noRetry),
                        provider: String(currentTarget.provider),
                        ...retryGateBase
                    };
                    // Auto-correction for schema failures (retry same provider once)
                    const schemaRetryDecision = !isSeatModelCapFailure && errMsg.includes('SCHEMA_VALIDATION_FAILED')
                        ? decideCallTransition({ ...validationBase, validationRetryKind: 'schema' })
                        : null;
                    if (schemaRetryDecision?.action === 'retry') {
                        prompt = `${prompt}\n\n[SYSTEM: Your previous response failed schema validation. Please correct the following errors and output STRICT JSON only: ${errMsg}]`;
                        continue;
                    }

                    const isParseFailure = failure.parseFailure;
                    const isTruncatedJsonFailure = failure.truncatedJson;
                    // One same-provider retry when a reply stopped before the JSON closed,
                    // before failover, so a tight output cap gets a complete second reply.
                    const truncatedRetryDecision = !isSeatModelCapFailure && isTruncatedJsonFailure && !truncatedJsonRetryUsed
                        ? decideCallTransition({ ...validationBase, validationRetryKind: 'truncated_json' })
                        : null;
                    if (truncatedRetryDecision?.action === 'retry') {
                        truncatedJsonRetryUsed = true;
                        const retrySchema = typeof (config as any)?.responseJsonSchemaForProvider === 'function'
                            ? (config as any).responseJsonSchemaForProvider(String(currentTarget.provider), targetModel)
                            : config?.responseJsonSchema;
                        const targetSchemaText = JSON.stringify(retrySchema || {});
                        const hasSchemaLimits = /"max(?:Length|Items)"/.test(targetSchemaText);
                        const correctedPrompt = `${targetPrompt}\n\n[SYSTEM: Your previous reply stopped before the JSON object closed. Reply again with one complete JSON object that ends with a closing brace,${hasSchemaLimits ? ' and obey every schema maximum length and array maximum size,' : ''} so the output fits the token cap.]`;
                        prompt = correctedPrompt;
                        targetPrompt = correctedPrompt;
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Truncated JSON Retry',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Retrying once on the same provider after truncated JSON: ${redactErrorSnippet(errMsg, 160)}`,
                            output: {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                attempt,
                                reason: 'truncated_json_retry'
                            },
                            durationMs: Math.max(0, Date.now() - attemptStartTime)
                        });
                        continue;
                    }
                    if (!isSeatModelCapFailure) {
                        const failureRecord = recordSeatTargetFailure(seatState, String(currentTarget.provider), targetModel);
                        if (err && typeof err === 'object') {
                            (err as any).seatTargetFailureRecorded = true;
                            (err as any).seatTargetFailureRecord = failureRecord;
                        }
                        const parking = evaluateSeatFailureParking({
                            seatKind: classifySeatRole(this.role, this.id),
                            failure,
                            capOrTpm: failure.capOrTpm,
                            failures: failureRecord.failures,
                            maxFailures: seatState?.failureBudget.maxFailures
                        });
                        if (parking.parkNow && parking.reason) {
                            parkSeatTarget(context, seatLabel, String(currentTarget.provider), targetModel, parking.reason);
                        }
                    }
                    const httpStatus = failure.status;
                    const errorSnippet = isParseFailure
                        ? redactErrorSnippet(err?.rawSnippet || errMsg.replace(/^\[PARSE_FAILED:[^\]]+\]\s*/i, ''), 120)
                        : redactErrorSnippet(err, 160);
                    const failoverReason = typeof err?.reason === 'string' && err.reason.trim()
                        ? err.reason.trim()
                        : errorSnippet;
                    pageBudgetFailures.push(`${currentTarget.provider}/${targetModel}:${failoverReason || 'unknown'}`);
                    const authBillingNamedReason = isBadOutputFailure
                        ? null
                        : classifyAuthOrBillingFailure(err);
                    const providerFailureKind = isBadOutputFailure
                        ? null
                        : classifyProviderError(String(currentTarget.provider), errMsg);
                    const namedProviderFailureReason = authBillingNamedReason
                        || (providerFailureKind === 'daily_cap' && (httpStatus === 429 || /429|quota|daily|rpd/i.test(errMsg))
                            ? 'daily_cap_reached'
                            : (providerFailureKind === 'rate_limit' && httpStatus === 429 ? 'rate_limited' : null));
                    const isCapacityFailure = failure.capacity;
                    const isFitFailure = failure.fit;
                    if (isCapacityFailure) {
                        capacityChainActive = true;
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            status: failure.status,
                            attempt,
                            kind: 'capacity',
                            reason: errMsg
                        });
                    } else if (isBadOutputFailure || (!isFitFailure && !failure.limiterSkip)) {
                        nonCapacityFailureSeen = true;
                    }
                    const attemptDurationMs = Math.max(0, Date.now() - attemptStartTime);
                    const attemptErrorType = classifyAttemptErrorType(err, errMsg, httpStatus);
                    const attemptErrorMessage = redactErrorSnippet(errMsg, 400);
                    const attemptErrorBody = extractAttemptErrorBody(err);
                    const earlierProviderOrModelAnswer = seatCallTracker.findEarlierAnswer({
                        provider: String(currentTarget.provider),
                        model: targetModel,
                        ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                    });
                    const attemptInFlightAtFailure = attemptInFlightSeatCalls ?? seatCallTracker.inFlightCount();
                    const errorEvent = {
                        agentRole: eventRole,
                        action: `Provider Failover Triggered`,
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt,
                        error: errorSnippet,
                        durationMs: attemptDurationMs,
                        output: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: httpStatus,
                            errorSnippet,
                            reason: failoverReason,
                            ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                            durationMs: attemptDurationMs
                        },
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: httpStatus,
                            errorSnippet,
                            reason: failoverReason,
                            ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                            durationMs: attemptDurationMs
                        }
                    };
                    context.addEvent(errorEvent);
                    SwarmTracer.getInstance().logEvent(errorEvent);
                    const failedAttemptEvent = {
                        agentRole: eventRole,
                        action: 'Seat Attempt',
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt: `Seat attempt ${attempt} failed on ${currentTarget.provider}/${targetModel}`,
                        error: redactErrorSnippet(errMsg, 240),
                        output: {
                            seat: seatLabel,
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            attempt,
                            outcome: 'error',
                            elapsedMs: attemptDurationMs,
                            errorType: attemptErrorType,
                            failover: isFallback,
                            reason: failoverReason,
                            httpStatus,
                            errorMessage: attemptErrorMessage,
                            ...(attemptErrorBody ? { errorBody: attemptErrorBody } : {}),
                            earlierProviderOrModelAnswered: Boolean(earlierProviderOrModelAnswer),
                            earlierProviderOrModelAnswer,
                            inFlightSeatCalls: attemptInFlightAtFailure,
                            inFlightProviderCalls: attemptInFlightProviderCalls ?? seatCallTracker.inFlightCount(String(currentTarget.provider)),
                            promptChars: attemptPromptChars,
                            estimatedPromptTokens: attemptEstimatedPromptTokens,
                            ...(extractAttemptTokenFields(err, attemptTokenUsage) || {})
                        },
                        durationMs: attemptDurationMs
                    };
                    if (!err?.adapterTimeoutReported) {
                        context.addEvent(failedAttemptEvent);
                        SwarmTracer.getInstance().logEvent(failedAttemptEvent);
                    }

                    if (failure.fit) {
                        lastFailedProvider = String(currentTarget.provider);
                        lastFailedModel = targetModel;
                        lastError = err instanceof Error ? err : new Error(errMsg);
                        if (capacityChainActive) {
                            recordProviderFailure({
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                status: failure.status,
                                attempt,
                                kind: 'unfit',
                                reason: errMsg
                            });
                        }
                        break;
                    }
                    const isLimiterSkip = failure.limiterSkip;
                    const isRateLimit429 = failure.rateLimit429;
                    const isTransientRateLimitOrSkip = isCapacityFailure || isRateLimit429 || isLimiterSkip;
                    const isTimeout = failure.timeout;
                    // Timeouts never open a 10-minute model cooldown. Retry/failover handles them;
                    // cooldowns stay scoped to rate-limit/overload/billing failures.
                    if (isTimeout) {
                        console.warn(`[${this.role}][${currentTarget.provider}] ${targetModel} timed out after ${attemptDurationMs}ms; failing over without model cooldown (errorType=timeout promptChars=${attemptPromptChars} estimatedPromptTokens=${attemptEstimatedPromptTokens})`);
                    }

                    if (failure.billingOrAuth && !(currentTarget.provider === 'gemini' && /free_tier/i.test(errMsg) && /\blimit\s*:\s*0\b/i.test(errMsg))) {
                        globalProviderLimiter.recordFailure(
                            String(currentTarget.provider),
                            targetModel,
                            errMsg,
                            true
                        );
                    }

                    const findUsableLaterFallback = (predicate: (cand: ProviderCredential) => boolean): number => {
                        const next = findNextSeatTarget({
                            chain: targetChain,
                            startIndex: targetIdx + 1,
                            scope: context,
                            seat: seatLabel,
                            modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName),
                            predicate: (cand) => predicate(cand)
                        });
                        return next ? next.index : -1;
                    };

                    const isGeminiTimeout = currentTarget.provider === 'gemini' && isTimeout;
                    const hasNonGeminiFallbackLater = isGeminiTimeout && findUsableLaterFallback((cand) => cand.provider !== 'gemini') >= 0;
                    const isProjectWideGeminiFailure =
                        !isBadOutputFailure && currentTarget.provider === 'gemini' && isGeminiProjectWideFailure(err);
                    if (isProjectWideGeminiFailure && httpStatus !== 401 && httpStatus !== 402 && httpStatus !== 403) {
                        // Auth/billing already set a run-scoped cooldown via recordFailure; never add a timed retry path.
                        globalProviderLimiter.openProviderCooldown(
                            'gemini',
                            MODEL_COOLDOWN_MS,
                            `gemini_project_wide_error (${httpStatus ?? 'unknown'}): ${errorSnippet}`
                        );
                    }

                    const hasNextProvider = targetIdx < targetChain.length - 1;
                    const transition = decideCallTransition({
                        failure,
                        attempt,
                        maxAttempts: maxRetries,
                        hasNextProvider,
                        backupReady: hasNextProvider,
                        disableFallback: effectiveDisableFallback,
                        transientRateLimitOrSkip: isTransientRateLimitOrSkip,
                        noRetry: Boolean(config?.noRetry),
                        provider: String(currentTarget.provider),
                        hasNonGeminiFallback: hasNonGeminiFallbackLater,
                        projectWideGeminiFailure: isProjectWideGeminiFailure
                    });
                    if (transition.action === 'stop') {
                        if (effectiveDisableFallback && !isTransientRateLimitOrSkip) {
                            targetIdx = targetChain.length;
                        }
                        break;
                    }
                    // Transport failures never retry on the same target; the adapter executor owns
                    // transport retries, so Agent only advances to the next provider here.
                    if (transition.action === 'failover') {
                        const skipGeminiSiblings = transition.skipGeminiSiblings;
                        const selection = selectSeatFailoverTarget({
                            chain: targetChain,
                            currentIndex: targetIdx,
                            provider: String(currentTarget.provider),
                            failure,
                            hasNonSiblingFallback: hasNonGeminiFallbackLater,
                            projectWideSiblingFailure: isProjectWideGeminiFailure,
                            scope: context,
                            seat: seatLabel,
                            modelResolver: (cand) => resolveTargetModelName(cand, String(this.provider), this.modelName),
                            isUsable: (cand, j) => {
                                const candHasFastBackup = hasHealthyFastAlternative(
                                    targetChain,
                                    j,
                                    String(this.provider),
                                    this.modelName,
                                    targetPrompt,
                                    targetSystemInstruction,
                                    config?.groqMode,
                                    isCriticRole,
                                    this.id || this.role,
                                    context,
                                    seatLabel
                                );
                                const candMaxWait = candHasFastBackup
                                    ? Math.min(baseMaxBudgetWait, FAILOVER_MAX_TPM_WAIT_MS)
                                    : baseMaxBudgetWait;
                                return checkTargetLimits(cand, this.modelName, targetPrompt, targetSystemInstruction, candMaxWait, config?.groqMode, String(this.provider), isCriticRole, this.id || this.role).ok;
                            }
                        });
                        const realFallback = selection.target || undefined;
                        if (realFallback) {
                            const fallbackModel = resolveTargetModelName(realFallback, String(this.provider), this.modelName);
                            recordRunDebugFailover(
                                (context as any)?.id,
                                this.role,
                                String(realFallback.provider),
                                seatBudget(String(realFallback.provider)).maxPromptChars
                            );
                            context.addEvent({
                                agentRole: eventRole,
                                action: 'Provider Failover Triggered',
                                modelName: `${currentTarget.provider} -> ${realFallback.provider}`,
                                prompt: `Cascading to backup provider due to error: ${errorSnippet}`,
                                durationMs: attemptDurationMs,
                                output: {
                                    fromProvider: String(currentTarget.provider),
                                    fromModel: targetModel,
                                    toProvider: String(realFallback.provider),
                                    toModel: fallbackModel,
                                    failedProvider: currentTarget.provider,
                                    failedModel: targetModel,
                                    fallbackProvider: realFallback.provider,
                                    fallbackModel,
                                    status: httpStatus,
                                    errorSnippet,
                                    reason: failoverReason,
                                    ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                                    durationMs: attemptDurationMs
                                },
                                failover: {
                                    fromProvider: String(currentTarget.provider),
                                    fromModel: targetModel,
                                    toProvider: String(realFallback.provider),
                                    toModel: fallbackModel,
                                    status: httpStatus,
                                    errorSnippet,
                                    reason: failoverReason,
                                    ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                                    durationMs: attemptDurationMs
                                }
                            });
                            // S3.1: Jump directly to the chosen non-Gemini fallback in 1 hop
                            if (skipGeminiSiblings) {
                                targetIdx = selection.nextIndex;
                            }
                        } else if (skipGeminiSiblings) {
                            // No non-Gemini fallback available; skip remaining Gemini siblings so loop exits cleanly
                            targetIdx = selection.nextIndex;
                        }
                        break; // Exit attempt loop to advance to the next provider target
                    }
                    break;
                }
            }
        }

        const durationMs = Date.now() - startTime;
        const allProvidersExhausted =
            capacityFailures.length > 0 &&
            capacityFailures.some((failure) => failure.kind === 'capacity') &&
            !nonCapacityFailureSeen;
        if (allProvidersExhausted) {
            const reasonSummary = capacityFailures
                .map((failure) => `${failure.provider}/${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} ${failure.kind}: ${failure.reason}`)
                .join(' | ');
            const exhaustedMessage = `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: seat=${seatLabel} every provider failed or was unavailable: ${reasonSummary}`;
            const exhaustedError = lastError && typeof lastError === 'object' ? lastError : new Error(exhaustedMessage);
            exhaustedError.outcome = ALL_PROVIDERS_EXHAUSTED_OUTCOME;
            exhaustedError.providerFailures = capacityFailures;
            exhaustedError.message = exhaustedMessage;
            lastError = exhaustedError;
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${lastFailedProvider} / ${lastFailedModel}`,
                prompt: exhaustedMessage,
                output: {
                    outcome: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
                    seat: seatLabel,
                    providerFailures: capacityFailures,
                    lastFailedProvider,
                    lastFailedModel
                },
                durationMs
            });
            console.warn(`[ProviderCapacity] seat=${seatLabel} provider=chain model=multiple status=${capacityFailures.find((f) => f.kind === 'capacity')?.status ?? 'none'} attempt=${capacityFailures[0]?.attempt ?? 1} outcome=${ALL_PROVIDERS_EXHAUSTED_OUTCOME} answeredBy=none reasons=${JSON.stringify(reasonSummary)}`);
        }
        const removedProviders = Array.from(removedProvidersSeen);
        if (removedProviders.length > 0) {
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${lastFailedProvider} / ${lastFailedModel}`,
                prompt: 'Provider chain exhausted with no remaining provider target.',
                output: {
                    outcome: NO_REMAINING_PROVIDER_OUTCOME,
                    removedProviders,
                    remainingProviders: 0,
                    lastFailedProvider,
                    lastFailedModel
                },
                durationMs
            });
        }
        const errorEvent = {
            agentRole: eventRole,
            action: 'Failed execution',
            modelName: `${lastFailedProvider} / ${lastFailedModel}`,
            prompt,
            error: lastError?.stack || lastError?.message || String(lastError),
            ...(removedProviders.length > 0 ? { output: { outcome: NO_REMAINING_PROVIDER_OUTCOME, removedProviders } } : {}),
            durationMs
        };
        context.addEvent(errorEvent);
        SwarmTracer.getInstance().logEvent(errorEvent);

        if (lastError && typeof lastError === 'object' && removedProviders.length > 0) {
            (lastError as any).outcome = (lastError as any).outcome || NO_REMAINING_PROVIDER_OUTCOME;
            if (!/no_remaining_provider/.test(String((lastError as any).message || ''))) {
                (lastError as any).message = `${(lastError as any).message || 'provider chain exhausted'} [${NO_REMAINING_PROVIDER_OUTCOME}]`;
            }
        }

        if (pageAttemptBudget.used >= pageAttemptLimit) {
            const budgetReason = reportPageBudgetExhausted();
            if (lastError && typeof lastError === 'object') {
                (lastError as any).seatPageAttemptBudgetExhausted = true;
                (lastError as any).seatPageAttemptLimit = pageAttemptLimit;
                (lastError as any).giveUpReason = budgetReason;
                const existingMessage = String((lastError as any).message || '');
                if (!existingMessage.includes('seat_page_attempt_budget_exhausted')) {
                    (lastError as any).message = `${existingMessage} [${budgetReason}]`;
                }
            } else {
                lastError = new Error(budgetReason);
            }
        }
        if (lastError && typeof lastError === 'object') {
            (lastError as any).pageAttemptsUsed = pageAttemptBudget.used;
            (lastError as any).seatPageAttemptLimit = pageAttemptLimit;
        }

        if (activeAnalystTargets) activeAnalystTargets.delete(selfSeatKey);
        throw lastError || new Error(`${NO_REMAINING_PROVIDER_OUTCOME}: provider chain exhausted`);
    }
}
