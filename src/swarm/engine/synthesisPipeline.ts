import type { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import { combineSignals, getSignalDeadlineAt } from '../utils/abort.ts';
import type { SwarmWorkflowParams } from './types.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type { AgentVariantConfig } from '../experiment.ts';
import type { ClusterDigest } from '../communication.ts';
import { globalPromptCompressor } from '../compression.ts';
import { guardManagerResponse, sanitizeCompilerProposalOddsAndSummary, isMalformedManagerSynthesisOutput } from '../parser.ts';
import { ManagerResponseSchema } from '../schemas.ts';
import { MANAGER_SYSTEM_INSTRUCTION, NO_ROUNDED_PPG_RULE } from './constants.ts';
import {
    composePagedManagerBoardPrompt,
    dispatchManagerPagesByProvider,
    buildManagerSystemForTarget,
    planManagerFullBoardPages,
    type ManagerPageBoardSpec,
    type ManagerPageComposeFn
} from './managerPageDispatch.ts';
import {
    detectOpposingSeatConflicts,
    findingMentionsSeatConflict,
    renderPromptConsensusBlock,
    renderSeatConflictPromptBlock,
    type AnalystConsensusDigest
} from './consensusPipeline.ts';
import { compileDebateDigest } from './coordinationPipeline.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { getAppProfile } from '../appProfiles.ts';
import { seatBudget } from '../context/promptBudget.ts';
import { getModelCapabilities } from '../capabilityRegistry.ts';
import { parseGameHeaders, renderHeaders, filterPicksByCoverage, type GameHeader } from '../context/gameHeaders.ts';
import { formatRunDebugOutputDigest, recordRunDebugAgreement, recordRunDebugSeat, recordRunDebugDrop, recordRunDebugEdit } from './runDebugRecord.ts';
import {
    partitionTaskAndContract,
    formatUserTaskSection,
    sanitizePickOutputContractPlaceholders,
    extractCompactCallerScorecards
} from './analystExecution.ts';
import { sanitizeMisattributedPicksAndText } from '../tools/injuryAttribution.ts';
import { auditReportSideSignalContradictions } from '../tools/claimGrounding/sideSignalGuard.ts';
import { normalizeFinalPickStakes } from '../tools/pickStakes.ts';
import { resolveManagerRowLabelPicks } from '../tools/rowLabelEventBinding.ts';
import { formatAllowedProposerRowsDirective, sanitizeRowMismatchedPicks, auditProposerRowLock, extractRowOptions, checkPickRowSideBinding, type MarketToolRecord } from '../tools/marketRowBinding.ts';
import { estimateTokens } from '../providers/limiter.ts';
import { findPromptSection, PROMPT_TRIM_MARKER, replacePromptSectionText, trimPromptToLimit } from './promptTrimmer.ts';
import { getManagerContextTokenCeiling, isFree1MContextModel, isManagerLongContextRoutingEnabled } from './seatIndependence.ts';
export { getManagerContextTokenCeiling };
import {
    extractVetoedLegTargets,
    mergeVetoedClaims,
    mergeVetoedLegTargets,
    normalizePassIfAllLegsVetoed,
    pickMatchesVetoedTarget,
    sanitizeUngroundedClaims,
    type VetoedLegTarget
} from '../tools/claimGrounding.ts';
import {
    buildToolCoverageSummaryLine,
    sanitizePullBeforePassClaims,
    type ToolCallTraceEntry
} from '../tools/pullBeforePass.ts';
import {
    enforceCriticAuditOnFinalAnalysis,
    extractCriticScorecardApprovedRowIds,
    extractSpecialistPicksFromSources,
    isBlanketCriticScorecard,
    hydrateMissingPicksFromSpecialists,
    reconcileFinalVerdictAndPicks,
    resolveFinalCriticApproved,
    stripContradictoryWagerProseOnPass
} from '../tools/criticAudit.ts';
import { syncCompilerProseWithFinalPicks } from '../tools/compilerProseSync.ts';
import { buildScopedUnifiedDossier, type UnifiedSlateDossier, type UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { buildFullBoardEntries, formatTightFullSlateDossier } from './fullSlatePaging.ts';
import { mergeManagerResponses, planFullBoardPages, promptContainsFullBoard, resolveManagerBoardLimits } from './fullBoardContext.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';
import {
    MORNING_JUDGE_BLACKBOARD_RULE,
    isUsableGameBlackboard,
    renderJudgeBlackboardView,
    type GameBlackboard
} from '../morning/gameBlackboard.ts';
import { parseCallerScorecardRuleset } from './callerScorecards.ts';
import {
    guardCallerMemoryBudget,
    type RunMemoryBudget,
    type SeatMemoryBudget
} from './memoryGrounding.ts';
import type { MemoryCortex } from '../memory.ts';
import {
    getSeatFeedbackNote,
    recordSeatFeedback,
    recordSeatFeedbackOnChange,
    snapshotSeatOutput
} from './seatFeedback.ts';

export const MANAGER_MAX_PROMPT_CHARS = 32000;
/** Manager thinking reply budget: one page call can fit a 75s thinking answer. */
export const MANAGER_SYNTHESIS_CALL_TIMEOUT_MS = 75_000;
/** Cap the whole manager failover chain/run so a hung primary cannot consume the run budget. */
export const MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS = 150_000;
/** L83: leave tail budget for specialist recovery/partial output before the run deadline. */
export const MANAGER_SYNTHESIS_RUN_RESERVE_MS = 15_000;

export function resolveManagerSynthesisTimeoutMs(runDeadlineAt?: number, now: number = Date.now()): number {
    if (runDeadlineAt === undefined || !Number.isFinite(runDeadlineAt)) {
        return MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS;
    }
    const remainingMs = Math.floor(runDeadlineAt - now - MANAGER_SYNTHESIS_RUN_RESERVE_MS);
    return Math.max(0, Math.min(MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS, remainingMs));
}

/** Runs a manager synthesis call with a bounded per-call timeout, failover-friendly abort signal, and total deadline. */
export async function runManagerSynthesisCall(
    managerAgent: Agent,
    prompt: string,
    context: SwarmContext,
    config: Record<string, any>,
    options?: { perCallTimeoutMs?: number; totalTimeoutMs?: number }
): Promise<any> {
    const configSignal = (config as any)?.signal as AbortSignal | undefined;
    const runSignal = configSignal || ((context as any)?.abortSignal as AbortSignal | undefined);
    const runDeadlineAt = getSignalDeadlineAt(runSignal);
    const totalTimeoutMs = Math.max(
        0,
        Math.floor(options?.totalTimeoutMs ?? resolveManagerSynthesisTimeoutMs(runDeadlineAt))
    );
    if (totalTimeoutMs <= 0) {
        throw new Error('[TIMEOUT] manager_synthesis_timeout: run budget exhausted');
    }
    const requestedPerCallTimeout = Number(options?.perCallTimeoutMs);
    const perCallTimeoutMs = Math.max(1, Math.min(
        Number.isFinite(requestedPerCallTimeout) && requestedPerCallTimeout > 0
            ? requestedPerCallTimeout
            : MANAGER_SYNTHESIS_CALL_TIMEOUT_MS,
        MANAGER_SYNTHESIS_CALL_TIMEOUT_MS,
        totalTimeoutMs
    ));
    const deadlineController = new AbortController();
    const managerSignal = combineSignals(runSignal, deadlineController.signal);
    let deadlineTimer: any;
    const timeoutPromise = new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
            deadlineController.abort('manager_synthesis_timeout');
            reject(new Error(`[TIMEOUT] manager_synthesis_timeout after ${totalTimeoutMs}ms`));
        }, totalTimeoutMs);
        if (typeof (deadlineTimer as any)?.unref === 'function') (deadlineTimer as any).unref();
    });
    try {
        return await Promise.race([
            managerAgent.run(prompt, context, {
                ...config,
                timeoutMs: perCallTimeoutMs,
                ...(managerSignal ? { signal: managerSignal } : {})
            }),
            timeoutPromise
        ]);
    } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
    }
}

export interface SynthesisPipelineParams {
    task: string;
    rawInput: string;
    analysts: Agent[];
    managerAgent: Agent;
    allAnalystReports: any[][];
    clusterDigests: Record<string, ClusterDigest>;
    historicalContext: string;
    workflowConsensus?: AnalystConsensusDigest;
    settings?: SwarmEngineSettings;
    activeVariant?: AgentVariantConfig;
    context: SwarmContext;
    params: SwarmWorkflowParams;
    bypassCache: boolean;
    verifierEvidence?: string;
    toolCallTrace?: ToolCallTraceEntry[];
    vetoedLegs?: VetoedLegTarget[];
    universalFramePromptBlock?: string;
    personaDirectiveBlock?: string;
    distilledGuardrailsBlock?: string;
    /** L94: live control-plane guardrails and skill packs (read-only). */
    controlPlanePromptBlock?: string;
    /** Pre-fetched seat feedback note for the manager's next run. */
    managerFeedbackNote?: string;
    /** S3d: shared run budget for memory lessons; spent budget returns no-lessons shape. */
    memoryBudget?: SeatMemoryBudget | RunMemoryBudget;
    runBudget?: RunMemoryBudget;
    memoryCaller?: string;
    /** Full-board per-game dossier entries (all games, prices/lines/form/injuries/movement). */
    unifiedDossier?: UnifiedSlateDossier;
}

export interface SynthesisPipelineResult {
    effectiveDynamicPrompt: string;
    effectiveCompiledReports: string;
    effectiveHistoricalContext: string;
    appComputedCounts?: string;
    workflowOriginalPromptTokens: number;
    workflowCompressedPromptTokens: number;
    workflowPromptTokensSaved: number;
    workflowDeduplicatedCount: number;
    /** Full-board manager pages when one provider prompt cannot hold every game. */
    fullBoardPromptPages?: string[];
    /** Fixed manager framing built once and shared across full-board pages. */
    fullBoardSharedFrame?: string;
    /** Structured page board specs used to re-chunk pages for fallback providers. */
    fullBoardPageSpecs?: ManagerPageBoardSpec[];
    /** S3d: set only when the shared memory budget is spent. */
    reason?: string;
    memoryBudget?: SeatMemoryBudget;
}

const TRIM_MARKER = PROMPT_TRIM_MARKER;

/**
 * Fits a Manager prompt inside the target model's capability profile: character
 * cap, adapter chat cap when present, and combined system+prompt token cap.
 * AG5: trimming cuts low-value text first, then shrinks memory classes by quota, and only
 * then falls back to the residual tail cut.
 */
export function getManagerPromptEffectiveMaxChars(
    provider: string | undefined,
    modelName: string | undefined,
    baseMaxChars: number,
    systemInstruction?: string
): number {
    const caps = getModelCapabilities(provider, modelName);
    const sysLen = systemInstruction?.length || 0;
    const adapterCharCap = caps.chatPromptChars;
    const adapterTpmCharCap = caps.chatTpmBudget !== undefined && caps.minOutputTokens !== undefined
        ? Math.max(1500, (caps.chatTpmBudget - caps.minOutputTokens) * 4 - sysLen - 400)
        : Number.POSITIVE_INFINITY;
    return adapterCharCap !== undefined
        ? Math.min(baseMaxChars, adapterCharCap, adapterTpmCharCap)
        : baseMaxChars;
}

function trimToolEvidenceToWholeBlocks(promptText: string, maxChars: number): string | null {
    const match = /(?:^|\n)Tool evidence:\n([\s\S]*?)(?=\n\n(?:Game Slate:|Unified Matchup Dossier:|Analyst Reports:|Specialist Coverage:)|$)/i.exec(promptText);
    if (!match) return null;
    const sectionBody = (match[1] ?? '').trim();
    if (!sectionBody || /\[tool evidence omitted/.test(sectionBody)) return null;
    const blocks = sectionBody
        .split(/\n\n+|\n(?=EVENT\s+)/)
        .map((b) => b.trim())
        .filter(Boolean);
    if (blocks.length === 0) return null;
    const matchStart = (match.index ?? 0) + (match[0].startsWith('\n') ? 1 : 0);
    const sectionText = match[0].replace(/^\n/, '');
    const restLen = promptText.length - sectionText.length;
    const prefix = 'Tool evidence:\n';
    const marker = '\n[evidence trimmed]';
    const available = maxChars - restLen - prefix.length - 2 - marker.length;
    if (available < 80) return null;
    const kept: string[] = [];
    let used = 0;
    for (const blk of blocks) {
        const sep = kept.length > 0 ? 2 : 0;
        if (used + sep + blk.length <= available) {
            kept.push(blk);
            used += sep + blk.length;
        }
    }
    if (kept.length === 0) return null;
    const replacement = `Tool evidence:\n${kept.join('\n\n')}${marker}\n\n`;
    return `${promptText.slice(0, matchStart)}${replacement}${promptText.slice(matchStart + sectionText.length)}`;
}

export function fitManagerPromptToProviderCeiling(
    promptText: string,
    systemInstruction: string | undefined,
    provider: string | undefined,
    baseMaxChars: number,
    onDropSection?: (sectionName: string) => void,
    modelName?: string
): { prompt: string; maxChars: number } {
    const caps = getModelCapabilities(provider, modelName);
    const effectiveMaxChars = getManagerPromptEffectiveMaxChars(provider, modelName, baseMaxChars, systemInstruction);
    const maxTotalTokens = caps.managerMaxTotalTokens ?? Number.POSITIVE_INFINITY;

    let result = promptText;
    if (result.length > effectiveMaxChars) {
        const blockTrimmed = trimToolEvidenceToWholeBlocks(result, effectiveMaxChars);
        if (blockTrimmed) {
            result = blockTrimmed;
        } else {
            result = trimPromptToLimit(result, effectiveMaxChars, {
                scope: 'manager',
                marker: TRIM_MARKER,
                onDropSection
            }).prompt;
        }
    }

    if (Number.isFinite(maxTotalTokens)) {
        let guard = 0;
        while (guard++ < 6) {
            const combined = systemInstruction ? `${systemInstruction}\n${result}` : result;
            const est = estimateTokens(combined);
            if (est <= maxTotalTokens || result.length <= 800) break;
            const targetLen = Math.max(400, Math.floor(result.length * (maxTotalTokens / Math.max(1, est)) * 0.9) - TRIM_MARKER.length);
            const blockTrimmed = trimToolEvidenceToWholeBlocks(result, targetLen);
            if (!blockTrimmed) {
                // Do not cut inside the last complete EVENT block; keep it whole when it fits the char cap.
                if (/(?:^|\n)Tool evidence:\n[\s\S]*?\bEVENT\s+/.test(result) && result.length <= effectiveMaxChars) break;
                const trimmed = trimPromptToLimit(result, targetLen, {
                    scope: 'manager',
                    marker: TRIM_MARKER,
                    onDropSection
                }).prompt;
                if (trimmed === result) break;
                result = trimmed;
            } else {
                result = blockTrimmed;
            }
        }
    }

    return { prompt: result, maxChars: effectiveMaxChars };
}

const MANAGER_EVENT_ID_PATTERN = /\b(?:nba|nfl|nhl|mlb|wnba|ncaab|ncaaf|ncaaw|mls|soccer|mma|ufc|ncaa|mens-college-basketball|womens-college-basketball)-[a-z0-9_-]+\b/gi;

function normalizeManagerEventId(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function formatEmptyManagerReportsNote(currentGameId: string): string {
    return `(No analyst reports for current game ${currentGameId}.)`;
}

function resolveCurrentManagerGameId(
    params: SwarmWorkflowParams,
    parsedHeaders: ReturnType<typeof parseGameHeaders>
): string | null {
    const canonicalize = (rawId: string): string => {
        const lower = rawId.toLowerCase();
        const matched = parsedHeaders.find(h => String(h.eventId || '').toLowerCase() === lower);
        return matched ? matched.eventId : rawId;
    };
    const explicitEventIds = Array.isArray((params as any)?.eventIds)
        ? ((params as any).eventIds as unknown[]).map(normalizeManagerEventId).filter(Boolean)
        : [];
    if (explicitEventIds.length === 1) return canonicalize(explicitEventIds[0]!);
    if (explicitEventIds.length > 1) return null;
    const seedGameId = normalizeManagerEventId((params as any)?.seedManifest?.game_id)
        || normalizeManagerEventId((params as any)?.gameId);
    if (seedGameId) return canonicalize(seedGameId);
    const hopIds = Array.isArray((params as any)?.hop1Plan?.active_event_ids)
        ? ((params as any).hop1Plan.active_event_ids as unknown[]).map(normalizeManagerEventId).filter(Boolean)
        : [];
    if (hopIds.length === 1) return canonicalize(hopIds[0]!);
    const uniqueHeaderIds = Array.from(new Set(
        parsedHeaders.map(h => normalizeManagerEventId(h.eventId)).filter(Boolean)
    ));
    if (uniqueHeaderIds.length === 1) return canonicalize(uniqueHeaderIds[0]!);
    return null;
}

function buildManagerRowToEventIdMap(headers: ReturnType<typeof parseGameHeaders>): Map<string, string> {
    const map = new Map<string, string>();
    for (const h of headers) {
        for (const opt of h.options || []) {
            const id = String(opt?.id || '').toUpperCase().trim();
            if (id) map.set(id, h.eventId);
        }
        const rawMatches = String((h as any).raw || '').match(/\bR\d+\b/gi) || [];
        for (const rm of rawMatches) {
            const key = rm.toUpperCase();
            if (!map.has(key)) map.set(key, h.eventId);
        }
    }
    return map;
}

function addManagerHeaderTeamTokens(header: any, out: Set<string>): void {
    const names = [
        header?.home,
        header?.away,
        ...String(header?.matchup || '').split(/\s*(?:@|vs\.?|v\.?)\s*/i)
    ];
    for (const name of names) {
        const lower = String(name || '').trim().toLowerCase();
        if (!lower) continue;
        if (lower.length >= 4) out.add(lower);
        const last = lower.split(/\s+/).pop() || '';
        if (last.length >= 4) out.add(last);
    }
}

function matchManagerHeaderIdsInText(text: string, headers: ReturnType<typeof parseGameHeaders>): Set<string> {
    const out = new Set<string>();
    if (!text) return out;
    const lower = text.toLowerCase();
    for (const h of headers) {
        if (!h.eventId) continue;
        const idLower = h.eventId.toLowerCase();
        if (idLower.length >= 4 && lower.includes(idLower)) {
            out.add(idLower);
            continue;
        }
        const tokens = new Set<string>();
        addManagerHeaderTeamTokens(h, tokens);
        if (Array.from(tokens).some(token => lower.includes(token))) {
            out.add(idLower);
        }
    }
    return out;
}

function extractManagerEventIdsFromText(
    text: string,
    knownByLower: Map<string, string>
): Set<string> {
    const out = new Set<string>();
    if (!text) return out;
    const lower = text.toLowerCase();
    for (const [lowerId, canonical] of knownByLower) {
        if (lowerId.length >= 4 && lower.includes(lowerId)) {
            out.add(canonical.toLowerCase());
        }
    }
    for (const match of text.matchAll(MANAGER_EVENT_ID_PATTERN)) {
        const token = match[0].trim();
        if (!token) continue;
        out.add((knownByLower.get(token.toLowerCase()) || token).toLowerCase());
    }
    return out;
}

function collectManagerPickEventIdsLower(
    pick: any,
    headers: ReturnType<typeof parseGameHeaders>,
    rowToEventId: Map<string, string>,
    knownByLower: Map<string, string>
): Set<string> {
    const ids = new Set<string>();
    const addId = (raw: unknown) => {
        const value = normalizeManagerEventId(raw);
        if (!value) return;
        ids.add((knownByLower.get(value.toLowerCase()) || value).toLowerCase());
    };
    const addText = (text: string) => {
        if (!text) return;
        for (const id of extractManagerEventIdsFromText(text, knownByLower)) ids.add(id);
        for (const id of matchManagerHeaderIdsInText(text, headers)) ids.add(id);
    };
    if (!pick) return ids;
    if (typeof pick === 'string') {
        const rowKey = pick.match(/\b(R\d+)\b/i)?.[1]?.toUpperCase();
        const mapped = rowKey ? rowToEventId.get(rowKey) : undefined;
        if (mapped) addId(mapped);
        else addText(pick);
        return ids;
    }
    if (typeof pick === 'object') {
        addId(pick.event_id ?? pick.eventId ?? pick.game_id ?? pick.gameId);
        const rowKey = String(pick.row ?? pick.rowId ?? pick.row_id ?? '').match(/\b(R\d+)\b/i)?.[1]?.toUpperCase();
        if (ids.size === 0 && rowKey) {
            const mapped = rowToEventId.get(rowKey);
            if (mapped) addId(mapped);
        }
        if (Array.isArray(pick.legs)) {
            for (const leg of pick.legs) {
                for (const id of collectManagerPickEventIdsLower(leg, headers, rowToEventId, knownByLower)) {
                    ids.add(id);
                }
            }
        }
        if (ids.size === 0) {
            const text = [
                pick.row,
                pick.game,
                pick.match,
                pick.matchup,
                pick.side,
                pick.pick,
                pick.selection,
                pick.team,
                pick.label
            ].filter(Boolean).map(String).join(' ');
            addText(text);
        }
    }
    return ids;
}

function classifyManagerReportForCurrentGame(
    report: any,
    currentLower: string,
    headers: ReturnType<typeof parseGameHeaders>,
    rowToEventId: Map<string, string>,
    knownByLower: Map<string, string>
): { status: 'current' | 'other' | 'unknown'; ids: Set<string> } {
    const ownershipIds = new Set<string>();
    const coveredIds = new Set<string>();
    const addOwnershipId = (raw: unknown) => {
        const value = normalizeManagerEventId(raw);
        if (!value) return;
        ownershipIds.add((knownByLower.get(value.toLowerCase()) || value).toLowerCase());
    };
    let text = '';
    if (typeof report === 'string') {
        text = report;
    } else if (report && typeof report === 'object') {
        addOwnershipId(report.event_id ?? report.eventId ?? report.game_id ?? report.gameId);
        if (typeof report.event === 'string' && (
            knownByLower.has(report.event.toLowerCase()) ||
            new RegExp(`^(?:${MANAGER_EVENT_ID_PATTERN.source})$`, 'i').test(report.event.trim())
        )) {
            addOwnershipId(report.event);
        }
        const directPicks: any[] = [];
        if (Array.isArray(report.picks)) directPicks.push(...report.picks);
        if (report.scorecard && typeof report.scorecard === 'object') {
            addOwnershipId(report.scorecard.event_id ?? report.scorecard.eventId ?? report.scorecard.game_id ?? report.scorecard.gameId);
            if (report.scorecard.pick) directPicks.push(report.scorecard.pick);
        }
        if (Array.isArray(report.scorecards)) {
            for (const sc of report.scorecards) {
                if (!sc || typeof sc !== 'object') continue;
                addOwnershipId(sc.event_id ?? sc.eventId ?? sc.game_id ?? sc.gameId);
                if (sc.pick) directPicks.push(sc.pick);
                if (Array.isArray(sc.picks)) directPicks.push(...sc.picks);
            }
        }
        for (const pick of directPicks) {
            for (const id of collectManagerPickEventIdsLower(pick, headers, rowToEventId, knownByLower)) {
                ownershipIds.add(id);
            }
        }
        if (Array.isArray(report.coveredEventIds)) {
            for (const rawId of report.coveredEventIds) {
                const value = normalizeManagerEventId(rawId);
                if (!value) continue;
                coveredIds.add((knownByLower.get(value.toLowerCase()) || value).toLowerCase());
            }
        }
        text = [
            report.summary,
            report.analysis,
            Array.isArray(report.insights) ? report.insights.join('; ') : '',
            Array.isArray(report.anomalies) ? report.anomalies.join('; ') : '',
            report.verdict,
            report.reason
        ].filter(Boolean).map(String).join(' ');
    }

    if (ownershipIds.size > 0) {
        return { status: ownershipIds.has(currentLower) ? 'current' : 'other', ids: ownershipIds };
    }
    if (coveredIds.size > 0) {
        return { status: coveredIds.has(currentLower) ? 'current' : 'other', ids: coveredIds };
    }
    const textIds = new Set<string>([
        ...extractManagerEventIdsFromText(text, knownByLower),
        ...matchManagerHeaderIdsInText(text, headers)
    ]);
    if (textIds.size > 0) {
        return { status: textIds.has(currentLower) ? 'current' : 'other', ids: textIds };
    }
    return { status: 'unknown', ids: new Set<string>() };
}

function scopeManagerReportsToCurrentGame(
    rawReports: any[][],
    currentGameId: string | null,
    headers: ReturnType<typeof parseGameHeaders>
): { reports: any[][]; total: number; kept: number; dropped: number } {
    const totalReports = rawReports.reduce((sum, reports) => sum + (Array.isArray(reports) ? reports.length : 0), 0);
    if (!currentGameId) {
        return { reports: rawReports, total: totalReports, kept: totalReports, dropped: 0 };
    }
    const currentLower = currentGameId.toLowerCase();
    const rowToEventId = buildManagerRowToEventIdMap(headers);
    const knownByLower = new Map<string, string>();
    for (const h of headers) {
        if (h.eventId) knownByLower.set(h.eventId.toLowerCase(), h.eventId);
    }
    knownByLower.set(currentLower, currentGameId);
    const droppedByGame = new Map<string, number>();
    let keptReports = 0;
    let droppedReports = 0;
    const reports = rawReports.map((seatReports) => {
        const list = Array.isArray(seatReports) ? seatReports : [];
        const kept: any[] = [];
        for (const report of list) {
            const classified = classifyManagerReportForCurrentGame(report, currentLower, headers, rowToEventId, knownByLower);
            if (classified.status === 'other') {
                droppedReports++;
                const otherIds = Array.from(classified.ids).filter(id => id !== currentLower);
                const label = otherIds.length > 0
                    ? (knownByLower.get(otherIds[0]!) || otherIds[0]!)
                    : 'other';
                droppedByGame.set(label, (droppedByGame.get(label) || 0) + 1);
                continue;
            }
            keptReports++;
            kept.push(report);
        }
        return kept;
    });
    if (droppedReports > 0) {
        const breakdown = Array.from(droppedByGame.entries())
            .map(([id, count]) => `${id}=${count}`)
            .join(', ');
        console.debug(
            `[ManagerPrompt] current_game=${currentGameId} kept=${keptReports} dropped=${droppedReports} total=${totalReports} (other games' reports dropped${breakdown ? `: ${breakdown}` : ''})`
        );
    }
    return { reports, total: totalReports, kept: keptReports, dropped: droppedReports };
}

function scopeManagerContextTextToCurrentGame(
    text: string,
    currentGameId: string | null,
    headers: ReturnType<typeof parseGameHeaders>
): string {
    if (!text || !currentGameId) return text;
    const currentLower = currentGameId.toLowerCase();
    const currentHeader = headers.find(h => String(h.eventId || '').toLowerCase() === currentLower);
    const currentMarkers = new Set<string>([currentLower]);
    if (currentHeader) addManagerHeaderTeamTokens(currentHeader, currentMarkers);
    const knownIds = new Set<string>(headers.map(h => String(h.eventId || '').toLowerCase()).filter(Boolean));
    knownIds.add(currentLower);
    const otherByEvent = new Map<string, Set<string>>();
    for (const h of headers) {
        const idLower = String(h.eventId || '').toLowerCase();
        if (!idLower || idLower === currentLower) continue;
        const markers = new Set<string>();
        addManagerHeaderTeamTokens(h, markers);
        otherByEvent.set(idLower, markers);
    }
    const kept: string[] = [];
    for (const line of text.split(/\r?\n/)) {
        const lower = line.toLowerCase();
        if (Array.from(currentMarkers).some(marker => lower.includes(marker))) {
            kept.push(line);
            continue;
        }
        const mentionsKnownOther = Array.from(knownIds).some(id => id !== currentLower && lower.includes(id));
        if (mentionsKnownOther) continue;
        const mentionsOtherHeader = Array.from(otherByEvent.entries()).some(([id, markers]) =>
            id !== currentLower && Array.from(markers).some(marker => marker.length >= 4 && lower.includes(marker))
        );
        if (mentionsOtherHeader) continue;
        const otherEventTokens = Array.from(line.matchAll(MANAGER_EVENT_ID_PATTERN))
            .map(match => match[0].toLowerCase())
            .filter(id => id !== currentLower);
        if (otherEventTokens.length > 0) continue;
        kept.push(line);
    }
    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function compileSynthesisPrompt(p: SynthesisPipelineParams): SynthesisPipelineResult {
    const {
        task,
        analysts,
        managerAgent,
        allAnalystReports: rawAllAnalystReports,
        clusterDigests,
        historicalContext,
        workflowConsensus,
        settings,
        activeVariant,
        context,
        params
    } = p;

    const memoryGuard = guardCallerMemoryBudget({
        memoryBudget: p.memoryBudget,
        runBudget: p.runBudget,
        memoryCaller: p.memoryCaller || 'manager_critic_synthesis',
        eventCount: Array.isArray((params as any)?.eventIds) ? ((params as any).eventIds as unknown[]).length : undefined
    });
    const effectiveHistoricalContextInput = memoryGuard.spentResult ? '' : historicalContext;
    const rawInputForConflict = p.rawInput || (params as any)?.rawInput || '';
    const parsedHeadersForScope = parseGameHeaders(rawInputForConflict || task, (params as any)?.eventIds);
    const currentGameId = resolveCurrentManagerGameId(params, parsedHeadersForScope);
    const reportScope = scopeManagerReportsToCurrentGame(rawAllAnalystReports, currentGameId, parsedHeadersForScope);
    const allAnalystReports = reportScope.reports;
    const scopedHistoricalContext = scopeManagerContextTextToCurrentGame(effectiveHistoricalContextInput, currentGameId, parsedHeadersForScope);

    let workflowOriginalPromptTokens = 0;
    let workflowCompressedPromptTokens = 0;
    let workflowPromptTokensSaved = 0;
    let workflowDeduplicatedCount = 0;

    const isMorningJudge = (settings as any)?.responseSchema === 'morning_judge';
    // TEN-12: the DuelOdds shape follows the profile capability, not a name.
    const runAppId =
        (params as any)?.profile?.appId ||
        (params as any)?.retrievalScope?.callerAppId ||
        (params as any)?.callerAppId ||
        (params as any)?.originApp ||
        (params as any)?.appId ||
        (settings as any)?.appId;

    const isBettingRun = isMorningJudge
        || Boolean(runAppId && getAppProfile(runAppId).capabilities.dueloddsContext)
        || (params as any)?.isBettingRun === true;

    const totalChunkReports = allAnalystReports.reduce((sum, r) => sum + (r ? r.length : 0), 0);
    const isHierarchicalTreeReduction = !isBettingRun && (totalChunkReports > 6 || Object.keys(clusterDigests).length > 4);

    let compiledReports = '';
    let clusterDigestText = '';

    if (isHierarchicalTreeReduction) {
        // Module 6: Hierarchical Map-Reduce Synthesis
        // The root manager synthesizes only the resulting ClusterDigests.
        compiledReports = `[Hierarchical Map-Reduce]: Synthesized ${totalChunkReports} specialist chunk reports into ${Object.keys(clusterDigests).length} intermediate cluster digests below.`;

        // Calculate original tokens from raw reports to track reduction metrics
        const originalRawTokens = allAnalystReports.reduce((acc, reps) => {
            if (!reps || reps.length === 0) return acc;
            return acc + reps.reduce((s: number, r: any) => s + TokenEstimator.estimatePayloadTokens(typeof r === 'string' ? r : JSON.stringify(r)), 0);
        }, 0);

        // Strict token capping on intermediate summaries (< 4,000 tokens for root manager input)
        const digestsList = Object.values(clusterDigests);
        const maxTokensForDigests = 3200;
        const tokensPerDigest = Math.max(100, Math.floor(maxTokensForDigests / Math.max(1, digestsList.length)));

        clusterDigestText = `Cluster Digests:\n` + digestsList.map(d => {
            const findings = d.keyFindings.slice(0, 5).join('; ');
            const anomalies = d.anomalies.length > 0 ? d.anomalies.slice(0, 3).join('; ') : 'None';
            const rawSummary = d.summary.length > 300 ? d.summary.slice(0, 300) + '...' : d.summary;
            const digestEntry = `[Cluster: ${d.clusterId}] (Specialists: ${d.specialistRoles.join(', ')} | Token Reduction: ${Math.round(d.tokenReductionRatio * 100)}%)\n` +
                `• Key Findings: ${findings}\n` +
                `• Anomalies: ${anomalies}\n` +
                `• Summary: ${rawSummary}`;
            return TokenEstimator.truncateToTokens(digestEntry, tokensPerDigest);
        }).join('\n\n') + '\n\n';

        const reducedTokens = TokenEstimator.estimatePayloadTokens(compiledReports) + TokenEstimator.estimatePayloadTokens(clusterDigestText);
        const saved = Math.max(0, originalRawTokens - reducedTokens);
        workflowPromptTokensSaved += saved;
        workflowOriginalPromptTokens += originalRawTokens;
        workflowCompressedPromptTokens += reducedTokens;
    } else {
        const formatSeatDigest = (role: string, r: any): string => {
            if (typeof r === 'string') return `[${role}] prose: ${r.trim().slice(0, 300)}`;
            if (!r || typeof r !== 'object') return `[${role}] ${String(r ?? '')}`;
            const summary = typeof r.summary === 'string' && r.summary.trim() ? r.summary.trim() : '';
            const insights = Array.isArray(r.insights) && r.insights.length > 0
                ? r.insights.map((x: any) => String(x).trim()).filter(Boolean).join('; ')
                : '';
            const anomalies = Array.isArray(r.anomalies) && r.anomalies.length > 0
                ? r.anomalies.map((x: any) => String(x).trim()).filter(Boolean).join('; ')
                : '';
            const parts = [summary, insights, anomalies].filter(Boolean);
            return `[${role}] ${parts.join(' | ') || 'Completed'}`;
        };

        const verifierDigest = analysts.map((a, i) => {
            const reports = allAnalystReports[i];
            if (!reports || reports.length === 0) return null;
            return reports.map((r) => formatSeatDigest(a.role, r)).join('\n');
        }).filter(Boolean).join('\n\n');

        compiledReports = analysts.map((a, i) => {
            const reports = allAnalystReports[i];
            if (!reports || reports.length === 0) return null;
            const combinedStr = reports
                .map((r) => {
                    const chunkLabel = r._chunkIndex !== undefined ? `--- Chunk ${r._chunkIndex + 1} ---` : '--- Report ---';
                    const content = typeof r === 'string' ? r : JSON.stringify(r, null, 2);
                    return `${chunkLabel}\n${content}`;
                })
                .join('\n\n');
            return `[${a.role} Report]:\n${combinedStr}`;
        }).filter(Boolean).join('\n\n');
        var verifierCompiledDigest: string | undefined = verifierDigest.trim()
            ? verifierDigest
            : (currentGameId ? formatEmptyManagerReportsNote(currentGameId) : '');

        clusterDigestText = Object.values(clusterDigests).length > 0
            ? `Cluster Digests:\n` + Object.values(clusterDigests).map(d =>
                `[Cluster: ${d.clusterId}] (Specialists: ${d.specialistRoles.join(', ')} | Token Reduction: ${Math.round(d.tokenReductionRatio * 100)}%)\n` +
                `• Key Findings: ${d.keyFindings.join('; ')}\n` +
                `• Anomalies: ${d.anomalies.length > 0 ? d.anomalies.join('; ') : 'None'}\n` +
                `• Summary: ${d.summary}`
            ).join('\n\n') + '\n\n'
            : '';
    }

    if (currentGameId && !compiledReports.trim()) {
        compiledReports = formatEmptyManagerReportsNote(currentGameId);
    }
    const conflictHeaders = parsedHeadersForScope;
    const scopedClusterDigestText = scopeManagerContextTextToCurrentGame(clusterDigestText, currentGameId, parsedHeadersForScope);
    const detectedSeatConflicts = detectOpposingSeatConflicts(allAnalystReports, analysts, conflictHeaders);
    const effectiveConsensus: AnalystConsensusDigest | undefined = workflowConsensus
        ? (detectedSeatConflicts.length > 0
            ? {
                ...workflowConsensus,
                unanimousFindings: (workflowConsensus.unanimousFindings || []).filter(f => !findingMentionsSeatConflict(f, detectedSeatConflicts)),
                majorityFindings: (workflowConsensus.majorityFindings || []).filter(f => !findingMentionsSeatConflict(f, detectedSeatConflicts)),
                isContested: true,
                seatConflicts: workflowConsensus.seatConflicts && workflowConsensus.seatConflicts.length > 0
                    ? workflowConsensus.seatConflicts
                    : detectedSeatConflicts
            }
            : workflowConsensus)
        : undefined;
    const isMorningJudgePrompt = (settings as any)?.responseSchema === 'morning_judge';
    const rawMorningBlackboard = isMorningJudgePrompt ? (settings as any)?.morningGameBlackboard : undefined;
    const morningBlackboard: GameBlackboard | undefined =
        rawMorningBlackboard && isUsableGameBlackboard(rawMorningBlackboard)
            ? (rawMorningBlackboard as GameBlackboard)
            : undefined;
    const consensusOpts = { morningJudge: isMorningJudgePrompt };
    const consensusPromptBlock = effectiveConsensus ? renderPromptConsensusBlock(effectiveConsensus, consensusOpts) : '';
    const standaloneConflictBlock = !consensusPromptBlock && detectedSeatConflicts.length > 0
        ? renderSeatConflictPromptBlock(detectedSeatConflicts, consensusOpts)
        : '';
    const consensusSection = morningBlackboard
        ? ''
        : ([consensusPromptBlock, standaloneConflictBlock].filter(Boolean).join('\n\n')
            ? `${[consensusPromptBlock, standaloneConflictBlock].filter(Boolean).join('\n\n')}\n\n`
            : '');
    if (workflowConsensus?.agreementLevel) {
        recordRunDebugAgreement((context as any)?.id, workflowConsensus.agreementLevel);
    }

    params.onStage?.({
        stage: 'manager_synthesis',
        task,
        digests: clusterDigests
    });

    const baseManagerInstruction = (settings as any)?.managerInstruction
        || (settings as any)?.systemPrompts?.[managerAgent.id || managerAgent.role]
        || (settings as any)?.systemPrompts?.[managerAgent.role]
        || (settings as any)?.systemPrompts?.['manager']
        || activeVariant?.systemPrompts?.[managerAgent.id || managerAgent.role]
        || activeVariant?.systemPrompts?.[managerAgent.role]
        || activeVariant?.systemPrompts?.['manager']
        || MANAGER_SYSTEM_INSTRUCTION;
    const isMorningJudgePrep = isMorningJudgePrompt;
    const managerInstruction = !isMorningJudgePrep && typeof baseManagerInstruction === 'string' && !baseManagerInstruction.includes('NEVER round or estimate PPG')
        ? `${baseManagerInstruction}\n\n${NO_ROUNDED_PPG_RULE}`
        : baseManagerInstruction;
    const managerInstructionWithBlackboard = morningBlackboard
        ? `${managerInstruction}\n\n${MORNING_JUDGE_BLACKBOARD_RULE}`
        : managerInstruction;
    const managerInstructionWithFeedback = p.managerFeedbackNote
        ? `${managerInstructionWithBlackboard}\n\n${p.managerFeedbackNote}`
        : managerInstructionWithBlackboard;
    managerAgent.setSystemInstruction(managerInstructionWithFeedback);

    const targetCeiling = getManagerContextTokenCeiling(managerAgent.provider, managerAgent.modelName);
    const maxChars = targetCeiling * 4;
    const managerLongContext = isManagerLongContextRoutingEnabled() && isFree1MContextModel(managerAgent.provider, managerAgent.modelName);

    const criticResult = (params as any)?.criticResult || (params as any)?.criticFeedback || (settings as any)?.criticResult;
    const criticSection = morningBlackboard
        ? ''
        : (criticResult
            ? `Critic Result:\n${typeof criticResult === 'string' ? criticResult : JSON.stringify(criticResult, null, 2)}\n\n`
            : '');

    const debateDigest = compileDebateDigest(criticResult, {
        appId: String((settings as any)?.appId || ''),
        workflowId: (context as any)?.id
    });
    const debateSection = debateDigest ? `${debateDigest}\n\n` : '';

    let evidenceChars = 0;
    let evidenceDropped = false;
    let appComputedCountsLine: string | undefined;
    const controlPlaneBlock = String(p.controlPlanePromptBlock || '').trim();
    const controlPlaneSection = controlPlaneBlock ? `\n${controlPlaneBlock}\n` : '';

    let dynamicPrompt: string;
    let fullBoardPromptPages: string[] | undefined;
    let fullBoardSharedFrame: string | undefined;
    let fullBoardPageSpecs: ManagerPageBoardSpec[] | undefined;
    let morningJudgeViewText = '';
    if (isBettingRun) {
        const rawInput = p.rawInput || (params as any)?.rawInput || '';
        const parsedHeaders = parseGameHeaders(rawInput || task, (params as any)?.eventIds);

        // S1: Scope Manager synthesis context to proposed/approved games when >= 1 pick was proposed.
        const vetoedLegList: VetoedLegTarget[] = [
            ...(Array.isArray(p.vetoedLegs) ? p.vetoedLegs : []),
            ...(criticResult && typeof criticResult === 'object' && Array.isArray((criticResult as any).vetoedLegs)
                ? (criticResult as any).vetoedLegs
                : [])
        ];
        const isCriticReport = (r: any, role?: string): boolean => {
            const label = String(r?.seat || r?.role || role || '').toLowerCase();
            return label === 'critic' || label === 'risk' || label === 'risk_critic' || label.includes('critic') || label.includes('risk');
        };
        const isVetoedPick = (pick: any): boolean => {
            if (vetoedLegList.length === 0) return false;
            const pEv = String(pick?.eventId || pick?.event_id || pick?.gameId || pick?.game_id || '').toLowerCase().trim();
            const pRow = String(pick?.row || pick?.rowId || pick?.row_id || '').toUpperCase().trim();
            const pText = (typeof pick === 'string'
                ? pick
                : [pick?.row, pick?.team, pick?.pick, pick?.selection, pick?.market, pick?.matchup, pick?.label]
                    .filter(Boolean)
                    .join(' ')
            ).toLowerCase();
            return vetoedLegList.some((v) => {
                const vEv = String((v as any)?.eventId || '').toLowerCase().trim();
                const vRow = String((v as any)?.rowId || (v as any)?.row || '').toUpperCase().trim();
                const vTeam = String((v as any)?.team || '').toLowerCase().trim();
                if (vEv && pEv && vEv === pEv) return true;
                if (vRow && (pRow === vRow || new RegExp(`\\b${vRow}\\b`, 'i').test(pText))) return true;
                if (vTeam && vTeam.length >= 3 && pText.includes(vTeam)) return true;
                return false;
            });
        };

        const rowToEventId = new Map<string, string>();
        for (const h of parsedHeaders) {
            for (const opt of h.options || []) {
                const id = String(opt?.id || '').toUpperCase().trim();
                if (id) rowToEventId.set(id, h.eventId);
            }
            const rawMatches = String((h as any).raw || '').match(/\bR\d+\b/gi) || [];
            for (const rm of rawMatches) {
                const key = rm.toUpperCase();
                if (!rowToEventId.has(key)) rowToEventId.set(key, h.eventId);
            }
        }
        const matchPickToEventId = (pick: any): string | null => {
            if (!pick) return null;
            if (typeof pick === 'object') {
                const direct = String(pick.eventId || pick.event_id || pick.gameId || pick.game_id || '').trim();
                if (direct) return direct;
                const rowRaw = String(pick.row || pick.rowId || pick.row_id || '').toUpperCase().trim();
                const mappedEventId = rowRaw ? rowToEventId.get(rowRaw) : undefined;
                if (mappedEventId !== undefined) return mappedEventId;
            }
            const text = typeof pick === 'string'
                ? pick
                : [pick.row, pick.rowId, pick.team, pick.pick, pick.selection, pick.matchup, pick.label]
                    .filter(Boolean)
                    .join(' ');
            const rowMatch = text.match(/\b(R\d+)\b/i);
            const rowKey = rowMatch?.[1];
            if (rowKey) {
                const mapped = rowToEventId.get(rowKey.toUpperCase());
                if (mapped) return mapped;
            }
            const lower = text.toLowerCase();
            if (lower) {
                for (const h of parsedHeaders) {
                    if (h.eventId && lower.includes(h.eventId.toLowerCase())) return h.eventId;
                    const teams = Array.isArray((h as any).teams)
                        ? (h as any).teams
                        : [h.away, h.home, ...String((h as any).matchup || '').split(/\s*(?:@|vs\.?|v\.?)\s*/i)];
                    for (const t of teams) {
                        const tok = String(t || '').trim().toLowerCase();
                        if (tok.length >= 4 && lower.includes(tok)) return h.eventId;
                        const lastWord = tok.split(/\s+/).pop() || '';
                        if (lastWord.length >= 4 && lower.includes(lastWord)) return h.eventId;
                    }
                }
            }
            return null;
        };

        const proposedEventIds = new Set<string>();
        const allProposedPicks: any[] = [];
        const rawProposerPicks: any[] = [];
        allAnalystReports.forEach((seatReports, idx) => {
            const role = analysts[idx]?.role;
            const list = Array.isArray(seatReports) ? seatReports : [];
            for (const r of list) {
                if (!r || typeof r !== 'object' || (r as any)._placeholder === true) continue;
                if (isCriticReport(r, role)) continue;
                const candidatePicks: any[] = [];
                if (Array.isArray((r as any).picks)) candidatePicks.push(...(r as any).picks);
                if ((r as any).scorecard?.pick) candidatePicks.push((r as any).scorecard.pick);
                if (Array.isArray((r as any).scorecards)) {
                    for (const sc of (r as any).scorecards) {
                        if (sc?.pick) candidatePicks.push(sc.pick);
                        if (Array.isArray(sc?.picks)) candidatePicks.push(...sc.picks);
                    }
                }
                for (const pk of candidatePicks) {
                    rawProposerPicks.push(pk);
                    if (isVetoedPick(pk)) continue;
                    allProposedPicks.push(pk);
                    const evId = matchPickToEventId(pk);
                    if (evId) proposedEventIds.add(evId);
                }
            }
        });

        const scopedEventIds = currentGameId ? new Set<string>([currentGameId]) : proposedEventIds;
        const hasScopedGames = scopedEventIds.size > 0;
        const scopedHeaders = hasScopedGames
            ? parsedHeaders.filter(h => scopedEventIds.has(h.eventId) || (currentGameId ? h.eventId.toLowerCase() === currentGameId.toLowerCase() : false))
            : parsedHeaders;
        // Full-board context: the manager always receives every game on the board, not only proposed games.
        const effectiveHeaders = parsedHeaders.slice(0, MAX_SLATE_EVENTS);
        const fullBoardMaxOptions = Math.max(1, ...effectiveHeaders.map(h => (h.options || []).length));
        const renderedHeadersText = renderHeaders(effectiveHeaders, 1_000_000, fullBoardMaxOptions);
        const headersLength = renderedHeadersText.length;
        const { userTask: cappedTask, contractBlock } = partitionTaskAndContract(
            task,
            params.userPrompt ?? params.userQuestion
        );
        const contractSection = contractBlock ? `\nOutput & Slate Contract:\n${contractBlock}` : '';
        const normalizedVetoedLegs: VetoedLegTarget[] = vetoedLegList.map((v: any) => ({
            ...(v && typeof v === 'object' ? v : {}),
            ...(v?.team && !v?.teamLabel ? { teamLabel: v.team } : {}),
            teamAliases: Array.isArray(v?.teamAliases) ? v.teamAliases : []
        }));
        const extraSpecialistPicks = Array.isArray((params as any)?.specialistPicks) ? (params as any).specialistPicks : [];
        const rawAllowedProposerRowsDirective = formatAllowedProposerRowsDirective({
            specialistPicks: [...rawProposerPicks, ...extraSpecialistPicks],
            vetoedLegs: normalizedVetoedLegs,
            headers: effectiveHeaders,
            boardSource: rawInput || task
        });
        const managerHeaders = effectiveHeaders;
        const managerRowMap = extractRowOptions(rawInput ? [rawInput] : [], managerHeaders);
        const consensusCandidates = Array.isArray(workflowConsensus?.pillarCandidates)
            ? workflowConsensus!.pillarCandidates
            : [];
        const candidateByRow = new Map(
            consensusCandidates
                .filter((c) => c.rowId)
                .map((c) => [String(c.rowId).toUpperCase(), c])
        );
        const rowMatch = rawAllowedProposerRowsDirective.match(/ALLOWED_PROPOSER_ROWS:\s*\[([^\]]*)\]/i);
        const allowedRowsDirective = (rowMatch?.[1] ?? '').trim();
        const rawUnvetoedIds = allowedRowsDirective
            ? allowedRowsDirective.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
            : [];
        const enrichedRowsMeta = rawUnvetoedIds.map((rid, idx) => {
            const cand = candidateByRow.get(rid);
            const rOpt = managerRowMap.get(rid);
            const rawText = (cand?.selection || rOpt?.text || '')
                .replace(new RegExp(`^${rid}[:\\s|-]+`, 'i'), '')
                .replace(/\s+/g, ' ')
                .trim();
            const label = rawText.length > 44 ? `${rawText.slice(0, 41).trimEnd()}...` : rawText;
            const priceTier = rOpt?.priceTier || 'fair';
            const callerTag = cand?.callerTag && cand.callerTag !== 'NONE' ? cand.callerTag : undefined;
            const action = cand?.recommendedAction || (priceTier === 'taxed' ? 'caution' : undefined);
            const votes = cand?.seatVoteCount;
            const score = typeof cand?.weightedConsensusScore === 'number' ? cand.weightedConsensusScore : undefined;
            const priceRank = priceTier === 'value' ? 0 : priceTier === 'fair' ? 1 : 2;
            const actionRank = action === 'prioritize' ? 0 : action === 'caution' ? 2 : action === 'block' ? 3 : 1;
            return { rid, idx, label, priceTier, callerTag, action, votes, score, priceRank, actionRank };
        }).sort((a, b) => {
            if (a.priceRank !== b.priceRank) return a.priceRank - b.priceRank;
            if (a.actionRank !== b.actionRank) return a.actionRank - b.actionRank;
            if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
            return a.idx - b.idx;
        });

        const allowedProposerRowsDirective = enrichedRowsMeta.length > 0
            ? (() => {
                const idList = `[${enrichedRowsMeta.map((m) => m.rid).join(', ')}]`;
                const details = enrichedRowsMeta.map((m) => {
                    const parts = [m.label, `price=${m.priceTier}`, m.callerTag, m.action, m.votes ? `votes=${m.votes}` : undefined].filter(Boolean);
                    return `${m.rid} (${parts.join(' | ')})`;
                });
                return `ALLOWED_PROPOSER_ROWS: ${idList} — ${details.join('; ')}`;
            })()
            : rawAllowedProposerRowsDirective;
        const allowedProposerRowsSection = allowedProposerRowsDirective ? `${allowedProposerRowsDirective}\n\n` : '';
        const consensusRankingSection = enrichedRowsMeta.length > 0
            ? `=== CONSENSUS RANKING ===\n${enrichedRowsMeta.map((m) => {
                const parts = [
                    m.label || m.rid,
                    `price=${m.priceTier}`,
                    m.score !== undefined ? `score=${m.score.toFixed(2)}` : undefined,
                    m.callerTag,
                    m.action,
                    m.votes ? `votes=${m.votes}` : undefined
                ].filter(Boolean);
                return `- ${m.rid}: ${parts.join(' | ')}`;
            }).join('\n')}\n\n`
            : '';

        const coveredSet = new Set<string>();
        let picksCount = 0;
        let parsedSeats = 0;
        for (const seatReports of allAnalystReports) {
            const list = Array.isArray(seatReports) ? seatReports : [];
            let seatHasRealSummary = false;
            for (const r of list) {
                if (!r || typeof r !== 'object') continue;
                if (Array.isArray((r as any).coveredEventIds)) {
                    for (const id of (r as any).coveredEventIds) {
                        if (id) coveredSet.add(String(id));
                    }
                }
                if ((r as any)._placeholder !== true) {
                    if (Array.isArray((r as any).picks)) {
                        picksCount += (r as any).picks.length;
                    }
                    if (typeof (r as any).summary === 'string' && (r as any).summary.trim().length > 0) {
                        seatHasRealSummary = true;
                    }
                }
            }
            if (seatHasRealSummary) parsedSeats++;
        }
        const agreementPart = workflowConsensus
            ? `, agreement=${workflowConsensus.agreementLevel} ${Math.round(workflowConsensus.consensusScore * 100)}%`
            : '';
        appComputedCountsLine = `App-computed counts: games=${currentGameId ? effectiveHeaders.length : parsedHeaders.length}, covered=${coveredSet.size}, picks=${picksCount}, seats_parsed=${parsedSeats}/${analysts.length}${agreementPart}`;
        const toolStatusHeaders = currentGameId
            ? effectiveHeaders
            : (parsedHeaders.length > 0 ? parsedHeaders : effectiveHeaders);
        const toolStatusLine = Array.isArray(p.toolCallTrace) && p.toolCallTrace.length > 0
            ? buildToolCoverageSummaryLine(p.toolCallTrace, toolStatusHeaders)
            : '';

        const pBudget = seatBudget(managerAgent.provider, managerAgent.modelName);
        const managerCaps = getModelCapabilities(managerAgent.provider, managerAgent.modelName);
        const providerBudgetChars = managerLongContext
            ? maxChars
            : Math.min(Math.max(pBudget.maxPromptChars, 24000), managerCaps.managerPromptChars);
        const promptCap = managerLongContext
            ? maxChars
            : Math.min(maxChars, providerBudgetChars, MANAGER_MAX_PROMPT_CHARS);
        const seatCount = Math.max(1, analysts.length);
        const perReportCap = managerLongContext
            ? Number.MAX_SAFE_INTEGER
            : Math.max(
                200,
                Math.min(
                    1400,
                    Math.floor((promptCap - headersLength - contractSection.length - allowedProposerRowsSection.length - toolStatusLine.length - 1200) / seatCount)
                )
            );

        const seenProseFingerprints = new Set<string>();
        const compactAnalystReport = (r: any): string => {
            if (typeof r === 'string') {
                const norm = r.trim();
                const fp = norm.toLowerCase().replace(/\s+/g, ' ').slice(0, 140);
                if (fp && seenProseFingerprints.has(fp)) return '';
                if (fp) seenProseFingerprints.add(fp);
                return norm;
            }
            if (!r || typeof r !== 'object') return JSON.stringify(r);
            const {
                toolEvidence: _te,
                toolEvidenceItems: _tei,
                toolCallTrace: _tct,
                marketToolRecords: _mtr,
                raw: _raw,
                rawText: _rt,
                coveredEventIds: rawCoveredIds,
                ...rest
            } = r as any;
            const cleaned: Record<string, any> = { ...rest };
            if (Array.isArray(rawCoveredIds) && rawCoveredIds.length > 0 && hasScopedGames) {
                const scopedCovered = rawCoveredIds.filter((id: any) =>
                    scopedEventIds.has(String(id)) ||
                    (currentGameId ? String(id).toLowerCase() === currentGameId.toLowerCase() : false)
                );
                if (scopedCovered.length > 0) cleaned.coveredEventIds = scopedCovered;
            } else if (Array.isArray(rawCoveredIds) && rawCoveredIds.length > 0 && !hasScopedGames) {
                cleaned.coveredEventIds = rawCoveredIds;
            }
            const summaryStr = typeof cleaned.summary === 'string' ? cleaned.summary.trim() : '';
            if (summaryStr) {
                const sfp = summaryStr.toLowerCase().replace(/\s+/g, ' ').slice(0, 140);
                if (seenProseFingerprints.has(sfp)) {
                    cleaned.summary = '[duplicate summary omitted]';
                } else {
                    seenProseFingerprints.add(sfp);
                }
            }
            if (Array.isArray(cleaned.insights)) {
                const dedupedInsights: string[] = [];
                for (const ins of cleaned.insights) {
                    const s = String(ins || '').trim();
                    if (!s) continue;
                    const ifp = s.toLowerCase().replace(/\s+/g, ' ').slice(0, 120);
                    if (summaryStr && summaryStr.toLowerCase().includes(s.toLowerCase().slice(0, 80))) continue;
                    if (seenProseFingerprints.has(ifp)) continue;
                    seenProseFingerprints.add(ifp);
                    dedupedInsights.push(s);
                }
                if (dedupedInsights.length > 0) cleaned.insights = dedupedInsights.slice(0, 6);
                else delete cleaned.insights;
            }
            return JSON.stringify(cleaned);
        };

        let cappedCompiledReports = analysts.map((a, i) => {
            const reports = allAnalystReports[i];
            if (!reports || reports.length === 0) return null;
            const combinedStr = reports
                .map((r) => {
                    let content = compactAnalystReport(r);
                    if (!content) return '';
                    if (content.length > perReportCap) {
                        content = content.slice(0, Math.max(0, perReportCap - 15)) + '\n…[truncated]';
                    }
                    return content;
                })
                .filter(Boolean)
                .join('\n\n');
            if (!combinedStr) return null;
            return `[${a.role} Report]:\n${combinedStr}`;
        }).filter(Boolean).join('\n\n');
        if (currentGameId && !cappedCompiledReports.trim()) {
            cappedCompiledReports = formatEmptyManagerReportsNote(currentGameId);
        }
        const morningJudgeView = morningBlackboard
            ? renderJudgeBlackboardView(morningBlackboard, {
                maxChars: Math.min(6000, Math.max(1400, Math.floor(maxChars * 0.6)))
            })
            : '';
        const useMorningBoardPrompt = Boolean(morningJudgeView.trim());
        if (useMorningBoardPrompt) {
            cappedCompiledReports = morningJudgeView;
        }

        const unionEvidence = typeof p.verifierEvidence === 'string' && p.verifierEvidence.trim()
            ? p.verifierEvidence.trim()
            : '';
        const unifiedEntries = Array.isArray((params as any)?.unifiedDossier?.entries)
            ? (params as any).unifiedDossier.entries
            : (Array.isArray(p.unifiedDossier?.entries) ? p.unifiedDossier.entries : undefined);
        const fullBoardEntriesForManager = buildFullBoardEntries(effectiveHeaders, unifiedEntries);
        const fullBoardDossierResult = effectiveHeaders.length > 0
            ? formatTightFullSlateDossier(fullBoardEntriesForManager, 1_000_000)
            : null;
        const fullBoardDossierText = fullBoardDossierResult?.text || '';
        // The full dossier is rendered as its own manager board section; keep tool evidence deduplicated.
        const scopedUnifiedDossierText = '';
        const rawCuratedDossier = typeof (params as any)?.curatedDossier === 'string' && (params as any).curatedDossier.trim()
            ? (params as any).curatedDossier.trim()
            : '';
        const analystToolEvidence = analysts.map((a, i) => {
            const reports = allAnalystReports[i];
            if (!reports || reports.length === 0) return null;
            const evStr = reports
                .map((r) => (typeof (r as any)?.toolEvidence === 'string' ? (r as any).toolEvidence.trim() : ''))
                .filter(Boolean)
                .join('\n');
            if (!evStr) return null;
            return `[${a.role}]:\n${evStr}`;
        }).filter(Boolean).join('\n\n');
        const rawToolEvidence = [unionEvidence || analystToolEvidence, scopedUnifiedDossierText || rawCuratedDossier]
            .filter(Boolean)
            .join('\n\n');

        // Deduplicate evidence blocks and scope strictly to proposedEventIds when picks were proposed.
        const allKnownEventIds = new Set(parsedHeaders.map(h => h.eventId.toLowerCase()));
        const scopeAndDedupEvidence = (ev: string): string => {
            if (!ev.trim()) return '';
            const rawBlocks = ev
                .split(/\n\n+|(?==== GAME DOSSIER:)|(?=\nEVENT\s+)/)
                .map(b => b.trim())
                .filter(Boolean);
            const seenBlocks = new Set<string>();
            const kept: string[] = [];
            for (const blk of rawBlocks) {
                // Filter TOP PILLAR CANDIDATES header lines to only proposed/current games when scoped
                if (blk.startsWith('=== TOP PILLAR CANDIDATES') && hasScopedGames) {
                    const lines = blk.split('\n');
                    const filteredLines = [
                        lines[0],
                        ...lines.slice(1).filter((ln) => {
                            const lowerLn = ln.toLowerCase();
                            return Array.from(scopedEventIds).some(id => lowerLn.includes(id.toLowerCase()));
                        })
                    ];
                    if (filteredLines.length > 1) {
                        const joined = filteredLines.join('\n');
                        const fp = joined.toLowerCase().replace(/\s+/g, ' ');
                        if (!seenBlocks.has(fp)) {
                            seenBlocks.add(fp);
                            kept.push(joined);
                        }
                    }
                    continue;
                }
                const fp = blk.toLowerCase().replace(/\s+/g, ' ');
                if (seenBlocks.has(fp)) continue;
                if (hasScopedGames) {
                    const lowerBlk = blk.toLowerCase();
                    const matchesProposed = Array.from(scopedEventIds).some(id => lowerBlk.includes(id.toLowerCase()));
                    if (!matchesProposed) {
                        // Drop any block belonging to another event or non-proposed game
                        const mentionsOtherKnownEvent = Array.from(allKnownEventIds).some(id => lowerBlk.includes(id));
                        const looksLikeEventBlock = /(?:=== GAME DOSSIER:|^\s*EVENT\s+|\b(?:nba|nfl|nhl|mlb|ncaab|ncaaf|mls|soccer|mma|ufc)-[a-z0-9_-]+)/i.test(blk);
                        if (mentionsOtherKnownEvent || looksLikeEventBlock) {
                            continue;
                        }
                    }
                }
                seenBlocks.add(fp);
                kept.push(blk);
            }
            return kept.join('\n\n');
        };

        let baselinesText = !useMorningBoardPrompt && scopedHistoricalContext ? `Historical Baselines:\n${scopedHistoricalContext}\n\n` : '';
        let digestsText = useMorningBoardPrompt ? '' : scopedClusterDigestText;
        let cappedToolEvidence = scopeAndDedupEvidence(rawToolEvidence);
        const fullToolEvidenceBody = cappedToolEvidence;
        const fullToolEvidenceSection = !useMorningBoardPrompt && cappedToolEvidence ? `Tool evidence:\n${cappedToolEvidence}\n\n` : '';
        let toolEvidenceSection = fullToolEvidenceSection;
        evidenceChars = useMorningBoardPrompt ? 0 : cappedToolEvidence.length;

        const callerScorecards = parseCallerScorecardRuleset({
            payload: (params as any)?.callerScorecards,
            rawText: rawInputForConflict,
            maxChars: 1400
        }).compactBlock || extractCompactCallerScorecards(rawInputForConflict, 1400);
        const scopedCallerScorecards = (() => {
            if (!callerScorecards) return '';
            const activeHdrs = hasScopedGames ? effectiveHeaders : (effectiveHeaders.length > 0 ? effectiveHeaders : parsedHeaders);
            if (activeHdrs.length === 0) return '';
            const activeEventIds = new Set(activeHdrs.map((h) => h.eventId.toLowerCase()));
            const activeTeams = activeHdrs
                .flatMap((h) => [h.home, h.away])
                .map((t) => String(t || '').trim().toLowerCase())
                .filter((t) => t.length >= 3);
            const activeSports = new Set(activeHdrs.map((h) => String(h.sport || '').toLowerCase()).filter(Boolean));
            const lines = callerScorecards.split(/\r?\n/);
            const out: string[] = [];
            let curHeader = '';
            let curLines: string[] = [];
            const flush = () => {
                if (curHeader && curLines.length > 0) {
                    out.push(curHeader, ...curLines);
                }
                curHeader = '';
                curLines = [];
            };
            for (const ln of lines) {
                const t = ln.trim();
                if (!t) continue;
                if (/^===\s*.+?===\s*$/.test(t)) {
                    flush();
                    curHeader = t;
                    continue;
                }
                const low = t.toLowerCase();
                if (curHeader.includes('PRE-SWARM CONFLUENCE')) {
                    const matchesEvent = Array.from(activeEventIds).some((id) => low.includes(id));
                    const matchesTeam = activeTeams.some((team) => {
                        const tail = team.split(/\s+/).pop() || team;
                        return low.includes(team) || (tail.length >= 4 && low.includes(tail));
                    });
                    if (matchesEvent || matchesTeam) curLines.push(t);
                } else {
                    const mentionsKnownSport = /\b(nhl|nba|nfl|mlb|ncaab|ncaaf|basketball|icehockey|americanfootball)\b/i.test(low);
                    const matchesActiveSport = !mentionsKnownSport || Array.from(activeSports).some((sp) => low.includes(sp) || (sp.includes('nba') && /\bnba\b/.test(low)) || (sp.includes('nhl') && /\bnhl\b/.test(low)) || (sp.includes('ncaab') && /\bncaab\b/.test(low)) || (sp.includes('nfl') && /\bnfl\b/.test(low)));
                    if (matchesActiveSport) curLines.push(t);
                }
            }
            flush();
            return out.join('\n');
        })();
        const allowedRowFactsSection = (() => {
            if (enrichedRowsMeta.length === 0) return '';
            const allowedEventIds: string[] = [];
            const seenEv = new Set<string>();
            for (const m of enrichedRowsMeta) {
                const ev = managerRowMap.get(m.rid)?.eventId;
                if (ev && !seenEv.has(ev)) {
                    seenEv.add(ev);
                    allowedEventIds.push(ev);
                }
            }
            if (allowedEventIds.length === 0) return '';
            const dossierEntriesById = new Map<string, any>(
                (Array.isArray(unifiedEntries) ? unifiedEntries : [])
                    .filter((e: any) => e?.eventId)
                    .map((e: any) => [String(e.eventId), e])
            );
            const factLines: string[] = [];
            for (const evId of allowedEventIds) {
                const hdr = managerHeaders.find((h) => h.eventId === evId);
                const dEntry = dossierEntriesById.get(evId);
                const evPattern = new RegExp(`(?:=== GAME DOSSIER:\\s*|EVENT\\s+|event_id=)${evId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]{0,1200}?(?=(?:=== GAME DOSSIER:|EVENT\\s+|event_id=|$))`, 'i');
                const evSnippet = (
                    (dEntry ? `${dEntry.fundamentals || ''}\n${dEntry.injuries || ''}\n${dEntry.market || ''}` : '') ||
                    cappedToolEvidence.match(evPattern)?.[0] ||
                    rawInputForConflict.match(evPattern)?.[0] ||
                    ''
                );
                const rawLineForEv = rawInputForConflict
                    .split(/\r?\n/)
                    .find((ln: string) => ln.includes(`event_id=${evId}`)) || '';
                const sigMatch =
                    (dEntry?.modelSignal && String(dEntry.modelSignal).trim()) ||
                    rawLineForEv.match(/\bmodel_signal\s*=\s*(lean_home|lean_away|neutral|none)\b/i)?.[1] ||
                    evSnippet.match(/\bmodel_signal\s*=\s*(lean_home|lean_away|neutral|none)\b/i)?.[1] ||
                    'none';
                const healthMatch = evSnippet.match(/Health\s*Balance:\s*([^|\n;]+)/i)?.[1]?.trim() || 'unavailable';
                const steamMatch =
                    evSnippet.match(/Side\s+Steam:\s*([^|\n;]+)/i)?.[1]?.trim() ||
                    evSnippet.match(/Steam:\s*([^|\n;]+)/i)?.[1]?.trim() ||
                    'neutral';
                const orientation = hdr
                    ? `${hdr.away} @ ${hdr.home} (away=${hdr.away}, home=${hdr.home})`
                    : evId;
                factLines.push(`- ${evId}: ${orientation} | model_signal=${sigMatch} | Health Balance: ${healthMatch} | Steam: ${steamMatch}`);
            }
            return factLines.length > 0 ? `=== ALLOWED ROW FACTS ===\n${factLines.join('\n')}\n\n` : '';
        })();
        const scorecardsSection = scopedCallerScorecards ? `${scopedCallerScorecards}\n\n` : '';
        const countsBlock = toolStatusLine ? `${appComputedCountsLine}\n${toolStatusLine}` : appComputedCountsLine;
        const reportsLabel = useMorningBoardPrompt
            ? 'Game Blackboard (confirmed facts, unresolved conflicts, critic verdicts):'
            : 'Analyst Reports:';
        const buildBettingFrame = (
            bText: string,
            dText: string,
            eText: string,
            reportsText: string = cappedCompiledReports,
            cSection: string = contractSection
        ) =>
            `${formatUserTaskSection(cappedTask)}${cSection}\nCite only facts present in ${useMorningBoardPrompt ? 'Game Blackboard, Game Slate' : 'Game Slate, Tool evidence, or seat summaries'}.\n${countsBlock}\n${controlPlaneSection}\n${useMorningBoardPrompt ? '' : `${allowedProposerRowsSection}${consensusRankingSection}${allowedRowFactsSection}${scorecardsSection}${criticSection}${bText}${consensusSection}${dText}${eText}`}${reportsLabel}\n${reportsText}`;
        const buildBettingPrompt = (
            bText: string,
            dText: string,
            eText: string,
            reportsText: string = cappedCompiledReports,
            cSection: string = contractSection,
            boardHeadersText: string = renderedHeadersText,
            boardDossierText: string = fullBoardDossierText
        ) => {
            const frame = buildBettingFrame(bText, dText, eText, reportsText, cSection);
            const splitAt = frame.indexOf(`${reportsLabel}\n`);
            const prefix = splitAt >= 0 ? frame.slice(0, splitAt) : frame;
            const suffix = splitAt >= 0 ? frame.slice(splitAt) : '';
            return `${prefix}Game Slate:\n${boardHeadersText}\n\n${boardDossierText ? `Unified Matchup Dossier:\n${boardDossierText}\n\n` : ''}${suffix}`;
        };

        let candidate = buildBettingPrompt(baselinesText, digestsText, toolEvidenceSection);
        // Trim oversize tool evidence by whole event blocks before generic line trimming so at
        // least one complete event survives and the trim marker is preserved.
        if (candidate.length > promptCap && toolEvidenceSection) {
            const prefix = 'Tool evidence:\n';
            const suffix = '\n\n';
            const trimMarker = '\n[evidence trimmed]';
            const restLen = candidate.length - toolEvidenceSection.length;
            const availableForBody = promptCap - restLen - prefix.length - suffix.length;
            const blocks = cappedToolEvidence
                .split(/\n\n+|\n(?=EVENT\s+)|(?==== GAME DOSSIER:)/)
                .map(b => b.trim())
                .filter(Boolean);
            const keptBlocks: string[] = [];
            const totalBlocks = blocks.length;
            const perBlockFloor = totalBlocks > 0 ? Math.max(180, Math.floor((availableForBody - trimMarker.length - totalBlocks * 2) / totalBlocks)) : availableForBody;
            let usedLen = 0;
            for (const blk of blocks) {
                const sepLen = keptBlocks.length > 0 ? 2 : 0;
                if (usedLen + sepLen + blk.length + trimMarker.length <= availableForBody) {
                    keptBlocks.push(blk);
                    usedLen += sepLen + blk.length;
                } else if (totalBlocks > 1 && availableForBody - usedLen - sepLen - trimMarker.length >= 120) {
                    const remainingBudget = Math.min(perBlockFloor, availableForBody - usedLen - sepLen - trimMarker.length);
                    if (remainingBudget >= 80) {
                        keptBlocks.push(blk.slice(0, Math.max(0, remainingBudget - 3)) + '...');
                        usedLen += sepLen + remainingBudget;
                    }
                }
            }
            if (keptBlocks.length > 0) {
                const trimmedBody = `${keptBlocks.join('\n\n')}${trimMarker}`;
                toolEvidenceSection = `${prefix}${trimmedBody}${suffix}`;
                evidenceChars = trimmedBody.length;
                evidenceDropped = false;
            } else {
                toolEvidenceSection = 'Tool evidence:\n[tool evidence omitted: over budget]\n\n';
                evidenceChars = 0;
                evidenceDropped = true;
            }
            candidate = replacePromptSectionText(candidate, 'Tool evidence:', toolEvidenceSection);
        }
        if (candidate.length > promptCap) {
            const trimmed = trimPromptToLimit(candidate, promptCap, {
                scope: 'manager_betting',
                stopBeforeResidual: true,
                onDropSection: (section) => recordRunDebugDrop((context as any)?.id, 'manager', section)
            });
            if (trimmed.freedChars > 0) {
                candidate = trimmed.prompt;
                const evidenceSection = findPromptSection(candidate, 'Tool evidence:');
                if (evidenceSection) {
                    cappedToolEvidence = evidenceSection.core.trim();
                    evidenceChars = cappedToolEvidence.length;
                    toolEvidenceSection = `Tool evidence:\n${cappedToolEvidence}\n\n`;
                } else {
                    cappedToolEvidence = '';
                    evidenceChars = 0;
                    toolEvidenceSection = '';
                }
                const reportsSection = findPromptSection(candidate, reportsLabel);
                if (reportsSection) {
                    cappedCompiledReports = reportsSection.core.trim();
                    if (useMorningBoardPrompt) morningJudgeViewText = cappedCompiledReports;
                }
            }
        }
        // Final hard backstop: ensure Manager betting prompt never exceeds promptCap (<= 9,000 chars)
        if (candidate.length > promptCap) {
            const overflow = candidate.length - promptCap;
            if (cappedCompiledReports.length > overflow + 200) {
                cappedCompiledReports = cappedCompiledReports.slice(0, cappedCompiledReports.length - overflow - 20) + '\n…[reports trimmed]';
                candidate = replacePromptSectionText(candidate, reportsLabel, `${reportsLabel}\n${cappedCompiledReports}`);
            }
            if (candidate.length > promptCap) {
                const trimmed = trimPromptToLimit(candidate, promptCap, {
                    scope: 'manager_betting',
                    onDropSection: (section) => recordRunDebugDrop((context as any)?.id, 'manager', section)
                });
                candidate = trimmed.prompt;
            }
            if (candidate.length > promptCap) {
                candidate = candidate.slice(0, Math.max(0, promptCap - 16)) + '\n[prompt capped]';
            }
        }
        if (useMorningBoardPrompt) morningJudgeViewText = cappedCompiledReports;

        const candidateCoversFullBoard =
            effectiveHeaders.length === 0 ||
            (promptContainsFullBoard(candidate, effectiveHeaders, unifiedEntries) &&
                (!fullBoardDossierText || candidate.includes(fullBoardDossierText)));
        const candidateTokens = TokenEstimator.estimatePayloadTokens(
            `${managerInstructionWithFeedback}\n${candidate}`
        );
        const needsFullBoardPaging =
            effectiveHeaders.length > 1 &&
            (!candidateCoversFullBoard || candidate.length > promptCap || candidateTokens > targetCeiling);
        if (needsFullBoardPaging && !useMorningBoardPrompt) {
            const trimPlain = (text: string, max: number): string => {
                if (!text || text.length <= max) return text;
                const marker = text.match(/(?:\n\[(?:evidence trimmed|tool evidence omitted[^\]]*)\])\s*$/)?.[0] || '';
                if (marker && max > marker.length + 24) {
                    const base = text.slice(0, text.length - marker.length);
                    const room = Math.max(0, max - marker.length - 1);
                    return `${base.slice(0, room).replace(/\s+\S*$/, '')}…${marker}`;
                }
                return `${text.slice(0, Math.max(0, max - 1)).replace(/\s+\S*$/, '')}…`;
            };
            // Keep the full evidence for page planning first: a single un-paged manager prompt can
            // overflow on the full-board dossier, while each paged window may fit the evidence.
            const pageEvidenceSection = fullToolEvidenceSection || toolEvidenceSection;
            const attempts = [
                { reports: cappedCompiledReports, evidence: pageEvidenceSection, baselines: baselinesText, digests: digestsText },
                {
                    reports: trimPlain(cappedCompiledReports, 1200),
                    evidence: trimPlain(pageEvidenceSection, 1600),
                    baselines: trimPlain(baselinesText, 600),
                    digests: trimPlain(digestsText, 600)
                },
                {
                    reports: trimPlain(cappedCompiledReports, 400),
                    evidence: trimPlain(pageEvidenceSection, 600),
                    baselines: '',
                    digests: ''
                },
                {
                    reports: trimPlain(cappedCompiledReports, 400),
                    evidence: 'Tool evidence:\n[tool evidence omitted: over budget]\n\n',
                    baselines: '',
                    digests: ''
                }
            ];
            let plannedFullBoard: NonNullable<ReturnType<typeof planManagerFullBoardPages>>['plan'] | null = null;
            let selectedSharedFrame = '';
            let selectedSystem = '';
            let selectedEvidenceSection = toolEvidenceSection;
            const pagedBoardComposer: ManagerPageComposeFn = page => composePagedManagerBoardPrompt(page);
            const managerTargetLimits = resolveManagerBoardLimits(managerAgent);
            const pagedMaxChars = Math.min(promptCap, managerTargetLimits.maxPromptChars);
            const pagedMaxInputTokens = managerTargetLimits.maxInputTokens ?? targetCeiling;
            let plannedFramed = false;
            for (const attempt of attempts) {
                const attemptFrame = buildBettingFrame(
                    attempt.baselines,
                    attempt.digests,
                    attempt.evidence,
                    attempt.reports,
                    contractSection
                );
                const planned = planManagerFullBoardPages({
                    target: { provider: managerAgent.provider, modelName: managerAgent.modelName },
                    headers: effectiveHeaders,
                    entries: fullBoardEntriesForManager,
                    sharedFrame: attemptFrame,
                    baseSystemInstruction: managerInstructionWithFeedback,
                    maxPromptChars: pagedMaxChars,
                    maxInputTokens: pagedMaxInputTokens,
                    maxPages: MAX_SLATE_EVENTS,
                    maxGamesPerPage: 7,
                    headerOptionsLimit: 0,
                    toolSchemaChars: 2,
                    dossierCharReserve: 96,
                    composePrompt: page => pagedBoardComposer({
                        headersText: page.headersText,
                        dossierText: page.dossierText,
                        eventIds: page.eventIds,
                        index: page.index,
                        total: page.total,
                        ...(page.frameText !== undefined ? { frameText: page.frameText } : {})
                    })
                });
                if (planned && planned.plan.pages.length > 0) {
                    plannedFullBoard = planned.plan;
                    selectedSharedFrame = attemptFrame;
                    selectedSystem = planned.system;
                    plannedFramed = planned.framed;
                    selectedEvidenceSection = attempt.evidence;
                    break;
                }
            }
            if (!plannedFullBoard || plannedFullBoard.pages.length === 0) {
                throw new Error('Full-board manager paging required but no valid page plan fit provider budget; refusing truncated manager prompt.');
            }
            // Report evidence from the frame the pages actually use, not from the earlier
            // single-prompt trim that ran before page planning.
            if (fullToolEvidenceBody) {
                const selectedBody = selectedEvidenceSection
                    .replace(/^Tool evidence:\n/, '')
                    .replace(/\n\n$/, '')
                    .trim();
                const selectedDropped = !selectedBody || selectedEvidenceSection.includes('[tool evidence omitted');
                evidenceChars = selectedDropped ? 0 : selectedBody.length;
                evidenceDropped = selectedDropped;
            }
            const pagePrompts = plannedFullBoard.pages.map(page => page.prompt);
            if (selectedSystem) {
                managerAgent.setSystemInstruction(selectedSystem);
            }
            if (pagePrompts.length > 1) {
                fullBoardPromptPages = pagePrompts;
                fullBoardSharedFrame = selectedSharedFrame;
                fullBoardPageSpecs = plannedFullBoard.pages.map(page => ({
                    index: page.index,
                    total: page.total,
                    eventIds: page.eventIds,
                    headersText: page.headersText,
                    dossierText: page.dossierText,
                    ...(page.frameText !== undefined ? { frameText: page.frameText } : {})
                }));
                context.addEvent({
                    agentRole: managerAgent.role,
                    action: plannedFramed ? 'Manager Frame Split Across Pages' : 'Manager Prompt Frame Shared Across Pages',
                    modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
                    prompt: plannedFramed
                        ? `Split fixed manager framing (${selectedSharedFrame.length} chars) across ${pagePrompts.length} page(s) with shared system ${selectedSystem.length} chars; every game and frame section reaches the manager (max ${Math.max(...pagePrompts.map(p => p.length))} chars per page).`
                        : `Built fixed manager framing once (${selectedSharedFrame.length} chars, shared system ${selectedSystem.length} chars) and planned ${pagePrompts.length} page(s); page prompts carry only page board data (max ${Math.max(...pagePrompts.map(p => p.length))} chars).`,
                    output: {
                        pages: pagePrompts.length,
                        sharedFrameChars: selectedSharedFrame.length,
                        systemChars: selectedSystem.length,
                        maxPagePromptChars: Math.max(...pagePrompts.map(p => p.length)),
                        provider: managerTargetLimits.provider,
                        ...(plannedFramed ? { framePaged: true } : {})
                    },
                    durationMs: 0
                });
            }
            const singlePrompt = pagePrompts[0] || candidate;
            candidate = pagePrompts.length === 1 && selectedSharedFrame && !singlePrompt.includes(selectedSharedFrame)
                ? `${selectedSharedFrame}\n\n${singlePrompt}`
                : singlePrompt;
        }
        dynamicPrompt = candidate;
    } else {
        const { userTask: cleanTask, contractBlock: nonBetContract } = partitionTaskAndContract(
            task,
            params.userPrompt ?? params.userQuestion
        );
        const contractNote = nonBetContract ? `\n\nOutput & Slate Contract:\n${nonBetContract}` : '';
        const nonBetProposerPicks: any[] = [];
        allAnalystReports.forEach((seatReports, idx) => {
            const role = String(analysts[idx]?.role || '').toLowerCase();
            if (role.includes('critic') || role.includes('risk')) return;
            for (const r of (Array.isArray(seatReports) ? seatReports : [])) {
                if (r && typeof r === 'object' && Array.isArray((r as any).picks)) {
                    nonBetProposerPicks.push(...(r as any).picks);
                }
            }
        });
        if (Array.isArray((params as any)?.specialistPicks)) {
            nonBetProposerPicks.push(...(params as any).specialistPicks);
        }
        const nonBetScopeHeaders = currentGameId
            ? conflictHeaders.filter(h => String(h.eventId || '').toLowerCase() === currentGameId.toLowerCase())
            : conflictHeaders;
        const nonBetAllowedDirective = nonBetProposerPicks.length > 0
            ? formatAllowedProposerRowsDirective({
                specialistPicks: nonBetProposerPicks,
                vetoedLegs: p.vetoedLegs,
                headers: nonBetScopeHeaders,
                boardSource: rawInputForConflict || task
            })
            : '';
        const nonBetAllowedSection = nonBetAllowedDirective ? `\n\n${nonBetAllowedDirective}` : '';
        const universalSectionParts = [
            p.personaDirectiveBlock || '',
            p.controlPlanePromptBlock || '',
            p.universalFramePromptBlock || '',
            p.distilledGuardrailsBlock || ''
        ].filter(Boolean);
        const universalSection = universalSectionParts.length > 0
            ? `\n\n${universalSectionParts.join('\n\n')}`
            : '';
        dynamicPrompt = `${formatUserTaskSection(cleanTask)}${contractNote}${nonBetAllowedSection}${universalSection}\n\nHistorical Baselines:\n${scopedHistoricalContext}\n\n${consensusSection}${debateSection}${scopedClusterDigestText}Analyst Reports:\n${compiledReports}`;
    }

    let effectiveDynamicPrompt = dynamicPrompt;
    let effectiveCompiledReports = morningJudgeViewText || (typeof verifierCompiledDigest === 'string' ? verifierCompiledDigest : compiledReports);
    let effectiveHistoricalContext = scopedHistoricalContext;

    const estimatedPromptTokens = TokenEstimator.estimatePayloadTokens(dynamicPrompt);
    const shouldCompress = !isBettingRun && Boolean(settings?.compressionSettings?.enabled || estimatedPromptTokens > (targetCeiling * 0.60));

    if (shouldCompress) {
        const rawReportsForComp = analysts.map((a, i) => {
            const reports = allAnalystReports[i];
            if (!reports || reports.length === 0) return null;
            const content = reports.map(r => typeof r === 'string' ? r : JSON.stringify(r, null, 2)).join('\n');
            return { role: a.role, content };
        }).filter(Boolean) as Array<{ role: string; content: string }>;

        if (rawReportsForComp.length > 0) {
            const compressionTargetRatio = settings?.compressionSettings?.targetReductionRatio
                || Math.min(0.70, Math.max(0.35, (targetCeiling * 0.70) / Math.max(1, estimatedPromptTokens)));

            const reportComp = globalPromptCompressor.compressAnalystReports(rawReportsForComp, {
                targetReductionRatio: compressionTargetRatio,
                similarityThreshold: settings?.compressionSettings?.similarityThreshold ?? 0.75,
                preserveAnomalies: settings?.compressionSettings?.preserveAnomalies ?? true
            });

            if (reportComp.tokensSaved > 0) {
                effectiveCompiledReports = reportComp.compressedReportsText;
                workflowPromptTokensSaved += reportComp.tokensSaved;
                workflowOriginalPromptTokens += reportComp.originalTokens;
                workflowCompressedPromptTokens += reportComp.compressedTokens;
                workflowDeduplicatedCount += reportComp.deduplicatedSegmentsCount;

                context.addEvent({
                    agentRole: 'Prompt Compression Engine',
                    action: 'Prompt Compressed',
                    modelName: 'Local/PromptCompressor',
                    prompt: `Deduplicated and compressed ${rawReportsForComp.length} specialist reports: ${reportComp.originalTokens} -> ${reportComp.compressedTokens} tokens (${Math.round(reportComp.reductionRatio * 100)}% reduction)`,
                    output: {
                        stage: 'analyst_reports_deduplication',
                        originalTokens: reportComp.originalTokens,
                        compressedTokens: reportComp.compressedTokens,
                        tokensSaved: reportComp.tokensSaved,
                        reductionRatio: reportComp.reductionRatio,
                        deduplicatedSegmentsCount: reportComp.deduplicatedSegmentsCount
                    },
                    durationMs: reportComp.processingTimeMs
                });
            }
        }

        const { userTask: cleanSynTask, contractBlock: synContract } = partitionTaskAndContract(
            task,
            params.userPrompt ?? params.userQuestion
        );
        const synContractNote = synContract ? `\n\nOutput & Slate Contract:\n${synContract}` : '';
        const rawSynthesisPrompt = `${formatUserTaskSection(cleanSynTask)}${synContractNote}\n\nHistorical Baselines:\n${scopedHistoricalContext}\n\n${consensusSection}${scopedClusterDigestText}Analyst Reports:\n${effectiveCompiledReports}`;
        const currentTokens = Math.ceil(rawSynthesisPrompt.length / 4);

        if (settings?.compressionSettings?.enabled || currentTokens > (targetCeiling * 0.85)) {
            const maxAllowedTokens = settings?.compressionSettings?.maxTokens || Math.floor(targetCeiling * 0.85);
            const synthesisComp = globalPromptCompressor.compress(rawSynthesisPrompt, {
                targetReductionRatio: settings?.compressionSettings?.targetReductionRatio || 0.5,
                similarityThreshold: settings?.compressionSettings?.similarityThreshold ?? 0.75,
                maxTokens: maxAllowedTokens,
                preserveAnomalies: settings?.compressionSettings?.preserveAnomalies ?? true,
                stripBoilerplate: settings?.compressionSettings?.stripBoilerplate ?? true
            });

            effectiveDynamicPrompt = synthesisComp.compressedText;
            if (synthesisComp.tokensSaved > 0) {
                workflowPromptTokensSaved += synthesisComp.tokensSaved;
                workflowOriginalPromptTokens += synthesisComp.originalTokens;
                workflowCompressedPromptTokens += synthesisComp.compressedTokens;
                workflowDeduplicatedCount += synthesisComp.deduplicatedSegmentsCount;

                context.addEvent({
                    agentRole: 'Prompt Compression Engine',
                    action: 'Prompt Compressed',
                    modelName: 'Local/PromptCompressor',
                    prompt: `Compressed Manager synthesis prompt: ${synthesisComp.originalTokens} -> ${synthesisComp.compressedTokens} tokens (${Math.round(synthesisComp.reductionRatio * 100)}% reduction)`,
                    output: {
                        stage: 'manager_synthesis',
                        originalTokens: synthesisComp.originalTokens,
                        compressedTokens: synthesisComp.compressedTokens,
                        tokensSaved: synthesisComp.tokensSaved,
                        reductionRatio: synthesisComp.reductionRatio,
                        deduplicatedSegmentsCount: synthesisComp.deduplicatedSegmentsCount
                    },
                    durationMs: synthesisComp.processingTimeMs
                });
            }
        } else {
            effectiveDynamicPrompt = rawSynthesisPrompt;
        }
    }

    effectiveDynamicPrompt = fitManagerPromptToProviderCeiling(
        effectiveDynamicPrompt,
        managerInstructionWithFeedback,
        managerAgent.provider,
        maxChars,
        undefined,
        managerAgent.modelName
    ).prompt;

    context.addEvent({
        agentRole: managerAgent.role,
        action: 'Manager Synthesis Context',
        modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
        prompt: `promptChars=${effectiveDynamicPrompt.length}, evidenceChars=${evidenceChars}, evidenceDropped=${evidenceDropped}`,
        output: {
            provider: managerAgent.provider,
            model: managerAgent.modelName || 'manager',
            promptChars: effectiveDynamicPrompt.length,
            evidenceChars,
            evidenceDropped
        },
        durationMs: 0
    });

    return {
        effectiveDynamicPrompt,
        effectiveCompiledReports,
        effectiveHistoricalContext: memoryGuard.spentResult ? '' : effectiveHistoricalContext,
        ...(fullBoardPromptPages ? { fullBoardPromptPages } : {}),
        ...(fullBoardSharedFrame ? { fullBoardSharedFrame } : {}),
        ...(fullBoardPageSpecs ? { fullBoardPageSpecs } : {}),
        ...(appComputedCountsLine ? { appComputedCounts: appComputedCountsLine } : {}),
        ...(memoryGuard.spentResult
            ? { reason: memoryGuard.spentResult.reason, memoryBudget: memoryGuard.budget }
            : {}),
        workflowOriginalPromptTokens,
        workflowCompressedPromptTokens,
        workflowPromptTokensSaved,
        workflowDeduplicatedCount
    };
}

function extractToolEvidenceSection(promptText: string): string {
    if (!promptText) return '';
    const match = /(?:^|\n)Tool evidence:\s*\n([\s\S]*?)(?=\n\n(?:Analyst Reports:|Specialist Coverage:)|$)/i.exec(promptText);
    const evidence = match?.[1];
    return evidence ? evidence.trim() : '';
}

function stripSeatAgreementText(text: string): string {
    return text
        .replace(/\b\d+\s*\/\s*\d+\s+seats?\s+agree(?:d|s|ment)?\b[^.;\n]*[.;]?/gi, '')
        .replace(/\s{2,}/g, ' ')
        .replace(/\s+([,.;:])/g, '$1')
        .trim();
}

export function sanitizeDivergentSeatAgreement(result: any): void {
    if (!result || typeof result !== 'object') return;
    if (Array.isArray(result)) {
        for (let i = 0; i < result.length; i++) {
            if (typeof result[i] === 'string') {
                result[i] = stripSeatAgreementText(result[i]);
            } else if (result[i] && typeof result[i] === 'object') {
                sanitizeDivergentSeatAgreement(result[i]);
            }
        }
        return;
    }
    for (const key of Object.keys(result)) {
        const val = result[key];
        if (typeof val === 'string') {
            result[key] = stripSeatAgreementText(val);
        } else if (val && typeof val === 'object') {
            sanitizeDivergentSeatAgreement(val);
        }
    }
}

function scorecardPickRowId(pk: any): string {
    if (typeof pk === 'string') {
        const match = pk.match(/\bR\d+\b/i);
        return match ? match[0].toUpperCase() : '';
    }
    const raw = pk?.row ?? pk?.rowId ?? pk?.id;
    return typeof raw === 'string' && /^R\d+$/i.test(raw.trim()) ? raw.trim().toUpperCase() : '';
}

/** L55: true only for a structured critic scorecard that is ok and cites at least one row. */
export function isCriticScorecardOkWithPicks(scorecard: any): boolean {
    if (!scorecard || typeof scorecard !== 'object' || Array.isArray(scorecard)) return false;
    if (scorecard.unstructured === true) return false;
    const status = String(scorecard.status ?? '').trim().toLowerCase();
    if (status && status !== 'ok') return false;
    if (scorecard.approve_all === false) return false;
    const verdict = String(scorecard.verdict ?? '').trim().toLowerCase();
    if (/^(?:veto|vetoed|reject|rejected|no[\s_-]*play)$/.test(verdict)) return false;
    if (isBlanketCriticScorecard(scorecard)) return false;
    const picks = Array.isArray(scorecard.picks) ? scorecard.picks : [];
    return picks.some((pk: any) => Boolean(scorecardPickRowId(pk)));
}

/** L55: a valid manager pass with no picks, e.g. picks:[] + wageringPass:true. */
export function isEmptyManagerPassResult(result: any): boolean {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
    if ('winProbHome' in result || 'win_prob_home' in result) return false;
    if (Array.isArray(result.picks) && result.picks.length > 0) return false;
    if (result.wageringPass === true || result.pass === true) return true;
    if (String(result.status ?? '').trim().toLowerCase() === 'no_play') return true;
    return /^(?:pass|no[\s_-]*play)\b/i.test(String(result.ui_title ?? '').trim());
}

/**
 * L44: Build a valid synthesis result from critic-approved specialist picks when the
 * manager call fails or returns malformed/null JSON. Only fires when the critic
 * explicitly approved and at least one unvetoed, row-valid specialist pick survives.
 */
export function buildManagerRecoveryFromSpecialists(options: {
    specialistPicks?: any[];
    compiledReportsText?: string;
    vetoedLegs?: VetoedLegTarget[];
    vetoTexts?: string[];
    headers?: GameHeader[];
    slateText?: string;
    coveredEventIds?: string[];
    criticVerdictApproved?: boolean;
    criticAuditFailed?: boolean;
    criticBlanketVeto?: boolean;
    approvedRowIds?: string[];
    approvedRows?: string[];
    criticScorecard?: any;
    existing?: any;
    scorecards?: any[];
}): any | null {
    if (options.criticAuditFailed === true || options.criticBlanketVeto === true) return null;
    const criticApproved =
        options.criticVerdictApproved === true ||
        (options.criticVerdictApproved !== false && options.existing?.criticApproved === true);
    if (!criticApproved) return null;

    // L62: recovery is restricted to the critic's explicit row allowlist. A bare
    // boolean approval cannot authorize every unvetoed specialist pick.
    const approvedRowIds = new Set(
        [
            ...(Array.isArray(options.approvedRowIds) ? options.approvedRowIds : []),
            ...(Array.isArray(options.approvedRows) ? options.approvedRows : []),
            ...extractCriticScorecardApprovedRowIds(options.criticScorecard)
        ]
            .map((r: any) => String(r || '').trim().toUpperCase())
            .filter((r: string) => /^R\d+$/.test(r))
    );
    if (approvedRowIds.size === 0) return null;

    const slateText = options.slateText || '';
    const headers = options.headers && options.headers.length > 0
        ? options.headers
        : (slateText ? parseGameHeaders(slateText) : []);
    const rowMap = extractRowOptions(slateText ? [slateText] : [], headers);
    const vetoTargets = mergeVetoedLegTargets(
        options.vetoedLegs,
        extractVetoedLegTargets(options.vetoTexts || [], headers, rowMap)
    );
    const pool = extractSpecialistPicksFromSources(options.specialistPicks, options.compiledReportsText);
    const filtered = pool.filter((pk: any) => {
        const rowId = String(pk?.row ?? pk?.rowId ?? pk?.id ?? '').trim().toUpperCase();
        if (!rowId || !approvedRowIds.has(rowId)) return false;
        if (vetoTargets.some(v => pickMatchesVetoedTarget(pk, v))) return false;
        if (rowId && rowMap.has(rowId)) {
            const binding = checkPickRowSideBinding(pk, rowMap);
            if (!binding.valid) return false;
        }
        return true;
    });
    const covered = options.coveredEventIds && options.coveredEventIds.length > 0
        ? filterPicksByCoverage(filtered, options.coveredEventIds, headers)
        : filtered;
    if (covered.length === 0) return null;

    const recoveredPicks = covered.map((pk: any) => {
        const cloned = JSON.parse(JSON.stringify(pk));
        const rowId = String(cloned?.row ?? cloned?.rowId ?? cloned?.id ?? '').trim().toUpperCase();
        if (rowId) cloned.row = rowId;
        return cloned;
    });
    const labels = recoveredPicks
        .map((pk: any) => {
            const rowId = String(pk?.row ?? pk?.rowId ?? '').trim().toUpperCase();
            const side = String(pk?.side ?? pk?.pick ?? pk?.selection ?? pk?.team ?? '').trim();
            return [rowId ? `[${rowId}]` : '', side].filter(Boolean).join(' ').trim();
        })
        .filter(Boolean);
    const legCountLabel = recoveredPicks.length === 1 ? '1-leg pick' : `${recoveredPicks.length}-leg parlay`;
    const summary = `Risk Critic approved ${legCountLabel}: ${labels.join('; ')}. Recovered from specialist scorecards after manager synthesis failed.`;
    const extractedScorecards = Array.isArray(options.existing?.scorecards) && options.existing.scorecards.length > 0
        ? options.existing.scorecards
        : options.scorecards;
    const guarded = guardManagerResponse({
        ui_title: recoveredPicks.length === 1 ? 'Single Wager' : `${recoveredPicks.length}-Leg Parlay`,
        summary,
        analysis: summary,
        picks: recoveredPicks,
        criticApproved: true,
        wageringPass: false,
        pass: false,
        components: [],
        ...(Array.isArray(extractedScorecards) && extractedScorecards.length > 0 ? { scorecards: extractedScorecards } : {})
    });
    return {
        ...guarded,
        picks: recoveredPicks,
        criticApproved: true,
        wageringPass: false,
        pass: false,
        managerSynthesisRecovered: true
    };
}

export async function executeManagerSynthesis(
    managerAgent: Agent,
    effectiveDynamicPrompt: string,
    context: SwarmContext,
    activeVariant?: AgentVariantConfig,
    bypassCache: boolean = false,
    settings?: SwarmEngineSettings,
    coveredEventIds?: string[],
    groundingContext?: {
        toolResults?: string;
        marketToolRecords?: MarketToolRecord[];
        criticVetoes?: string[];
        vetoedLegs?: VetoedLegTarget[];
        vetoedClaims?: string[];
        rawBoard?: string;
        /** Full-board manager page prompts; every page is sent and merged into one manager response. */
        promptPages?: string[];
        /** Shared fixed framing + structured page boards for provider-aware re-chunking. */
        sharedFrame?: string;
        pageSpecs?: ManagerPageBoardSpec[];
        pageHeaders?: GameHeader[];
        pageEntries?: UnifiedGameDossierEntry[];
        composePagePrompt?: ManagerPageComposeFn;
        toolCallTrace?: ToolCallTraceEntry[];
        availableTools?: string[];
        criticAuditFailed?: boolean;
        unauditedLegs?: VetoedLegTarget[];
        hadProposedPicks?: boolean;
        criticVerdictApproved?: boolean;
        criticBlanketVeto?: boolean;
        approvedRowIds?: string[];
        auditNote?: string;
        agreementLevel?: 'strong' | 'moderate' | 'divergent';
        activeEventIds?: string[];
        seatScorecards?: any[];
        specialistPicks?: any[];
        compiledReportsText?: string;
        /** L55: stage-2 critic scorecard (ok + cited picks) used to reject empty-pick passes. */
        criticScorecard?: any;
        /** P9b: graded loss twins from the cortex; more losses than wins gates a thin spot. */
        lossTwins?: number;
        /** P9b: graded win twins from the cortex. */
        winTwins?: number;
        /** AG6: record manager repair/reject lessons and feed prior manager notes. */
        memoryCortex?: MemoryCortex;
        appId?: string;
        workflowId?: string;
        domain?: string;
        memoryBudget?: SeatMemoryBudget;
        disableCortexRead?: boolean;
    }
): Promise<any> {
    const baseManagerInstruction = (settings as any)?.managerInstruction
        || (settings as any)?.systemPrompts?.[managerAgent.id || managerAgent.role]
        || (settings as any)?.systemPrompts?.[managerAgent.role]
        || (settings as any)?.systemPrompts?.['manager']
        || activeVariant?.systemPrompts?.[managerAgent.id || managerAgent.role]
        || activeVariant?.systemPrompts?.[managerAgent.role]
        || activeVariant?.systemPrompts?.['manager']
        || MANAGER_SYSTEM_INSTRUCTION;
    const isMorningJudge = (settings as any)?.responseSchema === 'morning_judge';
    let managerInstruction = !isMorningJudge && typeof baseManagerInstruction === 'string' && !baseManagerInstruction.includes('NEVER round or estimate PPG')
        ? `${baseManagerInstruction}\n\n${NO_ROUNDED_PPG_RULE}`
        : baseManagerInstruction;
    const managerSeat = (managerAgent as any).id || managerAgent.role;
    const managerNote = await getSeatFeedbackNote({
        cortex: groundingContext?.memoryCortex,
        appId: groundingContext?.appId,
        seat: managerSeat,
        domain: groundingContext?.domain,
        gameId: Array.isArray(groundingContext?.activeEventIds) ? groundingContext.activeEventIds[0] : undefined,
        memoryBudget: groundingContext?.memoryBudget,
        disableCortexRead: groundingContext?.disableCortexRead === true
    }).catch(() => '');
    if (managerNote) managerInstruction = `${managerInstruction}\n\n${managerNote}`;
    managerAgent.setSystemInstruction(managerInstruction);
    const zodSchema = isMorningJudge
        ? undefined
        : ((settings as any)?.zodSchema || (settings as any)?.responseSchema || ManagerResponseSchema);

    const ceilingTokens = getManagerContextTokenCeiling(managerAgent.provider, managerAgent.modelName);
    const baseMaxChars = ceilingTokens * 4;
    const analystSectionIdx = effectiveDynamicPrompt.search(/\n(?:Analyst scorecards\b|Analyst Reports:|Critic scorecard:|Board \(cite these row ids)/);
    let rawDynamicPrompt = analystSectionIdx >= 0
        ? sanitizePickOutputContractPlaceholders(effectiveDynamicPrompt.slice(0, analystSectionIdx)) + effectiveDynamicPrompt.slice(analystSectionIdx)
        : sanitizePickOutputContractPlaceholders(effectiveDynamicPrompt);

    const coverageSuffix = coveredEventIds && coveredEventIds.length > 0
        ? (isMorningJudge
            ? `\n\nSpecialist Coverage: Analyst tools covered event ID(s): ${coveredEventIds.join(', ')}.`
            : `\n\nSpecialist Coverage: Analyst tools only covered event ID(s): ${coveredEventIds.join(', ')}. Only recommend picks from covered games.`)
        : '';
    const requestedPromptPages = Array.isArray(groundingContext?.promptPages)
        ? groundingContext!.promptPages!.filter(page => typeof page === 'string' && page.trim().length > 0)
        : [];
    const requestedPageSpecs = Array.isArray(groundingContext?.pageSpecs)
        ? groundingContext!.pageSpecs!.filter(page => page && Array.isArray(page.eventIds) && page.eventIds.length > 0)
        : [];
    const structuredPages = requestedPageSpecs.length > 1;
    let fittedPromptPages: string[] = [];
    if (!structuredPages && requestedPromptPages.length > 1) {
        // Legacy page-only path: choose the same full/compact manager system the planner used,
        // derived from the real prompt budget, so page prompts fit without changing data.
        const legacyBuiltSystem = buildManagerSystemForTarget(
            { provider: managerAgent.provider, modelName: managerAgent.modelName },
            '',
            managerInstruction
        );
        const legacyPagedSystem = legacyBuiltSystem?.system || managerInstruction;
        for (const pagePrompt of requestedPromptPages) {
            let pageText = sanitizePickOutputContractPlaceholders(pagePrompt);
            if (coverageSuffix && !pageText.includes('[Specialist Coverage]')) {
                pageText += coverageSuffix;
            }
            const pageFitted = fitManagerPromptToProviderCeiling(
                pageText,
                legacyPagedSystem,
                managerAgent.provider,
                baseMaxChars,
                (section) => recordRunDebugDrop((context as any)?.id, 'manager', section),
                managerAgent.modelName
            );
            fittedPromptPages.push(pageFitted.prompt);
        }
        if (fittedPromptPages.length > 1) {
            managerAgent.setSystemInstruction(legacyPagedSystem);
        }
    }

    const fitted = fitManagerPromptToProviderCeiling(
        rawDynamicPrompt + coverageSuffix,
        managerInstruction,
        managerAgent.provider,
        baseMaxChars,
        (section) => recordRunDebugDrop((context as any)?.id, 'manager', section),
        managerAgent.modelName
    );
    const maxChars = fitted.maxChars;
    const safeDynamicPrompt = fittedPromptPages[0] || fitted.prompt;
    if (!fittedPromptPages.length && safeDynamicPrompt !== rawDynamicPrompt + coverageSuffix) {
        context.addEvent({
            agentRole: managerAgent.role,
            action: 'Manager Prompt Trimmed',
            modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
            prompt: `Manager prompt trimmed from ${(rawDynamicPrompt + coverageSuffix).length} to ${safeDynamicPrompt.length} chars to fit ${managerAgent.provider} ceiling (${maxChars} chars).`,
            output: {
                provider: managerAgent.provider,
                model: managerAgent.modelName || 'manager',
                beforeChars: (rawDynamicPrompt + coverageSuffix).length,
                afterChars: safeDynamicPrompt.length,
                limitChars: maxChars,
                marker: PROMPT_TRIM_MARKER
            },
            durationMs: 0
        });
    }
    if (fittedPromptPages.length > 1) {
        context.addEvent({
            agentRole: managerAgent.role,
            action: 'Manager Full-Board Prompt Paged',
            modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
            prompt: `Manager receives ${fittedPromptPages.length} full-board parts; every game is included once.`,
            output: { parts: fittedPromptPages.length },
            durationMs: 0
        });
    }

    recordRunDebugSeat((context as any)?.id, 'manager', {
        role: managerAgent.role,
        provider: String(managerAgent.provider),
        model: managerAgent.modelName,
        promptChars: safeDynamicPrompt.length,
        limitChars: maxChars,
        toolResultsSent: extractToolEvidenceSection(safeDynamicPrompt)
    });

    let parsedManagerOutput: any;
    let managerRunError: any;
    const parseManagerPageReply = (raw: any): any => {
        if (raw && typeof raw === 'object') return raw;
        if (typeof raw !== 'string') return raw;
        try {
            return JSON.parse(raw);
        } catch {
            const start = raw.indexOf('{');
            const end = raw.lastIndexOf('}');
            if (start >= 0 && end > start) {
                try {
                    return JSON.parse(raw.slice(start, end + 1));
                } catch {
                    return raw;
                }
            }
            return raw;
        }
    };
    try {
        const variantParams = (activeVariant?.parameters || {}) as Record<string, any>;
        const configuredTimeoutMs = Number(variantParams?.timeoutMs);
        const managerRunConfig = {
            responseMimeType: "application/json",
            zodSchema,
            bypassCache,
            // The morning judge on Groq gets the chat caps too (18k-char prompt, max_tokens = min(2000, 7000 - ceil(chars/4)),
            // < 800 => skip to the next fallback), so its debate transcript isn't cut at the 6k legacy cap.
            groqMode: 'chat',
            ...variantParams
        };
        const managerRunOptions = Number.isFinite(configuredTimeoutMs) && configuredTimeoutMs > 0
            ? { perCallTimeoutMs: configuredTimeoutMs }
            : undefined;
        if (structuredPages || fittedPromptPages.length > 1) {
            let rawPages: any[] = [];
            if (structuredPages) {
                const pageHeaders = groundingContext?.pageHeaders || parseGameHeaders(groundingContext?.rawBoard || effectiveDynamicPrompt);
                const pageEntries = groundingContext?.pageEntries || buildFullBoardEntries(pageHeaders, undefined);
                const dispatchResult = await dispatchManagerPagesByProvider({
                    managerAgent,
                    context,
                    runConfig: { ...managerRunConfig },
                    sharedFrame: groundingContext?.sharedFrame || '',
                    baseSystemInstruction: managerInstruction,
                    pages: requestedPageSpecs,
                    allHeaders: pageHeaders,
                    allEntries: pageEntries,
                    composePrompt: groundingContext?.composePagePrompt || composePagedManagerBoardPrompt,
                    runCall: runManagerSynthesisCall,
                    ...(managerRunOptions?.perCallTimeoutMs ? { perCallTimeoutMs: managerRunOptions.perCallTimeoutMs } : {}),
                    label: 'manager'
                });
                rawPages = dispatchResult.responses;
            } else {
                for (const pagePrompt of fittedPromptPages) {
                    rawPages.push(await runManagerSynthesisCall(
                        managerAgent,
                        pagePrompt,
                        context,
                        managerRunConfig,
                        managerRunOptions
                    ));
                }
            }
            const parsedPages = rawPages.map(parseManagerPageReply);
            const allParsed = parsedPages.every(
                page => page && typeof page === 'object' && !Array.isArray(page)
            );
            parsedManagerOutput = allParsed ? mergeManagerResponses(parsedPages) : rawPages[0];
        } else {
            parsedManagerOutput = await runManagerSynthesisCall(
                managerAgent,
                safeDynamicPrompt,
                context,
                managerRunConfig,
                managerRunOptions
            );
        }
    } catch (err) {
        managerRunError = err;
    }

    const recoveryBoardSource = groundingContext?.rawBoard || safeDynamicPrompt;
    const recoveryHeaders = parseGameHeaders(recoveryBoardSource);
    const criticScorecardApprovedRowIds =
        groundingContext?.criticVerdictApproved === false
            ? []
            : extractCriticScorecardApprovedRowIds(groundingContext?.criticScorecard);
    const approvedRowIds = Array.from(new Set([
        ...(Array.isArray(groundingContext?.approvedRowIds) ? groundingContext!.approvedRowIds! : []),
        ...criticScorecardApprovedRowIds
    ]
        .map((r: any) => String(r || '').trim().toUpperCase())
        .filter((r: string) => /^R\d+$/.test(r))));
    const recoveryOptions = {
        specialistPicks: groundingContext?.specialistPicks,
        compiledReportsText: groundingContext?.compiledReportsText,
        vetoedLegs: groundingContext?.vetoedLegs,
        vetoTexts: groundingContext?.criticVetoes,
        headers: recoveryHeaders,
        slateText: recoveryBoardSource,
        coveredEventIds,
        criticVerdictApproved: groundingContext?.criticVerdictApproved,
        criticAuditFailed: groundingContext?.criticAuditFailed,
        criticBlanketVeto: groundingContext?.criticBlanketVeto,
        approvedRowIds,
        criticScorecard: groundingContext?.criticScorecard,
        scorecards: groundingContext?.seatScorecards
    };
    let finalResult: any;
    if (managerRunError || (!isMorningJudge && isMalformedManagerSynthesisOutput(parsedManagerOutput))) {
        const pageBudgetFailure = (managerRunError as any)?.code === 'manager_page_budget'
            || /no valid page plan fit provider budget/i.test(String(managerRunError?.message || managerRunError || ''));
        if (pageBudgetFailure) throw managerRunError;
        const recovered = !isMorningJudge
            ? buildManagerRecoveryFromSpecialists(recoveryOptions)
            : null;
        if (recovered) {
            finalResult = recovered;
            context.addEvent({
                agentRole: managerAgent.role,
                action: 'Manager Synthesis Recovered from Specialist Picks',
                modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
                prompt: 'Manager output was malformed or unavailable; recovered critic-approved specialist picks.',
                output: { picks: Array.isArray(recovered.picks) ? recovered.picks.length : 0 },
                durationMs: 0
            });
        } else if (managerRunError) {
            throw managerRunError;
        } else {
            throw new Error('[PARSE_FAILED:unparsed_json] manager synthesis returned malformed or empty JSON');
        }
    } else {
        finalResult = (isMorningJudge || (parsedManagerOutput && typeof parsedManagerOutput === 'object' && ('winProbHome' in parsedManagerOutput || 'win_prob_home' in parsedManagerOutput)))
            ? parsedManagerOutput
            : guardManagerResponse(parsedManagerOutput, "Executive Swarm Synthesis");
        if (
            !isMorningJudge &&
            finalResult &&
            typeof finalResult === 'object' &&
            finalResult._repaired === true &&
            (!Array.isArray(finalResult.picks) || finalResult.picks.length === 0) &&
            !String(finalResult.summary ?? '').trim() &&
            !String(finalResult.analysis ?? '').trim() &&
            !String(finalResult.reason ?? '').trim()
        ) {
            const recovered = buildManagerRecoveryFromSpecialists({ ...recoveryOptions, existing: finalResult });
            if (recovered) {
                finalResult = recovered;
                context.addEvent({
                    agentRole: managerAgent.role,
                    action: 'Manager Synthesis Recovered from Specialist Picks',
                    modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
                    prompt: 'Manager reply was repaired with no picks; recovered critic-approved specialist picks.',
                    output: { picks: Array.isArray(recovered.picks) ? recovered.picks.length : 0 },
                    durationMs: 0
                });
            }
        }
    }
    // L55: a manager pass with empty picks is not accepted when the critic scorecard is ok
    // with approved picks; recover the valid critic-approved specialist legs instead.
    const criticScorecardOk = groundingContext?.criticScorecard !== undefined
        ? isCriticScorecardOkWithPicks(groundingContext.criticScorecard)
        : groundingContext?.criticVerdictApproved === true;
    const emptyPassCriticApproved =
        groundingContext?.criticVerdictApproved !== false &&
        groundingContext?.criticAuditFailed !== true &&
        groundingContext?.criticBlanketVeto !== true &&
        criticScorecardOk;
    if (!isMorningJudge && isEmptyManagerPassResult(finalResult) && emptyPassCriticApproved) {
        const recovered = buildManagerRecoveryFromSpecialists({
            ...recoveryOptions,
            criticVerdictApproved: true,
            existing: finalResult
        });
        if (recovered) {
            finalResult = recovered;
            context.addEvent({
                agentRole: managerAgent.role,
                action: 'Manager Synthesis Recovered from Specialist Picks',
                modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
                prompt: 'Manager returned an empty-pick pass despite a critic-ok scorecard with approved picks; recovered critic-approved specialist picks.',
                output: { picks: Array.isArray(recovered.picks) ? recovered.picks.length : 0 },
                durationMs: 0
            });
        }
    }
    // Resolve ROW_n manager pick labels back to the real snapshot eventId. A pick whose
    // row or team does not bind to the snapshot row is dropped with the reason logged.
    if (finalResult && typeof finalResult === 'object' && Array.isArray(finalResult.picks)) {
        const rowLabelSnapshot = groundingContext?.rawBoard || effectiveDynamicPrompt;
        const rowLabelResolution = resolveManagerRowLabelPicks(finalResult.picks, rowLabelSnapshot);
        finalResult.picks = rowLabelResolution.picks;
        for (const dropped of rowLabelResolution.dropped) {
            console.warn(`[Swarm Normalizer] Dropping ungrounded pick ${dropped.reason} row=${dropped.row}: ${JSON.stringify(dropped.pick)}`);
        }
    }
    const managerGameId = (() => {
        const rawBoard = groundingContext?.rawBoard || safeDynamicPrompt;
        const parsed = parseGameHeaders(rawBoard);
        return parsed[0]?.eventId || (Array.isArray(groundingContext?.activeEventIds) ? groundingContext.activeEventIds[0] : undefined);
    })();
    const managerFeedbackBase = {
        cortex: groundingContext?.memoryCortex,
        context,
        appId: groundingContext?.appId,
        workflowId: groundingContext?.workflowId || (context as any)?.id,
        seat: managerSeat,
        role: managerAgent.role,
        gameId: managerGameId,
        domain: groundingContext?.domain
    };
    const recordManagerChange = async (source: string, reason: string, fix: string, before: string, after: string) => {
        await recordSeatFeedbackOnChange({
            ...managerFeedbackBase,
            kind: 'rewrite',
            source,
            reason,
            fix
        }, before, after);
    };
    if ((finalResult as any)?._repaired === true) {
        await recordSeatFeedback({
            ...managerFeedbackBase,
            kind: 'repair',
            source: 'manager_guard',
            reason: 'manager reply had malformed or missing schema fields',
            fix: 'guardManagerResponse repaired the manager response',
            produced: snapshotSeatOutput(parsedManagerOutput)
        });
    }
    const initialPicksSnapshot = Array.isArray(finalResult?.picks) ? [...finalResult.picks] : [];

    if (finalResult && typeof finalResult === 'object') {
        const initialPickCount = Array.isArray(finalResult.picks) ? finalResult.picks.length : 0;
        const slateSourceForGrounding = groundingContext?.rawBoard || safeDynamicPrompt;
        const parsedHeaders = parseGameHeaders(slateSourceForGrounding);
        const toolEvidenceForGrounding = groundingContext?.toolResults !== undefined
            ? groundingContext.toolResults
            : extractToolEvidenceSection(safeDynamicPrompt);
        const beforeManagerInjury = snapshotSeatOutput(finalResult);
        sanitizeMisattributedPicksAndText(finalResult, safeDynamicPrompt, safeDynamicPrompt);
        await recordManagerChange('manager_sanitize_injury_attribution', 'manager attributed an injury to the wrong team or repeated a misattributed claim', 'dropped misattributed picks and clauses from manager report', beforeManagerInjury, snapshotSeatOutput(finalResult));
        const beforeManagerRow = snapshotSeatOutput(finalResult);
        sanitizeRowMismatchedPicks(finalResult, slateSourceForGrounding, parsedHeaders, {
            toolEvidenceText: toolEvidenceForGrounding,
            toolRecords: groundingContext?.marketToolRecords
        });
        await recordManagerChange('manager_sanitize_row_mismatch', 'manager pick row id, side, or spread sign did not match the slate row binding', 'dropped or rebound the mismatched manager pick and prose', beforeManagerRow, snapshotSeatOutput(finalResult));
        const criticVetoes = groundingContext?.criticVetoes || [];
        const vetoedLegs = mergeVetoedLegTargets(groundingContext?.vetoedLegs);
        if (Array.isArray(finalResult.picks) && finalResult.picks.length > 0 && ((Array.isArray(groundingContext?.specialistPicks) && groundingContext.specialistPicks.length > 0) || Boolean(groundingContext?.compiledReportsText))) {
            const rowLockAudit = auditProposerRowLock(finalResult, {
                specialistPicks: groundingContext?.specialistPicks,
                analystReports: groundingContext?.compiledReportsText,
                vetoedLegs,
                headers: parsedHeaders,
                boardSource: slateSourceForGrounding
            });
            if (!rowLockAudit.pass) {
                const beforeRowLock = snapshotSeatOutput(finalResult);
                const allowedSet = new Set(rowLockAudit.unvetoedRows);
                finalResult.picks = finalResult.picks.filter((pk: any) => {
                    const r = typeof pk === 'string'
                        ? (pk.match(/\b(R\d+)\b/i)?.[1]?.toUpperCase() || '')
                        : String(pk?.row || pk?.rowId || pk?.id || '').trim().toUpperCase();
                    return Boolean(r && allowedSet.has(r));
                });
                await recordManagerChange('manager_row_lock_filter', 'manager kept a pick outside the allowed proposer rows or on a vetoed leg', 'filtered manager picks to unvetoed allowed rows', beforeRowLock, snapshotSeatOutput(finalResult));
            }
        }
        const vetoedClaims = mergeVetoedClaims(groundingContext?.vetoedClaims);
        if (
            parsedHeaders.length > 0 ||
            Boolean(toolEvidenceForGrounding) ||
            criticVetoes.length > 0 ||
            vetoedLegs.length > 0 ||
            vetoedClaims.length > 0
        ) {
            const beforeManagerGrounding = snapshotSeatOutput(finalResult);
            sanitizeUngroundedClaims(finalResult, toolEvidenceForGrounding, slateSourceForGrounding, {
                headers: parsedHeaders,
                vetoTexts: criticVetoes,
                vetoedLegs,
                vetoedClaims,
                stripVetoedLegRecommendations: true
            });
            await recordManagerChange('manager_sanitize_ungrounded_claims', 'manager made an ungrounded claim or kept a vetoed-leg recommendation', 'stripped the ungrounded claim or vetoed-leg recommendation from manager output', beforeManagerGrounding, snapshotSeatOutput(finalResult));
        }
        if (
            parsedHeaders.length > 0 ||
            Boolean(toolEvidenceForGrounding) ||
            Boolean(groundingContext?.toolCallTrace?.length)
        ) {
            const beforeManagerPull = snapshotSeatOutput(finalResult);
            sanitizePullBeforePassClaims(finalResult, toolEvidenceForGrounding, slateSourceForGrounding, {
                headers: parsedHeaders,
                toolCallTrace: groundingContext?.toolCallTrace,
                ...(groundingContext?.availableTools && groundingContext.availableTools.length > 0
                    ? { availableTools: groundingContext.availableTools }
                    : {}),
                marketToolRecords: groundingContext?.marketToolRecords,
                ...(Array.isArray(groundingContext?.activeEventIds)
                    ? { activeEventIds: groundingContext.activeEventIds }
                    : {})
            });
            await recordManagerChange('manager_sanitize_pull_before_pass', 'manager claimed missing data or uncalled tools without pulling them', 'stripped the false missing-data claim from manager output', beforeManagerPull, snapshotSeatOutput(finalResult));
        }
        const parsedPromptHeaders = parseGameHeaders(groundingContext?.rawBoard || safeDynamicPrompt);
        const isBettingSynthesis = Boolean(
            isMorningJudge ||
            parsedPromptHeaders.length > 0 ||
            (Array.isArray(groundingContext?.specialistPicks) && groundingContext.specialistPicks.length > 0) ||
            (Array.isArray(groundingContext?.criticVetoes) && groundingContext.criticVetoes.length > 0) ||
            (Array.isArray(groundingContext?.vetoedLegs) && groundingContext.vetoedLegs.length > 0) ||
            (Array.isArray(groundingContext?.vetoedClaims) && groundingContext.vetoedClaims.length > 0) ||
            groundingContext?.hadProposedPicks === true ||
            typeof groundingContext?.criticVerdictApproved === 'boolean' ||
            (finalResult && typeof finalResult === 'object' && (
                'picks' in finalResult ||
                'wageringPass' in finalResult ||
                'criticApproved' in finalResult ||
                'winProbHome' in finalResult ||
                'win_prob_home' in finalResult
            )) ||
            /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(safeDynamicPrompt)
        );
        if (isBettingSynthesis && !isMorningJudge) {
            const beforeManagerVetoNormalize = snapshotSeatOutput(finalResult);
            const hadVetoes = criticVetoes.length > 0 || vetoedLegs.length > 0 || vetoedClaims.length > 0;
            normalizePassIfAllLegsVetoed(finalResult, initialPickCount, hadVetoes, {
                vetoTexts: criticVetoes,
                vetoedLegs,
                seatScorecards: groundingContext?.seatScorecards,
                ...(hadVetoes && Array.isArray(finalResult.picks) && finalResult.picks.length === 0 ? { criticApproved: false } : {})
            });
            enforceCriticAuditOnFinalAnalysis(finalResult, {
                criticAuditFailed: groundingContext?.criticAuditFailed === true,
                unauditedLegs: groundingContext?.unauditedLegs,
                hadProposedPicks: Boolean(groundingContext?.hadProposedPicks || initialPickCount > 0),
                auditNote: groundingContext?.auditNote
            });
            const hadFullVeto = initialPickCount > 0 && hadVetoes && Array.isArray(finalResult.picks) && finalResult.picks.length === 0;
            finalResult.criticApproved = resolveFinalCriticApproved(finalResult, {
                criticAuditFailed: groundingContext?.criticAuditFailed === true,
                criticUnavailable: groundingContext?.criticAuditFailed === true,
                criticBlanketVeto: groundingContext?.criticBlanketVeto === true,
                criticVerdictApproved: groundingContext?.criticVerdictApproved,
                hadFullVeto,
                hadDeterministicVetoes: hadVetoes
            });
            await recordManagerChange('manager_veto_audit_enforcement', 'manager pass or critic approval state did not match vetoes or failed critic audit', 'normalized pass state and enforced critic audit on manager picks', beforeManagerVetoNormalize, snapshotSeatOutput(finalResult));
        }
        const isDivergentRun = groundingContext?.agreementLevel === 'divergent'
            || /\bagreement=divergent\b/i.test(safeDynamicPrompt)
            || /\bLevel:\s*divergent\b/i.test(safeDynamicPrompt);
        if (isDivergentRun) {
            const beforeDiv = JSON.stringify(finalResult);
            sanitizeDivergentSeatAgreement(finalResult);
            const afterDiv = JSON.stringify(finalResult);
            if (afterDiv !== beforeDiv) {
                recordRunDebugEdit((context as any)?.id, 'manager', {
                    check: 'sanitizeDivergentSeatAgreement',
                    before: beforeDiv,
                    after: afterDiv,
                    reason: 'Stripped N/N seats agree claim on divergent run'
                });
                await recordManagerChange('manager_divergent_agreement', 'manager claimed N/N seats agree on a divergent run', 'stripped the false agreement claim from manager output', beforeDiv, afterDiv);
            }
        }
    }

    if (coveredEventIds && coveredEventIds.length > 0 && Array.isArray(finalResult?.picks)) {
        const headers = parseGameHeaders(safeDynamicPrompt);
        const originalCount = finalResult.picks.length;
        finalResult.picks = filterPicksByCoverage(finalResult.picks, coveredEventIds, headers);
        if (finalResult.picks.length === 0 && originalCount > 0) {
            finalResult.ui_title = 'Insufficient data';
            finalResult.reason = 'no picks with specialist coverage';
            finalResult.criticApproved = false;
            finalResult.wageringPass = true;
        }
    }

    const parsedPromptHeadersAfter = parseGameHeaders(groundingContext?.rawBoard || safeDynamicPrompt);
    const isBettingSynthesis = Boolean(
        isMorningJudge ||
        parsedPromptHeadersAfter.length > 0 ||
        (Array.isArray(groundingContext?.specialistPicks) && groundingContext.specialistPicks.length > 0) ||
        (Array.isArray(groundingContext?.criticVetoes) && groundingContext.criticVetoes.length > 0) ||
        (Array.isArray(groundingContext?.vetoedLegs) && groundingContext.vetoedLegs.length > 0) ||
        (Array.isArray(groundingContext?.vetoedClaims) && groundingContext.vetoedClaims.length > 0) ||
        groundingContext?.hadProposedPicks === true ||
        typeof groundingContext?.criticVerdictApproved === 'boolean' ||
        (finalResult && typeof finalResult === 'object' && (
            'picks' in finalResult ||
            'wageringPass' in finalResult ||
            'criticApproved' in finalResult ||
            'winProbHome' in finalResult ||
            'win_prob_home' in finalResult
        )) ||
        /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(safeDynamicPrompt)
    );

    if (
        isBettingSynthesis &&
        finalResult &&
        typeof finalResult === 'object' &&
        !isMorningJudge &&
        !('winProbHome' in finalResult || 'win_prob_home' in finalResult)
    ) {
        const missingPicksBeforeHydrate = !Array.isArray(finalResult.picks) || finalResult.picks.length === 0;
        if (
            missingPicksBeforeHydrate &&
            groundingContext?.criticVerdictApproved !== false &&
            groundingContext?.criticAuditFailed !== true &&
            groundingContext?.criticBlanketVeto !== true
        ) {
            const hydrateBoard = groundingContext?.rawBoard || safeDynamicPrompt;
            const hydrateHeaders = parseGameHeaders(hydrateBoard);
            hydrateMissingPicksFromSpecialists(finalResult, {
                specialistPicks: groundingContext?.specialistPicks,
                compiledReportsText: groundingContext?.compiledReportsText || safeDynamicPrompt,
                headers: hydrateHeaders,
                slateText: hydrateBoard,
                vetoedLegs: mergeVetoedLegTargets(groundingContext?.vetoedLegs),
                coveredEventIds,
                criticVerdictApproved: groundingContext?.criticVerdictApproved,
                approvedRowIds
            });
        }
        if (!Array.isArray(finalResult.picks)) {
            finalResult.picks = [];
        }
    }

    if (isBettingSynthesis && finalResult && typeof finalResult === 'object' && Array.isArray(finalResult.picks)) {
        const syncBoardSource = groundingContext?.rawBoard || safeDynamicPrompt;
        const syncVetoedLegs = mergeVetoedLegTargets(groundingContext?.vetoedLegs);
        const syncDetVetoes = [
            ...(groundingContext?.criticVetoes || []),
            ...syncVetoedLegs,
            ...mergeVetoedClaims(groundingContext?.vetoedClaims)
        ];
        const hadCoverageZero = initialPicksSnapshot.length > 0 && finalResult.picks.length === 0;
        const beforeManagerReconcile = snapshotSeatOutput(finalResult);
        const sideSignalBoard = groundingContext?.rawBoard || safeDynamicPrompt;
        const sideSignalAudit = auditReportSideSignalContradictions(
            finalResult,
            [groundingContext?.toolResults, sideSignalBoard].filter(Boolean).join('\n'),
            sideSignalBoard,
            { headers: parseGameHeaders(sideSignalBoard) }
        );
        if (!sideSignalAudit.pass) {
            const sideVetoed = mergeVetoedLegTargets(sideSignalAudit.vetoedLegs);
            const sideHeaders = parseGameHeaders(sideSignalBoard);
            const sideRowMap = extractRowOptions([sideSignalBoard], sideHeaders);
            const beforeSide = snapshotSeatOutput(finalResult);
            finalResult.picks = (Array.isArray(finalResult.picks) ? finalResult.picks : []).filter(
                (pk: any) => !sideVetoed.some(target => pickMatchesVetoedTarget(pk, target, sideRowMap))
            );
            for (const leg of sideVetoed) syncDetVetoes.push(leg);
            for (const msg of sideSignalAudit.violations) syncDetVetoes.push(msg);
            if (finalResult.picks.length === 0) {
                finalResult.criticApproved = false;
                normalizePassIfAllLegsVetoed(finalResult, initialPicksSnapshot.length, true, {
                    vetoTexts: sideSignalAudit.violations,
                    vetoedLegs: sideVetoed,
                    seatScorecards: groundingContext?.seatScorecards,
                    criticApproved: false
                });
            }
            syncCompilerProseWithFinalPicks(finalResult, {
                initialPicks: initialPicksSnapshot,
                headers: sideHeaders,
                slateText: sideSignalBoard,
                vetoedLegs: sideVetoed,
                vetoTexts: sideSignalAudit.violations,
                ...(groundingContext?.seatScorecards && groundingContext.seatScorecards.length > 0
                    ? { seatScorecards: groundingContext.seatScorecards }
                    : {}),
                ...(finalResult.picks.length === 0 ? { criticApproved: false } : {})
            });
            await recordManagerChange(
                'manager_side_signal_guard',
                'manager kept a pick against the same-game market or injury signal without a concrete counter-reason',
                'dropped conflicting pick(s) and recorded signal vetoes',
                beforeSide,
                snapshotSeatOutput(finalResult)
            );
        }
        reconcileFinalVerdictAndPicks(finalResult, {
            criticPass1Approved: groundingContext?.criticVerdictApproved,
            criticVerdictApproved: groundingContext?.criticVerdictApproved,
            deterministicVetoes: syncDetVetoes,
            hadDeterministicVetoes: groundingContext?.criticAuditFailed === true || groundingContext?.criticBlanketVeto === true || syncDetVetoes.length > 0 || hadCoverageZero,
            hadFullVeto: (hadCoverageZero && syncDetVetoes.length > 0) || groundingContext?.criticBlanketVeto === true,
            criticAuditFailed: groundingContext?.criticAuditFailed === true,
            criticBlanketVeto: groundingContext?.criticBlanketVeto === true,
            approvedRowIds: approvedRowIds.length > 0 ? approvedRowIds : groundingContext?.approvedRowIds,
            criticScorecard: groundingContext?.criticScorecard,
            vetoTexts: groundingContext?.criticVetoes,
            vetoedLegs: syncVetoedLegs,
            seatScorecards: groundingContext?.seatScorecards,
            initialPicks: initialPicksSnapshot,
            proposedPicks: Array.isArray(groundingContext?.specialistPicks) && groundingContext.specialistPicks.length > 0 ? groundingContext.specialistPicks : undefined,
            headers: parseGameHeaders(syncBoardSource),
            slateText: syncBoardSource,
            ...(typeof groundingContext?.lossTwins === 'number' ? { lossTwins: groundingContext.lossTwins } : {}),
            ...(typeof groundingContext?.winTwins === 'number' ? { winTwins: groundingContext.winTwins } : {})
        });
        syncCompilerProseWithFinalPicks(finalResult, {
            initialPicks: initialPicksSnapshot,
            headers: parseGameHeaders(syncBoardSource),
            slateText: syncBoardSource,
            ...(syncVetoedLegs.length > 0 ? { vetoedLegs: syncVetoedLegs } : {}),
            ...(groundingContext?.criticVetoes && groundingContext.criticVetoes.length > 0 ? { vetoTexts: groundingContext.criticVetoes } : {}),
            ...(groundingContext?.seatScorecards && groundingContext.seatScorecards.length > 0 ? { seatScorecards: groundingContext.seatScorecards } : {}),
            ...(finalResult.criticApproved === false ? { criticApproved: false } : {})
        });
        sanitizeCompilerProposalOddsAndSummary(finalResult);
        reconcileFinalVerdictAndPicks(finalResult, {
            criticPass1Approved: groundingContext?.criticVerdictApproved,
            criticVerdictApproved: groundingContext?.criticVerdictApproved,
            deterministicVetoes: syncDetVetoes,
            hadDeterministicVetoes: groundingContext?.criticAuditFailed === true || groundingContext?.criticBlanketVeto === true || syncDetVetoes.length > 0 || (initialPicksSnapshot.length > 0 && finalResult.picks.length === 0),
            hadFullVeto: (initialPicksSnapshot.length > 0 && finalResult.picks.length === 0 && syncDetVetoes.length > 0) || groundingContext?.criticBlanketVeto === true,
            criticAuditFailed: groundingContext?.criticAuditFailed === true,
            criticBlanketVeto: groundingContext?.criticBlanketVeto === true,
            approvedRowIds: approvedRowIds.length > 0 ? approvedRowIds : groundingContext?.approvedRowIds,
            criticScorecard: groundingContext?.criticScorecard,
            vetoTexts: groundingContext?.criticVetoes,
            vetoedLegs: syncVetoedLegs,
            seatScorecards: groundingContext?.seatScorecards,
            initialPicks: initialPicksSnapshot,
            proposedPicks: Array.isArray(groundingContext?.specialistPicks) && groundingContext.specialistPicks.length > 0 ? groundingContext.specialistPicks : undefined,
            headers: parseGameHeaders(syncBoardSource),
            slateText: syncBoardSource,
            ...(typeof groundingContext?.lossTwins === 'number' ? { lossTwins: groundingContext.lossTwins } : {}),
            ...(typeof groundingContext?.winTwins === 'number' ? { winTwins: groundingContext.winTwins } : {})
        });
        if (finalResult.picks.length === 0 && finalResult.wageringPass === true) {
            stripContradictoryWagerProseOnPass(finalResult);
        }
        await recordManagerChange('manager_reconcile_and_odds_cleanup', 'manager verdict, picks, odds, or summary did not match final veto and critic state', 'reconciled manager verdict and picks and cleaned unsupported proposal odds', beforeManagerReconcile, snapshotSeatOutput(finalResult));
    }

    if (groundingContext?.agreementLevel) {
        recordRunDebugAgreement((context as any)?.id, groundingContext.agreementLevel);
    }
    normalizeFinalPickStakes(finalResult);
    recordRunDebugSeat((context as any)?.id, 'manager', {
        outputDigest: formatRunDebugOutputDigest(finalResult)
    });

    return finalResult;
}
