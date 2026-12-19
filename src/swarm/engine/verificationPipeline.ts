import { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { guardManagerResponse, sanitizeCompilerProposalOddsAndSummary, splitSentencesSafe, isMalformedManagerSynthesisOutput } from '../parser.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { globalTokenBudgetManager } from '../loadBalancer/tokenBudgetManager.ts';
import { globalProviderLimiter, FAILOVER_MAX_TPM_WAIT_MS } from '../providers/limiter.ts';
import { isModelDead } from '../server/modelsProvider.ts';
import { resolveProvider } from './utils.ts';
import { buildManagerRecoveryFromSpecialists, getManagerContextTokenCeiling } from './synthesisPipeline.ts';
import { formatFullBoardCompactText } from './fullBoardContext.ts';
import { formatRunDebugOutputDigest, recordRunDebugSeat } from './runDebugRecord.ts';
import { parseGameHeaders, renderHeaders, filterPicksByCoverage, type GameHeader } from '../context/gameHeaders.ts';
import { INJURY_ATTRIBUTION_RULE, auditInjuryAttribution, matchTeamByLabel, sanitizeMisattributedPicksAndText } from '../tools/injuryAttribution.ts';
import { MARKET_AND_ROW_RULES, SPREAD_SIDE_RULE, auditMarketCoverageAndRowBinding, auditProposerRowLock, extractUnvetoedProposerRowSet, hydratePicksFromBoundRows, isProposerRowLockFeedback, stripAllowedProposerRowsDirective, validatePickReasonSource, extractRowOptions, sanitizeRowMismatchedPicks, type MarketToolRecord } from '../tools/marketRowBinding.ts';
import {
    GROUNDING_RULE,
    FORM_GROUNDING_BULLETS,
    VETO_STICKS_RULE,
    auditClaimGrounding,
    auditCriticPremiseContradictions,
    collectStaleMarketEventIds,
    dedupePicksByDistinctEventId,
    dedupeVetoMessages,
    enforceSteamAndPriceGuards,
    ensureRiskCriticVetoScorecard,
    extractVetoedLegTargets,
    mergeVetoedClaims,
    mergeVetoedLegTargets,
    normalizePassIfAllLegsVetoed,
    sanitizeUngroundedClaims,
    type VetoedLegTarget
} from '../tools/claimGrounding.ts';
import {
    PULL_BEFORE_PASS_RULE,
    mergeToolCallTraceEntries,
    sanitizePullBeforePassClaims,
    type ToolCallTraceEntry
} from '../tools/pullBeforePass.ts';
import { CRITIC_EVIDENCE_RULE } from '../tools/criticEvidence.ts';
import { getCriticEmptyHealthRule, MORNING_VERIFICATION_CRITIC_SYSTEM_INSTRUCTION } from './constants.ts';
import {
    CRITIC_AUDIT_RULE,
    enforceCriticAuditOnFinalAnalysis,
    extractCriticScorecardApprovedRowIds,
    extractSpecialistPicksFromSources,
    hydrateMissingPicksFromSpecialists,
    isMissingPicksSchemaViolationFeedback,
    reconcileFinalVerdictAndPicks,
    resolveFinalCriticApproved,
    stripContradictoryWagerProseOnPass
} from '../tools/criticAudit.ts';
import { syncCompilerProseWithFinalPicks } from '../tools/compilerProseSync.ts';
import type { ToolEvidenceItem } from './seatToolLoop.ts';
import type { ToolRegistry } from '../tools/registry.ts';
import type { GameQueryCache } from '../cache/gameQueryCache.ts';
import {
    parseCallerScorecardRuleset,
    enforceCallerScorecardGuardrails,
    type CallerScorecardPayload
} from './callerScorecards.ts';

import type { Provider, ProviderCredential, SwarmEngineSettings } from '../types.ts';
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

function parseProviderModelPair(modelName?: string): { provider: string; model: string } | null {
    const raw = String(modelName || '').trim();
    if (!raw) return null;
    const arrowIdx = raw.lastIndexOf('->');
    const segment = arrowIdx >= 0 ? raw.slice(arrowIdx + 2).trim() : raw;
    const slashSpaced = segment.match(/^([a-z0-9_-]+)\s*\/\s*(.+)$/i);
    const slashProvider = slashSpaced?.[1];
    const slashModel = slashSpaced?.[2];
    if (slashProvider !== undefined && slashModel !== undefined) {
        return {
            provider: slashProvider.trim().toLowerCase(),
            model: slashModel.trim()
        };
    }
    return null;
}

function detectPass1CriticTarget(
    context: SwarmContext,
    analysts: Agent[]
): { provider: string; model: string } | null {
    const events = Array.isArray(context?.events) ? context.events : [];
    for (let i = events.length - 1; i >= 0; i--) {
        const ev = events[i];
        const role = String(ev?.agentRole || '');
        if (!/(?:critic|risk)/i.test(role)) continue;
        const action = String(ev?.action || '');
        if (
            action.startsWith('Completed execution') ||
            action === 'Started execution'
        ) {
            const parsed = parseProviderModelPair(ev?.modelName);
            if (parsed) return parsed;
        }
    }
    const criticAnalyst = analysts.find(a => /(?:critic|risk)/i.test(String(a?.role || '')));
    if (criticAnalyst) {
        return {
            provider: String(criticAnalyst.provider).toLowerCase(),
            model: String(criticAnalyst.modelName || '')
        };
    }
    return null;
}

/**
 * Decouples Critic Verification from Risk Critic Pass 1's Groq TPM bucket.
 * When the base critic would collide with Pass 1's Groq model bucket or face a >5s TPM wait,
 * routes Verification to a fast 0ms-wait provider/model that did NOT just run Pass 1:
 * Gemini (`gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`), Cloudflare (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`),
 * or a separate Groq model (`openai/gpt-oss-20b` / `llama-3.3-70b-versatile`).
 */
export function selectDecoupledVerifierAgent(params: {
    baseCriticAgent: Agent;
    managerAgent: Agent;
    analysts: Agent[];
    context: SwarmContext;
    settings?: SwarmEngineSettings;
    estimatedTokens?: number;
}): Agent {
    const { baseCriticAgent, managerAgent, analysts, context, settings } = params;
    const estTokens = Math.max(500, params.estimatedTokens ?? 1_500);
    const baseProvider = String(baseCriticAgent.provider || '').toLowerCase();
    const baseModel = String(baseCriticAgent.modelName || '').trim();
    const baseModelLower = baseModel.toLowerCase();

    const pass1Target = detectPass1CriticTarget(context, analysts);
    const pass1Provider = pass1Target?.provider?.toLowerCase() || '';
    const pass1ModelLower = pass1Target?.model?.toLowerCase() || '';

    const limiterWait = globalProviderLimiter.budgetWaitMs(baseProvider, estTokens, baseModel);
    const managerUsed = globalTokenBudgetManager.getTokensUsedInWindow(baseProvider as Provider, baseModel);
    const managerWait = globalTokenBudgetManager.canAllocate(baseProvider as Provider, estTokens, baseModel)
        ? 0
        : globalTokenBudgetManager.estimateWaitMs(baseProvider as Provider, estTokens, baseModel);
    const baseWaitMs = Math.max(limiterWait, managerWait);

    const managerSawGemini503 = (Array.isArray(context?.events) ? context.events : []).some((ev) => {
        const role = String(ev?.agentRole || '');
        const model = String(ev?.modelName || '');
        const err = String(ev?.error || ev?.failover?.errorSnippet || '');
        const fromProv = String(ev?.failover?.fromProvider || '').toLowerCase();
        const status = ev?.failover?.status;
        const isGeminiEv = fromProv === 'gemini' || /\bgemini\b/i.test(model);
        const is503Err = status === 503 || /\b503\b|SERVER_ERROR_503|overloaded|high demand/i.test(err);
        return isGeminiEv && is503Err && /manager|compiler|synthesis/i.test(role);
    });

    const baseIs31FlashLite = baseProvider === 'gemini' && baseModelLower === 'gemini-3.1-flash-lite';
    const baseGeminiBlockedByManager503 = baseProvider === 'gemini' && managerSawGemini503;
    const baseFallbacksHave31BeforeCf = (() => {
        const fbs = typeof baseCriticAgent.getFallbacks === 'function' ? baseCriticAgent.getFallbacks() : [];
        const idx31 = fbs.findIndex(
            (fb) => String(fb.provider).toLowerCase() === 'gemini' && String(fb.modelName || '').toLowerCase() === 'gemini-3.1-flash-lite'
        );
        const idxCf = fbs.findIndex((fb) => String(fb.provider).toLowerCase() === 'cloudflare');
        return idx31 !== -1 && (idxCf === -1 || idx31 < idxCf);
    })();

    const collidesWithPass1Groq =
        baseProvider === 'groq' &&
        (
            (pass1Provider === 'groq' && (!pass1ModelLower || pass1ModelLower === baseModelLower)) ||
            baseWaitMs > 0 ||
            managerUsed > 0
        );
    const isThrottled = baseWaitMs > FAILOVER_MAX_TPM_WAIT_MS;

    if (
        !collidesWithPass1Groq &&
        !isThrottled &&
        !baseIs31FlashLite &&
        !baseGeminiBlockedByManager503 &&
        !baseFallbacksHave31BeforeCf
    ) {
        return baseCriticAgent;
    }

    // S2.2 (wf-1795638625511): Route Verifier directly to gemini-3.5-flash-lite -> cloudflare -> groq/openai/gpt-oss-20b.
    // Never try gemini-3.1-flash-lite ahead of gemini-3.5-flash-lite or cloudflare (and skip Gemini first-try when
    // Manager already saw a 503 on Gemini so Verification goes straight to Cloudflare).
    const orderedCandidates: Array<{ provider: Provider; model: string }> = [
        ...(!managerSawGemini503
            ? [{ provider: 'gemini' as Provider, model: 'gemini-3.5-flash-lite' }]
            : []),
        { provider: 'cloudflare' as Provider, model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' },
        { provider: 'groq' as Provider, model: 'openai/gpt-oss-20b' },
        { provider: 'groq' as Provider, model: 'llama-3.3-70b-versatile' }
    ];

    const readyZeroWait: Array<{ cred: ProviderCredential; waitMs: number }> = [];
    const readyFastWait: Array<{ cred: ProviderCredential; waitMs: number }> = [];
    const baseApiKey = String((baseCriticAgent as any).apiKey || '').trim();

    for (const cand of orderedCandidates) {
        const candProv = String(cand.provider).toLowerCase();
        const candModelLower = cand.model.toLowerCase();
        if (candProv === pass1Provider && candModelLower === pass1ModelLower) continue;
        if (baseProvider === 'groq' && candProv === 'groq' && candModelLower === baseModelLower) continue;
        if (isModelDead(candProv, cand.model)) continue;
        if (!globalProviderLimiter.isAvailable(candProv, cand.model)) continue;

        const resolved = resolveProvider(cand.provider, (settings || {}) as SwarmEngineSettings);
        const key = resolved.key || (candProv === baseProvider ? baseApiKey : '');
        if (!key) continue;

        const cLimiterWait = globalProviderLimiter.budgetWaitMs(candProv, estTokens, cand.model);
        const cManagerWait = globalTokenBudgetManager.canAllocate(cand.provider, estTokens, cand.model)
            ? 0
            : globalTokenBudgetManager.estimateWaitMs(cand.provider, estTokens, cand.model);
        const cWait = Math.max(cLimiterWait, cManagerWait);
        if (!Number.isFinite(cWait) || cWait > FAILOVER_MAX_TPM_WAIT_MS) continue;

        const cred: ProviderCredential = {
            provider: cand.provider,
            modelName: cand.model,
            apiKey: key,
            ...(resolved.client ? { aiClient: resolved.client } : {})
        };
        if (cWait === 0) {
            readyZeroWait.push({ cred, waitMs: cWait });
        } else {
            readyFastWait.push({ cred, waitMs: cWait });
        }
    }

    const readyPool = [...readyZeroWait, ...readyFastWait].map(r => r.cred);
    const [primary, ...rest] = readyPool;
    if (primary === undefined) {
        return baseCriticAgent;
    }

    const seen = new Set<string>([`${primary.provider}::${primary.modelName}`]);
    const fallbacks: ProviderCredential[] = [];
    const deferred31Fallbacks: ProviderCredential[] = [];
    const baseFallbacks = typeof baseCriticAgent.getFallbacks === 'function' ? baseCriticAgent.getFallbacks() : [];
    for (const fb of [...rest, ...baseFallbacks]) {
        const fbProv = String(fb.provider).toLowerCase();
        const fbModelLower = String(fb.modelName || '').toLowerCase();
        const k = `${fb.provider}::${fb.modelName || ''}`;
        if (seen.has(k)) continue;
        seen.add(k);
        if (fbProv === 'gemini' && fbModelLower === 'gemini-3.1-flash-lite') {
            if (!managerSawGemini503) deferred31Fallbacks.push(fb);
            continue;
        }
        fallbacks.push(fb);
    }
    fallbacks.push(...deferred31Fallbacks);

    const decoupled = new Agent(
        baseCriticAgent.role,
        primary.modelName || baseModel,
        primary.provider,
        primary.apiKey,
        primary.aiClient,
        fallbacks,
        undefined,
        baseCriticAgent.id,
        baseCriticAgent.maxTokens
    );
    decoupled.preserveFallbackOrder = true;
    const existingSys = typeof baseCriticAgent.getSystemInstruction === 'function'
        ? baseCriticAgent.getSystemInstruction()
        : undefined;
    if (existingSys) decoupled.setSystemInstruction(existingSys);

    context.addEvent({
        agentRole: 'Analysis Lifecycle',
        action: 'Verifier Bucket Decoupled',
        modelName: `${primary.provider} / ${primary.modelName}`,
        prompt: `Decoupled Critic Verification from ${baseProvider}/${baseModel} (wait=${Math.ceil(baseWaitMs)}ms) to ${primary.provider}/${primary.modelName}`
    });

    return decoupled;
}

export interface VerificationPipelineParams {
    task: string;
    rawInput: string;
    effectiveDynamicPrompt: string;
    /** Full-board manager page prompts; all pages are sent on every proposal attempt. */
    fullBoardPromptPages?: string[];
    unifiedDossier?: import('./unifiedDossier.ts').UnifiedSlateDossier;
    effectiveCompiledReports: string;
    effectiveHistoricalContext: string;
    /** L94: live control-plane guardrails and skill packs (read-only). */
    controlPlanePromptBlock?: string;
    managerAgent: Agent;
    analysts: Agent[];
    dedicatedCriticAgent: Agent | null;
    context: SwarmContext;
    settings?: SwarmEngineSettings;
    coveredEventIds?: string[];
    toolResults?: string;
    toolEvidenceItems?: ToolEvidenceItem[];
    marketToolRecords?: MarketToolRecord[];
    toolCallTrace?: ToolCallTraceEntry[];
    criticVetoes?: string[];
    vetoedLegs?: VetoedLegTarget[];
    vetoedClaims?: string[];
    hadProposedPicks?: boolean;
    criticVerdictApproved?: boolean;
    criticAuditFailed?: boolean;
    criticBlanketVeto?: boolean;
    approvedRowIds?: string[];
    approvedRows?: string[];
    criticScorecard?: any;
    appComputedCounts?: string;
    toolRegistry?: ToolRegistry;
    queryCache?: GameQueryCache;
    toolOptions?: { env?: Record<string, string | undefined>; fetchFn?: typeof fetch; qdrantClient?: any };
    activeEventIds?: string[];
    seatScorecards?: any[];
    specialistPicks?: any[];
    allowSameGame?: boolean;
    sgpEventIds?: string[];
    callerScorecards?: CallerScorecardPayload;
    /** P9b: graded loss twins from the cortex; more losses than wins gates a thin spot. */
    lossTwins?: number;
    /** P9b: graded win twins from the cortex. */
    winTwins?: number;
    /** S3d: shared run budget for memory lessons; spent budget returns no-lessons shape. */
    memoryBudget?: SeatMemoryBudget | RunMemoryBudget;
    runBudget?: RunMemoryBudget;
    memoryCaller?: string;
    /** AG6: seat feedback lessons and manager note injection. */
    memoryCortex?: MemoryCortex;
    targetAppId?: string;
    disableMemoryRetrieval?: boolean;
    domain?: string;
    workflowId?: string;
}

export interface VerificationPipelineResult {
    finalAnalysis: any;
    lifecycleResult: any;
    /** S3d: set only when the shared memory budget is spent. */
    reason?: string;
    memoryBudget?: SeatMemoryBudget;
}

const CONTRADICTORY_RECOMMENDATION_PROSE_REGEX =
    /\b(?:construct\s+(?:a\s+)?(?:(?:\d+|two|three|four|five)-?leg\s+)?parlay|build\s+(?:a\s+)?(?:(?:\d+|two|three|four|five)-?leg\s+)?parlay|place\s+(?:a|the)\s+(?:(?:\d+|two|three|four|five)-?leg\s+)?(?:parlay|bet|wager)|proceed\s+with\s+(?:a\s+)?(?:\d+|two|three|four|five)\s*-?\s*leg|recommend(?:ed|ing|s)?\s+(?:a\s+)?(?:\d+|two|three|four|five)\s*-?\s*leg|risk\s+critic\s+approved\s+(?:all|every|both|the))\b/i;

const FEEDBACK_REJECTION_CUE_REGEX =
    /\b(?:reject(?:ed|s|ing)?|veto(?:ed|s|ing)?|fail(?:ed|s|ing)?|invalid|disqualif(?:y|ied|ies)|contradict(?:s|ed|ing)?|ungrounded|misread|disadvantaged|away_advantage|home_advantage|symmetric|uncertain_questionable|not\s+in\s+ALLOWED_PROPOSER_ROWS|remove|drop|strip|exclude|cannot\s+recommend|do\s+not\s+recommend|out\b)\b/i;

const FEEDBACK_APPROVAL_ONLY_CUE_REGEX =
    /\b(?:approved?|valid|clean|pass(?:ed|es)?|keep|sound|grounded|fine|solid|good)\b/i;

function escapeRx(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildPickIdentifierInfo(
    pk: any,
    rowMap: Map<string, { rowId: string; eventId?: string; text: string }>
): { rowId?: string; label: string; aliases: string[]; eventId?: string } {
    const rawSide = typeof pk === 'string'
        ? pk.trim()
        : String(pk?.side || pk?.pick || pk?.selection || pk?.team || '').trim();
    const rowField = typeof pk === 'object' && pk
        ? String(pk.row || pk.id || '').trim()
        : '';
    const rowMatch = rowField.match(/\b(R\d+)\b/i) || rawSide.match(/\b(R\d+)\b/i);
    const rowCapture = rowMatch?.[1];
    const rowId = rowCapture ? rowCapture.toUpperCase() : undefined;
    const rowEntry = rowId ? rowMap.get(rowId) : undefined;
    const label = rawSide || rowEntry?.text || rowId || '';
    const aliases = new Set<string>();
    for (const src of [rawSide, rowEntry?.text].filter((x): x is string => Boolean(x))) {
        const entry = matchTeamByLabel(src);
        if (entry) {
            aliases.add(entry.name.toLowerCase());
            if (entry.abbr && entry.abbr.length >= 2) aliases.add(entry.abbr.toLowerCase());
            if (entry.city && entry.city.length >= 3) aliases.add(entry.city.toLowerCase());
            const words = entry.name.toLowerCase().split(/\s+/).filter(w => w.length >= 4);
            const lastWord = words[words.length - 1];
            if (lastWord !== undefined) aliases.add(lastWord);
        }
        const stripped = src
            .replace(/\b(?:R\d+|SPR|ML|TOT|moneyline|spread|over|under|home|away)\b/gi, ' ')
            .replace(/[+-]\d+(?:\.\d+)?/g, ' ')
            .replace(/[()[\]:|]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        if (stripped.length >= 4) {
            aliases.add(stripped.toLowerCase());
        }
    }
    return {
        ...(rowId ? { rowId } : {}),
        label,
        aliases: Array.from(aliases),
        ...(typeof pk === 'object' && pk?.event_id ? { eventId: String(pk.event_id) } : (rowEntry?.eventId ? { eventId: rowEntry.eventId } : {}))
    };
}

function spanMatchesPickInfo(
    span: string,
    info: { rowId?: string; aliases: string[] }
): boolean {
    if (!span || !span.trim()) return false;
    if (info.rowId && new RegExp(`\\b${escapeRx(info.rowId)}\\b`, 'i').test(span)) {
        return true;
    }
    const lower = span.toLowerCase();
    for (const alias of info.aliases) {
        if (!alias || alias.length < 2) continue;
        if (alias.length <= 4) {
            if (new RegExp(`\\b${escapeRx(alias.toUpperCase())}\\b`).test(span)) return true;
        } else if (new RegExp(`\\b${escapeRx(alias)}\\b`, 'i').test(lower)) {
            return true;
        }
    }
    return false;
}

export function pickMatchesVetoedTarget(
    pk: any,
    target: VetoedLegTarget,
    rowMap: Map<string, { rowId: string; eventId?: string; text: string }>
): boolean {
    const info = buildPickIdentifierInfo(pk, rowMap);
    if (target.rowId && info.rowId) {
        if (target.rowId.toUpperCase() === info.rowId.toUpperCase()) {
            return true;
        }
        if (!target.teamAliases || target.teamAliases.length === 0) {
            return false;
        }
    }
    if (
        target.eventId &&
        info.eventId &&
        target.eventId === info.eventId &&
        !target.rowId &&
        (!target.teamAliases || target.teamAliases.length === 0)
    ) {
        return true;
    }
    const pickText = [info.rowId, info.label].filter(Boolean).join(' ');
    if (target.rowId && new RegExp(`\\b${escapeRx(target.rowId)}\\b`, 'i').test(pickText)) {
        return true;
    }
    const lowerPick = pickText.toLowerCase();
    for (const alias of target.teamAliases || []) {
        const cleanAlias = String(alias || '').trim().toLowerCase();
        if (!cleanAlias || cleanAlias.length < 2) continue;
        if (info.aliases.includes(cleanAlias)) return true;
        if (cleanAlias.length <= 4) {
            if (new RegExp(`\\b${escapeRx(cleanAlias.toUpperCase())}\\b`).test(pickText)) return true;
        } else if (new RegExp(`\\b${escapeRx(cleanAlias)}\\b`, 'i').test(lowerPick)) {
            return true;
        }
    }
    return false;
}

/**
 * Extracts specific leg(s) named in rejection clauses of Verifier feedback when other
 * proposed legs are NOT rejected in that feedback.
 */
export function extractRejectedLegTargetsFromFeedback(
    feedbackText: string,
    picks: any[],
    headers: GameHeader[],
    slateText: string
): VetoedLegTarget[] {
    if (!feedbackText || !feedbackText.trim() || !Array.isArray(picks) || picks.length === 0) {
        return [];
    }
    const rowMap = extractRowOptions([slateText], headers);
    const pickInfos = picks.map(pk => ({ pk, info: buildPickIdentifierInfo(pk, rowMap) }));

    // Strip ALLOWED_PROPOSER_ROWS lists first so valid unvetoed rows inside Correction feedback are never matched as rejected.
    const sanitizedFeedbackText = stripAllowedProposerRowsDirective(feedbackText);
    if (!sanitizedFeedbackText) {
        return [];
    }

    // Split feedback into clauses (sentence boundaries, semicolons, and contrasting conjunctions)
    const rawClauses = splitSentencesSafe(sanitizedFeedbackText).flatMap(s =>
        s.split(/;\s+|,\s+(?:but|however|while|whereas|except)\s+|\s+\b(?:but|however)\b\s+/i)
    );

    const rejected: VetoedLegTarget[] = [];
    for (const rawClause of rawClauses) {
        const clause = rawClause.trim();
        if (!clause) continue;
        if (!FEEDBACK_REJECTION_CUE_REGEX.test(clause)) continue;
        // Skip pure approval clauses that mention no rejection cue
        const matched = pickInfos.filter(({ info }) => spanMatchesPickInfo(clause, info));
        if (matched.length === 0) continue;
        // If clause approves one leg and rejects another without punctuation split, skip ambiguous all-leg approval clauses
        if (matched.length === pickInfos.length && FEEDBACK_APPROVAL_ONLY_CUE_REGEX.test(clause)) {
            continue;
        }
        for (const { info } of matched) {
            rejected.push({
                ...(info.rowId ? { rowId: info.rowId } : {}),
                ...(info.eventId ? { eventId: info.eventId } : {}),
                ...(info.label ? { teamLabel: info.label } : {}),
                teamAliases: info.aliases,
                reason: clause.slice(0, 180)
            });
        }
    }
    return mergeVetoedLegTargets(rejected);
}

/**
 * Normalizes a zero-pick `_repaired: true` or exhausted-retry verification fallback into
 * an internally consistent pass payload with explicit `criticApproved: false`, `wageringPass: true`,
 * preserved Risk Critic veto scorecards, `verification.reasons`, and clean pass prose.
 */
export function normalizeRepairedFallbackOutput<T extends Record<string, any>>(
    report: T,
    options?: {
        reasons?: string[];
        vetoedLegs?: VetoedLegTarget[];
        seatScorecards?: any[];
        initialPicks?: any[];
        headers?: GameHeader[];
        slateText?: string;
        markUnverified?: boolean;
    }
): T {
    if (!report || typeof report !== 'object') return report;
    const rep = report as Record<string, any>;
    const rowMap = extractRowOptions(
        options?.slateText ? [options.slateText] : [],
        options?.headers || []
    );

    const reasons = dedupeVetoMessages([
        ...(Array.isArray(options?.reasons) ? options.reasons : []),
        ...(Array.isArray(rep.verification?.reasons) ? rep.verification.reasons : [])
    ]);

    let vetoTargets = mergeVetoedLegTargets(options?.vetoedLegs);
    if (vetoTargets.length === 0 && Array.isArray(options?.initialPicks) && options.initialPicks.length > 0) {
        vetoTargets = mergeVetoedLegTargets(
            options.initialPicks.map(pk => {
                const info = buildPickIdentifierInfo(pk, rowMap);
                return {
                    ...(info.rowId ? { rowId: info.rowId } : {}),
                    ...(info.eventId ? { eventId: info.eventId } : {}),
                    ...(info.label ? { teamLabel: info.label } : {}),
                    teamAliases: info.aliases,
                    reason: reasons[0] || 'Failed verification'
                };
            })
        );
    }

    rep.picks = [];
    rep.components = [];
    rep.pass = true;
    rep.status = 'no_play';
    rep.criticApproved = false;
    rep.wageringPass = true;
    if (options?.markUnverified !== false) {
        rep.verified = false;
    }

    if (Array.isArray(rep.scorecards)) {
        rep.scorecards = rep.scorecards.map((sc: any) => {
            if (
                sc &&
                typeof sc === 'object' &&
                /risk\s*critic|^critic$/i.test(String(sc.seat || sc.role || '').trim()) &&
                String(sc.verdict || '').trim().toLowerCase() !== 'veto'
            ) {
                const { notes: _dropNotes, summary: _dropSummary, reason: _dropReason, ...rest } = sc;
                return rest;
            }
            return sc;
        });
    }

    if (rep.verification && typeof rep.verification === 'object') {
        if (reasons.length > 0) {
            rep.verification = {
                ...rep.verification,
                reasons
            };
        }
    } else if (reasons.length > 0) {
        rep.verification = {
            success: false,
            reasons
        };
    }

    normalizePassIfAllLegsVetoed(
        rep,
        Math.max(options?.initialPicks?.length ?? 0, vetoTargets.length, 1),
        true,
        {
            vetoTexts: reasons.length > 0 ? reasons : ['Verification failed after exhausting retries'],
            vetoedLegs: vetoTargets,
            seatScorecards: options?.seatScorecards,
            criticApproved: false
        }
    );

    ensureRiskCriticVetoScorecard(rep, {
        vetoReason: reasons[0] || 'Verification failed after exhausting retries.',
        seatScorecards: options?.seatScorecards
    });

    if (options?.markUnverified && typeof rep.summary === 'string' && rep.summary.trim().length > 0) {
        if (!/^\[unverified\]/i.test(rep.summary.trim())) {
            rep.summary = `[UNVERIFIED] ${rep.summary.trim()}`;
        }
    }

    sanitizeCompilerProposalOddsAndSummary(rep);
    return report;
}

export async function runDeepAnalysisVerification(
    p: VerificationPipelineParams,
    settingsOverride?: SwarmEngineSettings
): Promise<VerificationPipelineResult> {
    const {
        task,
        rawInput,
        effectiveDynamicPrompt,
        effectiveCompiledReports,
        effectiveHistoricalContext,
        managerAgent,
        analysts,
        dedicatedCriticAgent,
        context,
        settings: paramSettings
    } = p;
    const settings = settingsOverride || paramSettings;
    const criticAllowlist = Array.from(new Set(
        [
            ...(Array.isArray(p.approvedRowIds) ? p.approvedRowIds : []),
            ...(Array.isArray(p.approvedRows) ? p.approvedRows : []),
            ...extractCriticScorecardApprovedRowIds(p.criticScorecard)
        ]
            .map((r: any) => String(r || '').trim().toUpperCase())
            .filter((r: string) => /^R\d+$/.test(r))
    ));
    const memoryGuard = guardCallerMemoryBudget({
        memoryBudget: p.memoryBudget,
        runBudget: p.runBudget,
        memoryCaller: p.memoryCaller || 'deep_verification',
        eventCount: Array.isArray(p.activeEventIds) ? p.activeEventIds.length : undefined
    });
    const controlPlaneBlock = String(p.controlPlanePromptBlock || '').trim();
    const historicalBaselinesForVerification = memoryGuard.spentResult
        ? ''
        : [effectiveHistoricalContext, controlPlaneBlock].filter(Boolean).join('\n\n');

    // Select critic: Prefer dedicated critic, then cross-provider analyst (different from manager), then first analyst.
    // Decouple Critic Verification from Risk Critic Pass 1's Groq bucket when Pass 1 ran on the same Groq model or bucket is throttled.
    const crossProviderAnalyst = analysts.find(a => a.provider !== managerAgent.provider);
    const baseCriticAgent = dedicatedCriticAgent || crossProviderAnalyst || analysts[0];
    if (baseCriticAgent === undefined) {
        throw new Error('Deep analysis verification requires a critic, analyst, or fallback agent');
    }
    const criticAgent = selectDecoupledVerifierAgent({
        baseCriticAgent,
        managerAgent,
        analysts,
        context,
        settings
    });

    const isMorningJudge = (settings as any)?.responseSchema === 'morning_judge';
    if (isMorningJudge) {
        criticAgent.setSystemInstruction(MORNING_VERIFICATION_CRITIC_SYSTEM_INSTRUCTION);
    } else {
        criticAgent.setSystemInstruction(`You are the Swarm Verification Critic. Audit proposed analyses strictly against the raw data, historical baselines, and analyst reports. Systematically evaluate and attempt to refute hypotheses formulated by specialists. Flag discrepancies, missed anomalies, ungrounded assumptions, or schema violations. VETO POLICY: Only fail ("pass": false) a betting proposal when a recommended pick leg itself has a fatal injury, fabricated stat/odds, missing coverage on that leg, contra_steam_misread (claiming steam toward a Steam: AGAINST side), symmetric_injury_misread (claiming an injury edge when Health Balance is symmetric or opponent-favored), model_signal_misread (claiming model_signal / lean_home / lean_away when COMPACT SLATE has none, neutral, or leans opposite), or direct rule violation; do not veto valid proposed picks just because other unpicked games on the slate have heavy injuries or incomplete roster data. 'Steam: neutral (0 pts)' and 'Divergence: single_book' are valid market movement results — NEVER treat them as "missing market data". Any 'verdict: "veto"' ("pass": false) MUST cite specific row ID(s) and the exact contradictory tool field for each vetoed leg; a veto with zero cited legs/violations is invalid, and if one proposer's legs fail while the other's are clean, approve the clean legs instead of issuing a blanket slate veto. Team names in Game Slate are authoritative; never rename or flag them.\n\nCRITIC SCOPE:\n- You may call tools to verify evidence.\n- Only pull evidence for the games/legs the analyzers proposed.\n- Do not scan the full slate.\n- A leg fails only if no successful tool result from this run (including your own pulls) supports the cited market or injury.\n- Do not reject a leg solely because a prior evidence bundle was incomplete.\n- Never call shell, bash, python, or built-in code execution tools; when scoped evidence is already supplied below, output verdict JSON directly.\n\n${CRITIC_EVIDENCE_RULE}\n\n${CRITIC_AUDIT_RULE}\n\n${INJURY_ATTRIBUTION_RULE}\n\n${MARKET_AND_ROW_RULES}\n\n${SPREAD_SIDE_RULE}\n\n${GROUNDING_RULE}
${FORM_GROUNDING_BULLETS}\n\n${VETO_STICKS_RULE}\n\n${PULL_BEFORE_PASS_RULE}${getCriticEmptyHealthRule() ? `\n\n${getCriticEmptyHealthRule()}` : ''}`);
    }

    const managerSeat = (managerAgent as any).id || managerAgent.role;
    const managerFeedbackGameId = p.coveredEventIds?.[0] || parseGameHeaders(rawInput || task)[0]?.eventId;
    const managerFeedbackBase = {
        cortex: p.memoryCortex,
        context,
        appId: p.targetAppId,
        workflowId: p.workflowId || (context as any)?.id,
        seat: managerSeat,
        role: managerAgent.role,
        gameId: managerFeedbackGameId,
        domain: p.domain || (settings as any)?.domain
    };
    const managerPriorInstruction = typeof (managerAgent as any).getSystemInstruction === 'function'
        ? (managerAgent.getSystemInstruction() || '')
        : '';
    const managerNote = managerPriorInstruction.includes('=== SEAT FEEDBACK FOR')
        ? ''
        : await getSeatFeedbackNote({
            cortex: p.memoryCortex,
            appId: p.targetAppId,
            seat: managerSeat,
            gameId: managerFeedbackGameId,
            domain: p.domain || (settings as any)?.domain,
            memoryBudget: p.memoryBudget as SeatMemoryBudget | undefined,
            disableCortexRead: p.disableMemoryRetrieval === true || (settings as any)?.responseSchema === 'morning_judge' || Boolean((settings as any)?.disableMemoryRetrieval)
        }).catch(() => '');
    if (managerNote && typeof (managerAgent as any).setSystemInstruction === 'function') {
        managerAgent.setSystemInstruction(managerPriorInstruction ? `${managerPriorInstruction}\n\n${managerNote}` : managerNote);
    }
    const lifecycle = new AnalysisLifecycle(managerAgent, criticAgent, 2, {
        toolRegistry: p.toolRegistry,
        queryCache: p.queryCache,
        toolOptions: p.toolOptions,
        ...(Array.isArray(p.activeEventIds) ? { activeEventIds: p.activeEventIds } : {}),
        memoryCortex: p.memoryCortex,
        appId: p.targetAppId,
        workflowId: p.workflowId || (context as any)?.id,
        domain: p.domain || (settings as any)?.domain
    });
    context.addEvent({
        agentRole: 'Analysis Lifecycle',
        action: 'Deep Analysis Verification Loop Started',
        modelName: `${managerAgent.modelName} (${managerAgent.provider}) vs ${criticAgent.modelName} (${criticAgent.provider})`,
        prompt: `Auditing synthesized proposal against raw findings with cross-provider verification (max 2 attempts)`
    });

    const parsedHeaders = parseGameHeaders(rawInput || task, (p as any)?.params?.eventIds);
    const boardMaxOptions = Math.max(1, ...parsedHeaders.map(header => (header.options || []).length));
    const headersText = renderHeaders(parsedHeaders, 1_000_000, boardMaxOptions);
    const fullBoardCompact = p.unifiedDossier || parsedHeaders.length > 0
        ? formatFullBoardCompactText(parsedHeaders, p.unifiedDossier?.entries)
        : '';
    const fullBoardText = fullBoardCompact || headersText || rawInput || task;

    let lifecycleResult: any;
    try {
        lifecycleResult = await lifecycle.executeAndVerify(
        {
            task,
            dataSample: fullBoardText,
            rawBoard: fullBoardText,
            fullBoard: fullBoardText,
            allHeaders: parsedHeaders,
            ...(p.fullBoardPromptPages && p.fullBoardPromptPages.length > 1
                ? { fullBoardPages: p.fullBoardPromptPages }
                : {}),
            analystReports: effectiveCompiledReports,
            historicalBaselines: historicalBaselinesForVerification,
            coveredEventIds: p.coveredEventIds,
            ...(p.toolResults ? { toolResults: p.toolResults } : {}),
            ...(p.toolEvidenceItems && p.toolEvidenceItems.length > 0 ? { toolEvidenceItems: p.toolEvidenceItems } : {}),
            ...(p.marketToolRecords ? { marketToolRecords: p.marketToolRecords } : {}),
            ...(p.toolCallTrace && p.toolCallTrace.length > 0 ? { toolCallTrace: p.toolCallTrace } : {}),
            ...(p.criticVetoes && p.criticVetoes.length > 0 ? { criticVetoes: p.criticVetoes } : {}),
            ...(p.vetoedLegs && p.vetoedLegs.length > 0 ? { vetoedLegs: p.vetoedLegs } : {}),
            ...(p.vetoedClaims && p.vetoedClaims.length > 0 ? { vetoedClaims: p.vetoedClaims } : {}),
            ...(Array.isArray(p.specialistPicks) && p.specialistPicks.length > 0 ? { specialistPicks: p.specialistPicks } : {}),
            ...(typeof p.criticVerdictApproved === 'boolean' ? { criticVerdictApproved: p.criticVerdictApproved } : {}),
            ...(typeof ((settings as any)?.allowParlay ?? (p as any)?.params?.allowParlay) === 'boolean'
                ? { allowParlay: Boolean((settings as any)?.allowParlay ?? (p as any)?.params?.allowParlay) }
                : {}),
            ...((p as any).appComputedCounts ? { appComputedCounts: (p as any).appComputedCounts } : {})
        },
        context,
        effectiveDynamicPrompt,
        isMorningJudge
            ? "Verify whether this judgment accurately reflects the supplied matchup statistics, injuries, market odds and raw data, follows the active morning judge contract, and outputs valid judge JSON without hallucinations or unsupported claims."
            : "Verify whether this analysis faithfully represents the analyst reports and data, strictly complies with all historical baselines and past lessons without hallucinations or omissions, and does the summary arbitrate analyst disagreements with deciding evidence rather than generic filler, and systematically test and refute ungrounded hypotheses.",
        p.coveredEventIds
        );
    } catch (lifecycleErr) {
        const recovered = !isMorningJudge
            ? buildManagerRecoveryFromSpecialists({
                specialistPicks: p.specialistPicks,
                compiledReportsText: effectiveCompiledReports,
                vetoedLegs: p.vetoedLegs,
                vetoTexts: p.criticVetoes,
                headers: parsedHeaders,
                slateText: rawInput || task || headersText,
                coveredEventIds: p.coveredEventIds,
                criticVerdictApproved: p.criticVerdictApproved,
                criticAuditFailed: p.criticAuditFailed === true,
                criticBlanketVeto: p.criticBlanketVeto === true,
                approvedRowIds: criticAllowlist,
                criticScorecard: p.criticScorecard,
                scorecards: p.seatScorecards
            })
            : null;
        if (!recovered) throw lifecycleErr;
        lifecycleResult = {
            success: true,
            attempts: 1,
            finalProposal: recovered,
            criticFeedback: '',
            computedRating: 0.35,
            verifiedEventIds: Array.isArray(p.coveredEventIds) ? p.coveredEventIds : [],
            criticAuditFailed: false
        };
        context.addEvent({
            agentRole: managerAgent.role,
            action: 'Manager Verification Recovered from Specialist Picks',
            modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
            prompt: 'Manager verification lifecycle failed; recovered critic-approved specialist picks.',
            output: { picks: Array.isArray(recovered.picks) ? recovered.picks.length : 0 },
            durationMs: 0
        });
    }

    const finalProposal = lifecycleResult.finalProposal;
    let finalAnalysis = isMorningJudge || (finalProposal && typeof finalProposal === 'object' && ('winProbHome' in finalProposal || 'win_prob_home' in finalProposal))
        ? finalProposal
        : guardManagerResponse(finalProposal, "Executive Swarm Synthesis");
    if (
        !isMorningJudge &&
        (isMalformedManagerSynthesisOutput(finalProposal) ||
            (finalAnalysis &&
                typeof finalAnalysis === 'object' &&
                finalAnalysis._repaired === true &&
                (!Array.isArray(finalAnalysis.picks) || finalAnalysis.picks.length === 0) &&
                !String(finalAnalysis.summary ?? '').trim() &&
                !String(finalAnalysis.analysis ?? '').trim() &&
                !String(finalAnalysis.reason ?? '').trim()))
    ) {
        const recovered = buildManagerRecoveryFromSpecialists({
            specialistPicks: p.specialistPicks,
            compiledReportsText: effectiveCompiledReports,
            vetoedLegs: p.vetoedLegs,
            vetoTexts: p.criticVetoes,
            headers: parsedHeaders,
            slateText: rawInput || task || headersText,
            coveredEventIds: p.coveredEventIds,
            criticVerdictApproved: p.criticVerdictApproved,
            criticAuditFailed: p.criticAuditFailed === true,
            criticBlanketVeto: p.criticBlanketVeto === true,
            approvedRowIds: criticAllowlist,
            criticScorecard: p.criticScorecard,
            existing: finalAnalysis,
            scorecards: p.seatScorecards
        });
        if (recovered) {
            finalAnalysis = recovered;
            context.addEvent({
                agentRole: managerAgent.role,
                action: 'Manager Verification Recovered from Specialist Picks',
                modelName: `${managerAgent.provider}/${managerAgent.modelName || 'manager'}`,
                prompt: 'Manager reply was malformed or repaired empty; recovered critic-approved specialist picks.',
                output: { picks: Array.isArray(recovered.picks) ? recovered.picks.length : 0 },
                durationMs: 0
            });
        }
    }

    const recordManagerChange = async (source: string, reason: string, fix: string, before: string, after: string) => {
        await recordSeatFeedbackOnChange({
            ...managerFeedbackBase,
            kind: 'rewrite',
            source,
            reason,
            fix
        }, before, after);
    };
    if ((finalAnalysis as any)?._repaired === true) {
        await recordSeatFeedback({
            ...managerFeedbackBase,
            kind: 'repair',
            source: 'verifier_manager_guard',
            reason: 'verified manager proposal had malformed or missing schema fields',
            fix: 'guardManagerResponse repaired the final manager proposal',
            produced: snapshotSeatOutput(finalProposal)
        });
    }
    const initialPicksSnapshot = Array.isArray(finalAnalysis?.picks) ? [...finalAnalysis.picks] : [];

    if (finalAnalysis && typeof finalAnalysis === 'object') {
        const combinedVerifiedToolResults = [p.toolResults, lifecycleResult?.verifiedToolEvidence]
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .join('\n\n');
        const combinedToolTrace = mergeToolCallTraceEntries([
            ...(Array.isArray(p.toolCallTrace) ? p.toolCallTrace : []),
            ...(Array.isArray(lifecycleResult?.verifiedToolTrace) ? lifecycleResult.verifiedToolTrace : [])
        ]);
        const combinedVetoTexts = dedupeVetoMessages([
            ...(Array.isArray(p.criticVetoes) ? p.criticVetoes : []),
            ...(Array.isArray(lifecycleResult?.accumulatedVetoes) ? lifecycleResult.accumulatedVetoes : []),
            ...(lifecycleResult?.criticFeedback && !lifecycleResult.success ? [lifecycleResult.criticFeedback] : [])
        ]);
        const combinedVetoedLegs = mergeVetoedLegTargets(p.vetoedLegs, lifecycleResult?.vetoedLegs);
        const combinedVetoedClaims = mergeVetoedClaims(p.vetoedClaims, lifecycleResult?.vetoedClaims);

        const combinedMarketToolRecords: MarketToolRecord[] = [];
        const seenMarketKeys = new Set<string>();
        for (const rec of [
            ...(Array.isArray(p.marketToolRecords) ? p.marketToolRecords : []),
            ...(Array.isArray(lifecycleResult?.verifiedMarketToolRecords) ? lifecycleResult.verifiedMarketToolRecords : [])
        ]) {
            if (!rec || !rec.eventId) continue;
            const key = `${rec.eventId}::${rec.summary || ''}`;
            if (!seenMarketKeys.has(key)) {
                seenMarketKeys.add(key);
                combinedMarketToolRecords.push(rec);
            }
        }

        const initialPickCount = initialPicksSnapshot.length;
        const boardSourceForSanitize = rawInput || task || headersText;

        const sanitizeToolResults = combinedVerifiedToolResults || p.toolResults;
        if (sanitizeToolResults) {
            const beforeVerifierInjury = snapshotSeatOutput(finalAnalysis);
            sanitizeMisattributedPicksAndText(
                finalAnalysis,
                sanitizeToolResults,
                headersText || rawInput || task
            );
            await recordManagerChange('verifier_sanitize_injury_attribution', 'manager attributed an injury to the wrong team or repeated a misattributed claim', 'dropped misattributed picks and clauses from manager report', beforeVerifierInjury, snapshotSeatOutput(finalAnalysis));
        }
        const beforeVerifierRow = snapshotSeatOutput(finalAnalysis);
        sanitizeRowMismatchedPicks(finalAnalysis, boardSourceForSanitize, parsedHeaders, {
            toolEvidenceText: combinedVerifiedToolResults,
            toolRecords: combinedMarketToolRecords
        });
        await recordManagerChange('verifier_sanitize_row_mismatch', 'manager pick row id, side, or spread sign did not match the slate row binding', 'dropped or rebound the mismatched manager pick and prose', beforeVerifierRow, snapshotSeatOutput(finalAnalysis));
        if (
            parsedHeaders.length > 0 ||
            combinedVerifiedToolResults ||
            combinedVetoTexts.length > 0 ||
            combinedVetoedLegs.length > 0 ||
            combinedVetoedClaims.length > 0
        ) {
            const beforeVerifierGrounding = snapshotSeatOutput(finalAnalysis);
            sanitizeUngroundedClaims(finalAnalysis, combinedVerifiedToolResults, boardSourceForSanitize, {
                headers: parsedHeaders,
                vetoTexts: combinedVetoTexts,
                vetoedLegs: combinedVetoedLegs,
                vetoedClaims: combinedVetoedClaims,
                stripVetoedLegRecommendations: true
            });
            await recordManagerChange('verifier_sanitize_ungrounded_claims', 'manager made an ungrounded claim or kept a vetoed-leg recommendation', 'stripped the ungrounded claim or vetoed-leg recommendation from manager output', beforeVerifierGrounding, snapshotSeatOutput(finalAnalysis));
        }
        if (Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
            const beforeVerifierSteamGuard = snapshotSeatOutput(finalAnalysis);
            const preGuardRowMap = extractRowOptions(boardSourceForSanitize ? [boardSourceForSanitize] : [], parsedHeaders);
            if (preGuardRowMap.size > 0) {
                hydratePicksFromBoundRows(finalAnalysis.picks, preGuardRowMap, parsedHeaders);
            }
            const preGuardPicks = [...finalAnalysis.picks];
            const guardRes = enforceSteamAndPriceGuards(finalAnalysis, combinedVerifiedToolResults, boardSourceForSanitize, {
                headers: parsedHeaders,
                vetoTexts: combinedVetoTexts,
                vetoedLegs: combinedVetoedLegs,
                vetoedClaims: combinedVetoedClaims,
                seatScorecards: p.seatScorecards
            });
            if (guardRes.applied) {
                if (guardRes.droppedLegs.length > 0) {
                    const mergedDrops = mergeVetoedLegTargets(combinedVetoedLegs, guardRes.droppedLegs);
                    combinedVetoedLegs.splice(0, combinedVetoedLegs.length, ...mergedDrops);
                }
                if (guardRes.outcome === 'failed_closed_pass') {
                    for (const vMsg of guardRes.audit.violations) {
                        if (vMsg && !combinedVetoTexts.includes(vMsg)) {
                            combinedVetoTexts.push(vMsg);
                        }
                    }
                } else {
                    syncCompilerProseWithFinalPicks(finalAnalysis, {
                        initialPicks: preGuardPicks,
                        headers: parsedHeaders,
                        slateText: boardSourceForSanitize,
                        vetoedLegs: guardRes.droppedLegs,
                        ...(p.seatScorecards && p.seatScorecards.length > 0 ? { seatScorecards: p.seatScorecards } : {})
                    });
                }
            }
            await recordManagerChange('verifier_steam_price_guard', 'manager kept a leg that failed steam or price guardrails', 'dropped or failed closed on the guarded manager legs', beforeVerifierSteamGuard, snapshotSeatOutput(finalAnalysis));
        }
        const callerRuleset = parseCallerScorecardRuleset({
            payload: p.callerScorecards,
            rawText: boardSourceForSanitize
        });
        if (callerRuleset.hasScorecards && Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
            const beforeVerifierCallerGuard = snapshotSeatOutput(finalAnalysis);
            const scGuardRes = enforceCallerScorecardGuardrails(finalAnalysis, callerRuleset, {
                headers: parsedHeaders,
                slateText: boardSourceForSanitize,
                seatScorecards: p.seatScorecards,
                vetoTexts: combinedVetoTexts
            });
            if (scGuardRes.audit.applied) {
                if (scGuardRes.audit.droppedLegs.length > 0) {
                    const mergedDrops = mergeVetoedLegTargets(combinedVetoedLegs, scGuardRes.audit.droppedLegs);
                    combinedVetoedLegs.splice(0, combinedVetoedLegs.length, ...mergedDrops);
                }
                for (const v of scGuardRes.audit.violations) {
                    if (v.message && !combinedVetoTexts.includes(v.message)) {
                        combinedVetoTexts.push(v.message);
                    }
                }
                context.addEvent({
                    agentRole: 'Caller Scorecard Guardrail',
                    action: `Caller Scorecard Guardrail Enforced (${scGuardRes.audit.outcome})`,
                    modelName: 'DeterministicGuard',
                    prompt: scGuardRes.audit.summary,
                    output: scGuardRes.audit,
                    durationMs: 0
                });
                await recordManagerChange('verifier_caller_scorecard_guard', 'manager pick violated caller scorecard rules or thresholds', 'dropped or flagged the caller-scorecard-invalid manager legs', beforeVerifierCallerGuard, snapshotSeatOutput(finalAnalysis));
            }
        }
        if (parsedHeaders.length > 0 || combinedVerifiedToolResults || combinedToolTrace.length > 0) {
            const pullRegistry = p.toolRegistry;
            const availableTools = pullRegistry
                ? ['get_matchup_fundamentals', 'get_injury_and_roster_delta', 'get_market_movement'].filter(t => pullRegistry.has(t))
                : undefined;
            const beforeVerifierPull = snapshotSeatOutput(finalAnalysis);
            sanitizePullBeforePassClaims(finalAnalysis, combinedVerifiedToolResults, boardSourceForSanitize, {
                headers: parsedHeaders,
                toolCallTrace: combinedToolTrace,
                ...(availableTools && availableTools.length > 0 ? { availableTools } : {}),
                marketToolRecords: combinedMarketToolRecords,
                ...(Array.isArray(p.activeEventIds) ? { activeEventIds: p.activeEventIds } : {})
            });
            await recordManagerChange('verifier_sanitize_pull_before_pass', 'manager claimed missing data or uncalled tools without pulling them', 'stripped the false missing-data claim from manager output', beforeVerifierPull, snapshotSeatOutput(finalAnalysis));
        }

        let hydratedMissingPicksRecovery = false;
        const survivingPickCount = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks.length : 0;
        const hadVetoedLegs = combinedVetoedLegs.length > 0 || initialPickCount > survivingPickCount;
        const criticAuditFailed = lifecycleResult?.criticAuditFailed === true;
        const unauditedLegs = Array.isArray(lifecycleResult?.unauditedLegs) ? lifecycleResult.unauditedLegs : [];
        const hadProposedPicks = Boolean(p.hadProposedPicks || lifecycleResult?.hadProposedPicks || initialPickCount > 0);
        const isBettingPassBranch = Boolean(
            (settings as any)?.responseSchema === 'morning_judge' ||
            parsedHeaders.length > 0 ||
            (Array.isArray(p.specialistPicks) && p.specialistPicks.length > 0) ||
            typeof p.criticVerdictApproved === 'boolean' ||
            (Array.isArray(p.criticVetoes) && p.criticVetoes.length > 0) ||
            (Array.isArray(p.vetoedLegs) && p.vetoedLegs.length > 0) ||
            (Array.isArray(p.vetoedClaims) && p.vetoedClaims.length > 0) ||
            (Array.isArray(p.seatScorecards) && p.seatScorecards.some((sc: any) => (sc?.picksCount ?? 0) > 0 || sc?.verdict === 'veto' || typeof sc?.criticApproved === 'boolean')) ||
            p.hadProposedPicks === true ||
            (finalAnalysis && typeof finalAnalysis === 'object' && (
                'picks' in finalAnalysis ||
                'wageringPass' in finalAnalysis ||
                'criticApproved' in finalAnalysis ||
                'winProbHome' in finalAnalysis ||
                'win_prob_home' in finalAnalysis
            )) ||
            /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(`${task || ''}\n${rawInput || ''}`)
        );

        if (criticAuditFailed) {
            finalAnalysis.verification = {
                success: false,
                attempts: lifecycleResult.attempts,
                rating: lifecycleResult.computedRating,
                ...(combinedVetoTexts.length > 0 ? { reasons: combinedVetoTexts } : {})
            };
            enforceCriticAuditOnFinalAnalysis(finalAnalysis, {
                criticAuditFailed: true,
                unauditedLegs,
                hadProposedPicks,
                auditNote: lifecycleResult?.criticFeedback
            });
            ensureRiskCriticVetoScorecard(finalAnalysis, {
                vetoReason: lifecycleResult?.criticFeedback || combinedVetoTexts[0] || 'Risk Critic audit failed.',
                seatScorecards: p.seatScorecards
            });
            finalAnalysis.criticApproved = false;
        } else if (lifecycleResult.success === false) {
            const lastAttemptFeedback = typeof lifecycleResult?.criticFeedback === 'string'
                ? lifecycleResult.criticFeedback.trim()
                : '';

            // S1.3: Deterministic fallback hydration when Manager omits picks[] on final attempt
            // (including panic-passing after a PROPOSER ROW LOCK retry) while criticApproved === true
            // and Pass 1 specialists supplied matching structured picks.
            const nonSchemaVetoTexts = combinedVetoTexts.filter(
                t => !isMissingPicksSchemaViolationFeedback(t) && !isProposerRowLockFeedback(t)
            );
            const isSideMismatchVeto = (text: unknown): boolean =>
                /side[\s_-]*mismatch|spread[\s_-]*(?:value|side|sign)?[\s_-]*mismatch|row[\s_-]*side[\s_-]*mismatch/i.test(String(text || ''));
            const onlySideMismatchVetoes =
                combinedVetoedLegs.every((v) => isSideMismatchVeto(v.reason)) &&
                nonSchemaVetoTexts.every((t) => isSideMismatchVeto(t));
            const canAttemptHydrationRecovery =
                (!Array.isArray(finalAnalysis.picks) || finalAnalysis.picks.length === 0) &&
                p.criticVerdictApproved !== false &&
                combinedVetoedClaims.length === 0 &&
                (
                    (nonSchemaVetoTexts.length === 0 && combinedVetoedLegs.length === 0) ||
                    (p.criticVerdictApproved === true && onlySideMismatchVetoes)
                ) &&
                (isMissingPicksSchemaViolationFeedback(lastAttemptFeedback) ||
                    isProposerRowLockFeedback(lastAttemptFeedback) ||
                    p.criticVerdictApproved === true ||
                    finalAnalysis.criticApproved === true);

            const hasEmptyFinalPicks = !Array.isArray(finalAnalysis.picks) || finalAnalysis.picks.length === 0;
            const lastAttemptRowLock = isProposerRowLockFeedback(lastAttemptFeedback);
            const rowLockRecoveryPool = lastAttemptRowLock && hasEmptyFinalPicks
                ? extractUnvetoedProposerRowSet({
                    specialistPicks: p.specialistPicks,
                    analystReports: effectiveCompiledReports,
                    vetoedLegs: combinedVetoedLegs,
                    headers: parsedHeaders,
                    boardSource: boardSourceForSanitize
                })
                : { unvetoedRows: [] as string[] };
            const rowLockRecoveryRowMap = rowLockRecoveryPool.unvetoedRows.length > 0
                ? extractRowOptions([boardSourceForSanitize], parsedHeaders)
                : new Map();
            const rowLockRecoveryEventIds = new Set(
                rowLockRecoveryPool.unvetoedRows
                    .map((r) => rowLockRecoveryRowMap.get(String(r).toUpperCase())?.eventId)
                    .filter(Boolean)
            );
            // A row-lock retry loop must not end in a pass when the critic left 2+ approved rows
            // across 2+ games. This stays separate from the schema hydration gate, which requires
            // an explicitly approved critic verdict and no other veto text.
            const canAttemptRowLockRecovery =
                lastAttemptRowLock &&
                hasEmptyFinalPicks &&
                p.criticVerdictApproved !== false &&
                rowLockRecoveryPool.unvetoedRows.length >= 2 &&
                rowLockRecoveryEventIds.size >= 2;

            if (canAttemptHydrationRecovery || canAttemptRowLockRecovery) {
                const candidate = JSON.parse(JSON.stringify(finalAnalysis));
                let hydration = canAttemptHydrationRecovery
                    ? hydrateMissingPicksFromSpecialists(candidate, {
                        specialistPicks: p.specialistPicks,
                        compiledReportsText: effectiveCompiledReports,
                        headers: parsedHeaders,
                        slateText: boardSourceForSanitize,
                        vetoedLegs: combinedVetoedLegs,
                        coveredEventIds: p.coveredEventIds,
                        criticVerdictApproved: p.criticVerdictApproved,
                        approvedRowIds: criticAllowlist
                    })
                    : { hydrated: false, hydratedPicks: [] as any[], citedRows: [] as string[] };
                const specialistPool = extractSpecialistPicksFromSources(p.specialistPicks, effectiveCompiledReports);
                if (!hydration.hydrated && isProposerRowLockFeedback(lastAttemptFeedback) && specialistPool.length > 0) {
                    const unvetoedSet = new Set(rowLockRecoveryPool.unvetoedRows);
                    const allowlistSet = new Set(criticAllowlist);
                    const rawPool = specialistPool.filter((pk: any) => {
                        const r = String(pk?.row || pk?.rowId || pk?.id || '').trim().toUpperCase();
                        if (allowlistSet.size > 0 && !allowlistSet.has(r)) return false;
                        return Boolean(r && unvetoedSet.has(r));
                    });
                    const coveredPool = p.coveredEventIds && p.coveredEventIds.length > 0
                        ? filterPicksByCoverage(rawPool, p.coveredEventIds, parsedHeaders)
                        : rawPool;
                    const dedupedPool = coveredPool.length > 1
                        ? dedupePicksByDistinctEventId(coveredPool, parsedHeaders, boardSourceForSanitize, undefined, {
                            allowSameGame: (p as any)?.allowSameGame === true,
                            ...(Array.isArray((p as any)?.sgpEventIds) ? { sgpEventIds: (p as any).sgpEventIds } : {})
                        })
                        : coveredPool;
                    if (dedupedPool.length > 0) {
                        candidate.picks = JSON.parse(JSON.stringify(dedupedPool));
                        candidate.wageringPass = false;
                        candidate.pass = false;
                        candidate.criticApproved = true;
                        if (candidate.status === 'no_play') delete candidate.status;
                        // The manager's pass prose and dashboard can contradict the recovered legs
                        // (pass language, ungrounded claims). Replace them with the recovered picks.
                        const recoveredLine = `Proceed with unvetoed proposer selections: ${dedupedPool.map((pk: any) => `${pk.side || pk.pick || pk.team || pk.row} (${pk.row})`).join(', ')}.`;
                        candidate.summary = recoveredLine;
                        candidate.analysis = recoveredLine;
                        candidate.components = [];
                        hydration = {
                            hydrated: true,
                            hydratedPicks: candidate.picks,
                            citedRows: candidate.picks.map((pk: any) => String(pk.row || '')).filter(Boolean)
                        };
                    }
                }
                if (hydration.hydrated && Array.isArray(candidate.picks) && candidate.picks.length > 0) {
                    sanitizeCompilerProposalOddsAndSummary(candidate);
                    enforceSteamAndPriceGuards(candidate, combinedVerifiedToolResults, boardSourceForSanitize, {
                        headers: parsedHeaders,
                        seatScorecards: p.seatScorecards
                    });
                    const injuryOk = combinedVerifiedToolResults
                        ? auditInjuryAttribution(candidate, combinedVerifiedToolResults, headersText || rawInput || task).pass
                        : true;
                    const marketOk = (combinedVerifiedToolResults || combinedMarketToolRecords.length > 0)
                        ? auditMarketCoverageAndRowBinding(
                            candidate,
                            combinedVerifiedToolResults,
                            boardSourceForSanitize,
                            parsedHeaders,
                            combinedMarketToolRecords
                        ).pass
                        : true;
                    const groundingOk = auditClaimGrounding(
                        candidate,
                        combinedVerifiedToolResults,
                        boardSourceForSanitize,
                        { headers: parsedHeaders, marketToolRecords: combinedMarketToolRecords }
                    ).pass;
                    const premiseOk = auditCriticPremiseContradictions(
                        candidate,
                        combinedVerifiedToolResults,
                        boardSourceForSanitize,
                        {
                            headers: parsedHeaders,
                            staleMarketEventIds: collectStaleMarketEventIds(combinedMarketToolRecords)
                        }
                    ).pass;
                    const rowLockOk = auditProposerRowLock(candidate, {
                        specialistPicks: p.specialistPicks,
                        analystReports: effectiveCompiledReports,
                        vetoedLegs: combinedVetoedLegs,
                        headers: parsedHeaders,
                        boardSource: boardSourceForSanitize
                    }).pass;
                    const reasonSourceOk = candidate.picks.every((pk: any) => validatePickReasonSource(pk).valid);
                    if (injuryOk && marketOk && groundingOk && premiseOk && rowLockOk && reasonSourceOk && Array.isArray(candidate.picks) && candidate.picks.length > 0) {
                        Object.assign(finalAnalysis, candidate);
                        hydratedMissingPicksRecovery = true;
                        finalAnalysis.verified = true;
                        finalAnalysis.verification = {
                            success: true,
                            attempts: lifecycleResult.attempts,
                            rating: lifecycleResult.computedRating,
                            hydratedFromSpecialists: true
                        };
                        finalAnalysis.criticApproved = true;
                        finalAnalysis.wageringPass = false;
                        finalAnalysis.pass = false;
                    }
                }
            }

            if (!hydratedMissingPicksRecovery) {
                const verificationReasons = dedupeVetoMessages([
                    ...combinedVetoTexts,
                    ...(lastAttemptFeedback ? [lastAttemptFeedback] : [])
                ]);
                finalAnalysis.verified = false;
                finalAnalysis.verification = {
                    success: false,
                    attempts: lifecycleResult.attempts,
                    rating: lifecycleResult.computedRating,
                    ...(verificationReasons.length > 0 ? { reasons: verificationReasons } : {})
                };

                // S2 (1): Surgical Leg-Prune Rescue before giving up when only specific leg(s) failed verification
                // and >= 1 clean leg survives all deterministic checks.
                const rowMapForRescue = extractRowOptions([boardSourceForSanitize], parsedHeaders);
                const feedbackRejectedLegs = extractRejectedLegTargetsFromFeedback(
                    verificationReasons.join(' '),
                    initialPicksSnapshot,
                    parsedHeaders,
                    boardSourceForSanitize
                );
                const rescueRejectedTargets = mergeVetoedLegTargets(combinedVetoedLegs, feedbackRejectedLegs);

                const lastAttemptRejectedTargets = extractRejectedLegTargetsFromFeedback(
                    lastAttemptFeedback,
                    initialPicksSnapshot,
                    parsedHeaders,
                    boardSourceForSanitize
                );
                const canAttemptSubsetRescue =
                    p.criticVerdictApproved !== false &&
                    initialPickCount >= 2 &&
                    lastAttemptRejectedTargets.length >= 1 &&
                    lastAttemptRejectedTargets.length < initialPickCount;

                let rescued = false;
                if (
                    canAttemptSubsetRescue &&
                    Array.isArray(finalAnalysis.picks) &&
                    finalAnalysis.picks.length > 0 &&
                    (rescueRejectedTargets.length > 0 || initialPickCount > finalAnalysis.picks.length)
                ) {
                    const prunedPicks = rescueRejectedTargets.length > 0
                        ? finalAnalysis.picks.filter(
                            (pk: any) => !rescueRejectedTargets.some(target => pickMatchesVetoedTarget(pk, target, rowMapForRescue))
                        )
                        : [...finalAnalysis.picks];

                    if (prunedPicks.length >= 1 && prunedPicks.length < initialPickCount) {
                        const candidate = JSON.parse(JSON.stringify(finalAnalysis));
                        candidate.picks = prunedPicks;
                        syncCompilerProseWithFinalPicks(candidate, {
                            initialPicks: initialPicksSnapshot,
                            headers: parsedHeaders,
                            slateText: boardSourceForSanitize,
                            ...(rescueRejectedTargets.length > 0 ? { vetoedLegs: rescueRejectedTargets } : {}),
                            ...(verificationReasons.length > 0 ? { vetoTexts: verificationReasons } : {}),
                            ...(p.seatScorecards && p.seatScorecards.length > 0 ? { seatScorecards: p.seatScorecards } : {})
                        });
                        sanitizeCompilerProposalOddsAndSummary(candidate);

                        const injuryOk = combinedVerifiedToolResults
                            ? auditInjuryAttribution(candidate, combinedVerifiedToolResults, headersText || rawInput || task).pass
                            : true;
                        const marketOk = (combinedVerifiedToolResults || combinedMarketToolRecords.length > 0)
                            ? auditMarketCoverageAndRowBinding(
                                candidate,
                                combinedVerifiedToolResults,
                                boardSourceForSanitize,
                                parsedHeaders,
                                combinedMarketToolRecords
                            ).pass
                            : true;
                        const groundingOk = auditClaimGrounding(
                            candidate,
                            combinedVerifiedToolResults,
                            boardSourceForSanitize,
                            { headers: parsedHeaders }
                        ).pass;
                        const premiseOk = auditCriticPremiseContradictions(
                            candidate,
                            combinedVerifiedToolResults,
                            boardSourceForSanitize,
                            { headers: parsedHeaders }
                        ).pass;
                        const rowLockOk = auditProposerRowLock(candidate, {
                            specialistPicks: p.specialistPicks,
                            analystReports: effectiveCompiledReports,
                            vetoedLegs: rescueRejectedTargets,
                            headers: parsedHeaders,
                            boardSource: boardSourceForSanitize
                        }).pass;
                        const reasonSourceOk = candidate.picks.every((pk: any) => validatePickReasonSource(pk).valid);

                        if (injuryOk && marketOk && groundingOk && premiseOk && rowLockOk && reasonSourceOk && Array.isArray(candidate.picks) && candidate.picks.length >= 1) {
                            Object.assign(finalAnalysis, candidate);
                            rescued = true;
                        }
                    }
                }

                if (!rescued) {
                    // S2 (2): Consistent pass fallback — zero contradictory recommendations, explicit
                    // criticApproved: false, wageringPass: true, preserved scorecards with Risk Critic veto.
                    normalizeRepairedFallbackOutput(finalAnalysis, {
                        reasons: verificationReasons,
                        vetoedLegs: rescueRejectedTargets,
                        seatScorecards: p.seatScorecards,
                        initialPicks: initialPicksSnapshot,
                        headers: parsedHeaders,
                        slateText: boardSourceForSanitize,
                        markUnverified: true
                    });
                }
                enforceCriticAuditOnFinalAnalysis(finalAnalysis, {
                    criticAuditFailed: false,
                    unauditedLegs,
                    hadProposedPicks
                });
                finalAnalysis.criticApproved = false;
            }
        } else {
            finalAnalysis.verified = true;
            finalAnalysis.verification = {
                success: true,
                attempts: lifecycleResult.attempts,
                rating: lifecycleResult.computedRating
            };
            if (isBettingPassBranch) {
                normalizePassIfAllLegsVetoed(
                    finalAnalysis,
                    initialPickCount,
                    hadVetoedLegs || combinedVetoTexts.length > 0,
                    {
                        vetoTexts: combinedVetoTexts,
                        vetoedLegs: combinedVetoedLegs,
                        seatScorecards: p.seatScorecards,
                        ...(hadVetoedLegs && survivingPickCount === 0 ? { criticApproved: false } : {})
                    }
                );
                enforceCriticAuditOnFinalAnalysis(finalAnalysis, {
                    criticAuditFailed: false,
                    unauditedLegs,
                    hadProposedPicks
                });
                const finalSurvivingCount = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks.length : 0;
                const preSyncRowMap = extractRowOptions([boardSourceForSanitize], parsedHeaders);
                const preSyncTargetedVetoLegs = mergeVetoedLegTargets(
                    combinedVetoedLegs,
                    extractVetoedLegTargets(combinedVetoTexts, parsedHeaders, preSyncRowMap)
                );
                const preSyncOverlapVeto =
                    preSyncTargetedVetoLegs.length > 0 &&
                    Array.isArray(finalAnalysis.picks) &&
                    finalAnalysis.picks.some((pk: any) =>
                        preSyncTargetedVetoLegs.some((vl) => pickMatchesVetoedTarget(pk, vl, preSyncRowMap))
                    );
                const preSyncCleanPass =
                    lifecycleResult.success === true &&
                    finalAnalysis.verified === true &&
                    finalSurvivingCount > 0 &&
                    !preSyncOverlapVeto &&
                    (
                        (combinedVetoTexts.length === 0 && combinedVetoedLegs.length === 0 && combinedVetoedClaims.length === 0) ||
                        (p.criticVerdictApproved !== false && combinedVetoedLegs.length === 0 && initialPickCount <= finalSurvivingCount) ||
                        preSyncTargetedVetoLegs.length > 0
                    );
                finalAnalysis.criticApproved = resolveFinalCriticApproved(finalAnalysis, {
                    criticAuditFailed: false,
                    verificationSuccess: true,
                    verificationApproved: preSyncCleanPass,
                    criticVerdictApproved: p.criticVerdictApproved,
                    hadFullVeto: (initialPickCount > 0 || finalAnalysis.criticApproved === false) && hadVetoedLegs && finalSurvivingCount === 0,
                    hadDeterministicVetoes: !preSyncCleanPass && (hadVetoedLegs || combinedVetoTexts.length > 0 || combinedVetoedClaims.length > 0)
                });
            }
        }
    }

    if (p.coveredEventIds && p.coveredEventIds.length > 0 && Array.isArray(finalAnalysis?.picks)) {
        const originalCount = finalAnalysis.picks.length;
        finalAnalysis.picks = filterPicksByCoverage(finalAnalysis.picks, p.coveredEventIds, parsedHeaders);
        if (finalAnalysis.picks.length === 0 && originalCount > 0) {
            finalAnalysis.ui_title = 'Insufficient data';
            finalAnalysis.reason = 'no picks with specialist coverage';
            finalAnalysis.criticApproved = false;
            finalAnalysis.wageringPass = true;
        }
    }

    if (Array.isArray(finalAnalysis?.picks) && finalAnalysis.picks.length > 1) {
        finalAnalysis.picks = dedupePicksByDistinctEventId(finalAnalysis.picks, parsedHeaders, rawInput || task || headersText, undefined, {
            allowSameGame: (p as any)?.allowSameGame === true,
            ...(Array.isArray((p as any)?.sgpEventIds) ? { sgpEventIds: (p as any).sgpEventIds } : {})
        });
    }

    const isBettingVerificationWorkflow = Boolean(
        (settings as any)?.responseSchema === 'morning_judge' ||
        parsedHeaders.length > 0 ||
        (Array.isArray(p.specialistPicks) && p.specialistPicks.length > 0) ||
        typeof p.criticVerdictApproved === 'boolean' ||
        (Array.isArray(p.criticVetoes) && p.criticVetoes.length > 0) ||
        (Array.isArray(p.vetoedLegs) && p.vetoedLegs.length > 0) ||
        (Array.isArray(p.vetoedClaims) && p.vetoedClaims.length > 0) ||
        (Array.isArray(p.seatScorecards) && p.seatScorecards.some((sc: any) => (sc?.picksCount ?? 0) > 0 || sc?.verdict === 'veto' || typeof sc?.criticApproved === 'boolean')) ||
        p.hadProposedPicks === true ||
        (finalAnalysis && typeof finalAnalysis === 'object' && (
            'picks' in finalAnalysis ||
            'wageringPass' in finalAnalysis ||
            'criticApproved' in finalAnalysis ||
            'winProbHome' in finalAnalysis ||
            'win_prob_home' in finalAnalysis
        )) ||
        /\b(?:PICK\s+OUTPUT\s+CONTRACT|ALLOWED_PROPOSER_ROWS|wageringPass|criticApproved)\b/i.test(`${task || ''}\n${rawInput || ''}`)
    );

    const effectiveFinalPicksMissing = !Array.isArray(finalAnalysis?.picks) || finalAnalysis.picks.length === 0;
    if (
        isBettingVerificationWorkflow &&
        finalAnalysis &&
        typeof finalAnalysis === 'object' &&
        effectiveFinalPicksMissing &&
        !('winProbHome' in finalAnalysis || 'win_prob_home' in finalAnalysis) &&
        p.criticVerdictApproved !== false &&
        lifecycleResult?.criticAuditFailed !== true
    ) {
        const slateForHydrate = rawInput || task || headersText;
        const earlyCombinedVetoes = dedupeVetoMessages([
            ...(Array.isArray(p.criticVetoes) ? p.criticVetoes : []),
            ...(Array.isArray(lifecycleResult?.accumulatedVetoes) ? lifecycleResult.accumulatedVetoes : [])
        ]).filter(t => !isMissingPicksSchemaViolationFeedback(t));
        const earlyVetoedLegs = mergeVetoedLegTargets(p.vetoedLegs, lifecycleResult?.vetoedLegs);
        const isSideMismatchVeto = (text: unknown): boolean =>
            /side[\s_-]*mismatch|spread[\s_-]*(?:value|side|sign)?[\s_-]*mismatch|row[\s_-]*side[\s_-]*mismatch/i.test(String(text || ''));
        const onlySideMismatchVetoes =
            earlyCombinedVetoes.every((t) => isSideMismatchVeto(t)) &&
            earlyVetoedLegs.every((v) => isSideMismatchVeto(v.reason));
        if (lifecycleResult?.success !== false && onlySideMismatchVetoes) {
            const lateHydration = hydrateMissingPicksFromSpecialists(finalAnalysis, {
                specialistPicks: p.specialistPicks,
                compiledReportsText: effectiveCompiledReports,
                headers: parsedHeaders,
                slateText: slateForHydrate,
                vetoedLegs: earlyVetoedLegs,
                coveredEventIds: p.coveredEventIds,
                criticVerdictApproved: p.criticVerdictApproved,
                approvedRowIds: criticAllowlist
            });
            if (lateHydration.hydrated) {
                finalAnalysis.wageringPass = false;
                finalAnalysis.pass = false;
                finalAnalysis.criticApproved = true;
                if (Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
                    const evidenceForHydrate = [p.toolResults, lifecycleResult?.verifiedToolEvidence]
                        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
                        .join('\n\n');
                    enforceSteamAndPriceGuards(finalAnalysis, evidenceForHydrate, slateForHydrate, {
                        headers: parsedHeaders,
                        seatScorecards: p.seatScorecards
                    });
                    const lateCallerRuleset = parseCallerScorecardRuleset({
                        payload: p.callerScorecards,
                        rawText: slateForHydrate
                    });
                    if (lateCallerRuleset.hasScorecards && Array.isArray(finalAnalysis.picks) && finalAnalysis.picks.length > 0) {
                        enforceCallerScorecardGuardrails(finalAnalysis, lateCallerRuleset, {
                            headers: parsedHeaders,
                            slateText: slateForHydrate,
                            seatScorecards: p.seatScorecards
                        });
                    }
                }
            }
        }
    }

    if (isBettingVerificationWorkflow && finalAnalysis && typeof finalAnalysis === 'object') {
        if (!Array.isArray(finalAnalysis.picks)) {
            finalAnalysis.picks = [];
        }
        const vetoTextsForSync = dedupeVetoMessages([
            ...(Array.isArray(p.criticVetoes) ? p.criticVetoes : []),
            ...(Array.isArray(lifecycleResult?.accumulatedVetoes) ? lifecycleResult.accumulatedVetoes : []),
            ...(typeof lifecycleResult?.criticFeedback === 'string' && lifecycleResult.criticFeedback.trim()
                ? [lifecycleResult.criticFeedback.trim()]
                : [])
        ]);
        const vetoLegsForSync = mergeVetoedLegTargets(p.vetoedLegs, lifecycleResult?.vetoedLegs);
        const wasUnverifiedPass = finalAnalysis.verified === false && finalAnalysis.picks.length === 0;
        if (!wasUnverifiedPass) {
            syncCompilerProseWithFinalPicks(finalAnalysis, {
                initialPicks: initialPicksSnapshot,
                headers: parsedHeaders,
                slateText: rawInput || task || headersText,
                ...(vetoLegsForSync.length > 0 ? { vetoedLegs: vetoLegsForSync } : {}),
                ...(vetoTextsForSync.length > 0 ? { vetoTexts: vetoTextsForSync } : {}),
                ...(p.seatScorecards && p.seatScorecards.length > 0 ? { seatScorecards: p.seatScorecards } : {}),
                ...(finalAnalysis.criticApproved === false ? { criticApproved: false } : {})
            });
        } else {
            ensureRiskCriticVetoScorecard(finalAnalysis, {
                vetoReason: vetoTextsForSync[0] || 'Verification failed after exhausting retries.',
                seatScorecards: p.seatScorecards
            });
        }
        if (wasUnverifiedPass) {
            finalAnalysis.components = [];
            if (typeof finalAnalysis.summary === 'string' && finalAnalysis.summary.trim() && !/^\[unverified\]/i.test(finalAnalysis.summary.trim())) {
                finalAnalysis.summary = `[UNVERIFIED] ${finalAnalysis.summary.trim()}`;
            }
        }
        if (
            finalAnalysis._repaired === true &&
            finalAnalysis.picks.length === 0 &&
            (finalAnalysis.criticApproved === undefined ||
                finalAnalysis.wageringPass === undefined ||
                !Array.isArray(finalAnalysis.scorecards) ||
                finalAnalysis.scorecards.length === 0 ||
                CONTRADICTORY_RECOMMENDATION_PROSE_REGEX.test(String(finalAnalysis.summary || '')) ||
                CONTRADICTORY_RECOMMENDATION_PROSE_REGEX.test(String(finalAnalysis.analysis || '')))
        ) {
            const beforeVerifierFallback = snapshotSeatOutput(finalAnalysis);
            normalizeRepairedFallbackOutput(finalAnalysis, {
                reasons: vetoTextsForSync,
                vetoedLegs: vetoLegsForSync,
                seatScorecards: p.seatScorecards,
                initialPicks: initialPicksSnapshot,
                headers: parsedHeaders,
                slateText: rawInput || task || headersText,
                markUnverified: finalAnalysis.verified === false
            });
            await recordManagerChange('verifier_repaired_fallback', 'manager returned a repaired empty-pick reply with contradictory pass fields or prose', 'normalized the fallback to a consistent explicit pass with veto reasons', beforeVerifierFallback, snapshotSeatOutput(finalAnalysis));
        }
        const beforeVerifierReconcile = snapshotSeatOutput(finalAnalysis);
        sanitizeCompilerProposalOddsAndSummary(finalAnalysis);

        const isHydratedPassRecovery = Boolean(
            finalAnalysis.verification?.hydratedFromSpecialists === true &&
            finalAnalysis.picks.length > 0 &&
            finalAnalysis.verified === true
        );
        const nonSchemaVetoTextsForSync = vetoTextsForSync.filter(
            t => !isMissingPicksSchemaViolationFeedback(t) && !isProposerRowLockFeedback(t)
        );
        const finalDetVetoes = [
            ...(isHydratedPassRecovery ? nonSchemaVetoTextsForSync : vetoTextsForSync),
            ...vetoLegsForSync,
            ...(Array.isArray(p.vetoedClaims) ? p.vetoedClaims : []),
            ...(Array.isArray(lifecycleResult?.vetoedClaims) ? lifecycleResult.vetoedClaims : [])
        ];
        const reconcileRowMap = extractRowOptions([rawInput || task || headersText], parsedHeaders);
        const allTargetedVetoLegs = mergeVetoedLegTargets(
            vetoLegsForSync,
            extractVetoedLegTargets(nonSchemaVetoTextsForSync, parsedHeaders, reconcileRowMap)
        );
        const survivingOverlapVeto =
            allTargetedVetoLegs.length > 0 &&
            finalAnalysis.picks.some((pk: any) =>
                allTargetedVetoLegs.some((vl) => pickMatchesVetoedTarget(pk, vl, reconcileRowMap))
            );
        const repairedCleanPass =
            (lifecycleResult?.success === true || isHydratedPassRecovery) &&
            finalAnalysis.verified === true &&
            finalAnalysis.picks.length > 0 &&
            !survivingOverlapVeto &&
            (
                finalDetVetoes.length === 0 ||
                (p.criticVerdictApproved !== false && vetoLegsForSync.length === 0 && initialPicksSnapshot.length <= finalAnalysis.picks.length) ||
                allTargetedVetoLegs.length > 0
            );
        const preserveCleanSubsetPicks =
            lifecycleResult?.criticAuditFailed !== true &&
            initialPicksSnapshot.length > finalAnalysis.picks.length &&
            finalAnalysis.picks.length > 0 &&
            !survivingOverlapVeto;
        reconcileFinalVerdictAndPicks(finalAnalysis, {
            criticPass1Approved: p.criticVerdictApproved,
            criticVerdictApproved: p.criticVerdictApproved,
            deterministicVetoes: repairedCleanPass ? [] : finalDetVetoes,
            hadDeterministicVetoes:
                lifecycleResult?.criticAuditFailed === true ||
                (!isHydratedPassRecovery && lifecycleResult?.success === false) ||
                finalAnalysis.verified === false ||
                (!repairedCleanPass && finalDetVetoes.length > 0) ||
                (initialPicksSnapshot.length > 0 && finalAnalysis.picks.length === 0),
            hadFullVeto: initialPicksSnapshot.length > 0 && finalAnalysis.picks.length === 0,
            criticAuditFailed: lifecycleResult?.criticAuditFailed === true,
            approvedRowIds: criticAllowlist.length > 0 ? criticAllowlist : undefined,
            criticScorecard: p.criticScorecard,
            verificationSuccess: (lifecycleResult?.success !== false || isHydratedPassRecovery) && finalAnalysis.verified !== false,
            verificationApproved: repairedCleanPass,
            preserveCleanSubsetPicks,
            vetoTexts: isHydratedPassRecovery ? nonSchemaVetoTextsForSync : vetoTextsForSync,
            vetoedLegs: vetoLegsForSync,
            seatScorecards: p.seatScorecards,
            initialPicks: initialPicksSnapshot,
            proposedPicks: Array.isArray(p.specialistPicks) && p.specialistPicks.length > 0 ? p.specialistPicks : undefined,
            rowMap: reconcileRowMap,
            ...(typeof p.lossTwins === 'number' ? { lossTwins: p.lossTwins } : {}),
            ...(typeof p.winTwins === 'number' ? { winTwins: p.winTwins } : {})
        });
        if (finalAnalysis.picks.length === 0 && finalAnalysis.wageringPass === true) {
            stripContradictoryWagerProseOnPass(finalAnalysis);
        }
        await recordManagerChange('verifier_reconcile_final', 'manager verdict, picks, odds, or prose did not match verification, veto, or critic state', 'reconciled manager verdict and picks and cleaned unsupported proposal odds', beforeVerifierReconcile, snapshotSeatOutput(finalAnalysis));
    }

    recordRunDebugSeat((context as any)?.id, 'manager', {
        role: managerAgent.role,
        provider: String(managerAgent.provider),
        model: managerAgent.modelName,
        promptChars: effectiveDynamicPrompt.length,
        limitChars: getManagerContextTokenCeiling(managerAgent.provider, managerAgent.modelName) * 4,
        ...(p.toolResults ? { toolResultsSent: p.toolResults } : {}),
        outputDigest: formatRunDebugOutputDigest(finalAnalysis)
    });

    if (lifecycleResult?.computedRating && analysts.length > 0) {
        const isVerifiedSuccess = !finalAnalysis?.ui_title?.toLowerCase().includes("error");
        for (const analyst of analysts) {
            globalSpecialistProfiler.recordOutcome(analyst.role, {
                success: isVerifiedSuccess,
                qualityRating: lifecycleResult.computedRating
            });
        }
    }

    return {
        finalAnalysis,
        lifecycleResult,
        ...(memoryGuard.spentResult
            ? { reason: memoryGuard.spentResult.reason, memoryBudget: memoryGuard.budget }
            : {})
    };
}
