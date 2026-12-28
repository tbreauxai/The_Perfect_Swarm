import type { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import type { SwarmWorkflowParams } from './types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig } from '../experiment.ts';
import { ToolRegistry } from '../tools/index.ts';
import { dedupePicksByDistinctEventId } from '../tools/claimGrounding.ts';
import { parseGameHeaders, renderHeaders, type GameHeader } from '../context/gameHeaders.ts';
import { filterHeadersByEventIds, resolveSelectedGameIds } from '../context/selectedGames.ts';
import {
    globalHierarchicalMessageBus,
    type ClusterDigest,
    type SwarmTopology,
    type SpecialistReportInput
} from '../communication.ts';
import {
    globalSpecialistRouter,
    globalTokenBudgetManager,
    globalSpecialistProfiler,
    globalNodeCapacityManager,
    type SpecialistRoutingPlan
} from '../loadBalancer.ts';
import {
    HierarchicalSpecialistTree,
    type HierarchyMetrics
} from '../hierarchy.ts';
import {
    AdaptiveTaskScheduler,
    type ScheduledTask,
    type SchedulerExecutionResult,
    type TaskPriority
} from '../scheduler.ts';
import {
    DependencyGraph,
    SpeculativeExecutionCoordinator,
    type SpeculativeTask
} from '../speculative.ts';
import {
    globalPredictionWorkerPool,
    type PartialPrediction
} from '../optimization.ts';
import { publishInteragentCoordination } from './coordinationPipeline.ts';
import type { MemoryCortex } from '../memory.ts';
import { setupClusterTopology } from './clusterTopology.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { getProviderChunkLimits } from '../promptFitPolicy.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { getModelCapabilities } from '../providers/profiles/registry.ts';
import { getSignalDeadlineAt } from '../utils/abort.ts';
import { DEFAULT_RUN_DEADLINE_MS } from '../server/runLimits.ts';
import { isScorecardMode } from './scorecard.ts';
import { isAfternoonSeatScopeActive } from './seatScope.ts';
import { evaluateEarlyExit } from './earlyExit.ts';
import { isGuardedZeroPickShortCircuit } from './guardedZeroPickShortCircuit.ts';
import type { DossierDataGap, UnifiedSlateDossier } from './unifiedDossier.ts';
import type { UniversalDataFrame } from './universalNormalizer.ts';
import type { SynthesizedPersonaPlan } from './personaSynthesizer.ts';
import type { RunMemoryBudget } from './memoryGrounding.ts';
import type { GameEvidencePlan } from './evidencePlanner.ts';

export interface ClusterPipelineParams {
    task: string;
    data?: string;
    analysts: Agent[];
    managerAgent: Agent;
    chunks: string[];
    profile: any;
    rawInput: string;
    historicalContext: string;
    targetAppId: string;
    settings?: SwarmEngineSettings;
    activeVariant?: AgentVariantConfig;
    context: SwarmContext;
    toolRegistry: ToolRegistry;
    memoryCortex?: MemoryCortex;
    params: SwarmWorkflowParams;
    optimizationEnabled: boolean;
    coordinationEnabled: boolean;
    bypassCache: boolean;
    unifiedDossier?: UnifiedSlateDossier;
    universalFrame?: UniversalDataFrame;
    universalFramePromptBlock?: string;
    personaPlan?: SynthesizedPersonaPlan;
    distilledGuardrailsBlock?: string;
    /** L94: live control-plane guardrails and skill packs (read-only). */
    controlPlanePromptBlock?: string;
    /** AG10: per-game evidence checklists used to pass known gaps to the critic prompt. */
    evidencePlansByGame?: Record<string, GameEvidencePlan>;
    /** S3d: shared workflow run budget for every seat. */
    runMemoryBudget?: RunMemoryBudget;
}

export interface ClusterPipelineResult {
    allAnalystReports: any[][];
    clusterDigests: Record<string, ClusterDigest>;
    topology: SwarmTopology;
    latestClusterDigests: Record<string, ClusterDigest>;
    earlyPartialPrediction?: PartialPrediction;
    earlyExitTriggered: boolean;
    earlyExitLatencySavedMs: number;
    earlyFinalAnalysis: any | null;
    workflowSchedulingResult?: SchedulerExecutionResult;
    workflowHierarchyMetrics?: HierarchyMetrics;
    workflowOriginalPromptTokens: number;
    workflowCompressedPromptTokens: number;
    workflowPromptTokensSaved: number;
    workflowDeduplicatedCount: number;
    seatVisibility?: Array<{
        seat: string;
        role: string;
        provider: string;
        model: string;
        inputTokens: number;
        inputChars: number;
        inputPreview: string;
        slateChars: number;
        rIdCount: number;
        coveredEventIds: string[];
        dossierChars: number;
        dossierSectionsIncluded: number;
        dossierFullSectionsIncluded?: number;
        dossierTruncated: boolean;
        gapEventIds?: string[];
        fundamentalsGapEventIds?: string[];
        marketGapEventIds?: string[];
        dataGaps?: DossierDataGap[];
        fullSlateParts?: number;
        fullSlateGames?: number;
    }>;
}

/**
 * Explicit analyst pool task timeout sized from the remaining run budget.
 * Falls back to the full default run deadline when no run deadline is attached.
 */
export function resolveAnalystPoolTimeoutMs(
    runDeadlineAt: number | undefined,
    now: number = Date.now()
): number {
    if (runDeadlineAt !== undefined && Number.isFinite(runDeadlineAt) && runDeadlineAt > 0) {
        return Math.max(1, Math.floor(runDeadlineAt - now));
    }
    return DEFAULT_RUN_DEADLINE_MS;
}

/**
 * Splits or partitions payload segments based on assigned provider token capacity:
 * targetChunkTokens = Math.min(providerMaxInputTokens * 0.75, 6000).
 * Guarantees no chunk exceeds the assigned model's input budget.
 */
export function partitionChunkForProvider(chunk: string, provider: string): string[] {
    const { maxInputTokens, targetChunkTokens } = getProviderChunkLimits(provider);
    const estTokens = TokenEstimator.estimatePayloadTokens(chunk);
    if (estTokens <= maxInputTokens) {
        return [chunk];
    }

    const lines = chunk.split('\n');
    const parts: string[] = [];
    let current = '';

    for (const line of lines) {
        const test = current ? `${current}\n${line}` : line;
        if (TokenEstimator.estimatePayloadTokens(test) > targetChunkTokens && current.length > 0) {
            parts.push(current);
            current = line;
        } else {
            current = test;
        }
    }
    if (current.trim().length > 0) {
        parts.push(current);
    }
    return parts.length > 0 ? parts : [chunk];
}

interface ClusterCriticContextInput {
    proposerEntries: Array<{ analyst: Agent; idx: number }>;
    allAnalystReports: any[][];
    headers: GameHeader[];
    boardText: string;
    eventIds?: unknown;
    evidencePlansByGame?: Record<string, { unsatisfiedItems: Array<{ id: string; requiredTool: string }> }>;
}

function buildClusterCriticAuditContext(input: ClusterCriticContextInput): {
    auditContext: {
        summaryText: string;
        targetGameIds: string[];
        proposerReports: any[];
        proposedPicks: any[];
        noPickEventIds: string[];
        proposerStatus: string[];
        knownGaps?: string[];
    };
    hasAnyProposerReport: boolean;
} {
    const { proposerEntries, allAnalystReports, headers, boardText } = input;
    const auditProposerReports: any[] = [];
    const pickSummaryLines: string[] = [];
    const otherSummaryLines: string[] = [];
    const proposerStatus: string[] = [];
    const collectedProposedPicks: any[] = [];
    let hasAnyProposerReport = false;

    const rowToEvent = new Map<string, string>();
    for (const header of headers) {
        for (const option of header.options || []) {
            const row = String((option as any).id || '').trim().toUpperCase();
            if (row && header.eventId) rowToEvent.set(row, String(header.eventId));
        }
    }
    const allEventIds = Array.from(new Set(headers.map(h => String(h.eventId || '').trim()).filter(Boolean)));

    for (const { analyst, idx } of proposerEntries) {
        const reports = (allAnalystReports[idx] || []).filter((rep: any) => rep !== null && rep !== undefined);
        if (reports.length === 0) {
            proposerStatus.push(`- [${analyst.role}] NO OUTPUT — failed to return picks`);
            continue;
        }
        let seatPickCount = 0;
        for (const rep of reports) {
            if (rep && typeof rep === 'object' && rep._placeholder !== true) hasAnyProposerReport = true;
            if (rep && typeof rep === 'object' && rep._placeholder !== true) auditProposerReports.push(rep);
            let rawPicks: any[] = Array.isArray(rep?.picks) ? rep.picks : [];
            if (rawPicks.length === 0 && rep?.scorecard) {
                if (Array.isArray(rep.scorecard.picks)) rawPicks = rep.scorecard.picks;
                else if (rep.scorecard.pick) rawPicks = [rep.scorecard.pick];
            }
            if (rawPicks.length === 0 && Array.isArray(rep?.scorecards)) {
                rawPicks = rep.scorecards.flatMap((sc: any) => {
                    if (!sc || typeof sc !== 'object') return [];
                    if (Array.isArray(sc.picks)) return sc.picks;
                    return sc.pick ? [sc.pick] : [];
                });
            }
            const picks = rawPicks.length > 0
                ? dedupePicksByDistinctEventId(rawPicks, headers, boardText)
                : [];
            if (Array.isArray(rep?.picks) && picks.length !== rep.picks.length) {
                rep.picks = picks;
            }
            if (picks.length > 0) {
                seatPickCount += picks.length;
                for (const pk of picks) collectedProposedPicks.push(pk);
                const pickDescs = picks.map((pk: any) => {
                    const evId = pk.event_id || pk.eventId || pk.game_id || '';
                    const pkReason = pk.reason ?? pk.note;
                    const reasonStr = typeof pkReason === 'string' && pkReason.trim()
                        ? `— ${pkReason.trim().slice(0, 140)}`
                        : (Array.isArray(pk.reasons) && pk.reasons.length > 0 ? `— ${String(pk.reasons[0]).trim().slice(0, 140)}` : '');
                    return [pk.row, pk.game || pk.match || evId, pk.side || pk.pick || pk.selection || pk.team, pk.market, pk.confidence ? `(conf ${pk.confidence})` : '', reasonStr]
                        .filter(Boolean)
                        .join(' ');
                }).filter(Boolean);
                pickSummaryLines.push(`- [${analyst.role}] Proposed ${picks.length} leg(s): ${pickDescs.join(' | ')}`);
            } else if (rep?.scorecard && rep.scorecard.pick) {
                const sc = rep.scorecard;
                seatPickCount += 1;
                collectedProposedPicks.push({
                    row: sc.row,
                    event_id: sc.event_id,
                    pick: sc.pick,
                    reason: sc.summary || sc.reason
                });
                const desc = `${sc.row || ''} ${sc.pick} (${sc.verdict || 'lean'})`.trim();
                pickSummaryLines.push(`- [${analyst.role}] Scorecard pick: ${desc}`);
            } else {
                const text = String(rep?.analysis || rep?.summary || (Array.isArray(rep?.insights) ? rep.insights.join('; ') : '')).slice(0, 220);
                otherSummaryLines.push(`- [${analyst.role}]: ${text || 'No picks proposed'}`);
            }
        }
        if (seatPickCount === 0) {
            proposerStatus.push(`- [${analyst.role}] returned 0 picks`);
        }
    }

    const pickedEventIds = new Set<string>();
    for (const pk of collectedProposedPicks) {
        const explicit = String(pk?.event_id || pk?.eventId || pk?.game_id || '').trim();
        if (explicit) pickedEventIds.add(explicit);
        const row = String(pk?.row || '').trim().toUpperCase();
        const mapped = row ? rowToEvent.get(row) : undefined;
        if (mapped) pickedEventIds.add(mapped);
    }
    const noPickEventIds = allEventIds.filter(id => !pickedEventIds.has(id));
    if (noPickEventIds.length > 0 && hasAnyProposerReport) {
        proposerStatus.push(`- Games with no proposed picks: ${noPickEventIds.join(', ')}`);
    }

    const orderedSummaryLines = [
        ...(collectedProposedPicks.length > 0
            ? [`Total Proposed Picks To Audit: ${collectedProposedPicks.length} ("No picks to evaluate" is INVALID)`]
            : []),
        ...proposerStatus,
        ...pickSummaryLines,
        ...otherSummaryLines
    ];

    const targetGameIds = collectedProposedPicks.length > 0
        ? resolveSelectedGameIds(collectedProposedPicks, headers)
        : resolveSelectedGameIds(auditProposerReports, headers);
    const knownGapGameIds = targetGameIds.length > 0
        ? targetGameIds
        : Object.keys(input.evidencePlansByGame || {});
    const knownGaps = knownGapGameIds.flatMap((gameId) => {
        const plan = input.evidencePlansByGame?.[gameId];
        return plan?.unsatisfiedItems.map(
            (item) => `${gameId}: ${item.id} [${item.requiredTool}]`
        ) ?? [];
    });
    const auditContext = {
        summaryText: orderedSummaryLines.join('\n').slice(0, 1200),
        targetGameIds,
        proposerReports: auditProposerReports,
        proposedPicks: collectedProposedPicks,
        noPickEventIds,
        proposerStatus,
        ...(knownGaps.length > 0 ? { knownGaps: knownGaps.slice(0, 12) } : {})
    };
    return { auditContext, hasAnyProposerReport };
}

export async function runClusterPipeline(p: ClusterPipelineParams): Promise<ClusterPipelineResult> {
    const {
        task,
        data,
        analysts,
        managerAgent,
        chunks,
        profile,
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
        bypassCache
    } = p;

    let workflowOriginalPromptTokens = 0;
    let workflowCompressedPromptTokens = 0;
    let workflowPromptTokensSaved = 0;
    let workflowDeduplicatedCount = 0;
    let workflowSchedulingResult: SchedulerExecutionResult | undefined;
    let workflowHierarchyMetrics: HierarchyMetrics | undefined;
    const coordinationSettings = settings?.coordinationSettings;
    const optSettings = settings?.optimizationSettings;
    const runDeadlineAt = getSignalDeadlineAt((context as any)?.abortSignal as AbortSignal | undefined);
    // Every pool batch gets an explicit timeout from the run budget, never the pool default.
    const analystPoolOptions = () => ({
        timeoutMs: resolveAnalystPoolTimeoutMs(runDeadlineAt),
        ...(runDeadlineAt !== undefined ? { runDeadlineAt } : {})
    });

    const allAnalystReports: any[][] = analysts.map((): any[] => []);
    const seatVisibilityList: NonNullable<ClusterPipelineResult['seatVisibility']> = [];

    // 1. Dynamic Cluster Auto-Discovery & Capability Lead Election
    const {
        topology,
        analystClusterMap,
        specialistTree,
        hierarchicalDelegationCount
    } = setupClusterTopology({
        task,
        data,
        analysts,
        managerAgent,
        chunks,
        settings,
        appId: targetAppId,
        context
    });
    let hierarchicalEscalationCount = 0;

    const expectedClusterRoles: Record<string, string[]> = {};
    for (const analyst of analysts) {
        if (!analyst) continue;
        const aId = analyst.id || analyst.role;
        const cluster = analystClusterMap.get(aId) || 'general-pod';
        (expectedClusterRoles[cluster] ||= []).push(analyst.role);
    }

    // 2. Dynamic Specialist Routing
    if (analysts.length > 0 && chunks.length > 0) {
        let routingPlan: SpecialistRoutingPlan;
        if (chunks.length > 1) {
            routingPlan = globalSpecialistRouter.planDistribution(task, chunks, analysts);
            // Ensure all active analysts evaluate the primary chunk or receive distributed chunk assignments with minimum 1 execution per analyst
            const assignedRoles = new Set(routingPlan.assignments.map(asn => asn.agentRole));
            const unassigned = analysts.filter(a => !assignedRoles.has(a.role));
            if (unassigned.length > 0) {
                unassigned.forEach((analyst, uIdx) => {
                    const maxCap = getModelCapabilities(analyst.provider, (analyst as any).modelName).maxInputTokens;
                    let chunkIdx = uIdx % chunks.length;

                    if (maxCap <= 1500) {
                        const fittingIdx = chunks.findIndex(c => TokenEstimator.estimatePayloadTokens(c) <= maxCap);
                        if (fittingIdx >= 0) {
                            chunkIdx = fittingIdx;
                        }
                    }

                    const chunk = chunks[chunkIdx];
                    const estTokens = Math.max(10, TokenEstimator.estimatePayloadTokens(chunk));
                    const { score: affinity, matchedDomain } = globalSpecialistRouter.scoreAffinity(analyst.role, `${task}\n${chunk}`);
                    routingPlan.assignments.push({
                        chunkIndex: chunkIdx,
                        estimatedTokens: estTokens,
                        agentId: (analyst as any).id || analyst.role,
                        agentRole: analyst.role,
                        provider: analyst.provider,
                        affinityScore: affinity,
                        allocatedTokens: estTokens,
                        reason: matchedDomain
                            ? `Distributed multi-chunk coverage for '${matchedDomain}' (${Math.round(affinity * 100)}%)`
                            : `Distributed multi-chunk coverage (${Math.round(affinity * 100)}%)`
                    });
                    const existingSummary = routingPlan.specialistSummary[analyst.role];
                    if (existingSummary) {
                        existingSummary.chunksAssigned++;
                        existingSummary.tokensAllocated += estTokens;
                    } else {
                        routingPlan.specialistSummary[analyst.role] = {
                            role: analyst.role,
                            chunksAssigned: 1,
                            tokensAllocated: estTokens
                        };
                    }
                    routingPlan.totalEstimatedTokens += estTokens;
                });
            }
        } else {
            const rawEstTokens = Math.max(10, TokenEstimator.estimatePayloadTokens(chunks[0]));
            const assignments = analysts.map(analyst => {
                const maxCap = getModelCapabilities(analyst.provider, (analyst as any).modelName).maxInputTokens;
                const estTokens = Math.min(rawEstTokens, maxCap);
                const { score: affinity, matchedDomain } = globalSpecialistRouter.scoreAffinity(analyst.role, `${task}\n${chunks[0]}`);
                return {
                    chunkIndex: 0,
                    estimatedTokens: estTokens,
                    agentId: (analyst as any).id || analyst.role,
                    agentRole: analyst.role,
                    provider: analyst.provider,
                    affinityScore: affinity,
                    allocatedTokens: estTokens,
                    reason: matchedDomain
                        ? `Matched '${matchedDomain}' domain affinity (${Math.round(affinity * 100)}%)`
                        : `Domain perspective analysis (${Math.round(affinity * 100)}%)`
                };
            });

            const specialistSummary: Record<string, { role: string; chunksAssigned: number; tokensAllocated: number }> = {};
            let totalEstimatedTokens = 0;
            for (let i = 0; i < analysts.length; i++) {
                const a = analysts[i];
                const assignment = assignments[i];
                if (!a || !assignment) continue;
                const allocated = assignment.allocatedTokens;
                totalEstimatedTokens += allocated;
                specialistSummary[a.role] = {
                    role: a.role,
                    chunksAssigned: 1,
                    tokensAllocated: allocated
                };
            }

            routingPlan = {
                totalChunks: 1,
                totalEstimatedTokens,
                assignments,
                specialistSummary
            };
        }

        context.addEvent({
            agentRole: 'Dynamic Task Router',
            action: 'Specialist Dynamic Routing',
            modelName: 'Local/AffinityRouter',
            prompt: `Dynamic specialist routing plan for ${chunks.length} chunk(s) across ${analysts.length} specialist(s)`,
            output: {
                totalChunks: routingPlan.totalChunks,
                totalEstimatedTokens: routingPlan.totalEstimatedTokens,
                assignments: routingPlan.assignments,
                specialistSummary: routingPlan.specialistSummary,
                tokenBudgets: globalTokenBudgetManager.getMetrics(),
                capabilityProfiles: globalSpecialistProfiler.getAllProfiles(targetAppId),
                nodeCapacity: globalNodeCapacityManager.getAllNodeMetrics()
            },
            durationMs: 0
        });

        // 3. Construct Analyst Execution Function
        const curatedDossierText = typeof params.curatedDossier === 'string'
            ? params.curatedDossier
            : params.curatedDossier?.markdown;
        const disableAdHocTools = Boolean(params.seedManifest);

        const executeAnalyst = createAnalystExecutor({
            task,
            userPrompt: params.userPrompt ?? params.userQuestion,
            chunks,
            profile,
            historicalContext,
            targetAppId,
            settings,
            activeVariant,
            context,
            toolRegistry,
            memoryCortex,
            analystClusterMap,
            specialistTree,
            bypassCache,
            scorecardMode: isScorecardMode(params, settings),
            onStage: params.onStage,
            curatedDossier: curatedDossierText,
            unifiedDossier: p.unifiedDossier,
            disableAdHocTools,
            eventIds: params.hop1Plan?.active_event_ids ?? params.eventIds,
            triageMode: (params as any).triageMode,
            callerScorecards: params.callerScorecards,
            universalFrame: p.universalFrame,
            universalFramePromptBlock: p.universalFramePromptBlock,
            personaPlan: p.personaPlan,
            distilledGuardrailsBlock: p.distilledGuardrailsBlock,
            controlPlanePromptBlock: p.controlPlanePromptBlock,
            runMemoryBudget: p.runMemoryBudget,
            disableMemoryRetrieval: Boolean(params.disableMemoryRetrieval || (settings as any)?.disableMemoryRetrieval),
            onSeatVisibility: (v) => {
                seatVisibilityList.push(v);
            },
            onPromptCompression: (m) => {
                workflowOriginalPromptTokens += m.originalTokens;
                workflowCompressedPromptTokens += m.compressedTokens;
                workflowPromptTokensSaved += m.tokensSaved;
                workflowDeduplicatedCount += m.deduplicatedCount;
            },
            onEscalation: () => {
                hierarchicalEscalationCount++;
            }
        });

        const isCriticSeat = (a: Agent) => /critic|\brisk\b/i.test(a.role) || /critic|\brisk\b/i.test((a as any).id || '');
        const seatScopeSkipCritic = isAfternoonSeatScopeActive(params, isScorecardMode(params, settings));
        const allEntries = analysts.map((analyst, idx) => ({ analyst, idx }));
        const proposerEntries = allEntries.filter(e => !isCriticSeat(e.analyst));
        const criticAnalystEntries = allEntries.filter(e => isCriticSeat(e.analyst));
        const criticEntries = seatScopeSkipCritic ? [] : criticAnalystEntries;
        const deferCriticFromInitial = proposerEntries.length > 0 && (criticAnalystEntries.length > 0 || seatScopeSkipCritic);
        const initialEntries = deferCriticFromInitial ? proposerEntries : allEntries;
        const initialAnalysts = initialEntries.map(e => e.analyst);
        if (deferCriticFromInitial && criticAnalystEntries.length > 0) {
            const criticRoles = new Set<string>();
            for (const { analyst } of criticAnalystEntries) {
                if (analyst.role) criticRoles.add(analyst.role);
                if ((analyst as any).id) criticRoles.add((analyst as any).id);
            }
            routingPlan.assignments = routingPlan.assignments.filter(asn =>
                !criticRoles.has(asn.agentRole) && !criticRoles.has(asn.agentId) && !isCriticSeat({ role: asn.agentRole, id: asn.agentId } as Agent)
            );
        }

        const useScheduling = settings?.schedulingSettings?.enabled === true;
        const useSpeculativeParallel = !useScheduling && settings?.speculativeParallel !== false && params.speculativeParallel !== false;

        // 4. Execution Strategies (Adaptive Scheduling vs Speculative Parallel vs Worker Pool)
        if (useScheduling) {
            const schedConfig = settings?.schedulingSettings;
            const scheduler = new AdaptiveTaskScheduler({
                strategy: schedConfig?.strategy || 'work-stealing',
                maxConcurrency: schedConfig?.maxConcurrency || settings?.maxSpeculativeConcurrency || 4,
                enableRateLimiting: schedConfig?.enableRateLimiting !== false,
                agingThresholdMs: schedConfig?.agingThresholdMs,
                rateLimits: schedConfig?.rateLimits,
                onEvent: (evt) => {
                    if (evt.type === 'backpressure_delay') {
                        context.addEvent({
                            agentRole: 'Rate Limiter',
                            action: 'Queue Backpressure Delayed',
                            modelName: 'Local/TokenBucket',
                            prompt: `Provider '${evt.provider}' rate limit backpressure: delaying task '${evt.taskId}' by ${evt.delayMs}ms`,
                            output: { taskId: evt.taskId, provider: evt.provider, delayMs: evt.delayMs }
                        });
                    } else if (evt.type === 'work_stolen') {
                        context.addEvent({
                            agentRole: 'Work Stealing Pool',
                            action: 'Work Stolen',
                            modelName: 'Local/WorkStealing',
                            prompt: `Worker '${evt.workerId}' stole task '${evt.taskId}' from '${evt.metadata?.stolenFrom}'`,
                            output: { taskId: evt.taskId, workerId: evt.workerId, stolenFrom: evt.metadata?.stolenFrom }
                        });
                    } else if (evt.type === 'task_scheduled') {
                        context.addEvent({
                            agentRole: 'Adaptive Task Scheduler',
                            action: 'Task Scheduled',
                            modelName: 'Local/AdaptiveScheduler',
                            prompt: `Scheduled task '${evt.taskId}' for worker '${evt.workerId}' (Priority: ${evt.priority})`,
                            output: { taskId: evt.taskId, workerId: evt.workerId, priority: evt.priority, provider: evt.provider }
                        });
                    }
                }
            });

            let schedTasks: ScheduledTask[];
            if (chunks.length > 1) {
                schedTasks = routingPlan.assignments.flatMap((assignment, taskIdx) => {
                    const chunk = chunks[assignment.chunkIndex] || chunks[0] || '';
                    const assignedAnalyst = analysts.find(a => a.role === assignment.agentRole) || initialAnalysts[taskIdx % Math.max(1, initialAnalysts.length)];
                    if (!assignedAnalyst) return [];
                    const estTokens = assignment.estimatedTokens || Math.max(10, TokenEstimator.estimatePayloadTokens(chunk));
                    return [{
                        id: `chunk-task-${taskIdx}`,
                        priority: (assignment.chunkIndex === 0 ? 'high' : 'normal') as TaskPriority,
                        assignedWorkerId: assignedAnalyst.role,
                        targetProvider: assignedAnalyst.provider,
                        domain: assignedAnalyst.role,
                        estimatedTokens: estTokens,
                        payload: chunk,
                        execute: () => executeAnalyst(assignedAnalyst, chunk, assignment.chunkIndex)
                    }];
                });
            } else {
                const singleChunk = chunks[0] ?? '';
                const estTokens = Math.max(10, TokenEstimator.estimatePayloadTokens(singleChunk));
                schedTasks = initialEntries.map(({ analyst }, i) => {
                    return {
                        id: `analyst-task-${i}`,
                        priority: 'normal' as TaskPriority,
                        assignedWorkerId: analyst.role,
                        targetProvider: analyst.provider,
                        domain: analyst.role,
                        estimatedTokens: estTokens,
                        payload: singleChunk,
                        execute: () => executeAnalyst(analyst, singleChunk, 0)
                    };
                });
            }

            workflowSchedulingResult = await scheduler.executeScheduled(schedTasks, {
                strategy: schedConfig?.strategy,
                maxConcurrency: schedConfig?.maxConcurrency
            });

            for (const item of workflowSchedulingResult.results) {
                if (item.success && item.result) {
                    const resData = item.result;
                    const chunkIdx = (resData as any)._chunkIndex ?? 0;
                    const assignedAnalyst = analysts.find(a => a.role === item.workerId) || analysts.find(a => a.role === (resData as any).role) || initialAnalysts[chunkIdx % Math.max(1, initialAnalysts.length)];
                    if (!assignedAnalyst) continue;
                    const analystIdx = analysts.indexOf(assignedAnalyst);
                    const seatReports = allAnalystReports[analystIdx];
                    if (analystIdx >= 0 && seatReports) {
                        seatReports.push(resData);
                    }
                }
            }

            context.addEvent({
                agentRole: 'Adaptive Task Scheduler',
                action: 'Adaptive Task Scheduling',
                modelName: 'Local/AdaptiveScheduler',
                prompt: `Adaptive scheduling executed ${schedTasks.length} task(s) using '${schedConfig?.strategy || 'work-stealing'}' strategy (Queue Wait: ${workflowSchedulingResult.averageQueueWaitMs}ms, Stolen: ${workflowSchedulingResult.stolenTaskCount}, Backpressure: ${workflowSchedulingResult.totalBackpressureDelayMs}ms)`,
                output: {
                    totalTasks: workflowSchedulingResult.totalTasks,
                    successfulTasks: workflowSchedulingResult.successfulTasks,
                    failedTasks: workflowSchedulingResult.failedTasks,
                    averageQueueWaitMs: workflowSchedulingResult.averageQueueWaitMs,
                    totalExecutionMs: workflowSchedulingResult.totalExecutionMs,
                    totalBackpressureDelayMs: workflowSchedulingResult.totalBackpressureDelayMs,
                    stolenTaskCount: workflowSchedulingResult.stolenTaskCount,
                    strategy: schedConfig?.strategy || 'work-stealing'
                },
                durationMs: workflowSchedulingResult.totalExecutionMs
            });
        } else if (chunks.length > 1) {
            if (useSpeculativeParallel) {
                const depGraph = DependencyGraph.fromChunks(chunks, task);
                const speculativeCoordinator = new SpeculativeExecutionCoordinator();
                const maxConcurrency = settings?.maxSpeculativeConcurrency || params.maxSpeculativeConcurrency || 4;

                const specTasks: SpeculativeTask[] = routingPlan.assignments.flatMap((assignment, taskIdx) => {
                    const chunk = chunks[assignment.chunkIndex] || chunks[0] || '';
                    const assignedAnalyst = analysts.find(a => a.role === assignment.agentRole) || initialAnalysts[taskIdx % Math.max(1, initialAnalysts.length)];
                    if (!assignedAnalyst) return [];
                    const node = depGraph.getNode(`chunk-${assignment.chunkIndex}`);
                    return [{
                        id: `chunk-${assignment.chunkIndex}-task-${taskIdx}`,
                        chunkIndex: assignment.chunkIndex,
                        payload: chunk,
                        dependencies: node?.dependencies || [],
                        execute: () => executeAnalyst(assignedAnalyst, chunk, assignment.chunkIndex)
                    }];
                });

                                    const specResult = await speculativeCoordinator.executeSpeculative(specTasks, {
                        maxConcurrency,
                        batchThreshold: settings?.speculativeBatchThreshold,
                        staggerDelayMs: 25,
                    conflictOptions: {
                        strategy: settings?.conflictResolutionStrategy || 'conservative_pessimistic',
                        capabilityScorer: (role) => globalSpecialistProfiler.getCapabilityScore(role, undefined, { appId: targetAppId })
                    }
                });

                for (const resData of specResult.results) {
                    if (resData === null || resData === undefined) continue; // PS1: failed seat
                    const seatRole = (resData as any).role || (resData as any).seat;
                    let assignedAnalyst = analysts.find(a => a.role === seatRole || (a as any).id === seatRole);
                    if (!assignedAnalyst) {
                        const chunkIdx = (resData as any)._chunkIndex ?? 0;
                        const assignment = routingPlan.assignments.find(asn => asn.chunkIndex === chunkIdx);
                        assignedAnalyst = analysts.find(a => a.role === assignment?.agentRole) || initialAnalysts[chunkIdx % Math.max(1, initialAnalysts.length)];
                    }
                    if (!assignedAnalyst) continue;
                    const analystIdx = analysts.indexOf(assignedAnalyst);
                    const seatReports = allAnalystReports[analystIdx];
                    if (analystIdx >= 0 && seatReports) {
                        seatReports.push(resData);
                    }
                }

                context.addEvent({
                    agentRole: 'Speculative Execution Coordinator',
                    action: 'Speculative Parallel Execution',
                    modelName: 'Local/SpeculativeCoordinator',
                    prompt: `Speculatively executed ${chunks.length} independent chunk(s) across ${analysts.length} specialist(s) (Peak Concurrency: ${specResult.concurrencyPeak})`,
                    output: {
                        totalChunks: chunks.length,
                        concurrencyPeak: specResult.concurrencyPeak,
                        actualWallClockDurationMs: specResult.actualWallClockDurationMs,
                        serialDurationEstimateMs: specResult.serialDurationEstimateMs,
                        latencyReductionPercent: specResult.latencyReductionPercent,
                        conflictsDetected: specResult.reconciledReport.conflicts.length,
                        conflictsResolved: specResult.reconciledReport.resolutions.length,
                        duplicateInsightsMerged: specResult.reconciledReport.duplicateCount
                    },
                    durationMs: specResult.actualWallClockDurationMs
                });

                if (specResult.reconciledReport.conflicts.length > 0) {
                    context.addEvent({
                        agentRole: 'Conflict Resolver',
                        action: 'Conflict Resolution',
                        modelName: 'Local/ConflictResolver',
                        prompt: `Resolved ${specResult.reconciledReport.conflicts.length} conflicting assertions across speculative branches`,
                        output: {
                            conflicts: specResult.reconciledReport.conflicts,
                            resolutions: specResult.reconciledReport.resolutions,
                            strategy: settings?.conflictResolutionStrategy || 'conservative_pessimistic'
                        },
                        durationMs: 0
                    });
                }
            } else {
                const waveSize = Math.max(1, settings?.waveBatchSize || (optimizationEnabled ? optSettings?.workerPoolConcurrency : undefined) || 4);

                const chunkTasks = routingPlan.assignments.flatMap((assignment, taskIdx) => {
                    const chunk = chunks[assignment.chunkIndex] || chunks[0] || '';
                    const assignedAnalyst = analysts.find(a => a.role === assignment.agentRole) || initialAnalysts[taskIdx % Math.max(1, initialAnalysts.length)];
                    if (!assignedAnalyst) return [];
                    const analystIdx = analysts.indexOf(assignedAnalyst);
                    return [{ chunk, i: assignment.chunkIndex, assignedAnalyst, analystIdx }];
                });

                const totalWaves = Math.ceil(chunkTasks.length / waveSize);

                for (let w = 0; w < totalWaves; w++) {
                    const waveItems = chunkTasks.slice(w * waveSize, (w + 1) * waveSize);

                    // Pre-Flight Wave Budget Pacing:
                    // 1. Sum estimated tokens of all items in the wave grouped by target provider.
                    const waveTokensByProvider = new Map<string, number>();
                    for (const item of waveItems) {
                        const prov = item.assignedAnalyst.provider?.toLowerCase() || 'default';
                        const tokens = TokenEstimator.estimatePayloadTokens(item.chunk);
                        waveTokensByProvider.set(prov, (waveTokensByProvider.get(prov) || 0) + tokens);
                    }

                    // 2. Query globalProviderLimiter.budgetWaitMs(provider, waveSumTokens).
                    let requiresSequentialPacing = false;
                    let maxProviderWaitMs = 0;
                    for (const [prov, sumTokens] of waveTokensByProvider.entries()) {
                        const wait = globalProviderLimiter.budgetWaitMs(prov, sumTokens);
                        if (wait > 0) {
                            requiresSequentialPacing = true;
                            if (wait > maxProviderWaitMs) maxProviderWaitMs = wait;
                        }
                    }

                    // 3. Pace dispatches sequentially with micro-delays or execute concurrently
                    let waveReports: any[];
                    if (requiresSequentialPacing) {
                        context.addEvent({
                            agentRole: 'Hierarchical Wave Scheduler',
                            action: 'Wave Budget Pacing',
                            modelName: 'Local/WaveScheduler',
                            prompt: `Wave ${w + 1}/${totalWaves}: pacing ${waveItems.length} task(s) sequentially due to token budget backpressure (projected wait: ${Math.ceil(maxProviderWaitMs)}ms)`,
                            output: {
                                waveIndex: w + 1,
                                waveSize: waveItems.length,
                                tokensByProvider: Object.fromEntries(waveTokensByProvider.entries()),
                                maxWaitMs: maxProviderWaitMs
                            },
                            durationMs: 0
                        });

                        waveReports = [];
                        for (let idx = 0; idx < waveItems.length; idx++) {
                            const taskItem = waveItems[idx];
                            if (!taskItem) continue;
                            if (idx > 0) {
                                const prov = taskItem.assignedAnalyst.provider?.toLowerCase() || '';
                                const itemTokens = TokenEstimator.estimatePayloadTokens(taskItem.chunk);
                                const itemWait = globalProviderLimiter.budgetWaitMs(prov, itemTokens);
                                const microSpacing = itemWait > 0 ? Math.min(itemWait, 1000) : 100;
                                if (microSpacing > 0) {
                                    await new Promise(r => setTimeout(r, microSpacing));
                                }
                            }
                            const rep = await executeAnalyst(taskItem.assignedAnalyst, taskItem.chunk, taskItem.i);
                            waveReports.push(rep);
                        }
                    } else {
                        waveReports = await Promise.all(
                            waveItems.map(taskItem => executeAnalyst(taskItem.assignedAnalyst, taskItem.chunk, taskItem.i))
                        );
                    }

                    waveItems.forEach((taskItem, index) => {
                        const rep = waveReports[index];
                        const seatReports = allAnalystReports[taskItem.analystIdx];
                        if (taskItem.analystIdx >= 0 && seatReports && rep !== null && rep !== undefined) {
                            seatReports.push(rep);
                        }
                    });

                    // Intermediate cluster digest rollup for this wave
                    const intermediateClusterReports: Record<string, SpecialistReportInput[]> = {};
                    for (let a = 0; a < analysts.length; a++) {
                        const analyst = analysts[a];
                        if (!analyst) continue;
                        const aId = analyst.id || analyst.role;
                        const cluster = analystClusterMap.get(aId) || 'general-pod';
                        if (!intermediateClusterReports[cluster]) intermediateClusterReports[cluster] = [];

                        for (const rep of allAnalystReports[a] ?? []) {
                            intermediateClusterReports[cluster].push({
                                specialistRole: analyst.role,
                                insights: rep.insights,
                                anomalies: rep.anomalies,
                                summary: rep.summary,
                                picks: (rep as any).picks,
                                scorecard: (rep as any).scorecard,
                                pass: (rep as any).pass,
                                wageringPass: (rep as any).wageringPass,
                                status: (rep as any).status,
                                unstructured: (rep as any).unstructured,
                                _placeholder: (rep as any)._placeholder
                            });
                        }
                    }

                    const waveDigests: Record<string, ClusterDigest> = {};
                    for (const [cId, reps] of Object.entries(intermediateClusterReports)) {
                        waveDigests[cId] = globalHierarchicalMessageBus.aggregateClusterReports(cId, reps, expectedClusterRoles[cId]);
                    }

                    params.onStage?.({
                        stage: 'wave_progress',
                        waveIndex: w + 1,
                        totalWaves,
                        waveSize: waveItems.length,
                        completedChunks: Math.min((w + 1) * waveSize, chunkTasks.length),
                        totalChunks: chunkTasks.length,
                        digests: waveDigests
                    });

                    context.addEvent({
                        agentRole: 'Hierarchical Wave Scheduler',
                        action: 'Wave Executed',
                        modelName: 'Local/WaveScheduler',
                        prompt: `Executed wave ${w + 1}/${totalWaves} (${waveItems.length} chunks, concurrency limit: ${waveSize})`,
                        output: {
                            waveIndex: w + 1,
                            totalWaves,
                            chunksInWave: waveItems.length,
                            chunkIndices: waveItems.map(item => item.i),
                            digests: waveDigests
                        },
                        durationMs: 0
                    });
                }
            }
        } else {
            const usePool = optimizationEnabled && (optSettings?.workerPoolConcurrency ?? 4) > 1;
            const allChunkHeaders = parseGameHeaders(chunks[0] || task, (params as any)?.eventIds);
            const activeEventIdList = Array.isArray((params as any)?.eventIds)
                ? (params as any).eventIds.map((id: unknown) => String(id || '').trim()).filter(Boolean)
                : [];
            const scopedChunkHeaders = activeEventIdList.length > 0
                ? filterHeadersByEventIds(allChunkHeaders, activeEventIdList)
                : allChunkHeaders;
            const parsedChunkHeaders = scopedChunkHeaders.length > 0 ? scopedChunkHeaders : allChunkHeaders;
            const rawChunk = chunks[0];
            const headerCap = (params as any)?.triageMode === 'two-hop' || (rawChunk && rawChunk.includes('rows=R')) ? 8400 : 1600;
            const cappedChunk = rawChunk && rawChunk.length > headerCap ? rawChunk.slice(0, headerCap) : rawChunk;
            const headersPayload = parsedChunkHeaders.length > 0
                ? renderHeaders(parsedChunkHeaders, headerCap)
                : (cappedChunk || renderHeaders(parsedChunkHeaders, headerCap));

            const isCriticSeat = (a: Agent) => /critic|\brisk\b/i.test(a.role) || /critic|\brisk\b/i.test((a as any).id || '');
            // Only defer the critic when the engine will really run the scoped pass.
            // The scoped pass needs the scorecard blackboard, which is built only in scorecard mode.
            const seatScopeSkipCritic = isAfternoonSeatScopeActive(params, isScorecardMode(params, settings));
            const proposerEntries = analysts.map((analyst, idx) => ({ analyst, idx })).filter(e => !isCriticSeat(e.analyst));
            const criticEntries = seatScopeSkipCritic
                ? []
                : analysts.map((analyst, idx) => ({ analyst, idx })).filter(e => isCriticSeat(e.analyst));

            if (proposerEntries.length > 0 && (criticEntries.length > 0 || seatScopeSkipCritic)) {
                // Stage 1: Execute proposer seats first so they select candidate parlay/bet legs
                const proposerReports = usePool
                    ? await globalPredictionWorkerPool.submitBatch(
                        proposerEntries.map(({ analyst }) => () => executeAnalyst(analyst, headersPayload, 0)),
                        analystPoolOptions()
                    )
                    : await Promise.all(
                        proposerEntries.map(({ analyst }) => executeAnalyst(analyst, headersPayload, 0))
                    );

                proposerEntries.forEach(({ idx }, pIdx) => {
                    const rep = proposerReports[pIdx];
                    const seatReports = allAnalystReports[idx];
                    if (seatReports && rep !== null && rep !== undefined) {
                        seatReports.push(rep);
                    }
                });

                const { auditContext: proposedAuditContext, hasAnyProposerReport } = buildClusterCriticAuditContext({
                    proposerEntries,
                    allAnalystReports,
                    headers: parsedChunkHeaders,
                    boardText: rawChunk || headersPayload,
                    eventIds: (params as any)?.eventIds,
                    evidencePlansByGame: p.evidencePlansByGame
                });
                const collectedProposedPicks = proposedAuditContext.proposedPicks;

                // L91: skip the stage-1 critic when both proposer seats returned zero picks
                // through the same guarded verdict_v1 short-circuit used by the engine.
                const guardedZeroPickSkipCritic = isGuardedZeroPickShortCircuit({
                    analysts,
                    allAnalystReports,
                    isMorningJudgeRun: (settings as any)?.responseSchema === 'morning_judge'
                });
                if (!hasAnyProposerReport) {
                    context.addEvent({
                        agentRole: 'System Orchestrator',
                        action: 'No Analyst Output — Critic Skipped',
                        modelName: 'Local/DeterministicGuard',
                        prompt: 'No analyst produced output; skipping the critic stage so the run ends with the all-analysts-failed error.',
                        output: {
                            analystSeats: proposerEntries.map(({ analyst }) => (analyst as any).id || analyst.role),
                            criticCalled: false
                        },
                        durationMs: 0
                    });
                } else if (guardedZeroPickSkipCritic) {
                    context.addEvent({
                        agentRole: 'System Orchestrator',
                        action: 'Zero-Pick Short-Circuit — Critic Skipped',
                        modelName: 'Local/DeterministicGuard',
                        prompt: 'Both analyst seats (a1, a2) returned zero picks; verdict_v1 guarded short-circuit skipped Critic.',
                        output: { verdictV1: true, analystSeats: ['a1', 'a2'], picks: 0, criticCalled: false },
                        durationMs: 0
                    });
                } else if (seatScopeSkipCritic) {
                    context.addEvent({
                        agentRole: 'System Orchestrator',
                        action: 'Seat Scope — Critic Deferred to Scoped Pass',
                        modelName: 'Local/DeterministicGuard',
                        prompt: 'AFTERNOON_SEAT_SCOPE is on: proposers got the full board; the critic runs later with only the proposed legs.',
                        output: { seatScope: true, criticCalledInCluster: false },
                        durationMs: 0
                    });
                } else if (collectedProposedPicks.length === 0 && (settings as any)?.responseSchema !== 'morning_judge') {
                    context.addEvent({
                        agentRole: 'System Orchestrator',
                        action: 'No Proposed Picks — Critic Skipped',
                        modelName: 'Local/DeterministicGuard',
                        prompt: 'Proposers returned no picks to audit; skipping the critic stage so an empty pick list cannot produce a blanket veto.',
                        output: {
                            analystSeats: proposerEntries.map(({ analyst }) => (analyst as any).id || analyst.role),
                            picks: 0,
                            noPickEventIds: proposedAuditContext.noPickEventIds,
                            criticCalled: false
                        },
                        durationMs: 0
                    });
                } else {
                    // Stage 2: Execute Risk Critic seat(s) with Stage 1 proposed picks context
                    const criticReports = usePool
                        ? await globalPredictionWorkerPool.submitBatch(
                            criticEntries.map(({ analyst }) => () => executeAnalyst(analyst, headersPayload, 0, proposedAuditContext)),
                            analystPoolOptions()
                        )
                        : await Promise.all(
                            criticEntries.map(({ analyst }) => executeAnalyst(analyst, headersPayload, 0, proposedAuditContext))
                        );

                    criticEntries.forEach(({ idx }, cIdx) => {
                        const rep = criticReports[cIdx];
                        const seatReports = allAnalystReports[idx];
                        if (seatReports && rep !== null && rep !== undefined) {
                            seatReports.push(rep);
                        }
                    });
                }
            } else {
                const chunkReports = usePool
                    ? await globalPredictionWorkerPool.submitBatch(
                        analysts.map((analyst) => () => executeAnalyst(analyst, headersPayload, 0)),
                        analystPoolOptions()
                    )
                    : await Promise.all(
                        analysts.map((analyst) => executeAnalyst(analyst, headersPayload, 0))
                    );
                for (let a = 0; a < analysts.length; a++) {
                    const rep = chunkReports[a];
                    const seatReports = allAnalystReports[a];
                    if (seatReports && rep !== null && rep !== undefined) {
                        seatReports.push(rep);
                    }
                }
            }
        }

    // Deferred critic stage for adaptive scheduling and multi-chunk strategies:
    // critical seats never run in parallel with proposers; they get the full pick list once.
    const handledBySingleChunkStage = !useScheduling && chunks.length === 1;
    if (!handledBySingleChunkStage && deferCriticFromInitial) {
        const boardText = chunks.join('\n') || task;
        const headersForCritic = parseGameHeaders(boardText, (params as any)?.eventIds);
        const { auditContext: postStageAuditContext, hasAnyProposerReport } = buildClusterCriticAuditContext({
            proposerEntries,
            allAnalystReports,
            headers: headersForCritic,
            boardText,
            eventIds: (params as any)?.eventIds,
            evidencePlansByGame: p.evidencePlansByGame
        });
        const collectedProposedPicks = postStageAuditContext.proposedPicks;
        const guardedZeroPickSkipCritic = isGuardedZeroPickShortCircuit({
            analysts,
            allAnalystReports,
            isMorningJudgeRun: (settings as any)?.responseSchema === 'morning_judge'
        });
        if (!hasAnyProposerReport) {
            context.addEvent({
                agentRole: 'System Orchestrator',
                action: 'No Analyst Output — Critic Skipped',
                modelName: 'Local/DeterministicGuard',
                prompt: 'No analyst produced output; skipping the critic stage so the run ends with the all-analysts-failed error.',
                output: {
                    analystSeats: proposerEntries.map(({ analyst }) => (analyst as any).id || analyst.role),
                    criticCalled: false
                },
                durationMs: 0
            });
        } else if (guardedZeroPickSkipCritic) {
            context.addEvent({
                agentRole: 'System Orchestrator',
                action: 'Zero-Pick Short-Circuit — Critic Skipped',
                modelName: 'Local/DeterministicGuard',
                prompt: 'Both analyst seats (a1, a2) returned zero picks; verdict_v1 guarded short-circuit skipped Critic.',
                output: { verdictV1: true, analystSeats: ['a1', 'a2'], picks: 0, criticCalled: false },
                durationMs: 0
            });
        } else if (seatScopeSkipCritic) {
            context.addEvent({
                agentRole: 'System Orchestrator',
                action: 'Seat Scope — Critic Deferred to Scoped Pass',
                modelName: 'Local/DeterministicGuard',
                prompt: 'AFTERNOON_SEAT_SCOPE is on: proposers got the full board; the critic runs later with only the proposed legs.',
                output: { seatScope: true, criticCalledInCluster: false },
                durationMs: 0
            });
        } else if (collectedProposedPicks.length === 0 && (settings as any)?.responseSchema !== 'morning_judge') {
            context.addEvent({
                agentRole: 'System Orchestrator',
                action: 'No Proposed Picks — Critic Skipped',
                modelName: 'Local/DeterministicGuard',
                prompt: 'Proposers returned no picks to audit; skipping the critic stage so an empty pick list cannot produce a blanket veto.',
                output: {
                    analystSeats: proposerEntries.map(({ analyst }) => (analyst as any).id || analyst.role),
                    picks: 0,
                    noPickEventIds: postStageAuditContext.noPickEventIds,
                    criticCalled: false
                },
                durationMs: 0
            });
        } else if (criticEntries.length > 0) {
            const usePool = optimizationEnabled && (optSettings?.workerPoolConcurrency ?? 4) > 1;
            const criticBoardText = chunks.length === 1 ? (chunks[0] || task) : boardText;
            const criticReports = usePool
                ? await globalPredictionWorkerPool.submitBatch(
                    criticEntries.map(({ analyst }) => () => executeAnalyst(analyst, criticBoardText, 0, postStageAuditContext)),
                    analystPoolOptions()
                )
                : await Promise.all(
                    criticEntries.map(({ analyst }) => executeAnalyst(analyst, criticBoardText, 0, postStageAuditContext))
                );
            criticEntries.forEach(({ idx }, cIdx) => {
                const rep = criticReports[cIdx];
                const seatReports = allAnalystReports[idx];
                if (seatReports && rep !== null && rep !== undefined) {
                    seatReports.push(rep);
                }
            });
        }
    }
    }

    if (specialistTree) {
        const metrics = specialistTree.getMetrics();
        metrics.delegationsCount = hierarchicalDelegationCount;
        metrics.escalationsCount = hierarchicalEscalationCount;
        workflowHierarchyMetrics = metrics;
    }

    // 5. Hierarchical Communication Layer: Aggregate Cluster Digests
    const totalReports = allAnalystReports.reduce((sum, reps) => sum + (reps ? reps.length : 0), 0);
    const isHierarchicalTreeReduction = chunks.length > 6 || totalReports > 6;

    const clusterReportsMap: Record<string, SpecialistReportInput[]> = {};
    for (let a = 0; a < analysts.length; a++) {
        const analyst = analysts[a];
        if (!analyst) continue;
        const aId = analyst.id || analyst.role;
        const cluster = analystClusterMap.get(aId) || 'general-pod';
        if (!clusterReportsMap[cluster]) clusterReportsMap[cluster] = [];

        for (const rep of allAnalystReports[a] ?? []) {
            clusterReportsMap[cluster].push({
                specialistRole: analyst.role,
                insights: rep.insights,
                anomalies: rep.anomalies,
                summary: rep.summary,
                picks: (rep as any).picks,
                scorecard: (rep as any).scorecard,
                pass: (rep as any).pass,
                wageringPass: (rep as any).wageringPass,
                status: (rep as any).status,
                unstructured: (rep as any).unstructured,
                _placeholder: (rep as any)._placeholder
            });
        }
    }

    const clusterDigests: Record<string, ClusterDigest> = {};
    if (isHierarchicalTreeReduction) {
        // Module 6: 2-Tier Tree Reduction
        // When chunk count exceeds 6, group into 3-chunk micro-batches
        const batchSize = chunks.length > 6 ? 3 : 4;
        let subManagerIndex = 1;

        for (const [cId, reps] of Object.entries(clusterReportsMap)) {
            if (reps.length <= batchSize) {
                clusterDigests[cId] = globalHierarchicalMessageBus.aggregateClusterReports(cId, reps, expectedClusterRoles[cId]);
            } else {
                for (let b = 0; b < reps.length; b += batchSize) {
                    const batch = reps.slice(b, b + batchSize);
                    const subClusterId = `${cId}-tier1-sub${subManagerIndex++}`;
                    clusterDigests[subClusterId] = globalHierarchicalMessageBus.aggregateClusterReports(subClusterId, batch);
                }
            }
        }

        context.addEvent({
            agentRole: 'Hierarchical Map-Reduce Coordinator',
            action: 'Tree Reduction Synthesized',
            modelName: 'Local/MapReduceCoordinator',
            prompt: `2-tier tree reduction: partitioned ${totalReports} chunk report(s) into ${Object.keys(clusterDigests).length} intermediate sub-manager digest(s) (batch size: ${batchSize})`,
            output: {
                totalReports,
                intermediateDigestsCount: Object.keys(clusterDigests).length,
                digests: clusterDigests
            },
            durationMs: 0
        });
    } else {
        for (const [cId, reps] of Object.entries(clusterReportsMap)) {
            clusterDigests[cId] = globalHierarchicalMessageBus.aggregateClusterReports(cId, reps, expectedClusterRoles[cId]);
        }
    }
    const latestClusterDigests = clusterDigests;
    const busMetrics = globalHierarchicalMessageBus.getMetrics();

    context.addEvent({
        agentRole: 'Hierarchical Communication Layer',
        action: 'Hierarchical Swarm Communication',
        modelName: 'Local/HierarchicalBus',
        prompt: `Consolidated ${analysts.length} specialist reports across ${Object.keys(clusterDigests).length} cluster(s) with ${Math.round(busMetrics.overallCompressionRatio * 100)}% token reduction`,
        output: {
            digests: clusterDigests,
            metrics: busMetrics,
            topology: {
                pods: topology.pods,
                leadNodeIds: topology.leadNodeIds,
                totalPods: topology.totalPods
            }
        },
        durationMs: 0
    });

    // 6. Interagent Message Publishing & Coordination
    if (coordinationEnabled) {
        publishInteragentCoordination({
            analysts,
            allAnalystReports,
            coordinationSettings,
            context,
            appId: targetAppId,
            workflowId: (context as any)?.id
        });
    }

    params.onStage?.({
        stage: 'cluster_aggregation',
        task,
        digests: clusterDigests,
        metrics: busMetrics,
        topology
    });

    // 7. Early Partial Prediction & Confidence Early-Exit Evaluation
    const {
        earlyPartialPrediction,
        earlyExitTriggered,
        earlyExitLatencySavedMs,
        earlyFinalAnalysis
    } = evaluateEarlyExit({
        task,
        allAnalystReports,
        analystsCount: analysts.length,
        optimizationEnabled,
        settings,
        context,
        workflowParams: params
    });

    return {
        allAnalystReports,
        clusterDigests,
        topology,
        latestClusterDigests,
        earlyPartialPrediction,
        earlyExitTriggered,
        earlyExitLatencySavedMs,
        earlyFinalAnalysis,
        workflowSchedulingResult,
        workflowHierarchyMetrics,
        workflowOriginalPromptTokens,
        workflowCompressedPromptTokens,
        workflowPromptTokensSaved,
        workflowDeduplicatedCount,
        ...(seatVisibilityList.length > 0 ? { seatVisibility: seatVisibilityList } : {})
    };
}
