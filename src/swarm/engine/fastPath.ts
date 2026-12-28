import { processAndRecordToolCalls } from './toolExecutionHelper.ts';
import type { ProcessToolCallsResult } from './toolExecutionHelper.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import type { AgentVariantConfig, ExperimentDecision } from '../experiment.ts';
import { AgentExperiment } from '../experiment.ts';
import { globalPromptCompressor } from '../compression.ts';
import { globalPayloadCache, globalSemanticCache, isSemanticCacheEnabled } from '../cache.ts';
import { globalMetricsCollector, globalUnifiedProfiler } from '../profiler.ts';
import { globalTieredCache } from '../tieredCache.ts';
import { globalFeedbackEngine } from '../feedback.ts';
import { globalKnowledgeGraph } from '../knowledgeGraph.ts';
import { getHypothesisLayer, globalLearningRateManager } from '../coordination.ts';
import type { SwarmWorkflowResult, SwarmWorkflowParams } from './types.ts';
import { ANALYST_SYSTEM_INSTRUCTION } from './constants.ts';
import { partitionTaskAndContract, formatUserTaskSection } from './analystExecution.ts';
import { MemoryCortex, normalizeDomain, extractEntityIds } from '../memory.ts';
import { ToolRegistry } from '../tools/index.ts';
import { createToolRegistryForApp, getAppProfile } from '../appProfiles.ts';
import { stableDataHash } from '../cache/semanticBaselineCache.ts';
import { guardAnalystResponse } from '../parser.ts';
import { describeAnalystGuardRepair, getSeatFeedbackNote, recordSeatFeedback } from './seatFeedback.ts';
import { createSeatMemoryBudget } from './memoryGrounding.ts';
import { buildCompactRunDiagnostics, buildSeatModelSummary } from './runDiagnostics.ts';
import { sanitizeMemoryRecallFields, sanitizeStaleRowReferences } from '../memory/memorySanitizer.ts';
import { getModelCapabilities } from '../providers/profiles/registry.ts';
import { loadControlPlanePromptContext } from './controlPlaneReadPath.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';

export async function executeFastPath(
    fastPathDecision: any, analysts: Agent[], context: SwarmContext, params: SwarmWorkflowParams, settings: any,
    activeVariant: AgentVariantConfig | undefined, activeExperiment: AgentExperiment | undefined,
    cacheKey: string, cacheQuery: string, agentConfigVersion: string, targetAppId: string, memoryCortex: MemoryCortex | undefined,
    workflowStartTime: number, tieredCacheEnabled: boolean, coordinationEnabled: boolean,
    toolRegistryParam?: ToolRegistry
): Promise<SwarmWorkflowResult | null> {
    const { task, data } = params;
    const bypassCache = params.bypassCache ?? false;
    let finalAnalysis: any = null;
    let workflowOriginalPromptTokens = 0;
    let workflowCompressedPromptTokens = 0;
    let workflowPromptTokensSaved = 0;
    let workflowDeduplicatedCount = 0;

    const trustedToolObjects =
        Array.isArray(params.tools) && params.tools.some((t: any) => t && typeof t === 'object' && typeof (t as any).execute === 'function');
    const toolRegistry: ToolRegistry = toolRegistryParam instanceof ToolRegistry
        ? toolRegistryParam
        : (params.tools instanceof ToolRegistry
            ? params.tools
            : (trustedToolObjects
                ? new ToolRegistry(params.tools as any)
                : (Array.isArray(params.tools)
                    ? createToolRegistryForApp(getAppProfile(targetAppId), params.tools as any)
                    : (settings?.tools instanceof ToolRegistry
                        ? settings.tools
                        : createToolRegistryForApp(getAppProfile(targetAppId))))));

    const fastAnalyst = analysts[0];
    if (!fastAnalyst) {
        // No specialist seat available for the fast-path dispatch; let the caller fall through to the full swarm.
        return null;
    }
    const adHocTools = getModelCapabilities(fastAnalyst.provider, (fastAnalyst as any).modelName).adHocTools;
    context.addEvent({
        agentRole: 'Model Router',
        action: 'Fast-Path Short-Circuit Activated',
        modelName: 'Local/TypeScript',
        prompt: `Short-circuiting execution: ${fastPathDecision.reason}`,
        output: {
            bypassed: ['Data Profiler', 'Token Budgeter / Chunker', 'Qdrant Vector Cortex', 'Multi-Analyst Fanout', 'Critic Verification Loop'],
            dispatchedTo: fastAnalyst.role,
            estimatedTokens: fastPathDecision.estimatedTokens
        },
        durationMs: 0
    });

    params.onStage?.({ stage: 'manager_synthesis', task });

    // Step 0: Sub-5ms Action Plan Cache pre-check before model invocation
    if (!bypassCache && memoryCortex) {
        try {
            const planLookup: any = await memoryCortex.lookupActionPlan(task, targetAppId);
            if (planLookup?.hit && planLookup.actionPlan) {
                const dynamicStart = Date.now();
                const liveExecutionResults = await memoryCortex.getActionPlanCache().executeLivePlan(
                    planLookup.actionPlan,
                    async (toolName, toolParams) => toolRegistry.execute(toolName, toolParams)
                );
                const lookupLatency = Math.max(1, Math.round(planLookup.latencyMs || 0));
                context.addEvent({
                    agentRole: 'Semantic Action Cache Interceptor',
                    action: 'Action Plan Cache Hit (Fast-Path Bypassed Model)',
                    modelName: 'Local/ActionPlanCache',
                    prompt: `Action Plan hit for '${task.slice(0, 80)}' (similarity: ${planLookup.similarity?.toFixed(4)}, latency: ${lookupLatency}ms)`,
                    output: {
                        planId: planLookup.actionPlan.id,
                        intent: planLookup.actionPlan.intent,
                        entities: planLookup.actionPlan.entities,
                        toolExecutionSteps: planLookup.actionPlan.toolExecutionSteps,
                        liveExecutionResults,
                        modelBypassed: true
                    },
                    durationMs: Math.max(1, Date.now() - dynamicStart)
                });

                const toolInsights = liveExecutionResults.map(r => `[Tool Result: ${r.tool}]: ${JSON.stringify(r.result)}`);
                finalAnalysis = {
                    ui_title: `Fast Analysis: ${task.substring(0, 40)}`,
                    components: [{
                        id: 'fast-summary',
                        type: 'InsightList',
                        props: {
                            title: 'Key Insights',
                            insights: toolInsights.length > 0
                                ? toolInsights.map((i: string) => ({ type: 'info', message: i }))
                                : [{ type: 'info', message: `Executed cached action plan for ${planLookup.actionPlan.intent}` }]
                        }
                    }]
                };
            }
        } catch {
            // Non-critical action plan lookup failure; proceed to model execution
        }
    }

    try {
        if (!finalAnalysis) {
            const toolPrompt = adHocTools && toolRegistry.list().length > 0 ? `\n\n${toolRegistry.renderPromptSchema()}` : '';
            const baseInstruction = activeVariant?.systemPrompts?.[fastAnalyst.id || fastAnalyst.role]
                || activeVariant?.systemPrompts?.[fastAnalyst.role]
                || ANALYST_SYSTEM_INSTRUCTION;
            const fastSeat = (fastAnalyst as any).id || fastAnalyst.role;
            let fastInstruction = baseInstruction + toolPrompt;
            const fastSeatNote = await getSeatFeedbackNote({
                cortex: memoryCortex,
                appId: targetAppId,
                seat: fastSeat,
                gameId: Array.isArray(params.eventIds) ? params.eventIds[0] : undefined,
                memoryBudget: createSeatMemoryBudget(fastSeat, { runBudget: params.runMemoryBudget }),
                disableCortexRead: Boolean(params.disableMemoryRetrieval || (settings as any)?.disableMemoryRetrieval || (settings as any)?.responseSchema === 'morning_judge')
            }).catch(() => '');
            if (fastSeatNote) fastInstruction = `${fastInstruction}\n\n${fastSeatNote}`;
            const controlPlaneContext = await loadControlPlanePromptContext({
                appId: targetAppId,
                domain: settings?.domain || params.domain
            });
            if (controlPlaneContext.promptBlock) {
                fastInstruction = `${fastInstruction}\n\n${controlPlaneContext.promptBlock}`;
            }
            fastAnalyst.setSystemInstruction(fastInstruction);
            const { userTask: cleanFastTask, contractBlock: fastContractBlock } = partitionTaskAndContract(
                task,
                params.userPrompt ?? params.userQuestion
            );
            const fastContractSection = fastContractBlock ? `\n\nOutput & Slate Contract:\n${fastContractBlock}` : '';
            const fastPrompt = `${formatUserTaskSection(cleanFastTask)}${fastContractSection}\n\nData:\n${data || "(No additional data payload)"}`;

            let effectiveFastPrompt = fastPrompt;
            if (settings?.compressionSettings?.enabled) {
                const comp = globalPromptCompressor.compress(fastPrompt, {
                    targetReductionRatio: settings.compressionSettings.targetReductionRatio,
                    similarityThreshold: settings.compressionSettings.similarityThreshold,
                    maxTokens: settings.compressionSettings.maxTokens,
                    preserveAnomalies: settings.compressionSettings.preserveAnomalies,
                    stripBoilerplate: settings.compressionSettings.stripBoilerplate
                });
                if (comp.tokensSaved > 0) {
                    effectiveFastPrompt = comp.compressedText;
                    workflowOriginalPromptTokens += comp.originalTokens;
                    workflowCompressedPromptTokens += comp.compressedTokens;
                    workflowPromptTokensSaved += comp.tokensSaved;
                    workflowDeduplicatedCount += comp.deduplicatedSegmentsCount;
                    context.addEvent({
                        agentRole: 'Prompt Compression Engine',
                        action: 'Prompt Compressed',
                        modelName: 'Local/PromptCompressor',
                        prompt: `Compressed fast-path prompt: ${comp.originalTokens} -> ${comp.compressedTokens} tokens (${Math.round(comp.reductionRatio * 100)}% reduction)`,
                        output: comp,
                        durationMs: comp.processingTimeMs
                    });
                }
            }

            const rawOutput = await fastAnalyst.run(effectiveFastPrompt, context, {
                responseMimeType: "application/json",
                ...activeVariant?.parameters
            });

            const toolOutcome: ProcessToolCallsResult = adHocTools
                ? await processAndRecordToolCalls({
                    rawOutput,
                    toolRegistry,
                    context,
                    memoryCortex,
                    task,
                    targetAppId
                })
                : { toolCalls: [], toolResults: [], strippedOutput: rawOutput, hasToolCalls: false };
            const { toolResults, strippedOutput } = toolOutcome;

            const guarded = guardAnalystResponse(strippedOutput, fastAnalyst.role);
            if ((guarded as any)._repaired === true || (guarded as any)._placeholder === true || (Array.isArray((guarded as any).flags) && (guarded as any).flags.length > 0)) {
                await recordSeatFeedback({
                    cortex: memoryCortex,
                    context,
                    appId: targetAppId,
                    workflowId: (context as any).id || (params as any).workflowId,
                    seat: fastSeat,
                    role: fastAnalyst.role,
                    gameId: Array.isArray(params.eventIds) ? params.eventIds[0] : undefined,
                    domain: settings?.domain || (params as any).domain,
                    kind: (guarded as any)._placeholder === true ? 'reject' : 'repair',
                    source: 'fast_analyst_guard',
                    reason: describeAnalystGuardRepair(guarded, fastAnalyst.role),
                    fix: 'guardAnalystResponse repaired the fast-path reply before use',
                    produced: String(rawOutput ?? '')
                });
            }
            for (const tr of toolResults) {
                if (tr.success) {
                    guarded.insights.push(`[Tool Result: ${tr.tool}]: ${JSON.stringify(tr.result)}`);
                }
            }

            finalAnalysis = {
                ui_title: `Fast Analysis: ${task.substring(0, 40)}`,
                components: [{
                    id: 'fast-summary',
                    type: 'InsightList',
                    props: {
                        title: 'Key Insights',
                        insights: guarded.insights.map((i: string) => ({ type: 'info', message: i }))
                    }
                }]
            };
        }

        if (finalAnalysis && !finalAnalysis.ui_title?.toLowerCase().includes("error")) {
            if (!bypassCache) {
                globalPayloadCache.set(cacheKey, finalAnalysis);
                if (isSemanticCacheEnabled()) {
                    globalSemanticCache.set(task, finalAnalysis, {
                        appId: targetAppId,
                        dataHash: stableDataHash(data),
                        data,
                        configVersion: agentConfigVersion
                    });
                }
            }
            if (memoryCortex) {
                const content = sanitizeStaleRowReferences(`Task: ${task}\nResult: ${finalAnalysis.ui_title || 'Fast analysis complete'}`);
                const writeOriginApp = (params as any).originApp || (params as any).callerAppId || targetAppId;
                const domain = normalizeDomain(settings?.domain || (params as any).domain, task);
                const entityIds = extractEntityIds(task, (params as any).entityIds || settings?.entityIds);
                const workflowId = (context as any).id || (params as any).workflowId;
                const meta = sanitizeMemoryRecallFields({
                    workflowId,
                    originApp: writeOriginApp,
                    appId: writeOriginApp,
                    domain,
                    memoryType: 'judgment' as const,
                    entityIds,
                    agentRole: fastAnalyst.role,
                    complexity: 'instant' as const,
                    verified: false,
                    qualityRating: 0.90,
                    feedback: 'Fast-path short-circuit: validated instant-tier heuristic',
                    attempts: 1,
                    task,
                    fastPath: true
                });
                try {
                    const storedId = await memoryCortex.store(content, meta);
                    if (params.onMemoryLearned) {
                        params.onMemoryLearned({ appId: writeOriginApp, content, id: storedId ?? undefined, metadata: meta });
                    }
                } catch (err: any) {
                    console.warn(`[Fast-Path] Memory storage failed:`, err);
                }
            }
        }

        const workflowDurationMs = Date.now() - workflowStartTime;
        globalMetricsCollector.recordTaskExecution({
            success: true,
            durationMs: workflowDurationMs,
            agentRole: fastAnalyst.role,
            provider: fastAnalyst.provider
        });
        const metrics = globalMetricsCollector.getBaselineReport();
        context.addEvent({
            agentRole: 'System Profiler',
            action: 'Workflow Metrics Baseline',
            modelName: 'Local/MetricsCollector',
            prompt: `Fast-path baseline recorded: completionRate=${metrics.overallCompletionRatePercent}%, latency=${workflowDurationMs}ms, totalTasks=${metrics.totalTasks}`,
            output: metrics,
            durationMs: workflowDurationMs
        });

        params.onStage?.({ stage: 'completed', task, finalAnalysis });

        let fastPathExpDecision: ExperimentDecision | undefined;
        if (activeExperiment && activeVariant && settings?.experimentSettings?.autoRecordMetrics !== false) {
            const execMetrics = {
                durationMs: workflowDurationMs,
                rlaifScore: 0.90,
                tokensTotal: fastPathDecision.estimatedTokens || 500,
                error: false,
                insightsCount: Array.isArray(finalAnalysis?.components?.[0]?.props?.insights)
                    ? finalAnalysis.components[0].props.insights.length
                    : 1
            };
            fastPathExpDecision = activeExperiment.recordOutcome(activeVariant.variantId, execMetrics);
            context.addEvent({
                agentRole: 'A/B Testing Engine',
                action: fastPathExpDecision.action === 'promoted' ? 'Agent Configuration Promoted' : (fastPathExpDecision.action === 'circuit_breaker_rollback' ? 'Circuit Breaker Rollback' : 'Agent Experiment Evaluated'),
                modelName: 'Local/ExperimentManager',
                prompt: `Fast-path evaluation: variant='${activeVariant.variantId}', action='${fastPathExpDecision.action}', reason=${fastPathExpDecision.reason}`,
                output: { experimentId: activeExperiment.id, variantId: activeVariant.variantId, metrics: execMetrics, decision: fastPathExpDecision, performance: activeExperiment.getPerformance(activeVariant.variantId) },
                durationMs: 0
            });
        }

        if (tieredCacheEnabled && finalAnalysis) {
            globalTieredCache.set(cacheQuery, finalAnalysis, cacheQuery, { appId: targetAppId });
        }

        const profilingSettings = settings?.profilingSettings;
        const profilingEnabled = profilingSettings?.enabled !== false;
        if (profilingEnabled) {
            globalUnifiedProfiler.recordWorkflowRun({
                durationMs: workflowDurationMs,
                cache: tieredCacheEnabled ? { misses: 1 } : undefined,
                compression: workflowOriginalPromptTokens > 0 ? {
                    totalOriginalTokens: workflowOriginalPromptTokens,
                    totalCompressedTokens: workflowCompressedPromptTokens,
                    totalTokensSaved: workflowPromptTokensSaved,
                    deduplicatedSegmentsCount: workflowDeduplicatedCount
                } : undefined
            });
        }

        const feedbackEnabled = settings?.feedbackSettings?.enabled !== false;
        let fastPathFeedbackReport: any = undefined;
        if (feedbackEnabled) {
            try {
                const fbResult = await globalFeedbackEngine.processFeedback({
                    workflowId: (context as any).id || `wf-${Date.now()}`,
                    task,
                    appId: targetAppId,
                    agentRoles: (() => {
                        const analystRoles = (analysts && analysts.length > 0)
                            ? analysts.map(a => a.role).filter(Boolean)
                            : [];
                        const mgrRoles = (settings?.agents || [])
                            .filter((a: any) => {
                                const id = String(a?.id || '').toLowerCase();
                                const role = String(a?.role || '').toLowerCase();
                                return id === 'manager' || id.includes('mgr') || role.includes('manager') || role.includes('orchestrator') || role.includes('compiler');
                            })
                            .map((a: any) => a.role)
                            .filter(Boolean);
                        const combined = Array.from(new Set([...mgrRoles, ...analystRoles]));
                        return combined.length > 0
                            ? combined
                            : (settings?.agents || []).map((a: any) => a.role).filter(Boolean);
                    })(),
                    durationMs: workflowDurationMs,
                    targetTier: 'instant',
                    tokenSavings: workflowPromptTokensSaved,
                    tokensConsumed: 100,
                    qualityScore: 0.95,
                    accuracyScore: 0.98,
                    errorCount: 0,
                    finalInsightSnippet: typeof finalAnalysis === 'string' ? finalAnalysis.slice(0, 150) : (finalAnalysis?.ui_title || JSON.stringify(finalAnalysis).slice(0, 150)),
                    inputData: data,
                    parametersUsed: (params as any).learningRun?.parametersUsed ?? globalFeedbackEngine.getPolicyOptimizer(targetAppId).getBestPolicy(),
                    proposedParameters: (params as any).learningRun?.proposedParameters,
                    promotionEnabled: (params as any).learningRun?.promotionEnabled
                });
                fastPathFeedbackReport = {
                    reward: fbResult.reward,
                    tunedParameters: fbResult.tunedParameters,
                    driftAlerts: fbResult.driftAlerts,
                    outcomeId: fbResult.outcomeId,
                    policyUpdated: fbResult.policyUpdated
                };
            } catch (fbErr: any) {
                console.warn('[Fast-Path] Feedback processing failed:', fbErr);
            }
        }

        const fastDiagnostics = buildCompactRunDiagnostics({
            events: context.events,
            totalMs: workflowDurationMs
        });
        const fastSeatSummary = buildSeatModelSummary(fastDiagnostics);
        if (fastDiagnostics.timeoutSummary && fastDiagnostics.timeoutSummary !== '[Timeout Summary] none') {
            console.warn(fastDiagnostics.timeoutSummary);
            context.addEvent({
                agentRole: 'System Orchestrator',
                action: 'Run Timeout Summary',
                modelName: 'Local/DeterministicMetrics',
                prompt: fastDiagnostics.timeoutSummary,
                output: { timeoutSummary: fastDiagnostics.timeoutSummary },
                durationMs: 0
            });
        }
        return {
            workflowId: (context as any).id,
            events: context.events,
            finalAnalysis,
            metrics,
            diagnostics: fastDiagnostics,
            seat_models: fastSeatSummary.seat_models,
            model_substitutions: fastSeatSummary.model_substitutions,
            fallback_summary: fastSeatSummary.fallback_summary,
            timeout_summary: fastDiagnostics.timeoutSummary,
            providerReport: globalProviderLimiter.getProviderReport(),
            experiment: activeExperiment && activeVariant ? {
                experimentId: activeExperiment.id,
                variantId: activeVariant.variantId,
                variantName: activeVariant.name,
                decision: fastPathExpDecision
            } : undefined,
            compression: workflowOriginalPromptTokens > 0 ? {
                originalTokens: workflowOriginalPromptTokens,
                compressedTokens: workflowCompressedPromptTokens,
                tokensSaved: workflowPromptTokensSaved,
                reductionRatio: Math.round((workflowPromptTokensSaved / workflowOriginalPromptTokens) * 1000) / 1000,
                deduplicatedSegmentsCount: workflowDeduplicatedCount
            } : undefined,
            tieredCache: tieredCacheEnabled ? {
                hit: false,
                latencyMs: workflowDurationMs,
                metrics: globalTieredCache.getMetrics()
            } : undefined,
            unifiedBaselines: profilingEnabled ? globalUnifiedProfiler.getUnifiedBaselineReport() : undefined,
            feedback: fastPathFeedbackReport,
            coordination: coordinationEnabled && (globalKnowledgeGraph.getVersion() > 0 || settings?.coordinationSettings?.enabled === true) ? {
                knowledgeGraphVersion: globalKnowledgeGraph.getVersion(),
                totalNodes: globalKnowledgeGraph.getStats().totalNodes,
                totalEdges: globalKnowledgeGraph.getStats().totalEdges,
                hypothesesCount: getHypothesisLayer(targetAppId, (context as any).id).getHypotheses().length,
                validatedHypothesesCount: getHypothesisLayer(targetAppId, (context as any).id).getHypotheses('validated').length,
                agentLearningRates: Object.fromEntries(
                    globalLearningRateManager.getAllStates().map(s => [s.agentId, s.learningRate])
                )
            } : undefined
        };
    } catch (err: any) {
        console.warn(`[Fast-Path] Short-circuit failed, falling back to full swarm pipeline:`, err);
        return null;
    }
}
