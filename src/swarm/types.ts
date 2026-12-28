import type { GoogleGenAI } from '@google/genai';
import { z } from "zod";
import type { GameBlackboard } from './morning/gameBlackboard.ts';

export const KNOWN_PROVIDERS = ['gemini', 'groq', 'openrouter', 'github', 'cohere', 'cloudflare', 'nvidia', 'simulated'] as const;

export type Provider = typeof KNOWN_PROVIDERS[number] | string;

export interface AgentConfig {
    id?: string;
    role: string;
    provider: string;
    model: string;
    apiKey?: string;
    maxTokens?: number;
    thinkingLevel?: string;
    thinking_level?: string;
    thinkingConfig?: Record<string, any>;
    reasoning_effort?: string;
    reasoningEffort?: string;
    reasoning?: Record<string, any>;
}

export interface SwarmExperimentSettings {
    experimentId?: string;
    experimentManager?: any;
    disableABTesting?: boolean;
    routingKey?: string;
    autoRecordMetrics?: boolean;
}

export interface SwarmCompressionSettings {
    enabled?: boolean;
    targetReductionRatio?: number;
    similarityThreshold?: number;
    maxTokens?: number;
    preserveAnomalies?: boolean;
    stripBoilerplate?: boolean;
}

export interface SwarmSchedulingSettings {
    enabled?: boolean;
    strategy?: 'priority' | 'shortest-job-first' | 'least-loaded' | 'fair-share' | 'work-stealing';
    maxConcurrency?: number;
    enableRateLimiting?: boolean;
    agingThresholdMs?: number;
    rateLimits?: Record<string, { maxRpm?: number; maxTpm?: number }>;
}

export interface SwarmHierarchySettings {
    enabled?: boolean;
    autoDiscoverTree?: boolean;
    delegationEnabled?: boolean;
    escalationEnabled?: boolean;
}

export interface SwarmTieredCacheSettings {
    enabled?: boolean;
    l1MaxEntries?: number;
    l2MaxEntries?: number;
    l2SimilarityThreshold?: number;
    l3MaxEntries?: number;
    quantizationMode?: 'sq8' | 'binary';
    enableStateSnapshots?: boolean;
}

export interface SwarmEngineSettings {
    geminiApiKey?: string;
    openRouterApiKey?: string;
    groqApiKey?: string;
    cohereApiKey?: string;
    cloudflareApiToken?: string;
    cloudflareAccountId?: string;
    nvidiaApiKey?: string;
    githubToken?: string;
    disableFallback?: boolean;
    forceFullSwarm?: boolean;
    disableFastPath?: boolean;
    speculativeParallel?: boolean;
    maxSpeculativeConcurrency?: number;
    /** Minimum ready tasks before speculative fan-out uses the batch lane. */
    speculativeBatchThreshold?: number;
    conflictResolutionStrategy?: 'confidence_weighted' | 'conservative_pessimistic' | 'majority_consensus' | 'deduplicate_union';
    critic?: AgentConfig;
    agents?: AgentConfig[];
    experimentSettings?: SwarmExperimentSettings;
    compressionSettings?: SwarmCompressionSettings;
    schedulingSettings?: SwarmSchedulingSettings;
    hierarchySettings?: SwarmHierarchySettings;
    tieredCacheSettings?: SwarmTieredCacheSettings;
    profilingSettings?: SwarmProfilingSettings;
    feedbackSettings?: SwarmFeedbackSettings;
    coordinationSettings?: SwarmCoordinationSettings;
    optimizationSettings?: SwarmOptimizationSettings;
    /** R2: opt-in scorecard + blackboard flow (chat only; morning_judge runs ignore it). */
    scorecardMode?: boolean;
    /** AG7: per-game morning working memory (present only when MORNING_GAME_BLACKBOARD is on and within pilot cap). */
    morningGameBlackboard?: GameBlackboard;
    /** R2-S1: analyst max output tokens in scorecard mode (default 800; reasoning models count thinking toward it). Per-request override. */
    scorecardAnalystMaxTokens?: number;
    /** Maximum chunks processed concurrently in a hierarchical wave (default 4). */
    waveBatchSize?: number;
    [key: string]: any;
}

export interface SwarmOptimizationSettings {
    enabled?: boolean;
    compressionTargetReductionRatio?: number;
    workerPoolConcurrency?: number;
    enableEarlyExit?: boolean;
    confidenceThreshold?: number;
    marginThreshold?: number;
    enableSubComputationCache?: boolean;
    enablePreFiltering?: boolean;
    emitEarlyPartialResults?: boolean;
    enablePreAggregationSketch?: boolean;
    enableProviderSharding?: boolean;
    enableMathGrounding?: boolean;
}

export interface SwarmCoordinationSettings {
    enabled?: boolean;
    adaptiveLearningRates?: boolean;
    hierarchicalDecomposition?: boolean;
    hypothesisValidation?: boolean;
    rewardShaping?: boolean;
    channelCapacity?: number;
    initialLearningRate?: number;
}

export interface SwarmFeedbackSettings {
    enabled?: boolean;
    autoTune?: boolean;
    detectDrift?: boolean;
    validateData?: boolean;
    rewardWeights?: {
        quality?: number;
        accuracy?: number;
        latency?: number;
        cost?: number;
        tokenSavings?: number;
    };
    initialParameters?: Record<string, any>;
}

export interface SwarmProfilingSettings {
    enabled?: boolean;
    sampleSubsystems?: boolean;
    detectAnomalies?: boolean;
    recordTrace?: boolean;
}


export interface ProviderCredential {
    provider: Provider;
    apiKey: string;
    modelName?: string;
    aiClient?: GoogleGenAI;
}

export type NativeToolChoice = 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };

export interface NativeToolDefinition {
    type: 'function';
    function: {
        name: string;
        description?: string;
        parameters: Record<string, any>;
        strict?: boolean;
    };
}

export interface SwarmEvent {
    id: string;
    timestamp: string;
    agentRole: string;
    action: string;
    modelName: string;
    prompt: string;
    tool?: string;
    output?: any;
    error?: string;
    durationMs?: number;
    failover?: {
        fromProvider: string;
        fromModel?: string;
        toProvider?: string;
        toModel?: string;
        status?: number | null;
        errorSnippet?: string;
        reason: string;
        durationMs?: number;
    };
}

export interface ProviderRequestCapture {
    source?: 'agent' | 'provider';
    provider: string;
    model: string;
    maxTokens?: number;
    systemPrompt?: string;
    userPrompt?: string;
    responseFormat?: unknown;
    responseJsonSchema?: Record<string, any>;
    body?: Record<string, any>;
}

export interface EarlierSeatAnswer {
    provider: string;
    model: string;
    elapsedMs: number;
    gameId?: string;
    /** Truncated text of the earlier answer from this provider/model. */
    answerSnippet?: string;
}

export interface SeatCallTracker {
    beginSeatCall(info: { seat: string; provider: string; model: string }): number;
    endSeatCall(ticket: number): void;
    inFlightCount(provider?: string): number;
    recordAnswer(info: { provider: string; model: string; elapsedMs: number; gameId?: string; answerSnippet?: string }): void;
    findEarlierAnswer(info: { provider: string; model: string; excludeGameId?: string }): EarlierSeatAnswer | null;
}

export interface AdapterTimeoutAttemptDiagnostic {
    provider: string;
    model: string;
    elapsedMs: number;
    errorType: 'timeout';
    httpStatus: number | null;
    errorMessage?: string;
    errorBody?: string;
    /** Character count of system instruction + user prompt sent for this attempt. */
    promptChars?: number;
    /** Prompt token estimate for this attempt, used when the timed-out call returns no usage. */
    estimatedPromptTokens?: number;
    promptTokens?: number;
    completionTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
}

export interface AgentRunConfig {
    responseMimeType?: string;
    temperature?: number;
    maxTokens?: number;
    reasoning?: {
        enabled?: boolean;
        effort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
        exclude?: boolean;
    };
    timeoutMs?: number;
    /** Page-aware seat call timeout budget from the capability profile (authoritative over flat role/provider caps). */
    seatTimeoutBudgetMs?: number;
    /** Seat name passed by the seat loop so a fallback target can apply seat-specific deadlines. */
    seatName?: string;
    /** Per-provider request timeouts from the seat loop, keyed by lowercase provider name. */
    seatTargetTimeoutsMs?: Record<string, number>;
    /** Stops this seat's provider call when the run is aborted. */
    signal?: AbortSignal;
    /** Run-scoped seat call tracker shared across games for timeout diagnostics. */
    seatCallTracker?: SeatCallTracker;
    /** Current game id used to distinguish earlier answers from another game. */
    attemptGameId?: string;
    fallbackProviders?: ProviderCredential[];
    zodSchema?: any;
    /** L85: optional JSON schema for providers that enforce structured output (Cohere response_format.json_schema). */
    responseJsonSchema?: Record<string, any>;
    /** Optional provider-aware response schema builder applied to every target on failover. */
    responseJsonSchemaForProvider?: (provider: string, model: string) => Record<string, any> | undefined;
    /** Send responseJsonSchema as a strict response_format.json_schema on OpenAI-compatible providers. */
    strictJsonSchema?: boolean;
    /** Optional observer for the exact request sent to a provider (Agent-level and provider body captures). */
    onProviderRequest?: (capture: ProviderRequestCapture) => void;
    /** Optional OpenAI-compatible function calling schema for providers that support native tools. */
    tools?: NativeToolDefinition[];
    /** Optional tool choice override. Defaults to 'auto' when tools are provided. */
    toolChoice?: NativeToolChoice;
    /** Optional seat/role override for diagnostic event logging (e.g. 'verifier'). */
    agentRoleOverride?: string;
    [key: string]: any;
}

export interface ProviderCallOptions {
    modelName: string;
    prompt: string;
    systemInstruction?: string;
    apiKey: string;
    aiClient?: GoogleGenAI;
    config?: AgentRunConfig;
    timeoutMs?: number;
    role?: string;
    agentId?: string;
    /** Run id attached for budget/retry diagnostics. */
    runId?: string;
    signal?: AbortSignal;
    onHeaders?: (headers: any) => void;
    onRequest?: (capture: ProviderRequestCapture) => void;
    /** Reports provider-returned token usage for this single call, when available. */
    onTokenUsage?: (usage: { promptTokens: number; completionTokens: number; reasoningTokens?: number; totalTokens: number }) => void;
    /** Reports one timed-out provider attempt at the adapter boundary, including internal retries. */
    onTimeoutAttempt?: (attempt: AdapterTimeoutAttemptDiagnostic) => void;
    /** True when the seat chain has another target after this one. */
    hasFallbackTarget?: boolean;
    /** Reports response-shape metadata used by the Stage B retry gate. */
    onCallMeta?: (meta: ProviderCallMeta) => void;
}

export interface ProviderCallMeta {
    finishReason?: string;
    ttftMs?: number;
    firstVisibleMs?: number;
    visibleTokens?: number;
    thinkingTokens?: number;
    completionTokens?: number;
    stopTrigger?: string;
    elapsedMs?: number;
}

export interface ProviderBillingPreflightResult {
    ok: boolean;
    status: number | null;
    message?: string;
}

export interface ProviderAdapter {
    readonly providerName: string;
    call(options: ProviderCallOptions): Promise<string>;
    /** Small real call that proves the provider account accepts billable API requests (HTTP 200). */
    preflightBilling?(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult>;
}

export interface VerificationResult {
    pass: boolean;
    feedback?: string;
    parseFailed?: boolean;
}

/**
 * R2-S1: compact analyst scorecard (scorecardMode only, about 150 tokens).
 * Rows are the short ids (R1..Rn) of the caller's pipe tables in `data`.
 */
import { SCORECARD_ROW_ID } from './contract/wireContract.ts';
export { SCORECARD_ROW_ID };
export const ScorecardRowIdSchema = z.string().regex(SCORECARD_ROW_ID, 'row must be a table row id like R12');
export const AnalystScorecardSchema = z.object({
    seat: z.string().min(1),
    picks: z.array(z.object({
        row: ScorecardRowIdSchema,
        note: z.string().max(60).optional(),
        win_probability: z.number().min(0).max(1).optional()
    })).max(8),
    parlay: z.object({
        rows: z.array(ScorecardRowIdSchema),
        targetFit: z.enum(['in', 'near', 'none'])
    }).optional(),
    edge: z.number().finite(),
    key_risk: z.string().max(120),
    confidence: z.number().min(0).max(1),
    win_probability: z.number().min(0).max(1).optional(),
    status: z.enum(['ok', 'no_play'])
});
export type AnalystScorecard = z.infer<typeof AnalystScorecardSchema>;

/** R2-S4: the critic's scorecard = an analyst scorecard plus a key_risk per cited row. */
export const CriticScorecardSchema = AnalystScorecardSchema.extend({
    row_risks: z.array(z.object({
        row: ScorecardRowIdSchema,
        key_risk: z.string().max(120)
    })).max(30)
});
export type CriticScorecard = z.infer<typeof CriticScorecardSchema>;

/** JUDGMENT_SCHEMA_V2: scorecards carry no LLM edge (edge is code-derived: game_judgments ev_*). */
export const AnalystScorecardSchemaV2 = AnalystScorecardSchema.omit({ edge: true });
export const CriticScorecardSchemaV2 = CriticScorecardSchema.omit({ edge: true });

export interface LearnedMemoryEvent {
    appId: string;
    content: string;
    id?: string;
    metadata: {
        domain?: string;
        agentRole?: string;
        qualityRating?: number;
        verified?: boolean;
        feedback?: string;
        task?: string;
        fastPath?: boolean;
        [key: string]: any;
    };
}

/**
 * Maps raw backend/network errors to clean actionable user-facing messages,
 * stripping stack-traces and internal server paths.
 */
export function formatActionableError(rawError: unknown): string {
    if (!rawError) return 'An unexpected error occurred during execution.';
    const errStr = typeof rawError === 'string' ? rawError : (rawError as any).message || String(rawError);

    if (
        /invalid[_\s]api[_\s]key|api[_\s]key[_\s]not[_\s]configured/i.test(errStr) ||
        (/\b(?:401|unauthorized)\b/i.test(errStr) && /\b(?:api[_\s]?key|invalid[_\s]?key|provider)\b/i.test(errStr))
    ) {
        return 'API key invalid — check Settings → API keys';
    }
    if (/\b429\b|rate[_\s]limit|quota[_\s]exceeded|too[_\s]many[_\s]requests/i.test(errStr)) {
        return 'Quota exhausted — cooling down, try again shortly';
    }
    if (/\b5\d{2}\b|internal[_\s]server[_\s]error|bad[_\s]gateway|service[_\s]unavailable/i.test(errStr)) {
        return 'Provider error — failover engaged';
    }

    const lines = errStr.split('\n');
    const cleaned = lines
        .filter((l: string) => !/^\s*at\s+/i.test(l))
        .join('\n')
        .replace(/\/app\/[^\s:]+/g, '')
        .trim();

    return cleaned || 'An unexpected error occurred during execution.';
}

