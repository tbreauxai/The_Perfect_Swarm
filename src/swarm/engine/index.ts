import { sanitizeApiKey, validateProviderKey, resolveProvider, type ProviderResolution } from "./utils.ts";
import { throwIfAborted } from "../utils/abort.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";
export { sanitizeApiKey, validateProviderKey, resolveProvider, type ProviderResolution };
import { ANALYST_SYSTEM_INSTRUCTION, MANAGER_SYSTEM_INSTRUCTION } from "./constants.ts";
export { ANALYST_SYSTEM_INSTRUCTION, MANAGER_SYSTEM_INSTRUCTION };
import { defaultCortexRegistry, getOrCreateDefaultCortex } from "./cortex.ts";
export { defaultCortexRegistry, getOrCreateDefaultCortex };
import type { SwarmStagePayload, SwarmWorkflowParams, SwarmWorkflowResult, SwarmFeedbackReport } from "./types.ts";
export type { SwarmStagePayload, SwarmWorkflowParams, SwarmWorkflowResult, SwarmFeedbackReport };
import { SwarmEngine } from "./SwarmEngine.ts";
export { SwarmEngine };
export * from "./toolExecutionHelper.ts";
import { executeFastPath } from "./fastPath.ts";
import { getAppProfile } from "../appProfiles.ts";
import { recordRunDebugOwner } from "./runDebugRecord.ts";
import { checkSubComputationCache, resolveEarlyCacheHit } from "./cachingPipeline.ts";
import { attachInterimDigests, attachStructuredPassResult } from "../cache/cachePayload.ts";
import { normalizeFinalPickStakes } from "../tools/pickStakes.ts";
import { runDataProfilingPipeline } from "./profilingPipeline.ts";
import {
    extractAnalystConsensus,
    renderPromptConsensusBlock,
    computePillarWeightedConsensus,
    type AnalystConsensusDigest,
    type PillarConsensusCandidate,
    type PillarConsensusSeatVote
} from "./consensusPipeline.ts";
export {
    extractAnalystConsensus,
    renderPromptConsensusBlock,
    computePillarWeightedConsensus,
    type AnalystConsensusDigest,
    type PillarConsensusCandidate,
    type PillarConsensusSeatVote
};
import {
    parseCallerScorecardRuleset,
    enforceCallerScorecardGuardrails,
    formatCallerScorecardBlock,
    type CallerScorecardPayload,
    type CallerScorecardRuleset,
    type CallerConfluenceEntry,
    type CallerArchetypeEntry,
    type CallerColdSpotEntry,
    type ScorecardAuditResult,
    type ScorecardAuditViolation
} from "./callerScorecards.ts";
export {
    parseCallerScorecardRuleset,
    enforceCallerScorecardGuardrails,
    formatCallerScorecardBlock,
    type CallerScorecardPayload,
    type CallerScorecardRuleset,
    type CallerConfluenceEntry,
    type CallerArchetypeEntry,
    type CallerColdSpotEntry,
    type ScorecardAuditResult,
    type ScorecardAuditViolation
};
import { runDeterministicMathGrounding, type QuantitativeGroundingReport } from "./mathGrounding.ts";
export { runDeterministicMathGrounding, type QuantitativeGroundingReport };
import {
    normalizeUniversalPayload,
    buildUniversalFactLedger,
    formatUniversalFramePromptBlock,
    type UniversalDataFormat,
    type InferredColumnType,
    type UniversalColumnSchema,
    type UniversalDataRow,
    type UniversalRollupSummary,
    type UniversalFactLedger,
    type UniversalDataFrame
} from "./universalNormalizer.ts";
export {
    normalizeUniversalPayload,
    buildUniversalFactLedger,
    formatUniversalFramePromptBlock,
    type UniversalDataFormat,
    type InferredColumnType,
    type UniversalColumnSchema,
    type UniversalDataRow,
    type UniversalRollupSummary,
    type UniversalFactLedger,
    type UniversalDataFrame
};
import {
    inferDomainProfile,
    synthesizeDomainPersonas,
    formatPersonaDirectiveBlock,
    type InferredDomainProfile,
    type SynthesizedSeatPersona,
    type SynthesizedPersonaPlan
} from "./personaSynthesizer.ts";
export {
    inferDomainProfile,
    synthesizeDomainPersonas,
    formatPersonaDirectiveBlock,
    type InferredDomainProfile,
    type SynthesizedSeatPersona,
    type SynthesizedPersonaPlan
};
import {
    verifyUniversalFacts,
    type UniversalGroundingAudit,
    type VerifyUniversalFactsOptions
} from "./universalFactVerifier.ts";
export {
    verifyUniversalFacts,
    type UniversalGroundingAudit,
    type VerifyUniversalFactsOptions
};
import {
    getDistilledDomainGuardrails,
    formatDistilledGuardrailsBlock,
    type DistilledDomainGuardrail
} from "../feedback/offlineReflection.ts";
import { loadControlPlanePromptContext } from "./controlPlaneReadPath.ts";
import { computeCalibratedEnsemble, computePerRowCalibratedEnsemble, countVerifiedCitations, type CalibratedEnsembleDigest } from "./predictionEnsemble.ts";
export {
  computeCalibratedEnsemble,
  computePerRowCalibratedEnsemble,
  countVerifiedCitations,
  type CalibratedEnsembleDigest,
  type PerRowEnsembleDigest,
  type PerRowEnsembleEstimate
} from "./predictionEnsemble.ts";
import { bindCortexAndTools } from "./cortexBinding.ts";
import { resolveExperimentVariant, resolveSwarmAgents } from "./agentResolution.ts";
import { createRunMemoryBudget, createSeatMemoryBudget, guardCallerMemoryBudget, resolveMemoryGrounding } from "./memoryGrounding.ts";
import { getSeatFeedbackNote, recordSeatFeedbackOnChange, snapshotSeatOutput } from "./seatFeedback.ts";
import { isMorningMemoryRetrievalEnabled } from "../morning/memoryFlag.ts";
import { isMorningCriticVetoBindingEnabled } from "../morning/criticVetoBinding.ts";
import { addGameBlackboardEvidenceFacts, isUsableGameBlackboard } from "../morning/gameBlackboard.ts";
import {
    isGameEvidencePlanEnabled,
    planGameEvidence,
    formatEvidencePlanLog,
    buildGameEvidenceFactsFromHeader,
    buildGameEvidenceFactsFromDossierEntry,
    buildGameEvidenceFactsFromPreloadedContext,
    buildGameEvidenceFactsFromSeedManifest,
    type GameEvidencePlan
} from "./evidencePlanner.ts";
import { runClusterPipeline } from "./clusterPipeline.ts";
import { buildGuardedZeroPickFinalAnalysis, isGuardedZeroPickShortCircuit } from "./guardedZeroPickShortCircuit.ts";
import { compileSynthesisPrompt, executeManagerSynthesis, INTEL_ONLY_NO_PRICED_BOARD_ROWS_REASON } from "./synthesisPipeline.ts";
import { composePagedManagerBoardPrompt, buildFullBoardEntries } from "../promptFitPolicy.ts";
import {
    recordDegraded,
    getDegraded,
    countAnalystOutputs,
    pickBestAnalystOutput,
    buildPartialFinalAnalysis,
    type SwarmRunStatus
} from "./partialResult.ts";
import { pickMatchesVetoedTarget, runDeepAnalysisVerification } from "./verificationPipeline.ts";
import { runLearningPipeline } from "./learningPipeline.ts";
import { buildManagerReconcileRewriteReason, detectUncitedBlanketCriticVeto, enforceCriticIntegrityOnFinalAnalysis, extractCriticScorecardApprovedRowIds, isBlanketCriticScorecard, isCriticSeatLabel, isCriticUnavailablePass, isSwarmVerdictV1Enabled, reconcileFinalVerdictAndPicks, stripContradictoryWagerProseOnPass, syncVerdictV1WithFinalAnalysis, warnManagerReconcileMismatch } from "../tools/criticAudit.ts";
import { filterCriticScorecardBySideSignals } from "../tools/claimGrounding/sideSignalGuard.ts";
import { isScorecardMode } from "./scorecard.ts";
import { buildBlackboard } from "./blackboard.ts";
import {
  executeScorecardSynthesis,
  emptySynthesisResult,
  collectScorecardProposedPicks,
} from "./scorecardManager.ts";
import { parseGameHeaders, filterPicksByCoverage } from "../context/gameHeaders.ts";
import { buildVerifierEvidence } from "./verifierEvidence.ts";
import { collectSuccessfulEvidenceItems } from "../tools/criticEvidence.ts";
import { dedupeVetoMessages, extractVetoedLegTargets, mergeVetoedClaims, mergeVetoedLegTargets, type VetoedLegTarget } from "../tools/claimGrounding.ts";
import { extractRowOptions } from "../tools/marketRowBinding.ts";
import { mergeToolCallTraceEntries, type ToolCallTraceEntry } from "../tools/pullBeforePass.ts";
import { isDataRequest } from "../parser/responseGuards.ts";
import { planTriage, type TriagePlan } from "./triagePlanner.ts";
import { executeTriage, type CuratedDossier } from "./triageExecutor.ts";
import { globalGameQueryCache } from "../cache/gameQueryCache.ts";
import {
    fetchTwoHopSlateDossier,
    toSerializableCuratedDossier,
    type UnifiedSlateDossier
} from "./unifiedDossier.ts";
export { planTriage, executeTriage, globalGameQueryCache };
export type { TriagePlan, CuratedDossier };

import { SwarmContext } from '../context.ts';
import { globalMetricsCollector } from '../profiler.ts';
import { ModelRouter, type TaskComplexity } from '../router.ts';
import { buildSwarmCacheKey } from '../cache.ts';
import { globalKnowledgeGraph } from '../knowledgeGraph.ts';
import { getHypothesisLayer, globalLearningRateManager } from '../coordination.ts';
import { globalTieredCache } from '../tieredCache.ts';
import { beginLearningRun, applyTunableParameters } from '../feedback/learningLoop.ts';
import { isRunDebugPersistEnabled, persistRunDebugRecord } from './runDebugPersist.ts';
import { recordRunDebugAgreement, recordRunDebugLearning, recordRunDebugManifest, recordRunDebugOutcome, recordRunDebugRunToolResults } from './runDebugRecord.ts';
import { runGradedLessonLearning } from '../feedback/gradedLessonLearning.ts';
import { buildCompactRunDiagnostics, buildSeatModelSummary, type CompactRunDiagnostics } from './runDiagnostics.ts';
import { buildAfternoonDrilldownMetrics } from '../morning/afternoonBase.ts';
import {
    isAfternoonCriticLegScopeActive,
} from "./criticLegScope.ts";
import {
    buildSeatScopeEventContext,
    collectProposedLegs,
    isAfternoonSeatScopeActive,
    parseJsonObjectFromText,
    priceFromLiveLines,
    runSeatScopedSynthesis
} from './seatScope.ts';
import { seatBudget } from '../promptFitPolicy.ts';
import { renderCriticPrompt } from './scorecardCritic.ts';
import { renderScorecardManagerPrompt } from './scorecardManager.ts';
export { buildCompactRunDiagnostics, buildSeatModelSummary, type CompactRunDiagnostics };

function collectCriticFailureReasons(events: any[], degradedLabels: string[]): string[] {
    const reasons: string[] = [];
    const push = (value: unknown) => {
        const clean = String(value ?? '').replace(/\s+/g, ' ').trim();
        if (!clean) return;
        const capped = clean.slice(0, 320);
        if (!reasons.includes(capped)) reasons.push(capped);
    };
    const isCriticEvent = (e: any) =>
        isCriticSeatLabel(e?.agentRole) || isCriticSeatLabel(e?.seat);
    for (const e of events || []) {
        if (!e || typeof e !== 'object' || !isCriticEvent(e)) continue;
        const action = String(e.action || '');
        const out = e.output && typeof e.output === 'object' ? e.output : {};
        if (action === 'Provider Chain Exhausted' && Array.isArray(out.providerFailures)) {
            for (const f of out.providerFailures) {
                push(`${f?.provider || 'unknown'}/${f?.model || 'default'}: ${f?.reason || f?.kind || 'provider failed'}`);
            }
            continue;
        }
        if (action === 'Provider Failover Triggered' || action === 'Provider Skipped' || action === 'Seat Content Unfit for Model') {
            const fo = e.failover || out;
            const provider = fo?.fromProvider || fo?.provider || '';
            const model = fo?.fromModel || fo?.model || '';
            const reason = fo?.reason || fo?.errorSnippet || e.error || e.prompt || action;
            push(`${provider || 'unknown'}/${model || 'default'}: ${String(reason)}`);
            continue;
        }
        if (
            action === 'Failed execution' ||
            action === 'Scorecard Critic Failed (degraded)' ||
            action === 'Scorecard Unstructured (seat degraded)' ||
            action === 'Scorecard Invalid (one repair attempt)'
        ) {
            const detailRaw = String(e.error || e.prompt || action).split(/\r?\n\s+at\s/)[0] || '';
            const detail = detailRaw.replace(/^Error:\s*/i, '').replace(/\s+/g, ' ').trim();
            if (/all_providers_exhausted/i.test(detail) && reasons.length > 0) continue;
            const fingerprint = detail.slice(0, 80);
            if (fingerprint && reasons.some((r) => r.includes(fingerprint))) continue;
            push(`${String(e.modelName || 'critic')}: ${detail}`);
        }
    }
    if (reasons.length === 0 && degradedLabels.length > 0) {
        push(`degraded seat(s): ${degradedLabels.join(', ')}`);
    }
    return reasons.slice(0, 8);
}

export async function executeSwarmWorkflow(params: SwarmWorkflowParams): Promise<SwarmWorkflowResult> {
    const workflowStartTime = Date.now();
    const { task, data, defaultAi, enableDeepAnalysis, complexityOverride, onEvent } = params;
    let settings = params.settings;
    const context = params.context || new SwarmContext();
    if (!(context as any).id) {
        (context as any).id = `wf-${Date.now()}`;
    }
    console.log(`[Swarm] workflow ${(context as any).id} start`);
    const unsubscribe = onEvent ? context.subscribe(onEvent) : undefined;
    // R2: opt-in scorecard + blackboard flow (request or settings); never for morning_judge.
    const scorecardMode = isScorecardMode(params, settings);
    const afternoonSeatScopeActive = isAfternoonSeatScopeActive(params, scorecardMode);
    const afternoonCriticLegScopeActive = isAfternoonCriticLegScopeActive(params, scorecardMode);

    try {
        // A client disconnect or run deadline stops the run before any provider call.
        const runSignal = params.signal;
        throwIfAborted(runSignal);
        (context as any).abortSignal = runSignal;
        const optSettings = settings?.optimizationSettings;
        const optimizationEnabled = optSettings?.enabled !== false;

        // 0a. Fast sub-computation cache check
        if (optimizationEnabled && optSettings?.enableSubComputationCache !== false && !params.preloadedGameContext && !params.forceFullSwarm && !settings?.forceFullSwarm && !scorecardMode) {
            const subResult = checkSubComputationCache({
                task,
                context,
                onPartialResult: params.onPartialResult,
                onStage: params.onStage,
                getMetrics: () => globalMetricsCollector.getBaselineReport()
            });
            if (subResult) return subResult;
        }

        const targetAppId = params.retrievalScope?.callerAppId || params.callerAppId || params.originApp || settings?.appId || 'perfect-swarm';
        // TEN-09: shared memory is opt-in per app profile. A request setting can
        // no longer turn it on for another app.
        const resolvedProfile = params.profile || getAppProfile(targetAppId);
        // Downstream pipelines read the same server-side profile.
        params.profile = resolvedProfile;
        const includeShared = resolvedProfile.memory.includeShared;
        const qdrantUrl = settings?.qdrantUrl;

        // 0. Choose the learning policy before the run. Shadow mode keeps the
        // live policy and records the proposal; live mode applies the proposal.
        const learningRun = beginLearningRun(targetAppId, String((context as any).id || `wf-${Date.now()}`));
        if (!settings) settings = {};
        applyTunableParameters(settings, learningRun.parametersUsed);
        params.settings = settings;
        (params as any).learningRun = learningRun;

        // S4a/S4b: morning slate memory retrieval is off by default. The flag overrides the gate.
        const isMorningJudgeRun = (settings as any)?.responseSchema === 'morning_judge';
        const morningMemoryRetrievalEnabled =
            params.morningMemoryRetrieval ?? isMorningMemoryRetrievalEnabled();
        const disableMemoryRetrieval = Boolean(
            (isMorningJudgeRun && !morningMemoryRetrievalEnabled) ||
            params.disableMemoryRetrieval ||
            settings?.disableMemoryRetrieval
        );

        const { memoryCortex, toolRegistry } = bindCortexAndTools(params, params.settings || settings, defaultAi, targetAppId);
        // S3d: one shared run budget for every memory caller in this workflow.
        const runMemoryBudget = params.runMemoryBudget ?? createRunMemoryBudget();
        const runContextId = (context as any)?.id;
        if (typeof runContextId === 'string' && runContextId) {
            recordRunDebugOwner(runContextId, targetAppId);
            // v2: keep the seed manifest so a stored run can become a replay case.
            if (params.seedManifest) recordRunDebugManifest(runContextId, params.seedManifest);
            // S4a/S4b: morning never runs the graded lesson pass (unbounded read plus processed writes).
            if (!disableMemoryRetrieval && !isMorningJudgeRun) {
                // Feed unprocessed graded lessons into the shadow learning loop.
                const gradedLessonLearning = await runGradedLessonLearning({
                    cortex: memoryCortex,
                    appId: targetAppId,
                    workflowId: runContextId
                });
                recordRunDebugLearning(runContextId, gradedLessonLearning);
            }
        }

        const isTwoHopSlateRun =
            !params.seedManifest &&
            (params.triageMode === 'two-hop' || (typeof data === 'string' && data.includes('=== COMPACT SLATE ===')));

        if (isTwoHopSlateRun) {
            const rawSlateSource = typeof data === 'string' && data.length > 0 ? data : (data ? JSON.stringify(data) : '');
            const parsedSlateHeaders = parseGameHeaders(rawSlateSource, params.eventIds);
            const hasNoUpcomingMarker = /\bNo upcoming games\b/i.test(rawSlateSource);
            const hasExplicitEmptyEventIds = Array.isArray(params.eventIds) && params.eventIds.length === 0;
            const activeEventSet = Array.isArray(params.eventIds) && params.eventIds.length > 0
                ? new Set(params.eventIds.map((id) => String(id).trim()).filter(Boolean))
                : null;
            const activeSlateHeaders =
                hasNoUpcomingMarker || hasExplicitEmptyEventIds
                    ? []
                    : (activeEventSet && activeEventSet.size > 0
                        ? parsedSlateHeaders.filter((h) => activeEventSet.has(h.eventId))
                        : parsedSlateHeaders);

            if (activeSlateHeaders.length === 0) {
                const emptyHop1Plan = {
                    mode: 'two-hop-slate',
                    triageMode: params.triageMode || 'two-hop',
                    active_event_ids: [] as string[],
                    slate_games_count: 0,
                    priced_games_count: 0,
                    r_id_count: 0,
                    selected_tools: [] as string[],
                    reasoning: 'Empty pregame slate (0 upcoming games); short-circuited prior to Qdrant retrieval and LLM execution.'
                };
                const emptyDossier = {
                    mode: 'two-hop-slate',
                    active_event_ids: [] as string[],
                    sections: [] as any[],
                    tool_call_trace: [] as any[],
                    seat_visibility: [] as any[],
                    markdown: '',
                    tokenEstimate: 0,
                    totalDurationMs: 0
                };
                const passMsg = 'All games on this pregame slate have already started (0 upcoming events). Switch to Live mode for in-progress games or check tomorrow\'s slate.';
                const emptyFinalAnalysis: any = {
                    ui_title: 'No Upcoming Pregame Games',
                    analysis: passMsg,
                    summary: passMsg,
                    picks: [],
                    pass: true,
                    wageringPass: true,
                    criticApproved: true,
                    verified: true,
                    tools_called: [],
                    hop1Plan: emptyHop1Plan,
                    curatedDossier: emptyDossier,
                    components: [
                        {
                            type: 'InsightList',
                            props: {
                                title: 'Pregame Slate Empty',
                                insights: [{ type: 'info', message: passMsg }]
                            }
                        }
                    ]
                };
                params.hop1Plan = emptyHop1Plan;
                params.curatedDossier = emptyDossier;
                params.onStage?.({
                    stage: 'hop1_plan',
                    plan: emptyHop1Plan,
                    selected_tools: []
                });
                params.onStage?.({
                    stage: 'curated_dossier',
                    dossier: emptyDossier
                });
                params.onStage?.({
                    stage: 'completed',
                    task,
                    finalAnalysis: emptyFinalAnalysis
                });
                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Empty Slate Short-Circuit',
                    modelName: 'Local/TypeScript',
                    prompt: 'Two-hop slate contained 0 upcoming event IDs; skipping Qdrant and LLM calls.',
                    output: {
                        activeEventIds: [],
                        wageringPass: true,
                        criticApproved: true
                    },
                    durationMs: Date.now() - workflowStartTime
                });
                const emptyDiagnostics = buildCompactRunDiagnostics({
                    events: context.events,
                    totalMs: Math.max(0, Date.now() - workflowStartTime)
                });
                const emptySeatSummary = buildSeatModelSummary(emptyDiagnostics);
                return {
                    workflowId: (context as any).id,
                    status: 'complete',
                    partial: false,
                    degraded: [],
                    tools_called: [],
                    diagnostics: emptyDiagnostics,
                    seat_models: emptySeatSummary.seat_models,
                    model_substitutions: emptySeatSummary.model_substitutions,
                    fallback_summary: emptySeatSummary.fallback_summary,
                    timeout_summary: emptyDiagnostics.timeoutSummary,
                    hop1Plan: emptyHop1Plan,
                    curatedDossier: emptyDossier,
                    events: context.events,
                    finalAnalysis: emptyFinalAnalysis,
                    metrics: globalMetricsCollector.getBaselineReport()
                };
            }
        }

        // 0. Infer Task Complexity via ModelRouter
        // R2: scorecard mode always runs the full swarm (the fast path has no scorecards or blackboard).
        const forceFullSwarm = scorecardMode || (params.forceFullSwarm ?? settings?.forceFullSwarm ?? settings?.disableFastPath ?? false);
        const deepAnalysisFlag = enableDeepAnalysis ?? settings?.enableDeepAnalysis ?? false;
        // Preloaded game context remains an explicit cache bypass. Freshness
        // (odds window, decision_as_of) is time-based and not represented in
        // content_hash, so a cached answer could outlive a freshness gate.
        const bypassCache = Boolean(params.preloadedGameContext) || (params.bypassCache ?? false);
        const complexity: TaskComplexity = complexityOverride || ModelRouter.inferComplexity(
            task,
            (data || '').length,
            1,
            forceFullSwarm,
            { userQuestion: params.userQuestion, deepAnalysis: deepAnalysisFlag }
        );
        const deepAnalysisRequested = enableDeepAnalysis ?? settings?.enableDeepAnalysis ?? (complexity === 'complex');
        // Force changes the execution path, not the cache identity. Normalize it
        // so a fresh Force run can seed the key a normal repeat reads.
        const cacheComplexity = complexityOverride || ModelRouter.inferComplexity(
            task,
            (data || '').length,
            1,
            false,
            { userQuestion: params.userQuestion, deepAnalysis: deepAnalysisRequested }
        );

        const { agentConfigVersion, cacheKey } = buildSwarmCacheKey({
            task,
            data,
            appId: targetAppId,
            deepAnalysis: deepAnalysisRequested,
            complexity: cacheComplexity,
            agents: settings?.agents,
            scorecardMode,
            preloadedGameContext: params.preloadedGameContext,
        });

        // The tiered cache stays opt-in per request, but a profile can deny it.
        const tieredCacheEnabled =
            settings?.tieredCacheSettings?.enabled === true && resolvedProfile.cache.tiered;
        const cacheQuery = `${task}\n${data || ''}`.trim();

        // 0b & 0c. Check Tiered, Payload, and Semantic Caches
        const earlyCacheResult = await resolveEarlyCacheHit({
            task,
            data,
            cacheKey,
            cacheQuery,
            agentConfigVersion,
            tieredCacheEnabled,
            forceFullSwarm,
            bypassCache,
            workflowStartTime,
            targetAppId,
            settings,
            context,
            params
        });
        if (earlyCacheResult) return earlyCacheResult;

        // 0d. Resolve A/B Testing Experiment Variant
        const { activeExperiment, activeVariant } = resolveExperimentVariant(settings, targetAppId, task, context);

        // 1. Resolve Manager, Analysts, and Critic
        const { managerAgent, analysts, dedicatedCriticAgent, managerModel, managerConfig } = resolveSwarmAgents(settings, activeVariant, defaultAi);

        const fastPathDecision = ModelRouter.evaluateFastPath(task, data || "", deepAnalysisRequested, forceFullSwarm);
        context.addEvent({
            agentRole: 'Model Router',
            action: 'Routing & Complexity Classification',
            modelName: 'Local/TypeScript',
            prompt: `Routing task with inferred complexity='${complexity}', fastPathEligible=${fastPathDecision.eligible}${forceFullSwarm ? ' (Fast track overridden: forceFullSwarm=true)' : ''}`,
            output: {
                complexity,
                fastPath: fastPathDecision,
                deepAnalysis: deepAnalysisRequested,
                forceFullSwarm,
                manager: { provider: managerConfig.provider, model: managerModel },
                analysts: analysts.map(a => ({ role: a.role, provider: a.provider, model: a.modelName }))
            },
            durationMs: 0
        });

        const coordinationSettings = settings?.coordinationSettings;
        const coordinationEnabled = coordinationSettings?.enabled !== false;

        if (fastPathDecision.eligible && analysts.length > 0) {
            const fastResult = await executeFastPath(
                fastPathDecision, analysts, context, params, settings,
                activeVariant, activeExperiment, cacheKey, cacheQuery, agentConfigVersion,
                targetAppId, memoryCortex, workflowStartTime, tieredCacheEnabled,
                coordinationEnabled, toolRegistry
            );
            if (fastResult) {
                if (params.preloadedGameContext) {
                    const toolsCalled = new Set(fastResult.tools_called || []);
                    toolsCalled.add('read_game_context_v1');
                    fastResult.tools_called = Array.from(toolsCalled);
                    if (fastResult.finalAnalysis && typeof fastResult.finalAnalysis === 'object') {
                        fastResult.finalAnalysis.tools_called = [...fastResult.tools_called];
                    }
                }
                if (params.evidencePlan) {
                    fastResult.evidencePlan = params.evidencePlan;
                    fastResult.evidencePlans = [params.evidencePlan];
                    if (fastResult.finalAnalysis && typeof fastResult.finalAnalysis === 'object') {
                        fastResult.finalAnalysis.evidencePlan = params.evidencePlan;
                        fastResult.finalAnalysis.evidencePlans = [params.evidencePlan];
                    }
                }
                return fastResult;
            }
        }

        let finalAnalysis: any = null;
        let workflowLifecycleResult: any = null;
        let evidencePlanList: GameEvidencePlan[] = [];
        let evidencePlansByGame: Record<string, GameEvidencePlan> | undefined;

        try {
            // Step 1: Data Profiling & Budgeting Pipeline
            const profilingResult = runDataProfilingPipeline({
                task,
                data,
                analysts,
                settings,
                optimizationEnabled,
                coordinationEnabled,
                context
            });

            // Step 3: Targeted Memory Grounding + Pre-Execution Deterministic Math Grounding
            const { historicalContext: rawHistoricalContext, contrastiveTwinCounts } = await resolveMemoryGrounding({
                memoryCortex,
                task,
                data,
                targetAppId,
                includeShared,
                bypassCache,
                qdrantUrl,
                toolRegistry,
                context,
                runBudget: runMemoryBudget,
                memoryCaller: isMorningJudgeRun ? 'morning_slate' : 'memory_grounding',
                singleLessonRead: isMorningJudgeRun,
                domain: params.domain || settings?.domain,
                domains: params.domains || (settings as any)?.domains,
                disableMemoryRetrieval,
                settings,
                eventIds: params.eventIds,
                date: params.date,
                sport: params.sport,
                entityIds: params.entityIds,
                retrievalContext: params.retrievalContext,
                snapshotRefs: params.snapshotRefs,
                retrievalScope: params.retrievalScope,
                preloadedGameContext: params.preloadedGameContext,
                afternoonMorningBase: Boolean(params.afternoonMorningBase),
                triageMode: params.triageMode || (isTwoHopSlateRun ? 'two-hop' : undefined),
                curatedDossierActive: Boolean(params.curatedDossier || params.seedManifest || isTwoHopSlateRun),
                allowParlay: Boolean(
                    params.allowParlay === true ||
                        (settings as any)?.allowParlay === true ||
                        (typeof data === 'string' && /"allowParlay"\s*:\s*true\b/i.test(data))
                )
            });

            const mathBlock = profilingResult.mathGroundingReport?.promptBlock;
            const calibrationBlock = profilingResult.extractedCalibrationBlock;

            // Step 3b: Auto-Synthesize Domain Personas & Retrieve Distilled Domain Guardrails
            // Compact slates use a marker frame for persona/guardrail loading.
            const hasUniversalFrame = Boolean(
                profilingResult.universalFrame &&
                (profilingResult.universalFrame.isCompactSlate || profilingResult.universalFrame.rowCount > 0)
            );
            const personaPlan = hasUniversalFrame
                ? synthesizeDomainPersonas({
                    task,
                    universalFrame: profilingResult.universalFrame,
                    explicitDomain: params.domain || settings?.domain,
                    analysts
                })
                : undefined;
            const personaDomain = personaPlan?.domainProfile || params.domain || settings?.domain;
            const [distilledGuardrails, controlPlaneContext] = await Promise.all([
                hasUniversalFrame && !disableMemoryRetrieval && !isMorningJudgeRun
                    ? getDistilledDomainGuardrails({
                        appId: targetAppId,
                        domain: personaDomain,
                        cortex: memoryCortex,
                        disableMemoryRetrieval,
                        ...(isMorningJudgeRun ? { runBudget: runMemoryBudget } : {})
                    })
                    : Promise.resolve([] as DistilledDomainGuardrail[]),
                loadControlPlanePromptContext({ appId: targetAppId, domain: personaDomain })
            ]);
            const distilledGuardrailsBlock = formatDistilledGuardrailsBlock(distilledGuardrails);
            const controlPlanePromptBlock = controlPlaneContext.promptBlock;
            if (personaPlan) {
                context.addEvent({
                    agentRole: 'Domain Persona Synthesizer',
                    action: 'Domain Persona & Guardrails Synthesized',
                    modelName: 'Local/PersonaSynthesizer',
                    prompt: `Synthesized '${personaPlan.domainProfile}' (${personaPlan.datasetLabel}, conf=${Math.round(personaPlan.confidence * 100)}%) across ${analysts.length} analyst seat(s) with ${distilledGuardrails.length} distilled guardrail(s)`,
                    output: {
                        domainProfile: personaPlan.domainProfile,
                        datasetLabel: personaPlan.datasetLabel,
                        confidence: personaPlan.confidence,
                        signals: personaPlan.signals,
                        distilledGuardrailsCount: distilledGuardrails.length
                    },
                    durationMs: 0
                });
            }

            const contextParts = [
                rawHistoricalContext,
                calibrationBlock && !rawHistoricalContext.includes('=== SWARM EMPIRICAL WIN CALIBRATION ===') ? calibrationBlock : '',
                mathBlock || '',
                distilledGuardrailsBlock || ''
            ].filter(Boolean);
            const historicalContext = contextParts.join('\n\n');

            // Hop 1: Two-Hop Triage & Fetch (when SeedManifest is provided or triageMode === 'two-hop')
            let hop1Plan: any = params.hop1Plan;
            let curatedDossier: CuratedDossier | any | undefined = params.curatedDossier;
            let unifiedSlateDossier: UnifiedSlateDossier | undefined;
            const env = typeof process !== "undefined" ? process.env : {} as Record<string, string | undefined>;
            if (params.seedManifest && !curatedDossier) {
                // 1. Triage Plan
                const plan = await planTriage(params.seedManifest, {
                    context,
                    env,
                    // P0-G: lessons follow the tenant's scoped registry.
                    toolRegistry,
                    appId: targetAppId
                });
                hop1Plan = plan;
                params.hop1Plan = plan;
                params.onStage?.({
                    stage: 'hop1_plan',
                    plan
                });

                // 2. Parallel Fetch & Dossier Assemble
                curatedDossier = await executeTriage(plan, params.seedManifest, {
                    toolRegistry,
                    cache: globalGameQueryCache,
                    env,
                    qdrantClient: (params as any).qdrantClient
                });
                params.onStage?.({
                    stage: 'hop1_exec',
                    sections: curatedDossier.sections,
                    durationMs: curatedDossier.totalDurationMs
                });
                params.onStage?.({
                    stage: 'curated_dossier',
                    dossier: curatedDossier
                });
                params.curatedDossier = curatedDossier;
            } else if (isTwoHopSlateRun && !hop1Plan) {
                const rawSlateSource = typeof data === 'string' && data.length > 0 ? data : (profilingResult.rawInput || '');
                const parsedSlateHeaders = parseGameHeaders(rawSlateSource, params.eventIds);
                const activeSet = Array.isArray(params.eventIds) && params.eventIds.length > 0
                    ? new Set(params.eventIds.map((id) => String(id).trim()).filter(Boolean))
                    : null;
                const scopedHeaders = activeSet && activeSet.size > 0
                    ? parsedSlateHeaders.filter((h) => activeSet.has(h.eventId))
                    : parsedSlateHeaders;
                const activeHeaders = scopedHeaders.length > 0 ? scopedHeaders : parsedSlateHeaders;
                const selectedTools = [
                    'get_matchup_fundamentals',
                    'get_injury_and_roster_delta',
                    'get_market_movement'
                ].filter((t) => toolRegistry.has(t));
                hop1Plan = {
                    mode: 'two-hop-slate',
                    triageMode: params.triageMode || 'two-hop',
                    active_event_ids: activeHeaders.map((h) => h.eventId),
                    slate_games_count: activeHeaders.length,
                    priced_games_count: activeHeaders.filter((h) => (h.options || []).length > 0).length,
                    r_id_count: activeHeaders.reduce(
                        (acc, h) => acc + (h.options || []).filter((o) => Boolean(o.id)).length,
                        0
                    ),
                    selected_tools: selectedTools,
                    reasoning: 'Two-hop compact slate triage preserving R# pricing rows across activeEventIds with unified 3-tool Hop 1 dossier prefetch.'
                };
                params.hop1Plan = hop1Plan;
                params.onStage?.({
                    stage: 'hop1_plan',
                    plan: hop1Plan,
                    selected_tools: selectedTools
                });

                if (!curatedDossier && activeHeaders.length > 0 && selectedTools.length > 0) {
                    unifiedSlateDossier = await fetchTwoHopSlateDossier(
                        activeHeaders,
                        toolRegistry,
                        globalGameQueryCache,
                        context,
                        { env }
                    );
                    curatedDossier = toSerializableCuratedDossier(unifiedSlateDossier, []);
                    params.curatedDossier = curatedDossier;
                    params.onStage?.({
                        stage: 'hop1_exec',
                        sections: curatedDossier.sections,
                        durationMs: curatedDossier.totalDurationMs
                    });
                    params.onStage?.({
                        stage: 'curated_dossier',
                        dossier: curatedDossier
                    });
                }
            }

            // AG10: compute the deterministic per-game evidence checklist only when the flag is on.
            // Morning passes its own checklist when the morning env flag is on.
            if (isGameEvidencePlanEnabled(env) || Boolean(params.evidencePlan)) {
                let evidencePlanProvidedByCaller = false;
                const addPlan = (plan: GameEvidencePlan) => {
                    if (!plan || !plan.eventId || evidencePlanList.some((existing) => existing.eventId === plan.eventId)) return;
                    evidencePlanList.push(plan);
                };
                if (params.evidencePlan) {
                    addPlan(params.evidencePlan);
                    evidencePlanProvidedByCaller = true;
                } else if (unifiedSlateDossier?.entries?.length) {
                    const slateHeaders = parseGameHeaders(
                        typeof data === 'string' && data.trim() ? data : task,
                        params.eventIds
                    );
                    const headerById = new Map(slateHeaders.map((header) => [header.eventId, header]));
                    for (const entry of unifiedSlateDossier.entries) {
                        addPlan(planGameEvidence(buildGameEvidenceFactsFromDossierEntry(entry, headerById.get(entry.eventId))));
                    }
                } else if (params.seedManifest) {
                    addPlan(planGameEvidence(buildGameEvidenceFactsFromSeedManifest(params.seedManifest, curatedDossier)));
                } else if (params.preloadedGameContext?.status === 'ok') {
                    for (const row of params.preloadedGameContext.results) {
                        addPlan(planGameEvidence(buildGameEvidenceFactsFromPreloadedContext(row)));
                    }
                } else {
                    const headers = parseGameHeaders(
                        typeof data === 'string' && data.trim() ? data : task,
                        params.eventIds
                    );
                    for (const header of headers) {
                        addPlan(planGameEvidence(buildGameEvidenceFactsFromHeader(header)));
                    }
                }
                if (evidencePlanList.length > 0) {
                    evidencePlansByGame = Object.fromEntries(evidencePlanList.map((plan) => [plan.eventId, plan]));
                    if (!evidencePlanProvidedByCaller) {
                        for (const plan of evidencePlanList) {
                            console.log(formatEvidencePlanLog(plan));
                        }
                    }
                    for (const plan of evidencePlanList) {
                        context.addEvent({
                            agentRole: 'Evidence Planner',
                            action: plan.ready ? 'Evidence Ready' : 'Evidence Gaps Found',
                            modelName: 'Local/EvidencePlanner',
                            prompt: `event=${plan.eventId}`,
                            output: plan,
                            durationMs: 0
                        });
                    }
                }
            }

            // v2: keep the real tool calls of the run (name, success, summary).
            if (runContextId && curatedDossier && Array.isArray(curatedDossier.sections) && curatedDossier.sections.length > 0) {
                recordRunDebugRunToolResults(runContextId, curatedDossier.sections);
            }

            // Hop 2 Specialist Debate Start Event
            if (params.seedManifest || curatedDossier || isTwoHopSlateRun) {
                params.onStage?.({
                    stage: 'analyst_start',
                    analysts: analysts.map(a => a.role),
                    hasCuratedDossier: Boolean(curatedDossier || isTwoHopSlateRun)
                });
            }

            // Step 4: Run Cluster Pipeline
            const clusterResult = await runClusterPipeline({
                task,
                data,
                analysts,
                managerAgent,
                chunks: profilingResult.chunks,
                profile: profilingResult.profile,
                rawInput: profilingResult.rawInput,
                historicalContext,
                targetAppId,
                settings,
                activeVariant,
                context,
                toolRegistry,
                memoryCortex,
                params,
                optimizationEnabled,
                coordinationEnabled,
                bypassCache,
                runMemoryBudget,
                unifiedDossier: unifiedSlateDossier,
                universalFrame: profilingResult.universalFrame,
                universalFramePromptBlock: profilingResult.universalFramePromptBlock,
                personaPlan,
                distilledGuardrailsBlock,
                ...(controlPlanePromptBlock ? { controlPlanePromptBlock } : {}),
                ...(evidencePlansByGame ? { evidencePlansByGame } : {})
            });

            // PS1: only ZERO analyst outputs is fatal (surfaces as swarm_error / HTTP 500).
            // managerFailed = the final answer did NOT come from the manager (the only case that makes the run 'partial').
            let managerFailed = false;
            let criticIntegrityUnavailable = false;
            let analystIntegrityUnavailable = false;
            if (
                countAnalystOutputs(clusterResult.allAnalystReports) === 0 &&
                !(clusterResult.earlyExitTriggered && clusterResult.earlyFinalAnalysis)
            ) {
                const failedSeats = getDegraded(context).join(', ');
                const lastError = [...context.events].reverse().find(e => e.error)?.error;
                throw new Error(`All analysts failed; no analyst output to compile.${failedSeats ? ' Failed seats: ' + failedSeats : ''}${lastError ? ' Reason: ' + String(lastError).slice(0, 300) : ''}`);
            }

            let workflowOriginalPromptTokens = clusterResult.workflowOriginalPromptTokens;
            let workflowCompressedPromptTokens = clusterResult.workflowCompressedPromptTokens;
            let workflowPromptTokensSaved = clusterResult.workflowPromptTokensSaved;
            let workflowDeduplicatedCount = clusterResult.workflowDeduplicatedCount;
            let workflowConsensus: AnalystConsensusDigest | undefined;
            const stage2CriticVetoes: string[] = [];
            const stage2CriticFlags: string[] = [];
            let stage2VetoedLegs: VetoedLegTarget[] = [];
            let stage2VetoedClaims: string[] = [];
            let stage2CriticAuditFailed = false;
            let stage2CriticApproved: boolean | undefined = undefined;
            let stage2CriticBlanketVeto = false;
            let stage1HadProposedPicks = false;
            let guardedZeroPickShortCircuit = false;
            const stage2CriticApprovedRows: string[] = [];
            const stageSpecialistPicks: any[] = [];
            const stageSeatScorecards: any[] = [];
            let seatScopeCriticSuccess = false;
            let seatScopeSkippedNoLegs = false;

            // R2-S3: blackboard = { brief, scorecards, degraded, citedRows } (scorecardMode only).
            const blackboard = scorecardMode
                ? buildBlackboard({
                    brief: task,
                    data: data || '',
                    analysts,
                    allAnalystReports: clusterResult.allAnalystReports,
                    degraded: getDegraded(context),
                    ...(unifiedSlateDossier ? { unifiedDossier: unifiedSlateDossier } : {}),
                    ...(params.eventIds ? { eventIds: params.eventIds } : {})
                })
                : undefined;
            if (blackboard && controlPlanePromptBlock) {
                blackboard.controlPlanePromptBlock = controlPlanePromptBlock;
            }

            if (clusterResult.earlyExitTriggered && clusterResult.earlyFinalAnalysis) {
                finalAnalysis = clusterResult.earlyFinalAnalysis;
            } else {
                // Step 4b: Cross-Analyst Consensus Synthesis
                const consensusSlateHeaders = parseGameHeaders(profilingResult.rawInput || task, (params as any)?.eventIds);
                const callerRuleset = parseCallerScorecardRuleset({
                    payload: params.callerScorecards,
                    rawText: profilingResult.rawInput || task
                });
                workflowConsensus = extractAnalystConsensus(
                    clusterResult.allAnalystReports,
                    analysts,
                    task,
                    consensusSlateHeaders,
                    {
                        slateText: profilingResult.rawInput || task,
                        dossierEntries: unifiedSlateDossier?.entries,
                        callerRuleset,
                        appId: targetAppId
                    }
                );
                if (workflowConsensus?.agreementLevel) {
                    recordRunDebugAgreement((context as any)?.id, workflowConsensus.agreementLevel);
                }
                if (workflowConsensus && workflowConsensus.totalAnalysts > 1) {
                    context.addEvent({
                        agentRole: 'Analyst Consensus Engine',
                        action: 'Cross-Analyst Consensus Synthesized',
                        modelName: 'Local/ConsensusPipeline',
                        prompt: `Synthesized consensus across ${workflowConsensus.totalAnalysts} analysts (Score: ${Math.round(workflowConsensus.consensusScore * 100)}%, Agreement: ${workflowConsensus.agreementLevel}, Confidence: ${workflowConsensus.confidenceScore})`,
                        output: workflowConsensus,
                        durationMs: 0
                    });
                }
                // L78: the scorecard manager prompt renders this digest when it exists.
                if (blackboard && workflowConsensus) blackboard.consensus = workflowConsensus;

                // Step 5: Synthesis Pipeline
                const flatReports = clusterResult.allAnalystReports.flatMap((reps, idx) => {
                    const analystRole = analysts[idx]?.role;
                    const analystId = (analysts[idx] as any)?.id;
                    return (reps || []).filter(Boolean).map((r: any) => {
                        if (r && typeof r === 'object') {
                            if (!r.role && analystRole) r.role = analystRole;
                            if (!r.seat && analystId) r.seat = analystId;
                        }
                        return r;
                    });
                });
                const allToolCallTrace: ToolCallTraceEntry[] = mergeToolCallTraceEntries([
                    ...(unifiedSlateDossier?.rawToolCallTrace ?? []),
                    ...flatReports.flatMap((r: any) => (Array.isArray(r?.toolCallTrace) ? r.toolCallTrace : []))
                ]);
                const allToolEvidenceItems = collectSuccessfulEvidenceItems({
                    prePassedItems: [
                        ...(unifiedSlateDossier?.toolEvidenceItems ?? []),
                        ...flatReports.flatMap((r: any) => (Array.isArray(r?.toolEvidenceItems) ? r.toolEvidenceItems : []))
                    ],
                    toolCallTrace: allToolCallTrace
                });
                if (!curatedDossier && (isTwoHopSlateRun || hop1Plan)) {
                    const dossierSections = allToolEvidenceItems.map((item) => ({
                        tool: item.tool,
                        event_id: item.eventId,
                        status: 'ok' as const,
                        summary: item.summary,
                        tokenCost: Math.ceil((item.summary?.length || 0) / 4)
                    }));
                    const sectionIndexByExact = new Map<string, number>();
                    const sectionIndexByPair = new Map<string, number>();
                    dossierSections.forEach((sec, idx) => {
                        const exactKey = `${sec.tool}|${sec.event_id}|${sec.summary || ''}`;
                        if (!sectionIndexByExact.has(exactKey)) sectionIndexByExact.set(exactKey, idx);
                        const pairKey = `${sec.tool}|${sec.event_id}`;
                        if (!sectionIndexByPair.has(pairKey)) sectionIndexByPair.set(pairKey, idx);
                    });
                    const compactToolCallTrace = allToolCallTrace.map((t: any) => {
                        const summaryStr = typeof t?.summary === 'string' ? t.summary : '';
                        const exactKey = `${t?.tool || ''}|${t?.eventId || ''}|${summaryStr}`;
                        const pairKey = `${t?.tool || ''}|${t?.eventId || ''}`;
                        const matchedIdx =
                            sectionIndexByExact.get(exactKey) ??
                            sectionIndexByPair.get(pairKey);
                        const sectionIndex = matchedIdx !== undefined ? matchedIdx : null;
                        const sectionCost =
                            typeof sectionIndex === 'number' ? (dossierSections[sectionIndex]?.tokenCost ?? 0) : 0;
                        const tokenCost =
                            typeof t?.tokenCost === 'number' && Number.isFinite(t.tokenCost)
                                ? t.tokenCost
                                : summaryStr
                                    ? Math.ceil(summaryStr.length / 4)
                                    : sectionCost;
                        return {
                            tool: String(t?.tool || ''),
                            eventId: String(t?.eventId || ''),
                            status: t?.status || 'ok',
                            tokenCost,
                            sectionIndex,
                            ...(typeof t?.durationMs === 'number' ? { durationMs: t.durationMs } : {}),
                            ...(typeof t?.cached === 'boolean' ? { cached: t.cached } : {}),
                            ...(typeof t?.attempt === 'number' ? { attempt: t.attempt } : {}),
                        };
                    });
                    const totalSummaryChars = dossierSections.reduce((acc, s) => acc + (s.summary?.length || 0), 0);
                    curatedDossier = {
                        mode: 'two-hop-slate',
                        active_event_ids: hop1Plan?.active_event_ids || params.eventIds || [],
                        sections: dossierSections,
                        tool_call_trace: compactToolCallTrace,
                        seat_visibility: clusterResult.seatVisibility || [],
                        tokenEstimate: Math.ceil(totalSummaryChars / 4),
                        totalDurationMs: allToolCallTrace.reduce((acc, t: any) => acc + (Number(t?.durationMs) || 0), 0)
                    };
                    params.curatedDossier = curatedDossier;
                    params.onStage?.({
                        stage: 'curated_dossier',
                        dossier: curatedDossier
                    });
                } else if (curatedDossier) {
                    const existingSections = Array.isArray(curatedDossier.sections) ? [...curatedDossier.sections] : [];
                    const existingTraces = Array.isArray(curatedDossier.tool_call_trace) ? [...curatedDossier.tool_call_trace] : [];
                    const existingSectionByPair = new Map<string, number>();
                    existingSections.forEach((sec: any, idx: number) => {
                        existingSectionByPair.set(`${sec.tool}|${sec.event_id}`, idx);
                    });
                    const existingTracePairs = new Set<string>(
                        existingTraces.map((t: any) => `${t.tool}|${t.eventId}`)
                    );
                    for (const item of allToolEvidenceItems) {
                        const pair = `${item.tool}|${item.eventId}`;
                        if (!existingSectionByPair.has(pair)) {
                            const idx = existingSections.length;
                            existingSectionByPair.set(pair, idx);
                            existingSections.push({
                                tool: item.tool,
                                event_id: item.eventId,
                                status: 'ok',
                                summary: item.summary,
                                tokenCost: Math.ceil((item.summary?.length || 0) / 4)
                            });
                        }
                    }
                    for (const t of allToolCallTrace) {
                        const pair = `${t.tool}|${t.eventId}`;
                        if (!existingTracePairs.has(pair)) {
                            existingTracePairs.add(pair);
                            const matchedIdx = existingSectionByPair.get(pair) ?? null;
                            existingTraces.push({
                                tool: String(t.tool || ''),
                                eventId: String(t.eventId || ''),
                                status: t.status || 'ok',
                                tokenCost: typeof matchedIdx === 'number' ? existingSections[matchedIdx].tokenCost : 0,
                                sectionIndex: matchedIdx,
                                ...(typeof (t as any).durationMs === 'number' ? { durationMs: (t as any).durationMs } : {}),
                                ...(typeof (t as any).cached === 'boolean' ? { cached: (t as any).cached } : {})
                            });
                        }
                    }
                    curatedDossier = {
                        ...curatedDossier,
                        sections: existingSections,
                        tool_call_trace: existingTraces,
                        seat_visibility: clusterResult.seatVisibility || curatedDossier.seat_visibility || []
                    };
                    params.curatedDossier = curatedDossier;
                    params.onStage?.({
                        stage: 'curated_dossier',
                        dossier: curatedDossier
                    });
                }
                const baseVerifierEvidence = buildVerifierEvidence(
                    [{ toolEvidenceItems: allToolEvidenceItems }],
                    profilingResult.rawInput ?? data ?? task
                );
                const verifierEvidence = (() => {
                    if (!calibrationBlock) return baseVerifierEvidence;
                    const maxCap = 2400;
                    if (!baseVerifierEvidence) {
                        if (calibrationBlock.length <= maxCap) return calibrationBlock;
                        const label = '\n[calibration trimmed]';
                        return `${calibrationBlock.slice(0, Math.max(0, maxCap - label.length)).trimEnd()}${label}`;
                    }
                    const room = maxCap - baseVerifierEvidence.length - 2;
                    if (room <= 40) return baseVerifierEvidence;
                    if (calibrationBlock.length <= room) {
                        return `${baseVerifierEvidence}\n\n${calibrationBlock}`;
                    }
                    const label = '\n[calibration trimmed]';
                    const sliceLen = Math.max(0, room - label.length);
                    return `${baseVerifierEvidence}\n\n${calibrationBlock.slice(0, sliceLen).trimEnd()}${label}`;
                })();

                // Step 5 & 6: Extract Critic verdict/vetoes/scorecards before synthesis compilation
                const isCriticSeat = (r: any): boolean => {
                    const label = String(r?.seat || r?.role || '').toLowerCase();
                    return label === 'critic' || label === 'risk' || label === 'risk_critic' || label.includes('critic') || label.includes('risk');
                };
                const criticReports = flatReports.filter(isCriticSeat);
                const nonCriticReports = flatReports.filter(r => !isCriticSeat(r));
                guardedZeroPickShortCircuit = isGuardedZeroPickShortCircuit({
                    analysts,
                    allAnalystReports: clusterResult.allAnalystReports,
                    degraded: getDegraded(context),
                    isMorningJudgeRun
                });
                let stage2UnauditedLegs: VetoedLegTarget[] = [];
                let stage2AuditNote: string | undefined;
                stage1HadProposedPicks = nonCriticReports.some(r =>
                    (Array.isArray((r as any)?.picks) && (r as any).picks.length > 0) ||
                    Boolean((r as any)?.scorecard?.pick) ||
                    (Array.isArray((r as any)?.scorecard?.picks) && (r as any).scorecard.picks.length > 0) ||
                    (Array.isArray((r as any)?.scorecard?.parlay?.rows) && (r as any).scorecard.parlay.rows.length > 0) ||
                    (Array.isArray((r as any)?.scorecards) && (r as any).scorecards.some((s: any) => s?.pick || (Array.isArray(s?.picks) && s.picks.length > 0)))
                );
                for (const r of nonCriticReports as any[]) {
                    if (!r || typeof r !== 'object' || r._placeholder === true) continue;
                    const cands: any[] = [];
                    if (Array.isArray(r.picks)) cands.push(...r.picks);
                    if (r.scorecard?.pick) cands.push(r.scorecard.pick);
                    if (Array.isArray(r.scorecard?.picks)) cands.push(...r.scorecard.picks);
                    if (Array.isArray(r.scorecard?.parlay?.rows)) {
                        for (const row of r.scorecard.parlay.rows) {
                            if (typeof row === 'string') cands.push({ row });
                            else if (row && typeof row === 'object') cands.push(row);
                        }
                    }
                    if (Array.isArray(r.scorecards)) {
                        for (const sc of r.scorecards) {
                            if (sc?.pick) cands.push(sc.pick);
                            if (Array.isArray(sc?.picks)) cands.push(...sc.picks);
                        }
                    }
                    for (const pk of cands) {
                        if (!pk || typeof pk !== 'object') continue;
                        if (pk.vetoed === true || /^veto/i.test(String(pk.verdict || pk.status || ''))) continue;
                        stageSpecialistPicks.push(pk);
                    }
                }
                stage2CriticApproved = stage2CriticAuditFailed ? false : undefined;
                for (const cr of criticReports) {
                    const auditMeta = (cr as any)?.criticAudit;
                    if (auditMeta && auditMeta.criticSkippedAudit === true) {
                        stage2CriticAuditFailed = true;
                        stage2CriticApproved = false;
                        if (Array.isArray(auditMeta.unauditedLegs) && auditMeta.unauditedLegs.length > 0) {
                            stage2UnauditedLegs = mergeVetoedLegTargets(stage2UnauditedLegs, auditMeta.unauditedLegs);
                        }
                        if (typeof auditMeta.auditNote === 'string' && auditMeta.auditNote.trim()) {
                            stage2AuditNote = auditMeta.auditNote.trim();
                        }
                    }
                    for (const rowList of [(cr as any).approvedRowIds, (cr as any).approvedRows]) {
                        if (!Array.isArray(rowList)) continue;
                        for (const row of rowList) {
                            const normRow = String(row || '').trim().toUpperCase();
                            if (/^R\d+$/.test(normRow) && !stage2CriticApprovedRows.includes(normRow)) {
                                stage2CriticApprovedRows.push(normRow);
                            }
                        }
                    }
                    const crVetoedLegs = Array.isArray((cr as any).vetoedLegs) ? (cr as any).vetoedLegs : [];
                    const crVetoedClaims = Array.isArray((cr as any).vetoedClaims) ? (cr as any).vetoedClaims : [];
                    const blanketCheck = detectUncitedBlanketCriticVeto({
                        report: cr as Record<string, any>,
                        vetoedLegs: crVetoedLegs,
                        vetoedClaims: crVetoedClaims,
                        hasDeterministicFailures: stage2CriticAuditFailed || crVetoedLegs.length > 0 || crVetoedClaims.length > 0,
                        criticSkippedAudit: Boolean(auditMeta?.criticSkippedAudit)
                    });
                    if (blanketCheck.isUncitedBlanketVeto && stage1HadProposedPicks) {
                        const rawVerdictText = String((cr as any).verdict || (cr as any).summary || (cr as any).analysis || '').trim();
                        console.warn(
                            `[CompilerHandoff] Blanket uncited Critic veto (${blanketCheck.reason}) with 0 cited legs; failing closed as NO PLAY: ${rawVerdictText.slice(0, 220)}`
                        );
                        context.addEvent({
                            agentRole: 'Compiler Handoff',
                            action: 'Blanket Critic Veto — Fail Closed (NO PLAY)',
                            modelName: 'DeterministicGuard',
                            prompt: `reason=${blanketCheck.reason}`,
                            output: { rawVerdictText, vetoedLegs: 0, criticApproved: false }
                        });
                        stage2CriticApproved = false;
                        stage2CriticBlanketVeto = true;
                    }
                    if (Array.isArray((cr as any).flags)) {
                        for (const flag of (cr as any).flags) {
                            const s = String(flag || '').trim();
                            if (s && !stage2CriticFlags.includes(s)) stage2CriticFlags.push(s);
                        }
                    }
                    const verdictStr = typeof (cr as any).verdict === 'string' ? (cr as any).verdict.trim() : '';
                    const explicitVetoVerdict = /^(?:veto|vetoed|reject|rejected|fail|failed)$/i.test(verdictStr);
                    const explicitApproveVerdict = /^(?:approve|approved|pass|passed|accept|accepted)$/i.test(verdictStr);
                    if (cr && (cr.pass === false || (cr as any).criticApproved === false || (explicitVetoVerdict && cr.pass !== true && (cr as any).criticApproved !== true))) {
                        stage2CriticApproved = false;
                    } else if (cr && stage2CriticApproved === undefined && (cr.pass === true || (cr as any).criticApproved === true || explicitApproveVerdict)) {
                        stage2CriticApproved = true;
                    }
                    if (cr && cr.pass === false) {
                        const dedupedParts = dedupeVetoMessages([
                            typeof cr.feedback === 'string' ? cr.feedback : '',
                            typeof cr.verdict === 'string' ? cr.verdict : '',
                            typeof cr.summary === 'string' ? cr.summary : '',
                            typeof cr.analysis === 'string' ? cr.analysis : ''
                        ]);
                        if (dedupedParts.length > 0) {
                            stage2CriticVetoes.push(...dedupedParts);
                        } else if (Array.isArray(cr.flags) && cr.flags.length > 0) {
                            stage2CriticVetoes.push(cr.flags.join(', '));
                        }
                        if (Array.isArray((cr as any).vetoedLegs)) {
                            stage2VetoedLegs = mergeVetoedLegTargets(stage2VetoedLegs, (cr as any).vetoedLegs);
                        }
                        if (Array.isArray((cr as any).vetoedClaims)) {
                            stage2VetoedClaims = mergeVetoedClaims(stage2VetoedClaims, (cr as any).vetoedClaims);
                        }
                    }
                }
                for (const r of flatReports as any[]) {
                    if (!r || typeof r !== 'object') continue;
                    const seatLabel = String(r.role || r.seat || '').trim() || (isCriticSeat(r) ? 'Risk Critic' : 'Analyst');
                    if (isCriticSeat(r)) {
                        const isVeto = r.pass === false || r.criticApproved === false || String(r.verdict || '').toLowerCase() === 'veto' || r.criticBlanketVeto === true || isBlanketCriticScorecard(r.scorecard);
                        const rawCriticNote = typeof r.verdict === 'string' && r.verdict.trim()
                            ? r.verdict.trim()
                            : (typeof r.summary === 'string' && r.summary.trim() ? r.summary.trim() : '');
                        const cleanCriticNote = rawCriticNote
                            ? (dedupeVetoMessages([rawCriticNote]).join('; ') || rawCriticNote)
                            : '';
                        stageSeatScorecards.push({
                            seat: /critic/i.test(seatLabel) ? seatLabel : 'Risk Critic',
                            verdict: isVeto ? 'veto' : 'approve',
                            criticApproved: !isVeto,
                            wageringPass: Boolean(r.wageringPass ?? isVeto),
                            ...(cleanCriticNote ? { notes: cleanCriticNote } : {})
                        });
                    } else {
                        const picksCount = Array.isArray(r.picks)
                            ? r.picks.length
                            : (Array.isArray(r.scorecard?.picks)
                                ? r.scorecard.picks.length
                                : (Array.isArray(r.scorecard?.parlay?.rows) ? r.scorecard.parlay.rows.length : 0));
                        stageSeatScorecards.push({
                            seat: seatLabel,
                            verdict: picksCount > 0 ? 'propose' : 'pass',
                            picksCount,
                            ...(typeof r.summary === 'string' && r.summary.trim() ? { notes: r.summary.trim() } : {})
                        });
                    }
                }
                const paramCriticRes = (params as any)?.criticResult || (params as any)?.criticFeedback || (settings as any)?.criticResult;
                if (paramCriticRes) {
                    if (typeof paramCriticRes === 'string' && paramCriticRes.trim()) {
                        const trimmedParam = paramCriticRes.trim();
                        const dedupedParam = dedupeVetoMessages([trimmedParam]);
                        stage2CriticVetoes.push(...(dedupedParam.length > 0 ? dedupedParam : [trimmedParam]));
                        if (stage1HadProposedPicks && /\bno\s+fatal\b/i.test(trimmedParam) && !/\bR\d+\b/i.test(trimmedParam)) {
                            console.warn(`[CompilerHandoff] Contradictory "No fatal..." paramCriticRes without cited rows; failing closed as NO PLAY: ${trimmedParam.slice(0, 180)}`);
                            context.addEvent({
                                agentRole: 'Compiler Handoff',
                                action: 'Blanket Critic Veto — Fail Closed (NO PLAY)',
                                modelName: 'DeterministicGuard',
                                prompt: trimmedParam.slice(0, 220),
                                output: { rawVerdictText: trimmedParam, vetoedLegs: 0, criticApproved: false }
                            });
                            stage2CriticApproved = false;
                            stage2CriticBlanketVeto = true;
                        }
                    } else if (typeof paramCriticRes === 'object' && paramCriticRes.pass === false) {
                        const paramVetoedLegs = Array.isArray(paramCriticRes.vetoedLegs) ? paramCriticRes.vetoedLegs : [];
                        const paramVetoedClaims = Array.isArray(paramCriticRes.vetoedClaims) ? paramCriticRes.vetoedClaims : [];
                        const paramBlanket = detectUncitedBlanketCriticVeto({
                            report: paramCriticRes,
                            vetoedLegs: paramVetoedLegs,
                            vetoedClaims: paramVetoedClaims,
                            hasDeterministicFailures: paramVetoedLegs.length > 0 || paramVetoedClaims.length > 0
                        });
                        if (paramBlanket.isUncitedBlanketVeto && stage1HadProposedPicks) {
                            console.warn(`[CompilerHandoff] Blanket uncited paramCriticRes veto (${paramBlanket.reason}); failing closed as NO PLAY`);
                            context.addEvent({
                                agentRole: 'Compiler Handoff',
                                action: 'Blanket Critic Veto — Fail Closed (NO PLAY)',
                                modelName: 'DeterministicGuard',
                                prompt: `reason=${paramBlanket.reason}`,
                                output: { vetoedLegs: 0, criticApproved: false }
                            });
                            stage2CriticApproved = false;
                            stage2CriticBlanketVeto = true;
                        }
                        for (const rowList of [(paramCriticRes as any).approvedRowIds, (paramCriticRes as any).approvedRows]) {
                            if (!Array.isArray(rowList)) continue;
                            for (const row of rowList) {
                                const normRow = String(row || '').trim().toUpperCase();
                                if (/^R\d+$/.test(normRow) && !stage2CriticApprovedRows.includes(normRow)) {
                                    stage2CriticApprovedRows.push(normRow);
                                }
                            }
                        }
                        if (Array.isArray((paramCriticRes as any).flags)) {
                            for (const flag of (paramCriticRes as any).flags) {
                                const s = String(flag || '').trim();
                                if (s && !stage2CriticFlags.includes(s)) stage2CriticFlags.push(s);
                            }
                        }
                        const dedupedParts = dedupeVetoMessages([
                            typeof paramCriticRes.feedback === 'string' ? paramCriticRes.feedback : '',
                            typeof paramCriticRes.verdict === 'string' ? paramCriticRes.verdict : '',
                            typeof paramCriticRes.summary === 'string' ? paramCriticRes.summary : ''
                        ]);
                        if (dedupedParts.length > 0) stage2CriticVetoes.push(...dedupedParts);
                        if (Array.isArray(paramCriticRes.vetoedLegs)) {
                            stage2VetoedLegs = mergeVetoedLegTargets(stage2VetoedLegs, paramCriticRes.vetoedLegs);
                        }
                        if (Array.isArray(paramCriticRes.vetoedClaims)) {
                            stage2VetoedClaims = mergeVetoedClaims(stage2VetoedClaims, paramCriticRes.vetoedClaims);
                        }
                    }
                }

                const rawMorningGameBlackboard = isMorningJudgeRun ? (settings as any)?.morningGameBlackboard : undefined;
                if (rawMorningGameBlackboard && isUsableGameBlackboard(rawMorningGameBlackboard)) {
                    try {
                        addGameBlackboardEvidenceFacts(rawMorningGameBlackboard, {
                            reports: flatReports,
                            toolItems: allToolEvidenceItems,
                            dossiers: [curatedDossier, unifiedSlateDossier]
                        });
                    } catch (bbErr: any) {
                        console.warn('[GameBlackboard] evidence ingest skipped:', bbErr?.message || bbErr);
                    }
                }

                const managerSeatKey = (managerAgent as any).id || managerAgent.role;
                const managerFeedbackBudget = createSeatMemoryBudget(managerSeatKey, {
                    eventCount: Array.isArray(params.eventIds) ? params.eventIds.length : undefined,
                    runBudget: runMemoryBudget
                });
                const managerFeedbackNote = await getSeatFeedbackNote({
                    cortex: memoryCortex,
                    appId: targetAppId,
                    seat: managerSeatKey,
                    gameId: Array.isArray(params.eventIds) ? params.eventIds[0] : undefined,
                    domain: (settings as any)?.domain,
                    memoryBudget: managerFeedbackBudget,
                    disableCortexRead: disableMemoryRetrieval || isMorningJudgeRun
                }).catch(() => '');
                const synthesisResult = blackboard ? emptySynthesisResult() : compileSynthesisPrompt({
                    task,
                    rawInput: profilingResult.rawInput,
                    analysts,
                    managerAgent,
                    allAnalystReports: clusterResult.allAnalystReports,
                    clusterDigests: clusterResult.clusterDigests,
                    historicalContext,
                    workflowConsensus,
                    settings,
                    activeVariant,
                    context,
                    params,
                    bypassCache,
                    runBudget: runMemoryBudget,
                    memoryCaller: 'manager_critic_synthesis',
                    verifierEvidence,
                    ...(managerFeedbackNote ? { managerFeedbackNote } : {}),
                    ...(allToolCallTrace.length > 0 ? { toolCallTrace: allToolCallTrace } : {}),
                    ...(stage2VetoedLegs.length > 0 ? { vetoedLegs: stage2VetoedLegs } : {}),
                    ...(profilingResult.universalFramePromptBlock ? { universalFramePromptBlock: profilingResult.universalFramePromptBlock } : {}),
                    ...(personaPlan?.sharedDirectiveBlock ? { personaDirectiveBlock: personaPlan.sharedDirectiveBlock } : {}),
                    ...(distilledGuardrailsBlock ? { distilledGuardrailsBlock } : {}),
                    ...(controlPlanePromptBlock ? { controlPlanePromptBlock } : {}),
                    ...(unifiedSlateDossier ? { unifiedDossier: unifiedSlateDossier } : {})
                });

                workflowOriginalPromptTokens += synthesisResult.workflowOriginalPromptTokens;
                workflowCompressedPromptTokens += synthesisResult.workflowCompressedPromptTokens;
                workflowPromptTokensSaved += synthesisResult.workflowPromptTokensSaved;
                workflowDeduplicatedCount += synthesisResult.workflowDeduplicatedCount;

                const allPlaceholderOrDataRequest = flatReports.length > 0 && nonCriticReports.every(r =>
                    ((r as any)._placeholder === true && !(Array.isArray((r as any).picks) && (r as any).picks.length > 0))
                    || isDataRequest(r)
                );

                const coveredEventIds = new Set<string>();
                for (const r of flatReports) {
                    if (Array.isArray((r as any).coveredEventIds)) {
                        for (const id of (r as any).coveredEventIds) coveredEventIds.add(id);
                    }
                }
                const coveredEventIdsList = Array.from(coveredEventIds);
                const joinedToolEvidence = flatReports
                    .map((r: any) => {
                        const ev = typeof r?.toolEvidence === 'string' ? r.toolEvidence.trim() : '';
                        if (!ev) return '';
                        const label = r?.role || r?.seat || 'Analyst';
                        return `[${label}]\n${ev}`;
                    })
                    .filter(Boolean)
                    .join('\n\n');
                const hop1CuratedDossierEvidence = (
                    (curatedDossier && Array.isArray((curatedDossier as any).sections) ? (curatedDossier as any).sections : null) ??
                    (unifiedSlateDossier && Array.isArray(unifiedSlateDossier.sections) ? unifiedSlateDossier.sections : [])
                )
                    .map((sec: any) => {
                        const sum = typeof sec?.summary === 'string' ? sec.summary.trim() : '';
                        if (!sum) return '';
                        const evId = typeof sec?.event_id === 'string' ? sec.event_id.trim() : '';
                        return evId && !sum.includes(evId) ? `EVENT ${evId}\n${sum}` : sum;
                    })
                    .filter(Boolean)
                    .join('\n\n');
                const baseJoinedEvidence = [hop1CuratedDossierEvidence, joinedToolEvidence, calibrationBlock].filter(Boolean).join('\n\n');
                const verifierToolResults = [hop1CuratedDossierEvidence, verifierEvidence || baseJoinedEvidence]
                    .filter((part, idx, arr) => Boolean(part) && (idx === 0 || !arr[0].includes(part)))
                    .join('\n\n');

                if (synthesisResult.intelOnly === true && synthesisResult.reason === INTEL_ONLY_NO_PRICED_BOARD_ROWS_REASON) {
                    finalAnalysis = await executeManagerSynthesis(
                        managerAgent,
                        synthesisResult.effectiveDynamicPrompt,
                        context,
                        activeVariant,
                        bypassCache,
                        settings,
                        coveredEventIdsList,
                        { intelOnlyReason: synthesisResult.reason }
                    );
                } else if (allPlaceholderOrDataRequest) {
                    const criticParts: string[] = [];
                    for (const cr of criticReports) {
                        const s = typeof cr?.summary === 'string' ? cr.summary.trim() : '';
                        const insList = Array.isArray(cr?.insights)
                            ? cr.insights.map((x: any) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
                            : [];
                        const uniqueIns = insList.filter((line: string) => !s || !s.includes(line));
                        const combined = [s, ...uniqueIns].filter(Boolean).join(' ').trim();
                        if (combined) criticParts.push(combined);
                    }
                    const criticSummary = criticParts.join('\n').trim();
                    const firstCritic: any = criticReports[0];
                    const criticVerdict = firstCritic?.scorecard ?? firstCritic?.verdict ?? (firstCritic?.recommendation ? { recommendation: firstCritic.recommendation, summary: firstCritic.summary } : undefined);
                    const placeholderApproved = typeof firstCritic?.criticApproved === 'boolean'
                        ? firstCritic.criticApproved
                        : (typeof firstCritic?.pass === 'boolean' ? firstCritic.pass : false);
                    finalAnalysis = {
                        ui_title: 'Insufficient data',
                        picks: [],
                        reason: criticSummary || 'all seats requested data without actionable insights',
                        criticApproved: placeholderApproved,
                        wageringPass: true,
                        ...(criticSummary ? { summary: criticSummary, analysis: criticSummary } : {}),
                        ...(criticVerdict !== undefined ? { critic: criticVerdict } : {})
                    };
                } else {
                    try {
                        const marketToolRecords = flatReports
                            .flatMap((r: any) =>
                                Array.isArray(r?.marketToolRecords) && r.marketToolRecords.length > 0
                                    ? r.marketToolRecords
                                    : (Array.isArray(r?.toolEvidenceItems) ? r.toolEvidenceItems : [])
                            )
                            .filter((item: any) => item && item.tool === 'get_market_movement' && item.eventId);

                        if (guardedZeroPickShortCircuit) {
                            finalAnalysis = buildGuardedZeroPickFinalAnalysis();
                            context.addEvent({
                                agentRole: "System Orchestrator",
                                action: "Zero-Pick Short-Circuit — Critic and Manager Skipped",
                                modelName: "Local/DeterministicGuard",
                                prompt: "Both analyst seats (a1, a2) returned zero picks; verdict_v1 guarded short-circuit skipped Critic and Manager.",
                                output: { verdictV1: true, analystSeats: ["a1", "a2"], picks: 0, criticCalled: false, managerCalled: false },
                                durationMs: 0
                            });
                        } else if (blackboard && afternoonSeatScopeActive) {
                            // AFTERNOON_SEAT_SCOPE: analysts already saw the full board in the cluster.
                            // Critic sees only proposed legs; manager sees proposals + risks + scope + constraints.
                            const isCriticAgent = (a: any) => /critic|\brisk\b/i.test(String(a?.role || '')) || /critic|\brisk\b/i.test(String(a?.id || ''));
                            const proposerAgents = analysts.filter((a) => !isCriticAgent(a));
                            const criticAgent = dedicatedCriticAgent || analysts.find((a) => isCriticAgent(a)) || null;
                            const scopedPromptCap = (agent: any): number | undefined => {
                                if (!agent) return undefined;
                                const targets: Array<{ provider?: string; modelName?: string }> = [
                                    { provider: agent.provider, modelName: agent.modelName }
                                ];
                                const fallbacks = typeof agent.getFallbacks === 'function'
                                    ? agent.getFallbacks()
                                    : (Array.isArray(agent.fallbacks) ? agent.fallbacks : []);
                                if (Array.isArray(fallbacks)) targets.push(...fallbacks);
                                const caps = targets
                                    .map(t => seatBudget(t.provider, t.modelName).maxPromptChars)
                                    .filter((n): n is number => typeof n === 'number' && n > 0);
                                return caps.length > 0 ? Math.min(...caps) : undefined;
                            };
                            const seatScopeEventContext = buildSeatScopeEventContext(
                                (unifiedSlateDossier as any)?.entries || []
                            );
                            const round1Legs = collectProposedLegs({
                                scorecards: (blackboard.scorecards as any[]) || [],
                                citedRows: blackboard.citedRows || [],
                                data: data || '',
                                gameByRow: seatScopeEventContext.gameByRow,
                                dossierByEvent: seatScopeEventContext.dossierByEvent
                            });
                            const taskText = String(task || '');
                            const scopeMatch = taskText.match(/\b(\d+)\s*[- ]?leg\b/i);
                            const targetLegs = scopeMatch ? Math.max(1, Math.min(10, Number(scopeMatch[1]))) : 3;
                            const constraints = [
                                `Requested parlay scope: ${targetLegs} legs.`,
                                params.allowSameGame === true ? 'Same-game legs allowed.' : 'Same-game legs not allowed.',
                                params.allowParlay === false ? 'Parlays not allowed.' : 'Parlay allowed.',
                                'Only use legs from the supplied board rows.'
                            ];
                            const criticBaselinePrompt = renderCriticPrompt(blackboard as any, false);
                            const managerBaselinePrompt = renderScorecardManagerPrompt(blackboard as any);
                            let seatScopeMetrics: any;
                            if (!criticAgent || round1Legs.length === 0) {
                                const skipReason = !criticAgent ? 'no_critic_agent' : 'no_proposed_legs';
                                seatScopeSkippedNoLegs = skipReason === 'no_proposed_legs';
                                seatScopeMetrics = {
                                    criticPromptCharsBefore: criticBaselinePrompt.length,
                                    criticPromptCharsAfter: 0,
                                    managerPromptCharsBefore: managerBaselinePrompt.length,
                                    managerPromptCharsAfter: 0,
                                    callsWithoutSecondRound: 4,
                                    callsWithSecondRound: 8,
                                    secondRoundUsed: false,
                                    callLog: [],
                                    skipped: skipReason
                                };
                                const skipText = seatScopeSkippedNoLegs
                                    ? 'NO PLAY: no leg was proposed, so the Risk Critic was not called.'
                                    : 'Seat scope skipped: no critic seat configured.';
                                const skipDetail = `Deep verification skipped: ${skipReason} (${skipText})`;
                                finalAnalysis = {
                                    ui_title: seatScopeSkippedNoLegs ? 'NO PLAY — No Proposed Legs' : 'No play',
                                    picks: [],
                                    legs: [],
                                    reason: skipText,
                                    summary: skipText,
                                    analysis: skipText,
                                    pass: true,
                                    status: 'no_play',
                                    wageringPass: true,
                                    verified: false,
                                    verificationSkipped: true,
                                    verificationSkipReason: skipReason,
                                    verification: {
                                        success: false,
                                        skipped: true,
                                        skipReason,
                                        detail: skipDetail,
                                        reasons: [skipDetail]
                                    },
                                    seat_scope_metrics: seatScopeMetrics
                                };
                                context.addEvent({
                                    agentRole: 'Verification Pipeline',
                                    action: 'Deep Verification Skipped',
                                    modelName: 'Local/SeatScopeVerifier',
                                    prompt: skipDetail,
                                    output: { skipReason, detail: skipDetail, seatScopeSkipped: skipReason },
                                    durationMs: 0
                                });
                            } else {
                                let seatScopeLastSeat: 'critic' | 'manager' | null = null;
                                const runSeat = async (args: { seat: 'critic' | 'manager'; systemInstruction: string; prompt: string; round: number }) => {
                                    seatScopeLastSeat = args.seat;
                                    const agent = args.seat === 'critic' ? criticAgent : managerAgent;
                                    agent.setSystemInstruction(args.systemInstruction);
                                    return agent.run(args.prompt, context, {
                                        bypassCache,
                                        responseMimeType: 'application/json',
                                        temperature: 0
                                    });
                                };
                                let result: Awaited<ReturnType<typeof runSeatScopedSynthesis>> | null = null;
                                try {
                                    result = await runSeatScopedSynthesis({
                                        targetLegs,
                                        constraints,
                                        round1Legs,
                                        criticAgentId: (criticAgent as any).id || criticAgent.role,
                                        managerAgentId: (managerAgent as any).id || managerAgent.role,
                                        runSeat,
                                        fullBoardText: blackboard.board || data || '',
                                        latestPriceForRow: (row: string) =>
                                            priceFromLiveLines(
                                                {
                                                    liveBoardData: params.afternoonLiveBoardData,
                                                    data: data || ''
                                                },
                                                row
                                            ),
                                        baselineCriticPromptChars: criticBaselinePrompt.length,
                                        baselineManagerPromptChars: managerBaselinePrompt.length,
                                        historicalContext: rawHistoricalContext || historicalContext,
                                        criticPromptMaxChars: scopedPromptCap(criticAgent),
                                        managerPromptMaxChars: scopedPromptCap(managerAgent),
                                        runAnalystRound2: async (gapPrompt: string) => {
                                            const gapLegs: any[] = [];
                                            for (const analyst of proposerAgents) {
                                                const raw = await analyst.run(gapPrompt, context, {
                                                    bypassCache,
                                                    responseMimeType: 'application/json'
                                                });
                                                const parsed = parseJsonObjectFromText(raw);
                                                if (!parsed) continue;
                                                const sc = {
                                                    ...parsed,
                                                    seat: (analyst as any).id || analyst.role,
                                                    role: analyst.role
                                                };
                                                const found = collectProposedLegs({
                                                    scorecards: [sc],
                                                    citedRows: blackboard.citedRows || [],
                                                    data: data || '',
                                                    gameByRow: seatScopeEventContext.gameByRow,
                                                    dossierByEvent: seatScopeEventContext.dossierByEvent
                                                });
                                                for (const leg of found) {
                                                    gapLegs.push({ ...leg, round: 2 });
                                                }
                                            }
                                            return gapLegs;
                                        }
                                    });
                                } catch (err: any) {
                                    if (seatScopeLastSeat !== 'critic') throw err;
                                    // Fail closed only when every provider in the critic chain failed.
                                    const errMsg = String(err?.message || err || 'all providers failed');
                                    finalAnalysis = {
                                        ui_title: 'NO PLAY — Risk Critic Unavailable',
                                        picks: [],
                                        legs: [],
                                        reason: `NO PLAY: Risk Critic unavailable — every provider in the chain failed. ${errMsg}`,
                                        summary: 'NO PLAY: Risk Critic unavailable.',
                                        analysis: 'NO PLAY: Risk Critic unavailable.',
                                        pass: true,
                                        status: 'no_play',
                                        wageringPass: true,
                                        criticApproved: false,
                                        criticStatus: 'unavailable',
                                        criticUnavailable: true,
                                        finalOutcome: 'critic_unavailable'
                                    };
                                }
                                if (result) {
                                    seatScopeMetrics = result.metrics;
                                    finalAnalysis = result.finalAnalysis;
                                    finalAnalysis.seat_scope_metrics = seatScopeMetrics;
                                    seatScopeCriticSuccess = result.criticRisks !== null;
                                    if (result.criticRisks !== null) {
                                        const seatScopePicks = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
                                        stage2CriticApproved = seatScopePicks.length > 0;
                                        for (const leg of Array.isArray(result.criticRisks.legs) ? result.criticRisks.legs : []) {
                                            const rowId = String((leg as any)?.row ?? '').trim().toUpperCase();
                                            if (/^R\d+$/.test(rowId) && !stage2CriticApprovedRows.includes(rowId)) {
                                                stage2CriticApprovedRows.push(rowId);
                                            }
                                        }
                                    }
                                    if (finalAnalysis.verified === true) {
                                        context.addEvent({
                                            agentRole: 'Verification Pipeline',
                                            action: 'Deep Verification Passed',
                                            modelName: 'Local/SeatScopeVerifier',
                                            prompt: String(finalAnalysis.verification?.detail || 'Seat-scoped critic and manager pass verified.'),
                                            output: {
                                                verified: true,
                                                method: finalAnalysis.verification?.method || 'seat_scoped_critic_manager',
                                                picks: Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks.length : 0,
                                                detail: finalAnalysis.verification?.detail
                                            },
                                            durationMs: 0
                                        });
                                    }
                                    const criticLessons = seatScopeMetrics.criticLessons;
                                    const criticLessonNote = criticLessons
                                        ? `; critic ran with ${criticLessons.keptLessons} of ${criticLessons.totalLessons} lessons${criticLessons.droppedLessons > 0 ? ` (dropped: ${criticLessons.droppedLessonIds.join(', ') || criticLessons.droppedLessons})` : ''}`
                                        : '';
                                    const criticCoreFit = seatScopeMetrics.criticCoreFit;
                                    const criticCoreNote = criticCoreFit && criticCoreFit.tier !== 'full'
                                        ? `; critic core trimmed (${criticCoreFit.tier}): ${criticCoreFit.originalChars} -> ${criticCoreFit.fittedChars} chars (capped: ${criticCoreFit.cappedFields.join(', ')})`
                                        : '';
                                    context.addEvent({
                                        agentRole: 'System Orchestrator',
                                        action: 'Seat Scope Synthesis',
                                        modelName: 'Local/SeatScope',
                                        prompt: `Seat scope: critic prompt ${seatScopeMetrics.criticPromptCharsBefore} -> ${seatScopeMetrics.criticPromptCharsAfter} chars; manager prompt ${seatScopeMetrics.managerPromptCharsBefore} -> ${seatScopeMetrics.managerPromptCharsAfter} chars; second round: ${seatScopeMetrics.secondRoundUsed ? 'yes' : 'no'}${criticCoreNote}${criticLessonNote}`,
                                        output: seatScopeMetrics,
                                        durationMs: 0
                                    });
                                }
                            }
                        } else if (blackboard) {
                            // R2-S4/S5: critic + manager see the brief, the scorecards and citedRows only (never the full data).
                            // The critic runs when deep analysis is on (same gate as the verification critic).
                            finalAnalysis = await executeScorecardSynthesis({
                                blackboard,
                                managerAgent,
                                analysts,
                                dedicatedCriticAgent,
                                runCritic: deepAnalysisRequested && stage1HadProposedPicks,
                                context,
                                activeVariant,
                                bypassCache,
                                settings,
                                onStage: params.onStage,
                                ...(afternoonCriticLegScopeActive ? { criticPromptScope: 'proposed_legs' as const } : {})
                            });
                        } else if (deepAnalysisRequested && (analysts.length > 0 || dedicatedCriticAgent)) {
                            const activeIdsForVerification = hop1Plan?.active_event_ids ?? params.eventIds;
                            const verificationResult = await runDeepAnalysisVerification({
                                task,
                                rawInput: profilingResult.rawInput,
                                effectiveDynamicPrompt: synthesisResult.effectiveDynamicPrompt,
                                ...(synthesisResult.fullBoardPromptPages && synthesisResult.fullBoardPromptPages.length > 1
                                    ? { fullBoardPromptPages: synthesisResult.fullBoardPromptPages }
                                    : {}),
                                ...(synthesisResult.fullBoardSharedFrame ? { fullBoardSharedFrame: synthesisResult.fullBoardSharedFrame } : {}),
                                ...(synthesisResult.fullBoardPageSpecs && synthesisResult.fullBoardPageSpecs.length > 1
                                    ? { fullBoardPageSpecs: synthesisResult.fullBoardPageSpecs }
                                    : {}),
                                ...(unifiedSlateDossier?.entries?.length ? { fullBoardEntries: unifiedSlateDossier.entries } : {}),
                                ...(unifiedSlateDossier ? { unifiedDossier: unifiedSlateDossier } : {}),
                                effectiveCompiledReports: synthesisResult.effectiveCompiledReports,
                                effectiveHistoricalContext: synthesisResult.effectiveHistoricalContext,
                                ...(controlPlanePromptBlock ? { controlPlanePromptBlock } : {}),
                                managerAgent,
                                analysts,
                                dedicatedCriticAgent,
                                context,
                                settings,
                                coveredEventIds: coveredEventIdsList,
                                ...(typeof params.allowSameGame === 'boolean' ? { allowSameGame: params.allowSameGame } : {}),
                                ...(Array.isArray(params.sgpEventIds) ? { sgpEventIds: params.sgpEventIds } : {}),
                                toolRegistry,
                                runBudget: runMemoryBudget,
                                memoryCaller: 'deep_verification',
                                memoryCortex,
                                targetAppId,
                                disableMemoryRetrieval,
                                domain: (settings as any)?.domain,
                                workflowId: (context as any)?.id,
                                memoryBudget: createSeatMemoryBudget(managerSeatKey, {
                                    eventCount: Array.isArray(activeIdsForVerification) ? activeIdsForVerification.length : undefined,
                                    runBudget: runMemoryBudget
                                }),
                                queryCache: globalGameQueryCache,
                                ...(Array.isArray(activeIdsForVerification) ? { activeEventIds: activeIdsForVerification } : {}),
                                ...(marketToolRecords.length > 0 ? { marketToolRecords } : {}),
                                ...(allToolCallTrace.length > 0 ? { toolCallTrace: allToolCallTrace } : {}),
                                ...(stage2CriticVetoes.length > 0 ? { criticVetoes: stage2CriticVetoes } : {}),
                                ...(stage2VetoedLegs.length > 0 ? { vetoedLegs: stage2VetoedLegs } : {}),
                                ...(stage2VetoedClaims.length > 0 ? { vetoedClaims: stage2VetoedClaims } : {}),
                                ...(stageSeatScorecards.length > 0 ? { seatScorecards: stageSeatScorecards } : {}),
                                ...(stageSpecialistPicks.length > 0 ? { specialistPicks: stageSpecialistPicks } : {}),
                                ...(stage1HadProposedPicks ? { hadProposedPicks: true } : {}),
                                ...(stage2CriticApprovedRows.length > 0 ? { approvedRowIds: stage2CriticApprovedRows } : {}),
                                ...(stage2CriticAuditFailed ? { criticAuditFailed: true } : {}),
                                ...(stage2CriticBlanketVeto ? { criticBlanketVeto: true } : {}),
                                ...(typeof stage2CriticApproved === 'boolean' ? { criticVerdictApproved: stage2CriticApproved } : {}),
                                ...(verifierToolResults ? { toolResults: verifierToolResults } : {}),
                                ...(allToolEvidenceItems.length > 0 ? { toolEvidenceItems: allToolEvidenceItems } : {}),
                                ...(synthesisResult.appComputedCounts ? { appComputedCounts: synthesisResult.appComputedCounts } : {}),
                                ...(params.callerScorecards ? { callerScorecards: params.callerScorecards } : {}),
                                ...(contrastiveTwinCounts
                                    ? { lossTwins: contrastiveTwinCounts.losses, winTwins: contrastiveTwinCounts.wins }
                                    : {})
                            });
                            finalAnalysis = verificationResult.finalAnalysis;
                            workflowLifecycleResult = verificationResult.lifecycleResult;
                            if (Array.isArray(workflowLifecycleResult?.verifiedEventIds)) {
                                for (const evId of workflowLifecycleResult.verifiedEventIds) {
                                    if (evId && !coveredEventIdsList.includes(evId)) {
                                        coveredEventIdsList.push(evId);
                                    }
                                }
                            }
                        } else {
                            const availableTools = toolRegistry
                                ? ['get_matchup_fundamentals', 'get_injury_and_roster_delta', 'get_market_movement'].filter(t => toolRegistry.has(t))
                                : undefined;
                            finalAnalysis = await executeManagerSynthesis(
                                managerAgent,
                                synthesisResult.effectiveDynamicPrompt,
                                context,
                                activeVariant,
                                bypassCache,
                                settings,
                                coveredEventIdsList,
                                {
                                    toolResults: verifierToolResults,
                                    ...(marketToolRecords.length > 0 ? { marketToolRecords } : {}),
                                    criticVetoes: stage2CriticVetoes,
                                    ...(stage2VetoedLegs.length > 0 ? { vetoedLegs: stage2VetoedLegs } : {}),
                                    ...(stage2VetoedClaims.length > 0 ? { vetoedClaims: stage2VetoedClaims } : {}),
                                    ...(stageSeatScorecards.length > 0 ? { seatScorecards: stageSeatScorecards } : {}),
                                    ...(stageSpecialistPicks.length > 0 ? { specialistPicks: stageSpecialistPicks } : {}),
                                    ...(synthesisResult.effectiveCompiledReports ? { compiledReportsText: synthesisResult.effectiveCompiledReports } : {}),
                                    ...(contrastiveTwinCounts
                                        ? { lossTwins: contrastiveTwinCounts.losses, winTwins: contrastiveTwinCounts.wins }
                                        : {}),
                                    ...(stage2CriticAuditFailed ? { criticAuditFailed: true } : {}),
                                    ...(stage2CriticBlanketVeto ? { criticBlanketVeto: true } : {}),
                                    ...(stage2CriticApprovedRows.length > 0 ? { approvedRowIds: stage2CriticApprovedRows } : {}),
                                    ...(stage2UnauditedLegs.length > 0 ? { unauditedLegs: stage2UnauditedLegs } : {}),
                                    ...(stage1HadProposedPicks ? { hadProposedPicks: true } : {}),
                                    ...(typeof stage2CriticApproved === 'boolean' ? { criticVerdictApproved: stage2CriticApproved } : {}),
                                    ...(stage2AuditNote ? { auditNote: stage2AuditNote } : {}),
                                    rawBoard: profilingResult.rawInput,
                                    ...(synthesisResult.fullBoardPromptPages && synthesisResult.fullBoardPromptPages.length > 1
                                        ? { promptPages: synthesisResult.fullBoardPromptPages }
                                        : {}),
                                    ...(synthesisResult.fullBoardSharedFrame ? { sharedFrame: synthesisResult.fullBoardSharedFrame } : {}),
                                    ...(synthesisResult.fullBoardPageSpecs && synthesisResult.fullBoardPageSpecs.length > 1
                                        ? {
                                            pageSpecs: synthesisResult.fullBoardPageSpecs,
                                            pageHeaders: consensusSlateHeaders,
                                            pageEntries: buildFullBoardEntries(consensusSlateHeaders, unifiedSlateDossier?.entries),
                                            composePagePrompt: composePagedManagerBoardPrompt,
                                        }
                                        : {}),
                                    ...(allToolCallTrace.length > 0 ? { toolCallTrace: allToolCallTrace } : {}),
                                    ...(availableTools && availableTools.length > 0 ? { availableTools } : {}),
                                    ...(Array.isArray(hop1Plan?.active_event_ids ?? params.eventIds)
                                        ? { activeEventIds: hop1Plan?.active_event_ids ?? params.eventIds }
                                        : {}),
                                    memoryCortex,
                                    appId: targetAppId,
                                    workflowId: (context as any)?.id,
                                    domain: (settings as any)?.domain,
                                    memoryBudget: createSeatMemoryBudget(managerSeatKey, { runBudget: runMemoryBudget }),
                                    disableCortexRead: disableMemoryRetrieval || isMorningJudgeRun
                                }
                            );
                            if (callerRuleset.hasScorecards && finalAnalysis && Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
                                const scGuardRes = enforceCallerScorecardGuardrails(finalAnalysis, callerRuleset, {
                                    headers: consensusSlateHeaders,
                                    slateText: profilingResult.rawInput || task,
                                    seatScorecards: stageSeatScorecards,
                                    vetoTexts: stage2CriticVetoes
                                });
                                if (scGuardRes.audit.applied) {
                                    context.addEvent({
                                        agentRole: 'Caller Scorecard Guardrail',
                                        action: `Caller Scorecard Guardrail Enforced (${scGuardRes.audit.outcome})`,
                                        modelName: 'DeterministicGuard',
                                        prompt: scGuardRes.audit.summary,
                                        output: scGuardRes.audit,
                                        durationMs: 0
                                    });
                                }
                            }
                        }

                        if (coveredEventIdsList.length > 0 && finalAnalysis && Array.isArray(finalAnalysis.picks)) {
                            const slateHeaders = parseGameHeaders(data || profilingResult.rawInput);
                            const originalCount = finalAnalysis.picks.length;
                            finalAnalysis.picks = filterPicksByCoverage(finalAnalysis.picks, coveredEventIdsList, slateHeaders);
                            if (finalAnalysis.picks.length === 0 && originalCount > 0) {
                                finalAnalysis.ui_title = 'Insufficient data';
                                finalAnalysis.reason = 'no picks with specialist coverage';
                                finalAnalysis.criticApproved = false;
                                finalAnalysis.wageringPass = true;
                                stripContradictoryWagerProseOnPass(finalAnalysis);
                            }
                        }
                    } catch (managerErr: any) {
                        // PS1: the whole manager chain failed. Return the best analyst output as a partial answer.
                        // Applies to chat AND morning runs (Architect decision 2026-10-16).
                        const best = pickBestAnalystOutput(clusterResult.allAnalystReports, analysts);
                        if (!best) {
                            throw managerErr;
                        }
                        if ((managerErr as any)?.code === 'manager_page_budget' || /no valid page plan fit provider budget/i.test(String(managerErr?.message || ''))) {
                            throw managerErr;
                        }
                        managerFailed = true;
                        recordDegraded(context, managerAgent.id || 'manager');
                        const isBettingPartial =
                            (settings as any)?.responseSchema === 'morning_judge' ||
                            (params as any)?.originApp === 'duelodds' ||
                            (params as any)?.callerAppId === 'duelodds' ||
                            (params as any)?.appId === 'duelodds' ||
                            (params as any)?.isBettingRun === true ||
                            stage1HadProposedPicks ||
                            criticReports.length > 0;
                        const criticRan = criticReports.length > 0 || Boolean(paramCriticRes);
                        const criticExplicitlyPassed =
                            criticReports.some((cr: any) => cr && (cr.pass === true || cr.criticApproved === true)) ||
                            (paramCriticRes && typeof paramCriticRes === 'object' && (paramCriticRes.pass === true || paramCriticRes.criticApproved === true));
                        const criticExplicitlyFailed =
                            stage2CriticAuditFailed ||
                            criticReports.some((cr: any) => cr && (cr.pass === false || cr.criticApproved === false)) ||
                            (paramCriticRes && typeof paramCriticRes === 'object' && paramCriticRes.pass === false);
                        const criticPassed = criticRan && criticExplicitlyPassed && !criticExplicitlyFailed;
                        finalAnalysis = buildPartialFinalAnalysis(
                            best,
                            getDegraded(context),
                            isBettingPartial
                                ? {
                                    isBettingRun: true,
                                    criticRan,
                                    criticPassed,
                                    criticApproved: criticPassed,
                                    vetoedLegs: stage2VetoedLegs,
                                    vetoTexts: stage2CriticVetoes,
                                    seatScorecards: stageSeatScorecards,
                                    allAnalystReports: clusterResult.allAnalystReports
                                }
                                : undefined
                        );
                        context.addEvent({
                            agentRole: 'Partial Result Fallback',
                            action: 'Manager Chain Exhausted',
                            modelName: 'Local/PartialResult',
                            prompt: `Manager chain failed; returning best analyst output from ${best.role} (${best.provider}) as a partial result.`,
                            error: managerErr?.message || String(managerErr),
                            output: {
                                degraded: getDegraded(context),
                                ...(managerErr?.outcome ? { outcome: managerErr.outcome } : {})
                            },
                            durationMs: 0
                        });
                    }
                }
            }

            if (scorecardMode && blackboard) {
                const scCritic = (blackboard as any)?.critic;
                if (scCritic) {
                    if (scCritic.unstructured) {
                        stage2CriticAuditFailed = true;
                        stage2CriticApproved = false;
                        const criticText = String(scCritic.text || '').trim();
                        if (criticText) stage2CriticVetoes.push(criticText);
                    } else if (isBlanketCriticScorecard(scCritic)) {
                        stage2CriticApproved = false;
                        stage2CriticBlanketVeto = true;
                        stage2CriticVetoes.push('Risk Critic issued a blanket NO PLAY veto with no approved picks.');
                    } else {
                        stage2CriticApproved = true;
                        for (const rowId of extractCriticScorecardApprovedRowIds(scCritic)) {
                            if (!stage2CriticApprovedRows.includes(rowId)) {
                                stage2CriticApprovedRows.push(rowId);
                            }
                        }
                    }
                    const criticNoPlay = Boolean(scCritic.unstructured) || isBlanketCriticScorecard(scCritic);
                    stageSeatScorecards.push({
                        seat: /critic/i.test(String(scCritic.seat || '')) ? String(scCritic.seat) : 'Risk Critic',
                        verdict: criticNoPlay ? 'veto' : 'approve',
                        criticApproved: !criticNoPlay,
                        wageringPass: criticNoPlay,
                        ...(typeof scCritic.key_risk === 'string' && scCritic.key_risk.trim()
                            ? { notes: scCritic.key_risk.trim() }
                            : (scCritic.unstructured && scCritic.text ? { notes: String(scCritic.text).trim() } : {}))
                    });
                } else if (deepAnalysisRequested && !guardedZeroPickShortCircuit && !seatScopeSkippedNoLegs && !(afternoonSeatScopeActive && seatScopeCriticSuccess)) {
                    // L87: a critic seat can run inside the analyst cluster and land in blackboard.scorecards
                    // without setting blackboard.critic (e.g. both proposer seats failed). Treat that parsed
                    // critic scorecard as a healthy critic instead of an audit failure.
                    let parsedCriticScorecard = ((blackboard as any).scorecards || []).find((sc: any) =>
                        sc &&
                        typeof sc === 'object' &&
                        !sc.unstructured &&
                        (isCriticSeatLabel(sc.seat) || isCriticSeatLabel(sc.role))
                    );
                    if (parsedCriticScorecard) {
                        const criticSignalGuard = filterCriticScorecardBySideSignals(
                            parsedCriticScorecard,
                            (blackboard as any).board || (blackboard as any).brief || String(data || ''),
                            { ...((blackboard as any).boardHeaders ? { headers: (blackboard as any).boardHeaders } : {}) }
                        );
                        if (criticSignalGuard.applied) parsedCriticScorecard = criticSignalGuard.scorecard;
                        const criticNoPlay = isBlanketCriticScorecard(parsedCriticScorecard);
                        stage2CriticApproved = !criticNoPlay;
                        stage2CriticBlanketVeto = criticNoPlay;
                        if (criticNoPlay) {
                            stage2CriticVetoes.push('Risk Critic issued a blanket NO PLAY veto with no approved picks.');
                        } else {
                            for (const rowId of extractCriticScorecardApprovedRowIds(parsedCriticScorecard)) {
                                if (!stage2CriticApprovedRows.includes(rowId)) {
                                    stage2CriticApprovedRows.push(rowId);
                                }
                            }
                        }
                    } else {
                        stage2CriticAuditFailed = true;
                        stage2CriticApproved = false;
                    }
                }
            }

            if (
                finalAnalysis &&
                typeof finalAnalysis === 'object' &&
                !isMorningJudgeRun &&
                typeof finalAnalysis.verified !== 'boolean'
            ) {
                const skipReason = !deepAnalysisRequested
                    ? 'deep_analysis_disabled'
                    : (guardedZeroPickShortCircuit ? 'zero_pick_short_circuit' : 'deep_verification_not_run');
                const skipDetail = `Deep verification skipped: ${skipReason}.`;
                finalAnalysis.verified = false;
                finalAnalysis.verificationSkipped = true;
                finalAnalysis.verificationSkipReason = skipReason;
                finalAnalysis.verification = {
                    success: false,
                    skipped: true,
                    skipReason,
                    detail: skipDetail,
                    reasons: [skipDetail]
                };
                context.addEvent({
                    agentRole: 'Verification Pipeline',
                    action: 'Deep Verification Skipped',
                    modelName: 'Local/DeterministicVerifier',
                    prompt: skipDetail,
                    output: { skipReason, detail: skipDetail },
                    durationMs: 0
                });
            }

            attachInterimDigests(finalAnalysis, clusterResult.latestClusterDigests);

            // Step 7: Learning & Telemetry Pipeline
            const learningResult = await runLearningPipeline({
                task,
                data,
                finalAnalysis,
                context,
                // The local flag also covers preloaded context, which is an
                // implicit read/write bypass. Do not let the original params
                // reopen the write path.
                params: { ...params, bypassCache },
                settings,
                activeVariant,
                activeExperiment,
                workflowStartTime,
                complexity,
                workflowLifecycleResult,
                analysts,
                managerAgent,
                memoryCortex,
                targetAppId,
                cacheKey,
                cacheQuery,
                agentConfigVersion,
                tieredCacheEnabled,
                profilingEnabled: settings?.profilingSettings?.enabled !== false,
                coordinationEnabled,
                workflowTotalTokens: profilingResult.totalTokens,
                workflowPromptTokensSaved,
                workflowOriginalPromptTokens,
                workflowCompressedPromptTokens,
                workflowDeduplicatedCount,
                workflowSchedulingResult: clusterResult.workflowSchedulingResult,
                workflowHierarchyMetrics: clusterResult.workflowHierarchyMetrics,
                latestClusterDigests: clusterResult.latestClusterDigests,
                workflowDecompositionPlan: profilingResult.workflowDecompositionPlan,
                parametersUsed: learningRun.parametersUsed,
                proposedParameters: learningRun.proposedParameters,
                promotionEnabled: learningRun.promotionEnabled
            });

            const degraded = getDegraded(context);
            let status: SwarmRunStatus = managerFailed ? 'partial' : 'complete';

            const toolsCalled = new Set<string>();
            if (params.preloadedGameContext) {
                toolsCalled.add('read_game_context_v1');
            }
            if (curatedDossier?.sections) {
                for (const sec of curatedDossier.sections) {
                    if (sec.tool) toolsCalled.add(sec.tool);
                }
            }
            for (const ev of context.events) {
                const anyEv = ev as any;
                if (anyEv.tool) toolsCalled.add(anyEv.tool);
                if (anyEv.output?.tool) toolsCalled.add(anyEv.output.tool);
            }
            const toolsCalledList = Array.from(toolsCalled);
            if (!curatedDossier && (isTwoHopSlateRun || hop1Plan)) {
                curatedDossier = {
                    mode: 'two-hop-slate',
                    active_event_ids: hop1Plan?.active_event_ids || params.eventIds || [],
                    sections: [],
                    tool_call_trace: [],
                    seat_visibility: clusterResult.seatVisibility || [],
                    markdown: '',
                    tokenEstimate: 0,
                    totalDurationMs: 0
                };
                params.curatedDossier = curatedDossier;
                params.onStage?.({
                    stage: 'curated_dossier',
                    dossier: curatedDossier
                });
            }
            const resolvedFinalSeatVisibility = Array.isArray(curatedDossier?.seat_visibility) && curatedDossier.seat_visibility.length > 0
                ? curatedDossier.seat_visibility
                : (Array.isArray(finalAnalysis?.curatedDossier?.seat_visibility)
                    ? finalAnalysis.curatedDossier.seat_visibility
                    : []);

            const hop1ToolsMs = typeof curatedDossier?.totalDurationMs === 'number' && Number.isFinite(curatedDossier.totalDurationMs)
                ? Math.max(0, Math.round(curatedDossier.totalDurationMs))
                : undefined;
            const diagnostics = buildCompactRunDiagnostics({
                events: context.events,
                totalMs: Math.max(0, Date.now() - workflowStartTime),
                ...(hop1ToolsMs !== undefined ? { hop1ToolsMs } : {})
            });
            const seatModelSummary = buildSeatModelSummary(diagnostics);
            if (diagnostics.timeoutSummary && diagnostics.timeoutSummary !== '[Timeout Summary] none') {
                console.warn(diagnostics.timeoutSummary);
                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Run Timeout Summary',
                    modelName: 'Local/DeterministicMetrics',
                    prompt: diagnostics.timeoutSummary,
                    output: { timeoutSummary: diagnostics.timeoutSummary },
                    durationMs: 0
                });
            }
            const afternoonBaseMetrics = params.afternoonMorningBase
                ? buildAfternoonDrilldownMetrics(context.events as any, params.afternoonMorningBase)
                : undefined;
            if (afternoonBaseMetrics) {
                diagnostics.afternoonBase = afternoonBaseMetrics;
                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Afternoon Morning Base Metrics',
                    modelName: 'Local/DeterministicMetrics',
                    prompt: `Afternoon morning-base prompt ${afternoonBaseMetrics.promptCharsBefore} -> ${afternoonBaseMetrics.promptCharsAfter} chars; ${afternoonBaseMetrics.drilldownCallsTotal} drill-down call(s)`,
                    output: afternoonBaseMetrics,
                    durationMs: 0
                });
            }

            if (finalAnalysis && typeof finalAnalysis === 'object') {
                finalAnalysis.tools_called = [...toolsCalledList];
                finalAnalysis.diagnostics = diagnostics;
                if (afternoonBaseMetrics) finalAnalysis.afternoon_base_metrics = afternoonBaseMetrics;
                if (evidencePlanList.length > 0) {
                    finalAnalysis.evidencePlans = evidencePlanList;
                    if (evidencePlanList.length === 1) finalAnalysis.evidencePlan = evidencePlanList[0];
                }
                if (hop1Plan && finalAnalysis.hop1Plan === undefined) {
                    finalAnalysis.hop1Plan = hop1Plan;
                }
                if (curatedDossier) {
                    finalAnalysis.curatedDossier = finalAnalysis.curatedDossier && typeof finalAnalysis.curatedDossier === 'object'
                        ? {
                            ...curatedDossier,
                            ...finalAnalysis.curatedDossier,
                            seat_visibility: resolvedFinalSeatVisibility.length > 0
                                ? resolvedFinalSeatVisibility
                                : (finalAnalysis.curatedDossier.seat_visibility || [])
                        }
                        : curatedDossier;
                }
                if (resolvedFinalSeatVisibility.length > 0 && !Array.isArray(finalAnalysis.seat_visibility)) {
                    finalAnalysis.seat_visibility = resolvedFinalSeatVisibility;
                }
                const morningCriticVetoBindingEnabled =
                    isMorningJudgeRun &&
                    ((settings as any)?.morningCriticVetoBinding === true || isMorningCriticVetoBindingEnabled());
                if (morningCriticVetoBindingEnabled && finalAnalysis && typeof finalAnalysis === 'object') {
                    if (stage2CriticVetoes.length > 0) finalAnalysis.criticVetoes = stage2CriticVetoes;
                    if (stage2VetoedLegs.length > 0) finalAnalysis.vetoedLegs = stage2VetoedLegs;
                    if (stage2VetoedClaims.length > 0) finalAnalysis.vetoedClaims = stage2VetoedClaims;
                    if (stage2CriticFlags.length > 0) finalAnalysis.criticFlags = stage2CriticFlags;
                    if (typeof stage2CriticApproved === 'boolean') finalAnalysis.criticApproved = stage2CriticApproved;
                    if (stage2CriticAuditFailed) finalAnalysis.criticAuditFailed = true;
                }
                const isMorningPayload =
                    (settings as any)?.responseSchema === 'morning_judge' ||
                    'winProbHome' in finalAnalysis ||
                    'win_prob_home' in finalAnalysis;
                if (!isMorningPayload && workflowConsensus?.pillarCandidates && workflowConsensus.pillarCandidates.length > 0) {
                    finalAnalysis.consensusBreakdown = workflowConsensus.pillarCandidates;
                }
                const boardTextForReconcile = typeof data === 'string' && data.trim() ? data : task;
                const headersForReconcile = parseGameHeaders(boardTextForReconcile, params.eventIds);
                const isBettingReconcileWorkflow =
                    scorecardMode ||
                    (params as any)?.isBettingRun === true ||
                    typeof (params as any)?.allowParlay === 'boolean' ||
                    Boolean((params as any)?.seedManifest) ||
                    headersForReconcile.length > 0 ||
                    stage1HadProposedPicks ||
                    stageSpecialistPicks.length > 0 ||
                    stage2CriticVetoes.length > 0 ||
                    stage2VetoedLegs.length > 0 ||
                    stage2VetoedClaims.length > 0 ||
                    typeof stage2CriticApproved === 'boolean' ||
                    'picks' in finalAnalysis ||
                    'wageringPass' in finalAnalysis ||
                    'criticApproved' in finalAnalysis ||
                    /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(`${task || ''}\n${boardTextForReconcile || ''}`);
                const isIntelOnlyRun = (finalAnalysis as any)?.intelOnly === true;
                if (!isMorningPayload && isBettingReconcileWorkflow && !isIntelOnlyRun) {
                    const combinedDetVetoes = [
                        ...stage2CriticVetoes,
                        ...stage2VetoedLegs,
                        ...stage2VetoedClaims,
                        ...(Array.isArray(workflowLifecycleResult?.accumulatedVetoes) ? workflowLifecycleResult.accumulatedVetoes : []),
                        ...(Array.isArray(workflowLifecycleResult?.vetoedLegs) ? workflowLifecycleResult.vetoedLegs : []),
                        ...(Array.isArray(workflowLifecycleResult?.vetoedClaims) ? workflowLifecycleResult.vetoedClaims : [])
                    ];
                    const vetoTextsForReconcile = dedupeVetoMessages([
                        ...stage2CriticVetoes,
                        ...(Array.isArray(workflowLifecycleResult?.accumulatedVetoes) ? workflowLifecycleResult.accumulatedVetoes : [])
                    ]);
                    const vetoLegsForReconcile = mergeVetoedLegTargets(stage2VetoedLegs, workflowLifecycleResult?.vetoedLegs);
                    const finalPicksArr = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
                    const rowMapForReconcile = extractRowOptions([boardTextForReconcile], headersForReconcile);
                    const targetedLegsForReconcile = mergeVetoedLegTargets(
                        vetoLegsForReconcile,
                        extractVetoedLegTargets(vetoTextsForReconcile, headersForReconcile, rowMapForReconcile)
                    );
                    const survivingOverlapVeto =
                        targetedLegsForReconcile.length > 0 &&
                        finalPicksArr.some((pk: any) =>
                            targetedLegsForReconcile.some((vl) => pickMatchesVetoedTarget(pk, vl, rowMapForReconcile))
                        );
                    const verificationSkipped =
                        finalAnalysis.verificationSkipped === true ||
                        finalAnalysis.verification?.skipped === true;
                    const verificationSkipReason = String(
                        finalAnalysis.verificationSkipReason ?? finalAnalysis.verification?.skipReason ?? ''
                    ).trim() || undefined;
                    const verificationFailed =
                        workflowLifecycleResult?.success === false ||
                        finalAnalysis.verified === false ||
                        finalAnalysis.verification?.success === false;
                    const verificationSucceeded =
                        !verificationSkipped &&
                        (
                            workflowLifecycleResult
                                ? workflowLifecycleResult.success === true
                                : (finalAnalysis.verified === true && finalAnalysis.verification?.success !== false)
                        );
                    const repairedCleanPass =
                        !stage2CriticAuditFailed &&
                        workflowLifecycleResult?.criticAuditFailed !== true &&
                        verificationSucceeded &&
                        finalAnalysis.verified === true &&
                        finalPicksArr.length > 0 &&
                        !survivingOverlapVeto &&
                        (
                            combinedDetVetoes.length === 0 ||
                            (stage2CriticApproved !== false && vetoLegsForReconcile.length === 0) ||
                            targetedLegsForReconcile.length > 0
                        );
                    const preserveCleanSubsetPicks =
                        !stage2CriticAuditFailed &&
                        workflowLifecycleResult?.criticAuditFailed !== true &&
                        Boolean(workflowLifecycleResult) &&
                        workflowLifecycleResult?.success === false &&
                        finalPicksArr.length > 0 &&
                        !survivingOverlapVeto;
                    const ensembleSignals = isSwarmVerdictV1Enabled()
                        ?                         computePerRowCalibratedEnsemble(
                            clusterResult.allAnalystReports,
                            analysts,
                            targetAppId,
                            rowMapForReconcile
                        ).rows
                        : undefined;
                    const proposedPicksForReconcile = (() => {
                        const merged = [
                            ...stageSpecialistPicks,
                            ...(blackboard ? collectScorecardProposedPicks((blackboard as any).scorecards, rowMapForReconcile) : []),
                        ];
                        const seenRows = new Set<string>();
                        return merged.filter((pk: any) => {
                            const row = String(pk?.row ?? pk?.rowId ?? pk?.id ?? '').toUpperCase();
                            if (!row) return true;
                            if (seenRows.has(row)) return false;
                            seenRows.add(row);
                            return true;
                        });
                    })();
                    const reconcileMemoryGuard = guardCallerMemoryBudget({
                        runBudget: runMemoryBudget,
                        memoryCaller: 'betting_reconcile',
                        eventCount: headersForReconcile.length
                    });
                    const reconcileTwins = reconcileMemoryGuard.spentResult ? undefined : contrastiveTwinCounts;
                    const reconcileOptions = {
                        criticPass1Approved: stage2CriticApproved,
                        criticVerdictApproved: stage2CriticApproved,
                        deterministicVetoes: repairedCleanPass ? [] : combinedDetVetoes,
                        hadDeterministicVetoes:
                            stage2CriticAuditFailed ||
                            stage2CriticBlanketVeto ||
                            workflowLifecycleResult?.criticAuditFailed === true ||
                            workflowLifecycleResult?.success === false ||
                            (verificationFailed && !verificationSkipped) ||
                            (!repairedCleanPass && combinedDetVetoes.length > 0),
                        criticAuditFailed: stage2CriticAuditFailed || workflowLifecycleResult?.criticAuditFailed === true,
                        criticBlanketVeto: stage2CriticBlanketVeto,
                        approvedRowIds: stage2CriticApprovedRows.length > 0 ? stage2CriticApprovedRows : undefined,
                        verificationSuccess: verificationSkipped
                            ? undefined
                            : (workflowLifecycleResult
                                ? workflowLifecycleResult.success !== false
                                : (verificationFailed ? false : verificationSucceeded ? true : undefined)),
                        verificationApproved: repairedCleanPass,
                        verificationSkipped,
                        ...(verificationSkipReason ? { verificationSkipReason } : {}),
                        preserveCleanSubsetPicks,
                        vetoTexts: vetoTextsForReconcile,
                        vetoedLegs: vetoLegsForReconcile,
                        seatScorecards: stageSeatScorecards,
                        rowMap: rowMapForReconcile,
                        headers: headersForReconcile,
                        proposedPicks: proposedPicksForReconcile.length > 0 ? proposedPicksForReconcile : undefined,
                        ensembleSignals,
                        ...(reconcileTwins
                            ? { lossTwins: reconcileTwins.losses, winTwins: reconcileTwins.wins }
                            : {})
                    };
                    const reconcileGameId =
                        headersForReconcile?.[0]?.eventId ||
                        (Array.isArray(params.eventIds) ? params.eventIds[0] : undefined);
                    if (isCriticUnavailablePass(finalAnalysis)) {
                        console.warn(
                            `[ManagerReconcile] critic_unavailable pass kept runId=${(context as any)?.id || 'unknown'} game=${reconcileGameId || 'unknown'}`
                        );
                    } else {
                        if (repairedCleanPass) {
                            reconcileFinalVerdictAndPicks(finalAnalysis, reconcileOptions);
                        }
                        const beforeIndexReconcile = snapshotSeatOutput(finalAnalysis);
                        const managerReconcileRewriteReason = buildManagerReconcileRewriteReason(finalAnalysis, reconcileOptions);
                        warnManagerReconcileMismatch(finalAnalysis, reconcileOptions, {
                            runId: (context as any)?.id,
                            gameId: reconcileGameId
                        });
                        reconcileFinalVerdictAndPicks(finalAnalysis, reconcileOptions);
                        await recordSeatFeedbackOnChange({
                            cortex: memoryCortex,
                            context,
                            appId: targetAppId,
                            workflowId: (context as any)?.id,
                            seat: (managerAgent as any).id || managerAgent.role,
                            role: managerAgent.role,
                            gameId: reconcileGameId,
                            domain: (settings as any)?.domain,
                            kind: 'rewrite',
                            source: 'engine_reconcile_final',
                            reason: managerReconcileRewriteReason,
                            fix: 'reconciled final manager verdict and picks in the engine'
                        }, beforeIndexReconcile, snapshotSeatOutput(finalAnalysis));
                    }
                } else if (!isMorningPayload && !isBettingReconcileWorkflow && profilingResult.universalFrame && !profilingResult.universalFrame.isCompactSlate && profilingResult.universalFrame.rowCount > 0) {
                    const toolOutputsForAudit = (context.events || [])
                        .filter(ev => ev.action === 'Executed Tool')
                        .map(ev => ev.output);
                    const universalAudit = verifyUniversalFacts(finalAnalysis, {
                        universalFrame: profilingResult.universalFrame,
                        mathGroundingReport: profilingResult.mathGroundingReport,
                        toolOutputs: toolOutputsForAudit,
                        domainProfile: personaPlan?.domainProfile
                    });
                    if (universalAudit.applied) {
                        context.addEvent({
                            agentRole: 'Universal Fact Verifier',
                            action: 'Universal Fact Ledger Audit',
                            modelName: 'Local/FactVerifier',
                            prompt: `Verified ${universalAudit.verifiedRowCitations.length} [ROW_#] citation(s), stripped ${universalAudit.invalidRowCitations.length} invalid ref(s), corroborated ${universalAudit.corroboratedNumericClaims.length}/${universalAudit.corroboratedNumericClaims.length + universalAudit.uncorroboratedNumericClaims.length} numeric claim(s) (ratio=${universalAudit.groundingRatio})`,
                            output: universalAudit,
                            durationMs: 0
                        });
                    }
                }

                // Critic integrity final guard: filter fabricated scorecards, fail closed when
                // Risk Critic is unavailable/blanket-vetoing, and recompute vetoed components.
                if (!isMorningPayload) {
                    const finalFlatReports = clusterResult.allAnalystReports.flatMap((reps, idx) => {
                        const analystRole = analysts[idx]?.role;
                        const analystId = (analysts[idx] as any)?.id;
                        return (reps || []).filter(Boolean).map((r: any) => {
                            if (r && typeof r === 'object') {
                                if (!r.role && analystRole) r.role = analystRole;
                                if (!r.seat && analystId) r.seat = analystId;
                            }
                            return r;
                        });
                    });
                    const finalCriticReports = finalFlatReports.filter((r: any) =>
                        r && typeof r === 'object' && (isCriticSeatLabel(r.seat) || isCriticSeatLabel(r.role))
                    );
                    const finalCriticRes = (params as any)?.criticResult || (params as any)?.criticFeedback || (settings as any)?.criticResult;
                    const scCriticFinal: any = scorecardMode ? (blackboard as any)?.critic : undefined;
                    const scCriticStructured = Boolean(scCriticFinal && !scCriticFinal.unstructured);
                    const scCriticUnavailable = Boolean(
                        scCriticStructured && String(scCriticFinal.status || '').trim().toLowerCase() === 'unavailable'
                    );
                    const scCriticBlanket = !scCriticUnavailable && Boolean(scCriticStructured && isBlanketCriticScorecard(scCriticFinal));
                    const parsedCriticReports = finalCriticReports.filter((r: any) =>
                        r._placeholder !== true && r.unstructured !== true && !r.scorecard?.unstructured
                    );
                    const criticParsed = seatScopeCriticSuccess || (scorecardMode
                        ? (scCriticStructured || parsedCriticReports.length > 0)
                        : (parsedCriticReports.length > 0 || Boolean(finalCriticRes)));
                    const hasCriticAnalyst = analysts.some((a) =>
                        isCriticSeatLabel(a.role) || isCriticSeatLabel((a as any).id)
                    );
                    const degradedCriticLabels = degraded.filter((s) => isCriticSeatLabel(s));
                    const degradedAnalystLabels = degraded.filter((s) => !isCriticSeatLabel(s));
                    const finalNonCriticReports = finalFlatReports.filter((r: any) =>
                        r && typeof r === 'object' && !(isCriticSeatLabel(r.seat) || isCriticSeatLabel(r.role))
                    );
                    const criticRequired =
                        !seatScopeSkippedNoLegs &&
                        !clusterResult.earlyExitTriggered &&
                        !guardedZeroPickShortCircuit &&
                        ((scorecardMode && deepAnalysisRequested) ||
                            hasCriticAnalyst ||
                            finalCriticReports.length > 0 ||
                            Boolean(finalCriticRes) ||
                            Boolean(scCriticFinal) ||
                            degradedCriticLabels.length > 0);
                    const criticUnavailable =
                        !seatScopeSkippedNoLegs &&
                        (stage2CriticAuditFailed ||
                            scCriticUnavailable ||
                            workflowLifecycleResult?.criticAuditFailed === true ||
                            (!seatScopeCriticSuccess && degradedCriticLabels.length > 0) ||
                            (criticRequired && !criticParsed));
                    const criticSeatOk =
                        criticParsed &&
                        !scCriticUnavailable &&
                        (seatScopeCriticSuccess || degradedCriticLabels.length === 0) &&
                        workflowLifecycleResult?.criticAuditFailed !== true &&
                        !stage2CriticAuditFailed;
                    const analystsFailed =
                        finalNonCriticReports.length === 0 && degradedAnalystLabels.length > 0;
                    const analystUnavailable = analystsFailed && criticSeatOk;
                    const repScorecardBlanket = Array.isArray((finalAnalysis as any).scorecards) &&
                        (finalAnalysis as any).scorecards.some((sc: any) =>
                            (isCriticSeatLabel(sc?.seat || sc?.role) || /\b(?:risk|critic)\b/i.test(String(sc?.seat || sc?.role || ''))) &&
                            isBlanketCriticScorecard(sc)
                        );
                    const criticBlanketVeto =
                        stage2CriticBlanketVeto ||
                        scCriticBlanket ||
                        (finalAnalysis as any).criticBlanketVeto === true ||
                        repScorecardBlanket;
                    const parsedSeats: Array<{ seat?: string; role?: string }> = [];
                    if (scorecardMode && blackboard) {
                        for (const sc of (blackboard as any).scorecards || []) {
                            if (!sc || typeof sc !== 'object' || sc.unstructured) continue;
                            parsedSeats.push({ seat: String(sc.seat || ''), role: String(sc.role || '') });
                        }
                        if (scCriticStructured) {
                            parsedSeats.push({ seat: String(scCriticFinal.seat || 'critic'), role: 'Risk Critic' });
                        }
                    }
                    for (const r of finalFlatReports as any[]) {
                        if (!r || typeof r !== 'object' || r._placeholder === true || r.unstructured === true) continue;
                        if (scorecardMode && !r.scorecard) continue;
                        parsedSeats.push({ seat: String(r.seat || ''), role: String(r.role || '') });
                    }
                    const analystFailureReason = (() => {
                        if (!analystUnavailable) return undefined;
                        const failedSeats = degradedAnalystLabels.join(', ') || 'analyst';
                        const lastAnalystError = [...context.events].reverse().find((e: any) => {
                            if (!e?.error) return false;
                            const label = `${e.agentRole || ''} ${e.action || ''}`;
                            return /analyst/i.test(label) || /full-slate paging/i.test(String(e.error));
                        })?.error;
                        const detail = lastAnalystError ? ` Reason: ${String(lastAnalystError).slice(0, 300)}` : '';
                        return `Analyst seats failed (${failedSeats}); failing closed with NO PLAY.${detail}`;
                    })();
                    const criticFailureReasons = criticUnavailable
                        ? collectCriticFailureReasons(context.events, degradedCriticLabels)
                        : [];
                    let criticReason: string | undefined;
                    if (criticUnavailable) {
                        const labels = degradedCriticLabels.length > 0 ? degradedCriticLabels : ['critic'];
                        const detail = criticFailureReasons[0];
                        const extra = criticFailureReasons.length > 1
                            ? ` (+${criticFailureReasons.length - 1} more provider failure(s))`
                            : '';
                        criticReason = `Risk Critic unavailable (${labels.join(', ')}).${detail ? ` ${detail}${extra}` : ''} Failing closed with NO PLAY.`;
                    } else if (analystUnavailable) {
                        criticReason = undefined;
                    } else if (criticBlanketVeto) {
                        const rawDetail = scorecardMode && scCriticStructured
                            ? String(scCriticFinal.key_risk || scCriticFinal.summary || '').trim()
                            : (typeof finalCriticRes === 'string'
                                ? finalCriticRes.trim()
                                : String((finalCriticRes as any)?.summary || (finalCriticRes as any)?.analysis || (finalCriticRes as any)?.feedback || '').trim());
                        criticReason = `Risk Critic issued a blanket NO PLAY veto without row-specific exceptions${rawDetail ? `: ${rawDetail}` : ''}.`;
                    } else if (criticRequired && !criticParsed) {
                        criticReason = 'Risk Critic produced no parsed output; failing closed with NO PLAY.';
                    }
                    enforceCriticIntegrityOnFinalAnalysis(finalAnalysis, {
                        parsedSeats,
                        degradedSeats: degraded,
                        criticRequired,
                        criticParsed,
                        criticUnavailable,
                        criticBlanketVeto,
                        criticReason,
                        criticReasons: criticFailureReasons,
                        approvedRowIds: stage2CriticApprovedRows,
                        hadDeterministicVetoes: Boolean(
                            stage2CriticAuditFailed ||
                            stage2CriticBlanketVeto ||
                            criticUnavailable ||
                            criticBlanketVeto ||
                            stage2CriticVetoes.length > 0 ||
                            stage2VetoedLegs.length > 0 ||
                            stage2VetoedClaims.length > 0 ||
                            (Array.isArray(workflowLifecycleResult?.accumulatedVetoes) && workflowLifecycleResult!.accumulatedVetoes!.length > 0) ||
                            (Array.isArray(workflowLifecycleResult?.vetoedLegs) && workflowLifecycleResult!.vetoedLegs!.length > 0) ||
                            (Array.isArray(workflowLifecycleResult?.vetoedClaims) && workflowLifecycleResult!.vetoedClaims!.length > 0)
                        )
                    });
                    if ((finalAnalysis as any).criticStatus === 'unavailable' || (finalAnalysis as any).criticUnavailable === true) {
                        criticIntegrityUnavailable = true;
                        if (status === 'complete') status = 'partial';
                        (finalAnalysis as any).finalOutcome = 'critic_unavailable';
                        (finalAnalysis as any).verdictBuiltWithoutCritic = true;
                        if (!Array.isArray((finalAnalysis as any).reasons) || (finalAnalysis as any).reasons.length === 0) {
                            (finalAnalysis as any).reasons = criticFailureReasons;
                        }
                        context.addEvent({
                            agentRole: 'Critic Integrity Guard',
                            action: 'Critic Unavailable — Fail Closed (NO PLAY)',
                            modelName: 'DeterministicGuard',
                            prompt: criticReason || 'Risk Critic unavailable; failing closed with NO PLAY.',
                            output: {
                                finalOutcome: 'critic_unavailable',
                                criticStatus: 'unavailable',
                                criticApproved: false,
                                picks: 0,
                                reasons: (finalAnalysis as any).reasons
                            },
                            durationMs: 0
                        });
                    } else if (analystUnavailable) {
                        // L87: the critic seat is parsed and healthy; report the real analyst failure
                        // cause and fail closed NO PLAY without blaming the critic.
                        analystIntegrityUnavailable = true;
                        const reason = analystFailureReason ||
                            `Analyst seats failed (${degradedAnalystLabels.join(', ') || 'analyst'}); failing closed with NO PLAY.`;
                        (finalAnalysis as any).picks = [];
                        (finalAnalysis as any).pass = true;
                        (finalAnalysis as any).status = 'no_play';
                        (finalAnalysis as any).wageringPass = true;
                        (finalAnalysis as any).criticApproved = false;
                        (finalAnalysis as any).ui_title = 'NO PLAY — Analyst Failure';
                        (finalAnalysis as any).reason = reason;
                        (finalAnalysis as any).summary = reason;
                        (finalAnalysis as any).analysis = reason;
                        (finalAnalysis as any).analystUnavailable = true;
                        (finalAnalysis as any).failedAnalystSeats = degradedAnalystLabels;
                        delete (finalAnalysis as any).criticStatus;
                        delete (finalAnalysis as any).criticUnavailable;
                        if (status === 'complete') status = 'partial';
                        context.addEvent({
                            agentRole: 'Critic Integrity Guard',
                            action: 'Analyst Failure — Fail Closed (NO PLAY)',
                            modelName: 'DeterministicGuard',
                            prompt: reason,
                            output: {
                                analystStatus: 'unavailable',
                                failedAnalystSeats: degradedAnalystLabels,
                                criticApproved: false,
                                picks: 0
                            },
                            durationMs: 0
                        });
                    } else if ((finalAnalysis as any).criticBlanketVeto === true) {
                        context.addEvent({
                            agentRole: 'Critic Integrity Guard',
                            action: 'Blanket Critic Veto — Fail Closed (NO PLAY)',
                            modelName: 'DeterministicGuard',
                            prompt: criticReason || 'Blanket critic veto; failing closed with NO PLAY.',
                            output: { finalOutcome: 'critic_veto', criticApproved: false, picks: 0 },
                            durationMs: 0
                        });
                    }
                    if (
                        !criticIntegrityUnavailable &&
                        !analystUnavailable &&
                        (finalAnalysis as any).finalOutcome !== 'critic_unavailable' &&
                        (finalAnalysis as any).finalOutcome !== 'critic_veto'
                    ) {
                        const vetoReasons = [
                            ...(Array.isArray((finalAnalysis as any).vetoedLegs)
                                ? (finalAnalysis as any).vetoedLegs.map((v: any) => {
                                    const row = v?.row || v?.rowId || 'leg';
                                    return v?.reason ? `${row}: ${v.reason}` : '';
                                }).filter(Boolean)
                                : []),
                            ...(Array.isArray((finalAnalysis as any).criticVetoes)
                                ? (finalAnalysis as any).criticVetoes.map((v: any) => String(v ?? '').trim()).filter(Boolean)
                                : []),
                            ...stage2CriticVetoes.map((v) => String(v ?? '').trim()).filter(Boolean),
                        ];
                        const criticRejected =
                            (finalAnalysis as any).criticBlanketVeto === true ||
                            (criticParsed &&
                                (finalAnalysis as any).criticApproved !== true &&
                                vetoReasons.length > 0);
                        if (criticRejected) {
                            (finalAnalysis as any).finalOutcome = 'critic_veto';
                            if (!Array.isArray((finalAnalysis as any).reasons) || (finalAnalysis as any).reasons.length === 0) {
                                (finalAnalysis as any).reasons = vetoReasons.length > 0
                                    ? Array.from(new Set(vetoReasons)).slice(0, 12)
                                    : [criticReason || 'Risk Critic rejected the play.'];
                            }
                        }
                    }
                }
            }

            normalizeFinalPickStakes(finalAnalysis);
            attachStructuredPassResult(finalAnalysis, clusterResult.latestClusterDigests);
            // L29: final guard after all veto/fail-closed steps; never leave stale verdict_v1 picks.
            syncVerdictV1WithFinalAnalysis(finalAnalysis);
            recordRunDebugOutcome((context as any).id, {
                finalOutcome: (finalAnalysis as any)?.finalOutcome,
                criticStatus: (finalAnalysis as any)?.criticStatus,
                criticUnavailable: (finalAnalysis as any)?.criticUnavailable === true,
                verdictBuiltWithoutCritic: (finalAnalysis as any)?.verdictBuiltWithoutCritic === true,
                repaired: (finalAnalysis as any)?._repaired === true,
                repairCause: typeof (finalAnalysis as any)?.repairCause === 'string' ? (finalAnalysis as any).repairCause : undefined,
                reasons: Array.isArray((finalAnalysis as any)?.reasons) ? (finalAnalysis as any).reasons : undefined,
            });
            const liveFinalAnalysis =
                finalAnalysis &&
                typeof finalAnalysis === 'object' &&
                Array.isArray(finalAnalysis.picks) &&
                finalAnalysis.picks.length > 0 &&
                finalAnalysis.interimDigests
                    ? Object.fromEntries(
                        Object.entries(finalAnalysis).filter(([key]) => key !== 'interimDigests')
                    )
                    : finalAnalysis;

            return {
                workflowId: (context as any).id,
                status,
                partial: managerFailed || criticIntegrityUnavailable || analystIntegrityUnavailable,
                degraded,
                tools_called: toolsCalledList,
                diagnostics,
                ...(afternoonBaseMetrics ? { afternoon_base_metrics: afternoonBaseMetrics } : {}),
                seat_models: seatModelSummary.seat_models,
                model_substitutions: seatModelSummary.model_substitutions,
                fallback_summary: seatModelSummary.fallback_summary,
                timeout_summary: diagnostics.timeoutSummary,
                providerReport: globalProviderLimiter.getProviderReport(),
                ...(hop1Plan ? { hop1Plan } : {}),
                ...(curatedDossier ? { curatedDossier } : {}),
                ...(evidencePlanList.length > 0
                    ? {
                        evidencePlans: evidencePlanList,
                        ...(evidencePlanList.length === 1 ? { evidencePlan: evidencePlanList[0] } : {})
                    }
                    : {}),
                ...(resolvedFinalSeatVisibility.length > 0 ? { seat_visibility: resolvedFinalSeatVisibility } : {}),
                events: context.events,
                finalAnalysis: liveFinalAnalysis,
                metrics: learningResult.metrics,
                experiment: activeExperiment && activeVariant ? {
                    experimentId: activeExperiment.id,
                    variantId: activeVariant.variantId,
                    variantName: activeVariant.name,
                    decision: learningResult.workflowExpDecision
                } : undefined,
                compression: workflowOriginalPromptTokens > 0 ? {
                    originalTokens: workflowOriginalPromptTokens,
                    compressedTokens: workflowCompressedPromptTokens,
                    tokensSaved: workflowPromptTokensSaved,
                    reductionRatio: Math.round((workflowPromptTokensSaved / workflowOriginalPromptTokens) * 1000) / 1000,
                    deduplicatedSegmentsCount: workflowDeduplicatedCount
                } : undefined,
                scheduling: clusterResult.workflowSchedulingResult ? {
                    totalTasks: clusterResult.workflowSchedulingResult.totalTasks,
                    successfulTasks: clusterResult.workflowSchedulingResult.successfulTasks,
                    failedTasks: clusterResult.workflowSchedulingResult.failedTasks,
                    totalQueueWaitMs: clusterResult.workflowSchedulingResult.totalQueueWaitMs,
                    averageQueueWaitMs: clusterResult.workflowSchedulingResult.averageQueueWaitMs,
                    totalExecutionMs: clusterResult.workflowSchedulingResult.totalExecutionMs,
                    totalBackpressureDelayMs: clusterResult.workflowSchedulingResult.totalBackpressureDelayMs,
                    stolenTaskCount: clusterResult.workflowSchedulingResult.stolenTaskCount
                } : undefined,
                hierarchy: clusterResult.workflowHierarchyMetrics ? {
                    treeDepth: clusterResult.workflowHierarchyMetrics.treeDepth,
                    totalNodes: clusterResult.workflowHierarchyMetrics.totalNodes,
                    tierCounts: clusterResult.workflowHierarchyMetrics.tierCounts,
                    delegatedTasksCount: clusterResult.workflowHierarchyMetrics.delegationsCount,
                    escalatedTasksCount: clusterResult.workflowHierarchyMetrics.escalationsCount
                } : undefined,
                tieredCache: tieredCacheEnabled ? {
                    hit: false,
                    latencyMs: 0,
                    snapshotId: learningResult.workflowSnapshotId,
                    metrics: globalTieredCache.getMetrics()
                } : undefined,
                unifiedBaselines: undefined,
                feedback: learningResult.workflowFeedbackReport,
                coordination: coordinationEnabled && globalKnowledgeGraph.getVersion() > 0 ? {
                    knowledgeGraphVersion: globalKnowledgeGraph.getVersion(),
                    totalNodes: globalKnowledgeGraph.getStats().totalNodes,
                    totalEdges: globalKnowledgeGraph.getStats().totalEdges,
                    hypothesesCount: getHypothesisLayer(targetAppId, (context as any)?.id).getHypotheses().length,
                    validatedHypothesesCount: getHypothesisLayer(targetAppId, (context as any)?.id).getHypotheses('validated').length,
                    taskDecomposition: profilingResult.workflowDecompositionPlan,
                    agentLearningRates: Object.fromEntries(
                        globalLearningRateManager.getAllStates().map(s => [s.agentId, s.learningRate])
                    ),
                    shapedReward: learningResult.workflowShapedReward
                } : undefined,
                optimization: optimizationEnabled ? {
                    earlyExit: clusterResult.earlyExitTriggered,
                    tier: clusterResult.earlyExitTriggered ? 'tier1_approx' : 'tier2_refined',
                    latencySavedMs: clusterResult.earlyExitLatencySavedMs,
                    partialResultEmitted: Boolean(clusterResult.earlyPartialPrediction),
                    subcomputationsCached: 0,
                    tokenWeightRatio: profilingResult.tokenWeightReport?.metadataWeightRatio ?? 0,
                    tokensSaved: profilingResult.preFilterResult?.tokensSaved ?? 0
                } : undefined,
                consensus: workflowConsensus,
                // R2-S3: /analyze and swarm_complete return the blackboard alongside finalAnalysis (degraded refreshed).
                ...(blackboard ? { blackboard: { ...blackboard, degraded } } : {})
            };
        } catch (swarmErr: any) {
            const workflowDurationMs = Date.now() - workflowStartTime;
            if (activeExperiment && activeVariant && settings?.experimentSettings?.autoRecordMetrics !== false) {
                activeExperiment.recordOutcome(activeVariant.variantId, {
                    durationMs: workflowDurationMs,
                    error: true,
                    errorMessage: swarmErr?.message || String(swarmErr),
                    rlaifScore: 0.10
                });
            }
            globalMetricsCollector.recordTaskExecution({
                success: false,
                durationMs: workflowDurationMs,
                agentRole: 'System Orchestrator',
                error: swarmErr?.message || String(swarmErr)
            });
            console.error("Swarm execution failed:", swarmErr);
            throw swarmErr;
        }
    } finally {
        if (isRunDebugPersistEnabled()) {
            void persistRunDebugRecord((context as any).id);
        }
        if (unsubscribe) {
            unsubscribe();
        }
    }
}
