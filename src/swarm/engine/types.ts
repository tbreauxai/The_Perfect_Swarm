import { GoogleGenAI } from "@google/genai";
import { SwarmContext } from "../context.ts";
import { MemoryCortex } from "../memory.ts";
import type { SwarmEvent, LearnedMemoryEvent, SwarmEngineSettings } from "../types.ts";
import type { TaskComplexity } from "../router.ts";
import type { UnifiedSwarmBaselineReport, SwarmBaselineReport } from "../profiler.ts";
import type { TunableParameters, DriftAlert, RewardSignal } from "../feedback.ts";
import type { ExperimentDecision } from "../experiment.ts";
import type { TieredCacheMetrics } from "../tieredCache.ts";
import type { ClusterDigest } from "../communication.ts";
import type { TaskDecompositionPlan } from "../coordination.ts";
import type { SwarmTool, ToolRegistry } from "../tools/index.ts";
import type { AnalystConsensusDigest } from "./consensusPipeline.ts";
import type { Blackboard } from "./blackboard.ts";
import type { RetrievalContextEnvelope, SnapshotRef, TrustedRetrievalScope } from "./historyScope.ts";
import type { SeedManifest, SeedManifestPricing, SeedManifestFlags } from "../server/slimPayload.ts";
import type { GameContextStoreReadResult } from "../morning/gameContext.ts";
import type { CompactRunDiagnostics, ModelSubstitutionDiagnostic, SeatFallbackSummary, SeatModelDiagnostic } from "./runDiagnostics.ts";
import type { CallerScorecardPayload } from "./callerScorecards.ts";
import type { RunMemoryBudget } from "./memoryGrounding.ts";
import type { GameEvidencePlan } from "./evidencePlanner.ts";
import type { ProviderLimiterReport } from "../providers/limiter.ts";
export type { RetrievalContextEnvelope, SnapshotRef, TrustedRetrievalScope };
export interface SwarmStagePayload {
    stage: 'routing' | 'cluster_aggregation' | 'partial_prediction' | 'manager_synthesis' | 'critic_verification' | 'completed' | 'scorecard' | 'critic_scorecard' | 'wave_progress' | 'hop1_plan' | 'hop1_exec' | 'curated_dossier' | 'analyst_start';
    task?: string;
    digests?: Record<string, ClusterDigest>;
    partialPrediction?: any;
    metrics?: any;
    [key: string]: any;
}

export interface SwarmWorkflowParams {
    task: string;
    userPrompt?: string;
    userQuestion?: string;
    data?: string;
    originApp?: string;
    callerAppId?: string;
    domain?: string;
    settings?: SwarmEngineSettings;
    /** Server-only app profile. Never comes from a request body. */
    profile?: import('../appProfiles.ts').AppProfile;
    defaultAi?: GoogleGenAI;
    enableDeepAnalysis?: boolean;
    forceFullSwarm?: boolean;
    /**
     * Skip all caches (payload, semantic, tiered) and force a fresh LLM run.
     * Useful for debugging and for verifying behavior after config changes.
     */
    bypassCache?: boolean;
    disableMemoryRetrieval?: boolean;
    /** Server-only: evaluated MORNING_MEMORY_RETRIEVAL flag for a morning slate run. Never comes from a request body. */
    morningMemoryRetrieval?: boolean;
    eventIds?: string[];
    entityIds?: string[];
    retrievalContext?: RetrievalContextEnvelope;
    snapshotRefs?: SnapshotRef[];
    retrievalScope?: TrustedRetrievalScope;
    preloadedGameContext?: GameContextStoreReadResult;
    /** AFTERNOON_SEAT_SCOPE: analysts get the full board; critic sees only proposed legs; manager gets proposals, risks, scope and constraints. */
    afternoonSeatScope?: boolean;
    /** AFTERNOON_CRITIC_LEG_SCOPE: critic gets only the proposed legs; manager keeps the full board plus the critic's risks. */
    afternoonCriticLegScope?: boolean;
    /** AFTERNOON_MORNING_BASE: live board text kept only for the post-synthesis price re-check. */
    afternoonLiveBoardData?: string;
    /** AFTERNOON_MORNING_BASE: compact morning-record prompt replaces the full context feed. */
    afternoonMorningBase?: {
        promptCharsBefore: number;
        promptCharsAfter: number;
        slateGames?: number;
        gamesIncluded: number;
        movedGames: string[];
    };
    date?: string;
    sport?: string;
    speculativeParallel?: boolean;
    maxSpeculativeConcurrency?: number;
    complexityOverride?: TaskComplexity;
    /** R2: opt-in scorecard + blackboard flow (same as settings.scorecardMode). Ignored for morning_judge runs. */
    scorecardMode?: boolean;
    onEvent?: (event: SwarmEvent) => void;
    onMemoryLearned?: (event: LearnedMemoryEvent) => void;
    onStage?: (stagePayload: SwarmStagePayload) => void;
    onPartialResult?: (partialResult: any) => void;
    context?: SwarmContext;
    /** Client disconnect or deadline; stops provider calls. */
    signal?: AbortSignal;
    cortex?: MemoryCortex;
    memoryCortex?: MemoryCortex;
    /** S3d: optional shared run budget (inspection/tests). Fresh default is created per run. */
    runMemoryBudget?: RunMemoryBudget;
    tools?: SwarmTool[] | ToolRegistry;
    seedManifest?: SeedManifest;
    candidateId?: string;
    marketType?: string;
    pricing?: SeedManifestPricing;
    flags?: SeedManifestFlags;
    curatedDossier?: any;
    hop1Plan?: any;
    triageMode?: 'two-hop' | 'legacy';
    domains?: string[];
    allowParlay?: boolean;
    /** Wave 4: the SGP caller permits same-game legs. */
    allowSameGame?: boolean;
    /** Wave 4: events whose legs the SGP pairing needs. */
    sgpEventIds?: string[];
    callerScorecards?: CallerScorecardPayload;
    /** AG10: morning passes its deterministic per-game checklist; regular runs compute it in the engine. */
    evidencePlan?: GameEvidencePlan;
}

export interface SwarmWorkflowResult {
    workflowId?: string;
    /** 'partial' ONLY when the final answer did not come from the manager; absent on legacy paths = 'complete'. */
    status?: 'complete' | 'partial';
    partial?: boolean;
    /** Seat ids that failed with no backup left (a seat that recovered via a fallback is not listed). */
    degraded?: string[];
    /** List of tool names executed during Hop 1 triage or workflow */
    tools_called?: string[];
    /** AFTERNOON_MORNING_BASE: prompt-size + per-seat drill-down metrics for this run. */
    afternoon_base_metrics?: Record<string, any>;
    events: SwarmEvent[];
    finalAnalysis: any;
    metrics?: SwarmBaselineReport;
    experiment?: {
        experimentId: string;
        variantId: string;
        variantName?: string;
        decision?: ExperimentDecision;
    };
    compression?: {
        originalTokens: number;
        compressedTokens: number;
        tokensSaved: number;
        reductionRatio: number;
        deduplicatedSegmentsCount: number;
    };
    scheduling?: {
        totalTasks: number;
        successfulTasks: number;
        failedTasks: number;
        totalQueueWaitMs: number;
        averageQueueWaitMs: number;
        totalExecutionMs: number;
        totalBackpressureDelayMs: number;
        stolenTaskCount: number;
    };
    hierarchy?: {
        treeDepth: number;
        totalNodes: number;
        tierCounts: Record<number, number>;
        delegatedTasksCount: number;
        escalatedTasksCount: number;
    };
    tieredCache?: {
        hit: boolean;
        tier?: 'L1' | 'L2' | 'L3';
        similarity?: number;
        latencyMs: number;
        snapshotId?: string;
        metrics: TieredCacheMetrics;
    };
    unifiedBaselines?: UnifiedSwarmBaselineReport;
    feedback?: SwarmFeedbackReport;
    coordination?: {
        knowledgeGraphVersion: number;
        totalNodes: number;
        totalEdges: number;
        hypothesesCount: number;
        validatedHypothesesCount: number;
        taskDecomposition?: TaskDecompositionPlan;
        agentLearningRates: Record<string, number>;
        shapedReward?: {
            shapedReward: number;
            components: {
                extrinsic: number;
                noveltyBonus: number;
                redundancyPenalty: number;
            };
        };
    };
    optimization?: {
        earlyExit: boolean;
        tier: 'tier1_approx' | 'tier2_refined';
        latencySavedMs: number;
        partialResultEmitted: boolean;
        subcomputationsCached?: number;
        tokenWeightRatio?: number;
        tokensSaved?: number;
    };
    consensus?: AnalystConsensusDigest;
    /** R2-S3: present only in scorecardMode: { brief, scorecards, degraded, citedRows, critic? }. */
    blackboard?: Blackboard;
    hop1Plan?: any;
    curatedDossier?: any;
    /** AG10: deterministic per-game evidence checklist (present only when GAME_EVIDENCE_PLAN is on). */
    evidencePlan?: GameEvidencePlan;
    evidencePlans?: GameEvidencePlan[];
    /** S4: inline seat timings + full failover diagnostics (entries are never dropped) */
    diagnostics?: CompactRunDiagnostics;
    /** Top-level actual seat provider/model with substitution and timeout counts. */
    seat_models?: Record<string, SeatModelDiagnostic>;
    /** Top-level model substitutions and timeouts in execution order. */
    model_substitutions?: ModelSubstitutionDiagnostic[];
    /** Per-seat attempt and fallback counts with reasons for this run. */
    fallback_summary?: Record<string, SeatFallbackSummary>;
    /** Per-run timeout summary line naming slow providers/models and waited ms. */
    timeout_summary?: string;
    /** Per-provider call counts, cap hits, cooldowns and named route status. */
    providerReport?: ProviderLimiterReport;
}

export interface SwarmFeedbackReport {
    reward: RewardSignal;
    tunedParameters: TunableParameters;
    driftAlerts: DriftAlert[];
    outcomeId: string;
    policyUpdated: boolean;
}

/**
 * Process-level singleton registry for in-memory cortex instances per appId.
 * Preserves continuous vector learning across sequential workflow runs in the same runtime.
 */
