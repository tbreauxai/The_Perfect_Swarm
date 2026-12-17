import type { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import type { SwarmWorkflowParams, SwarmFeedbackReport } from './types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig, AgentExperiment, ExecutionMetrics, ExperimentDecision } from '../experiment.ts';
import { type MemoryCortex, normalizeDomain, extractEntityIds } from '../memory.ts';
import {
    extractCleanUserPrompt,
    isZeroBetPassAnalysis,
    MAX_LESSON_FEEDBACK_CHARS,
    MAX_RESULT_SUMMARY_CHARS,
    MAX_USER_PROMPT_CHARS,
    sanitizeMemoryRecallFields,
    sanitizeStaleRowReferences,
    stripContractBoilerplate,
    truncateCleanText
} from '../memory/memorySanitizer.ts';
import type { TaskComplexity } from '../router.ts';
import { globalMetricsCollector, globalUnifiedProfiler, type SwarmBaselineReport } from '../profiler.ts';
import { globalTieredCache, SelectiveSnapshotter, type TieredLookupResult } from '../tieredCache.ts';
import { globalFeedbackEngine, analystLedger, isPipelineAccuracyRole } from '../feedback.ts';
import { globalLoadBalancer } from '../loadBalancer.ts';
import { globalKnowledgeGraph } from '../knowledgeGraph.ts';
import {
    getHypothesisLayer,
    globalLearningRateManager,
    globalShapedRewardPolicy,
    type TaskDecompositionPlan
} from '../coordination.ts';
import { arbitrateAndPropagateCoordination } from './coordinationPipeline.ts';
import { cacheCompletedAnalysis } from '../cache/cachePayload.ts';
import type { ClusterDigest } from '../communication.ts';
import type { SchedulerExecutionResult } from '../scheduler.ts';
import type { HierarchyMetrics } from '../hierarchy.ts';

export interface LearningPipelineParams {
    task: string;
    data: any;
    finalAnalysis: any;
    context: SwarmContext;
    params: SwarmWorkflowParams;
    settings?: SwarmEngineSettings;
    activeVariant?: AgentVariantConfig;
    activeExperiment?: AgentExperiment;
    workflowStartTime: number;
    complexity: TaskComplexity;
    workflowLifecycleResult: any;
    analysts: Agent[];
    managerAgent: Agent;
    memoryCortex?: MemoryCortex;
    targetAppId: string;
    cacheKey: string;
    cacheQuery: string;
    agentConfigVersion: string;
    tieredCacheEnabled: boolean;
    profilingEnabled: boolean;
    coordinationEnabled: boolean;
    workflowTotalTokens: number;
    workflowPromptTokensSaved: number;
    workflowOriginalPromptTokens: number;
    workflowCompressedPromptTokens: number;
    workflowDeduplicatedCount: number;
    workflowSchedulingResult?: SchedulerExecutionResult;
    workflowHierarchyMetrics?: HierarchyMetrics;
    workflowTieredCacheHit?: TieredLookupResult;
    latestClusterDigests?: Record<string, ClusterDigest>;
    workflowDecompositionPlan?: TaskDecompositionPlan;
    parametersUsed?: any;
    proposedParameters?: any;
    promotionEnabled?: boolean;
}

export interface LearningPipelineResult {
    metrics: SwarmBaselineReport;
    workflowFeedbackReport?: SwarmFeedbackReport;
    workflowExpDecision?: ExperimentDecision;
    workflowSnapshotId?: string;
    workflowShapedReward?: {
        shapedReward: number;
        components: {
            extrinsic: number;
            noveltyBonus: number;
            redundancyPenalty: number;
        };
    };
}

/**
 * Formats a concise, contract-free memory string from a completed Swarm analysis or DuelOdds judgment
 * so future retrievals receive clean user prompts, outcomes, and lessons without system prompt boilerplate.
 */
export function formatLearnedVerdictContent(
    task: string,
    finalAnalysis: any,
    feedback?: string,
    options?: {
        userPrompt?: string;
        domain?: string;
        domains?: string[];
        mode?: string;
    }
): string {
    const cleanTask = sanitizeStaleRowReferences(
        extractCleanUserPrompt(task, options?.userPrompt, MAX_USER_PROMPT_CHARS) ||
        stripContractBoilerplate(task, MAX_USER_PROMPT_CHARS)
    );
    const cleanFeedback = sanitizeStaleRowReferences(stripContractBoilerplate(feedback || '', MAX_LESSON_FEEDBACK_CHARS));

    if (!finalAnalysis) {
        const lines: string[] = [];
        if (cleanTask) lines.push(`Task: ${cleanTask}`);
        if (cleanFeedback && cleanFeedback !== 'None') lines.push(`Feedback: ${cleanFeedback}`);
        lines.push('Result: Analysis complete');
        return truncateCleanText(sanitizeStaleRowReferences(lines.join('\n')), 480);
    }

    // Extract candidate DuelOdds / quantitative verdict fields if present directly or nested
    const candidate =
        (finalAnalysis.winProbHome !== undefined || finalAnalysis.win_prob_home !== undefined)
            ? finalAnalysis
            : (finalAnalysis.judgment && typeof finalAnalysis.judgment === 'object'
                ? finalAnalysis.judgment
                : (finalAnalysis.result && typeof finalAnalysis.result === 'object' ? finalAnalysis.result : null));

    if (candidate && (candidate.winProbHome !== undefined || candidate.win_prob_home !== undefined)) {
        const lines: string[] = [
            `Task: ${cleanTask || 'Judgment'}`,
            `Feedback: ${cleanFeedback || 'None'}`
        ];
        const winner = candidate.likelyWinner || candidate.likely_winner || 'Unknown';
        const wpHome = Number(candidate.winProbHome ?? candidate.win_prob_home ?? 0.5);
        const spread = candidate.fairSpread ?? candidate.fair_spread ?? 'N/A';
        const total = candidate.fairTotal ?? candidate.fair_total ?? 'N/A';
        const lean = candidate.totalLean ?? candidate.total_lean ?? 'none';
        lines.push(
            `Verdict: LikelyWinner=${winner} | WinProbHome=${(wpHome * 100).toFixed(1)}% | FairSpread=${spread} | FairTotal=${total} (${lean})`
        );
        if (Array.isArray(candidate.arguments) && candidate.arguments.length > 0) {
            const topClaims = candidate.arguments
                .slice(0, 3)
                .map((a: any) => `[${a.advocate || 'judge'}/${a.weight || 'med'}] ${a.claim}${a.supportingData ? ` (${a.supportingData})` : ''}`)
                .join('; ');
            lines.push(`Key Arguments: ${topClaims}`);
        }
        if (Array.isArray(candidate.invalidationConditions) && candidate.invalidationConditions.length > 0) {
            lines.push(`Invalidation Risks: ${candidate.invalidationConditions.slice(0, 2).join('; ')}`);
        }
        return sanitizeStaleRowReferences(lines.join('\n'));
    }

    const rawTitle = String(finalAnalysis.summary || finalAnalysis.ui_title || 'Analysis complete');
    const resultSummary = stripContractBoilerplate(rawTitle, MAX_RESULT_SUMMARY_CHARS) || 'Analysis complete';
    const metaTags: string[] = [];
    if (options?.mode) metaTags.push(`Mode=${options.mode}`);
    if (options?.domain) metaTags.push(`Domain=${options.domain}`);
    if (Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
        metaTags.push(`Picks=${finalAnalysis.picks.length}`);
    }

    const lines: string[] = [];
    if (cleanTask) lines.push(`Prompt: ${cleanTask}`);
    if (metaTags.length > 0) lines.push(`Scope: ${metaTags.join(' | ')}`);
    lines.push(`Result: ${resultSummary}`);
    if (cleanFeedback && cleanFeedback !== 'None') {
        lines.push(`Lesson: ${cleanFeedback}`);
    }

    if (Array.isArray(finalAnalysis.components) && lines.join('\n').length < 360) {
        const metrics: string[] = [];
        for (const comp of finalAnalysis.components) {
            if (comp?.type === 'MetricCard' && comp.props?.title && comp.props?.value !== undefined) {
                metrics.push(`${comp.props.title}: ${comp.props.value}`);
            }
        }
        if (metrics.length > 0) {
            lines.push(`Metrics: ${truncateCleanText(metrics.slice(0, 3).join(' | '), 140)}`);
        }
    }

    return truncateCleanText(sanitizeStaleRowReferences(lines.join('\n')), 480);
}

export async function runLearningPipeline(p: LearningPipelineParams): Promise<LearningPipelineResult> {
    const {
        task,
        data,
        finalAnalysis,
        context,
        params,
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
        profilingEnabled,
        coordinationEnabled,
        workflowTotalTokens,
        workflowPromptTokensSaved,
        workflowOriginalPromptTokens,
        workflowCompressedPromptTokens,
        workflowDeduplicatedCount,
        workflowSchedulingResult,
        workflowHierarchyMetrics,
        workflowTieredCacheHit,
        latestClusterDigests,
        parametersUsed,
        proposedParameters,
        promotionEnabled
    } = p;

    const coordinationSettings = settings?.coordinationSettings;

    // Step 5b: Hierarchical Hypothesis Arbitration & Knowledge Graph Propagation
    if (coordinationEnabled) {
        arbitrateAndPropagateCoordination({
            finalAnalysis,
            managerRole: managerAgent.role || 'Manager Node',
            coordinationSettings,
            context,
            appId: targetAppId,
            workflowId: (context as any)?.id
        });
    }

    if (memoryCortex && finalAnalysis && !finalAnalysis.ui_title?.toLowerCase().includes("error")) {
        const isPass = isZeroBetPassAnalysis(finalAnalysis);
        const qualityRating = workflowLifecycleResult?.computedRating;
        const verified = workflowLifecycleResult ? workflowLifecycleResult.success : false;
        const feedback = stripContractBoilerplate(
            workflowLifecycleResult?.criticFeedback || '',
            MAX_LESSON_FEEDBACK_CHARS
        );
        const isFact = verified;
        const writeOriginApp = (params as any).originApp || (params as any).callerAppId || targetAppId;
        const rawUserPrompt = (params as any).userPrompt ?? (params as any).userQuestion;
        const userPrompt = extractCleanUserPrompt(task, rawUserPrompt, MAX_USER_PROMPT_CHARS);
        const mode = /Operational Mode:\s*LIVE\b/i.test(task) || (params as any).mode === 'live' ? 'live' : 'pregame';
        const explicitDomains = Array.isArray((params as any).domains)
            ? (params as any).domains.map((d: any) => normalizeDomain(String(d || ''))).filter(Boolean)
            : undefined;
        const domain = normalizeDomain(settings?.domain || (params as any).domain, userPrompt || task);
        const rawSummary = String(finalAnalysis.summary || finalAnalysis.ui_title || 'Analysis complete');
        const entityIds = extractEntityIds(
            userPrompt || rawSummary,
            (params as any).entityIds || settings?.entityIds
        );
        const resultSummary = stripContractBoilerplate(rawSummary, MAX_RESULT_SUMMARY_CHARS) || 'Analysis complete';
        const picksCount = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks.length : undefined;
        const pricing = (params as any).pricing;
        const priceAtPick = typeof pricing?.book_odds === 'number' ? pricing.book_odds : undefined;
        const fairProbAtPick = typeof pricing?.fair_prob === 'number' ? pricing.fair_prob : undefined;
        const workflowId = (context as any).id || (params as any).workflowId;
        const passResult = (finalAnalysis as any).passResult;
        const passReason = typeof passResult?.passReason === 'string' && passResult.passReason.trim()
            ? passResult.passReason.trim()
            : (finalAnalysis.wageringPass === true ? 'wagering_pass' : 'unknown');
        const passReasonText = stripContractBoilerplate(rawSummary, MAX_RESULT_SUMMARY_CHARS) || passReason;
        const cleanTask = extractCleanUserPrompt(task, rawUserPrompt, MAX_USER_PROMPT_CHARS);
        const content = isPass
            ? truncateCleanText([
                cleanTask ? `Task: ${cleanTask}` : '',
                `Result: PASS (${passReason})`,
                `PassReason: ${passReason}`,
                `Reason: ${passReasonText}`
            ].filter(Boolean).join('\n'), 480)
            : formatLearnedVerdictContent(userPrompt || task, finalAnalysis, feedback, {
                userPrompt,
                domain,
                domains: explicitDomains,
                mode
            });
        const meta: Record<string, any> = {
            workflowId,
            originApp: writeOriginApp,
            appId: writeOriginApp,
            domain,
            ...(explicitDomains && explicitDomains.length > 0 ? { domains: explicitDomains } : {}),
            mode,
            memoryType: 'judgment' as const,
            entityIds,
            agentRole: managerAgent?.role || 'Manager Node',
            complexity,
            verified: isFact,
            qualityRating,
            userPrompt,
            task: userPrompt,
            resultSummary: isPass ? `PASS (${passReason}): ${passReasonText}`.slice(0, MAX_RESULT_SUMMARY_CHARS) : resultSummary,
            lesson: isPass ? passReasonText : (feedback || undefined),
            feedback: isPass ? passReasonText : (feedback || undefined),
            ...(picksCount !== undefined ? { picksCount: isPass ? 0 : picksCount } : {}),
            ...(priceAtPick !== undefined ? { priceAtPick } : {}),
            ...(fairProbAtPick !== undefined ? { fairProbAtPick } : {}),
            ...(isPass
                ? {
                    recordKind: 'pass_lesson' as const,
                    isWageringPass: true,
                    wageringPass: true,
                    pass: true,
                    outcome: 'pass' as const,
                    passReason,
                    passText: passReasonText
                }
                : { isWageringPass: false }),
            attempts: workflowLifecycleResult?.attempts || 1,
            fastPath: false
        };

        const safeContent = sanitizeStaleRowReferences(content);
        const safeMeta = sanitizeMemoryRecallFields(meta);
        if (params.onMemoryLearned) {
            try {
                const storedId = await memoryCortex.store(safeContent, safeMeta);
                if (storedId) {
                    params.onMemoryLearned({
                        appId: writeOriginApp,
                        content: safeContent,
                        id: storedId,
                        metadata: safeMeta
                    });
                }
            } catch (err: any) {
                console.warn(`[Swarm] Memory storage failed:`, err);
            }
        } else {
            try {
                memoryCortex.store(safeContent, safeMeta).catch((err: any) => {
                    console.warn(`[Swarm] Memory storage failed:`, err);
                });
            } catch (err: any) {
                console.warn(`[Swarm] Memory storage setup failed:`, err);
            }
        }
    }

    if (finalAnalysis && !finalAnalysis.ui_title?.toLowerCase().includes("error")) {
        if (!params.bypassCache) {
            cacheCompletedAnalysis({
                semanticEnabled: params.profile?.cache.semantic,
                appId:
                    targetAppId ||
                    params.profile?.appId ||
                    params.retrievalScope?.callerAppId ||
                    params.callerAppId ||
                    params.originApp ||
                    (params.settings as any)?.appId ||
                    'perfect-swarm',
                finalAnalysis,
                digests: latestClusterDigests,
                cacheKey,
                task,
                data,
                agentConfigVersion,
                cacheQuery,
                tieredCacheEnabled
            });
        }
    }

    const workflowDurationMs = Date.now() - workflowStartTime;
    const isSuccess = !finalAnalysis?.ui_title?.toLowerCase().includes("error");
    globalMetricsCollector.recordTaskExecution({
        success: isSuccess,
        durationMs: workflowDurationMs,
        agentRole: managerAgent?.role || 'Manager Node',
        provider: managerAgent?.provider
    });
    const metrics = globalMetricsCollector.getBaselineReport();
    context.addEvent({
        agentRole: 'System Profiler',
        action: 'Workflow Metrics Baseline',
        modelName: 'Local/MetricsCollector',
        prompt: `Workflow baseline telemetry: completionRate=${metrics.overallCompletionRatePercent}%, p50=${metrics.overallLatency.p50Ms}ms, p95=${metrics.overallLatency.p95Ms}ms, totalTasks=${metrics.totalTasks}`,
        output: metrics,
        durationMs: workflowDurationMs
    });

    let workflowExpDecision: ExperimentDecision | undefined;
    if (activeExperiment && activeVariant && settings?.experimentSettings?.autoRecordMetrics !== false) {
        const isError = !isSuccess;
        const rlaifScore = workflowLifecycleResult?.computedRating 
            ? (workflowLifecycleResult.computedRating)
            : (complexity === 'instant' ? 0.90 : 0.85);
        const tokensTotal = workflowTotalTokens || (metrics?.totalTasks ? metrics.totalTasks * 500 : 1000);

        const execMetrics: ExecutionMetrics = {
            durationMs: workflowDurationMs,
            tokensTotal,
            rlaifScore,
            error: isError,
            errorMessage: isError ? finalAnalysis?.ui_title : undefined,
            anomaliesCount: (finalAnalysis?.components || []).reduce((acc: number, c: any) => {
                if (c.type === 'InsightList' && Array.isArray(c.props?.insights)) {
                    return acc + c.props.insights.filter((ins: any) => ins.type === 'alert' || ins.type === 'warning').length;
                }
                return acc;
            }, 0),
            insightsCount: (finalAnalysis?.components || []).reduce((acc: number, c: any) => {
                if (c.type === 'InsightList' && Array.isArray(c.props?.insights)) {
                    return acc + c.props.insights.length;
                }
                return acc;
            }, 0)
        };

        workflowExpDecision = activeExperiment.recordOutcome(activeVariant.variantId, execMetrics);

        context.addEvent({
            agentRole: 'A/B Testing Engine',
            action: workflowExpDecision.action === 'promoted' 
                ? 'Agent Configuration Promoted'
                : (workflowExpDecision.action === 'circuit_breaker_rollback' 
                    ? 'Circuit Breaker Rollback' 
                    : 'Agent Experiment Evaluated'),
            modelName: 'Local/ExperimentManager',
            prompt: `Workflow evaluation: variant='${activeVariant.variantId}', action='${workflowExpDecision.action}', reason=${workflowExpDecision.reason}`,
            output: {
                experimentId: activeExperiment.id,
                variantId: activeVariant.variantId,
                metrics: execMetrics,
                decision: workflowExpDecision,
                performance: activeExperiment.getPerformance(activeVariant.variantId)
            },
            durationMs: 0
        });
    }

    params.onStage?.({
        stage: 'completed',
        task,
        digests: latestClusterDigests,
        finalAnalysis
    });

    let workflowSnapshotId: string | undefined;
    if (tieredCacheEnabled && !params.bypassCache && finalAnalysis) {
        if (settings?.tieredCacheSettings?.enableStateSnapshots !== false) {
            const snapId = `snap-${Date.now()}-${crypto.randomUUID()}`;
            workflowSnapshotId = snapId;
            const stateToSnap = {
                task,
                complexity,
                finalAnalysisTitle: finalAnalysis?.ui_title,
                eventsCount: context.events.length,
                analystsCount: analysts.length
            };
            const baseSnap = globalTieredCache.saveSnapshot(snapId, stateToSnap);
            const comp = SelectiveSnapshotter.compressPayload(JSON.stringify(stateToSnap));
            context.addEvent({
                agentRole: 'State Compression Engine',
                action: 'State Snapshot Compressed',
                modelName: 'Local/SelectiveSnapshotter',
                prompt: `Saved compressed state snapshot '${snapId}' (${comp.originalByteSize} -> ${comp.compressedByteSize} bytes, ${comp.reductionPercent}% reduction)`,
                output: {
                    snapshotId: snapId,
                    hash: baseSnap.hash,
                    originalBytes: comp.originalByteSize,
                    compressedBytes: comp.compressedByteSize,
                    reductionPercent: comp.reductionPercent
                },
                durationMs: 0
            });
        }
    }

    if (profilingEnabled) {
        globalUnifiedProfiler.recordWorkflowRun({
            durationMs: workflowDurationMs,
            cache: tieredCacheEnabled ? {
                l1Hits: workflowTieredCacheHit?.tier === 'L1' ? 1 : 0,
                l2Hits: workflowTieredCacheHit?.tier === 'L2' ? 1 : 0,
                l3Hits: workflowTieredCacheHit?.tier === 'L3' ? 1 : 0,
                misses: !workflowTieredCacheHit?.found ? 1 : 0,
                savedTokens: workflowTieredCacheHit?.found ? 250 : 0
            } : undefined,
            scheduler: workflowSchedulingResult ? {
                totalTasks: workflowSchedulingResult.totalTasks,
                successfulTasks: workflowSchedulingResult.successfulTasks,
                failedTasks: workflowSchedulingResult.failedTasks,
                totalQueueWaitMs: workflowSchedulingResult.totalQueueWaitMs,
                totalExecutionMs: workflowSchedulingResult.totalExecutionMs,
                totalBackpressureDelayMs: workflowSchedulingResult.totalBackpressureDelayMs,
                stolenTaskCount: workflowSchedulingResult.stolenTaskCount
            } : undefined,
            compression: workflowOriginalPromptTokens > 0 ? {
                totalOriginalTokens: workflowOriginalPromptTokens,
                totalCompressedTokens: workflowCompressedPromptTokens,
                totalTokensSaved: workflowPromptTokensSaved,
                deduplicatedSegmentsCount: workflowDeduplicatedCount
            } : undefined,
            hierarchy: workflowHierarchyMetrics ? {
                treeDepth: workflowHierarchyMetrics.treeDepth,
                totalNodes: workflowHierarchyMetrics.totalNodes,
                tierCounts: workflowHierarchyMetrics.tierCounts,
                delegatedTasksCount: workflowHierarchyMetrics.delegationsCount,
                escalatedTasksCount: workflowHierarchyMetrics.escalationsCount
            } : undefined
        });
    }

    const feedbackEnabled = settings?.feedbackSettings?.enabled !== false;
    let workflowFeedbackReport: SwarmFeedbackReport | undefined;
    if (feedbackEnabled) {
        try {
            const qualityScore = workflowLifecycleResult?.computedRating ? workflowLifecycleResult.computedRating : (isSuccess ? 0.90 : 0.40);
            const failoverCount = (context.events || []).filter(e => e.action?.toLowerCase().includes('failover')).length;
            const hardErrorCount = isSuccess ? 0 : 1;
            const errorCount = hardErrorCount + failoverCount;

            const participatingRoles = Array.from(new Set(
                (analysts && analysts.length > 0
                    ? analysts.map(a => a.role).filter(Boolean)
                    : (settings?.agents || []).map((a: any) => a.role).filter(Boolean))
                    .filter((role: string) => !isPipelineAccuracyRole(role))
            ));

            const baseOperationalAccuracy = isSuccess ? 0.95 : 0.30;
            const ledgerStats = analystLedger.getAverageAccuracy(targetAppId, participatingRoles);
            const blendWeight = ledgerStats.totalOutcomes > 0 ? Math.min(0.50, ledgerStats.totalOutcomes * 0.05) : 0;
            const accuracyScore = Math.round(((1 - blendWeight) * baseOperationalAccuracy + blendWeight * ledgerStats.accuracy) * 1000) / 1000;

            const tokensConsumed = workflowTotalTokens || (metrics?.totalTasks ? metrics.totalTasks * 400 : 800);
            const tokenSavings = workflowPromptTokensSaved;

            const fbResult = await globalFeedbackEngine.processFeedback({
                workflowId: (context as any).id || `wf-${Date.now()}`,
                task,
                appId: targetAppId,
                agentRoles: participatingRoles,
                durationMs: workflowDurationMs,
                targetTier: complexity === 'instant' ? 'instant' : 'complex',
                tokenSavings,
                tokensConsumed,
                qualityScore,
                accuracyScore,
                errorCount,
                hardErrorCount,
                failoverCount,
                anomalyCount: (finalAnalysis?.components || []).reduce((acc: number, c: any) => {
                    if (c.type === 'InsightList' && Array.isArray(c.props?.insights)) {
                        return acc + c.props.insights.filter((ins: any) => ins.type === 'alert' || ins.type === 'warning').length;
                    }
                    return acc;
                }, 0),
                finalInsightSnippet: typeof finalAnalysis === 'string' ? finalAnalysis.slice(0, 150) : (finalAnalysis?.ui_title || JSON.stringify(finalAnalysis).slice(0, 150)),
                inputData: data,
                parametersUsed: parametersUsed,
                proposedParameters,
                promotionEnabled
            });

            workflowFeedbackReport = {
                reward: fbResult.reward,
                tunedParameters: fbResult.tunedParameters,
                driftAlerts: fbResult.driftAlerts,
                outcomeId: fbResult.outcomeId,
                policyUpdated: fbResult.policyUpdated
            };

            const hasEmptyPicks = Array.isArray(finalAnalysis?.picks) && finalAnalysis.picks.length === 0;
            // Feed reinforcement learning reward into load balancer for failover priority weighting
            if (!hasEmptyPicks && fbResult.reward?.compositeReward !== undefined) {
                for (const analyst of analysts) {
                    globalLoadBalancer.recordReward(analyst.provider, fbResult.reward.compositeReward);
                }
                if (managerAgent) {
                    globalLoadBalancer.recordReward(managerAgent.provider, fbResult.reward.compositeReward);
                }
            }

            context.addEvent({
                agentRole: 'Feedback & Learning Engine',
                action: 'Policy Tuned & Outcome Indexed',
                modelName: 'Local/RL-Evolutionary-Optimizer',
                prompt: `Feedback processed: composite reward=${fbResult.reward.compositeReward}, drift alerts=${fbResult.driftAlerts.length}`,
                output: {
                    reward: fbResult.reward.compositeReward,
                    rewardComponents: fbResult.reward.components,
                    rewardInputs: {
                        qualityScore,
                        accuracyScore,
                        errorCount,
                        hardErrorCount,
                        failoverCount,
                        durationMs: workflowDurationMs,
                        tokensConsumed,
                        tokenSavings,
                        computedRating: workflowLifecycleResult?.computedRating ?? null
                    },
                    policyUpdated: fbResult.policyUpdated,
                    outcomeId: fbResult.outcomeId,
                    activePolicy: fbResult.tunedParameters,
                    driftAlerts: fbResult.driftAlerts
                },
                durationMs: 0
            });
        } catch (fbErr: any) {
            console.warn('[Swarm] Feedback processing failed:', fbErr);
        }
    }

    // Step 7b: Adaptive Learning Rates & Shaped Reward Optimization
    let workflowShapedReward: {
        shapedReward: number;
        components: {
            extrinsic: number;
            noveltyBonus: number;
            redundancyPenalty: number;
        };
    } | undefined;

    if (coordinationEnabled) {
        const hasEmptyPicks = Array.isArray(finalAnalysis?.picks) && finalAnalysis.picks.length === 0;
        const extrinsic = hasEmptyPicks
            ? 0.5
            : (workflowLifecycleResult?.computedRating
                ? workflowLifecycleResult.computedRating
                : (isSuccess ? 0.90 : 0.35));

        if (coordinationSettings?.rewardShaping !== false) {
            if (hasEmptyPicks) {
                workflowShapedReward = {
                    shapedReward: 0.5,
                    components: { extrinsic: 0.5, noveltyBonus: 0, redundancyPenalty: 0 }
                };
            } else {
                const noveltyScore = Math.max(0, 1.0 - (p.workflowTieredCacheHit?.similarity ?? 0));
                const redundancyCount = getHypothesisLayer(targetAppId, (context as any)?.id).getHypotheses('refuted').length;
                workflowShapedReward = globalShapedRewardPolicy.calculateShapedReward({
                    extrinsicReward: extrinsic,
                    noveltyScore,
                    redundancyCount
                });
            }
        }

        if (coordinationSettings?.adaptiveLearningRates !== false) {
            const targetReward = workflowShapedReward?.shapedReward ?? extrinsic;
            const updatedRates: Record<string, number> = {};
            for (const analyst of analysts) {
                // Rate update logic deleted; leaving explorationFactor logs via rates map
                updatedRates[analyst.role] = globalLearningRateManager.getLearningRate(analyst.role);
            }
            updatedRates[managerAgent.role || 'Manager Node'] = globalLearningRateManager.getLearningRate(managerAgent.role || 'Manager Node');

            const bestPolicy = globalFeedbackEngine.getPolicyOptimizer(targetAppId).getBestPolicy();
            for (const key of Object.keys(updatedRates)) {
                updatedRates[key] = bestPolicy.explorationFactor;
            }

            context.addEvent({
                agentRole: 'Adaptive Learning Coordinator',
                action: 'Agent Learning Rates Updated',
                modelName: 'Local/AgentAdaptiveLearningRateManager',
                prompt: `Logged explorationFactor across ${Object.keys(updatedRates).length} agents`,
                output: {
                    reward: targetReward,
                    agentRates: updatedRates
                },
                durationMs: 0
            });
        }
    }

    return {
        metrics,
        workflowFeedbackReport,
        workflowExpDecision,
        workflowSnapshotId,
        workflowShapedReward
    };
}
