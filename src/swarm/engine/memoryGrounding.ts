import type { MemoryCortex } from '../memory.ts';
import type { ToolRegistry } from '../tools/index.ts';
import type { SwarmContext } from '../context.ts';
import type { SwarmEngineSettings } from '../types.ts';
import type {
    RetrievalContextEnvelope,
    SnapshotRef,
    TrustedRetrievalScope
} from './historyScope.ts';
import { utf8ByteLength } from './historyScope.ts';
import { getSupabaseConfig, fetchOnDemandSupabaseContext, type OnDemandSupabaseContext } from '../morning/supabase.ts';
import {
    getSupabaseReadOnlyConfig,
    readGameContextFromStore,
    MAX_PROMPT_HISTORY_BYTES,
    type GameContextStoreReadResult
} from '../morning/gameContext.ts';
import {
    capCortexMemoryBlock,
    containsLegacyContractBoilerplate,
    isSafeRetrievedBaseline,
    MAX_CORTEX_MEMORY_BLOCK_CHARS,
    MAX_MEMORY_SNIPPET_CHARS,
    STRATEGIC_PASS_RESULT_RE,
    truncateMemorySnippet
} from '../memory/memorySanitizer.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import { normalizeMemorySportToken } from '../memory/storage/types.ts';
import { normalizeDomain } from '../memory/tags.ts';
import { getAppProfile } from '../appProfiles.ts';

/** Shape of the contrastive post-mortem block returned by the memory cortex. */
type ContrastivePostMortems = { wins: any[]; losses: any[]; formattedBlock: string };
const EMPTY_CONTRASTIVE_POST_MORTEMS: ContrastivePostMortems = { wins: [], losses: [], formattedBlock: '' };

export const MAX_PUBLIC_LESSONS_PER_EVENT = 3;
export const MAX_LESSON_RULE_CHARS = 160;
export const MAX_LESSONS_PER_RETRIEVAL = 9;
export const DEFAULT_MEMORY_RETRIEVAL_LIMIT = 3;
export const DEFAULT_RUN_MEMORY_LESSON_LIMIT = MAX_LESSONS_PER_RETRIEVAL * 2;

/** S3c: one total lesson allowance shared by all seats in a run. */
export interface RunMemoryBudget {
    lessonLimit: number;
    usedLessons: number;
}

/**
 * S3a-S3c: per-seat memory budget. Each seat has its own allowance and may
 * reference one shared run budget for the total run lesson cap.
 */
export interface SeatMemoryBudget {
    seat: string;
    lessonLimit: number;
    retrievalLimit: number;
    usedLessons: number;
    usedRetrievals: number;
    runBudget?: RunMemoryBudget;
}

export function memoryLessonLimitForEvents(eventCount?: number): number {
    return Math.min(
        MAX_PUBLIC_LESSONS_PER_EVENT * Math.max(1, eventCount || 1),
        MAX_LESSONS_PER_RETRIEVAL
    );
}

export function createRunMemoryBudget(
    options: { lessonLimit?: number } = {}
): RunMemoryBudget {
    const requested = options.lessonLimit ?? DEFAULT_RUN_MEMORY_LESSON_LIMIT;
    return {
        lessonLimit: Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0,
        usedLessons: 0
    };
}

export function createSeatMemoryBudget(
    seat: string,
    options: {
        eventCount?: number;
        lessonLimit?: number;
        retrievalLimit?: number;
        runBudget?: RunMemoryBudget;
    } = {}
): SeatMemoryBudget {
    return {
        seat,
        lessonLimit: options.lessonLimit ?? memoryLessonLimitForEvents(options.eventCount),
        retrievalLimit: Math.max(0, options.retrievalLimit ?? DEFAULT_MEMORY_RETRIEVAL_LIMIT),
        usedLessons: 0,
        usedRetrievals: 0,
        ...(options.runBudget ? { runBudget: options.runBudget } : {})
    };
}

export interface CallerMemoryBudgetInput {
    memoryBudget?: SeatMemoryBudget | RunMemoryBudget;
    runBudget?: RunMemoryBudget;
    memoryCaller?: string;
    eventCount?: number;
}

function isSeatMemoryBudget(budget: SeatMemoryBudget | RunMemoryBudget): budget is SeatMemoryBudget {
    return 'seat' in budget || 'usedRetrievals' in budget;
}

/** S3d: let any memory caller pass one shared run budget, with or without a seat record. */
export function resolveCallerMemoryBudget(input: CallerMemoryBudgetInput): SeatMemoryBudget | undefined {
    const budgetInput = input.memoryBudget;
    const explicitRunBudget =
        input.runBudget ?? (budgetInput && !isSeatMemoryBudget(budgetInput) ? budgetInput : undefined);
    if (budgetInput && isSeatMemoryBudget(budgetInput)) {
        if (explicitRunBudget && !budgetInput.runBudget) {
            budgetInput.runBudget = explicitRunBudget;
        }
        return budgetInput;
    }
    if (!explicitRunBudget) return undefined;
    return createSeatMemoryBudget(input.memoryCaller || 'memory_grounding', {
        eventCount: input.eventCount,
        runBudget: explicitRunBudget
    });
}

export function recordSeatMemoryUse(
    budget: SeatMemoryBudget | undefined,
    use: { lessons?: number; retrievals?: number }
): void {
    if (!budget) return;
    const lessons = Math.max(0, Math.floor(use.lessons || 0));
    budget.usedLessons += lessons;
    if (lessons > 0 && budget.runBudget) {
        budget.runBudget.usedLessons += lessons;
    }
    budget.usedRetrievals += Math.max(0, Math.floor(use.retrievals || 0));
}

function remainingLessonCount(usedLessons: number, lessonLimit: number): number {
    const limit = Number.isFinite(lessonLimit) ? Math.max(0, Math.floor(lessonLimit)) : 0;
    const used = Number.isFinite(usedLessons) ? Math.max(0, Math.floor(usedLessons)) : 0;
    return Math.max(0, limit - used);
}

export function remainingRunMemoryLessons(budget: RunMemoryBudget | undefined): number | undefined {
    if (!budget) return undefined;
    return remainingLessonCount(budget.usedLessons, budget.lessonLimit);
}

export function remainingSeatMemoryLessons(budget: SeatMemoryBudget | undefined): number | undefined {
    if (!budget) return undefined;
    const seatRemaining = remainingLessonCount(budget.usedLessons, budget.lessonLimit);
    const runRemaining = remainingRunMemoryLessons(budget.runBudget);
    return runRemaining === undefined ? seatRemaining : Math.min(seatRemaining, runRemaining);
}

export function isSeatMemoryBudgetSpent(budget: SeatMemoryBudget | undefined): boolean {
    return remainingSeatMemoryLessons(budget) === 0;
}

export function reserveSeatMemoryLessons(
    budget: SeatMemoryBudget | undefined,
    requested: number
): number {
    const wanted = Math.max(0, Math.floor(requested || 0));
    if (!budget) return wanted;
    const remaining = remainingSeatMemoryLessons(budget);
    if (remaining === undefined) return 0;
    const granted = Math.min(wanted, remaining);
    if (granted <= 0) return 0;
    budget.usedLessons += granted;
    if (budget.runBudget) {
        budget.runBudget.usedLessons += granted;
    }
    return granted;
}

export function releaseSeatMemoryLessons(
    budget: SeatMemoryBudget | undefined,
    count: number
): void {
    if (!budget) return;
    const release = Math.max(0, Math.floor(count || 0));
    if (release <= 0) return;
    budget.usedLessons = Math.max(0, budget.usedLessons - release);
    if (budget.runBudget) {
        budget.runBudget.usedLessons = Math.max(0, budget.runBudget.usedLessons - release);
    }
}

export interface MemoryGroundingParams {
    memoryCortex?: MemoryCortex;
    task: string;
    data?: unknown;
    targetAppId: string;
    includeShared: boolean;
    bypassCache: boolean;
    qdrantUrl?: string;
    toolRegistry: ToolRegistry;
    context: SwarmContext;
    domain?: string;
    domains?: string[];
    disableMemoryRetrieval?: boolean;
    /** S4b: morning games get one bounded lesson read and no supplemental memory queries. */
    singleLessonRead?: boolean;
    settings?: SwarmEngineSettings;
    eventId?: string;
    eventIds?: string[];
    gameDate?: string;
    date?: string;
    sport?: string;
    entityIds?: string[];
    retrievalContext?: RetrievalContextEnvelope;
    snapshotRefs?: SnapshotRef[];
    retrievalScope?: TrustedRetrievalScope;
    preloadedGameContext?: GameContextStoreReadResult;
    triageMode?: 'two-hop' | 'legacy';
    curatedDossierActive?: boolean;
    allowParlay?: boolean;
    /** S3a-S3c: optional per-seat budget with shared run cap; lesson limits are enforced, retrieval limit is not. */
    memoryBudget?: SeatMemoryBudget | RunMemoryBudget;
    /** S3d: shared run budget for callers without a seat record. */
    runBudget?: RunMemoryBudget;
    /** S3d: label used in the spent-budget log line for a caller budget. */
    memoryCaller?: string;
}

export interface MemoryGroundingResult {
    historicalContext: string;
    actionPlanBypassedQdrant: boolean;
    gameContextResult?: GameContextStoreReadResult;
    /**
     * P9b: graded win/loss twins that the cortex returned for this setup. The critic audit
     * needs both counts, so the live call site can pass them into the loss-twin gate.
     */
    contrastiveTwinCounts?: { wins: number; losses: number };
    /** S3a: the budget passed in, with counts from this grounding call. */
    memoryBudget?: SeatMemoryBudget;
    /** S3b: set when grounding stops early without reading lessons. */
    reason?: string;
}

function spentSeatMemoryResult(budget: SeatMemoryBudget): MemoryGroundingResult {
    const runInfo = budget.runBudget
        ? ` runUsedLessons=${budget.runBudget.usedLessons} runLessonLimit=${budget.runBudget.lessonLimit}`
        : '';
    console.warn(
        `[MemoryGrounding] lesson_limit_reached seat=${budget.seat} usedLessons=${budget.usedLessons} lessonLimit=${budget.lessonLimit}${runInfo}`
    );
    return {
        historicalContext: '',
        actionPlanBypassedQdrant: false,
        memoryBudget: budget,
        reason: 'lesson_limit_reached'
    };
}

export interface CallerMemoryBudgetGuard {
    budget?: SeatMemoryBudget;
    spentResult?: MemoryGroundingResult;
}

/** S3d: shared budget guard for non-retrieval callers. Logs once and returns the no-lessons shape. */
export function guardCallerMemoryBudget(input: CallerMemoryBudgetInput): CallerMemoryBudgetGuard {
    const budget = resolveCallerMemoryBudget(input);
    if (!budget) return {};
    if (isSeatMemoryBudgetSpent(budget)) {
        return { budget, spentResult: spentSeatMemoryResult(budget) };
    }
    return { budget };
}

function formatBoundedLessonRule(item: any): string {
    const rawCandidate = String(item?.rule || item?.reason || item?.resultSummary || item?.content || JSON.stringify(item))
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const cleaned = truncateMemorySnippet(rawCandidate, Math.min(MAX_LESSON_RULE_CHARS, MAX_MEMORY_SNIPPET_CHARS));
    return cleaned || rawCandidate.slice(0, MAX_LESSON_RULE_CHARS);
}

const SPECIFIC_SPORT_QUERY_REGEX = /\b(?:nfl|nba|nhl|mlb|ncaaf|ncaab|wnba|football|basketball|hockey|baseball|cfb|cbb)\b/i;
const SPECIFIC_MARKET_QUERY_REGEX = /\b(?:spread|moneyline|ml|total|over\/under|puckline|totals)\b/i;

/** A caller-supplied domain (e.g. "c++") must never become a RegExp syntax error. */
function escapeRegexToken(token: string): string {
    return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsToken(text: string, token: string): boolean {
    return new RegExp(`\\b${escapeRegexToken(token)}\\b`, 'i').test(text);
}

/**
 * Enriches generic prompts (e.g. "what's the best 3 leg parlay to place today?") with active
 * domain/sport & market keywords (e.g. "ncaaf nhl parlay spread moneyline") so dense and sparse
 * HybridCortex retrieval matches stored domain lessons instead of falling below threshold.
 */
export function buildEnrichedCortexQuery(
    task: string,
    options: {
        domains?: string[];
        sport?: string;
        allowParlay?: boolean;
        data?: unknown;
    }
): string {
    const baseTask = String(task || '').trim();
    const domainTokens: string[] = [];
    const seen = new Set<string>();
    const addToken = (tok: string) => {
        const clean = tok.trim().toLowerCase();
        if (!clean || clean === 'multi' || clean === 'multi-sport' || clean === 'general' || seen.has(clean)) return;
        seen.add(clean);
        domainTokens.push(clean);
    };

    for (const d of options.domains || []) {
        // Domain is stored with the odds-API key; query text uses the short token.
        addToken(normalizeMemorySportToken(normalizeDomain(d)));
    }
    if (options.sport) {
        addToken(normalizeMemorySportToken(options.sport));
    }
    if (domainTokens.length === 0 && options.data) {
        const parsed = parseGameHeaders(options.data);
        for (const h of parsed) {
            if (h.sport) addToken(normalizeMemorySportToken(normalizeDomain(h.sport)));
        }
    }

    const hasSportInQuery = SPECIFIC_SPORT_QUERY_REGEX.test(baseTask);
    const hasMarketInQuery = SPECIFIC_MARKET_QUERY_REGEX.test(baseTask);
    const isGeneric = !hasSportInQuery || !hasMarketInQuery;
    if (!isGeneric && domainTokens.every(d => containsToken(baseTask, d))) {
        return baseTask;
    }

    const extra: string[] = [];
    for (const d of domainTokens) {
        if (!containsToken(baseTask, d)) {
            extra.push(d);
        }
    }
    if ((options.allowParlay || domainTokens.length > 1) && !/\bparlay\b/i.test(baseTask)) {
        extra.push('parlay');
    }
    if (!hasMarketInQuery) {
        extra.push('spread', 'moneyline', 'total');
    }

    if (extra.length === 0) return baseTask;
    return baseTask ? `${baseTask} ${extra.join(' ')}` : extra.join(' ');
}

async function revalidateLessonsWithSqlFacts(
    lessons: any[],
    asOfIso: string | undefined,
    fetchFn: typeof fetch = fetch
): Promise<any[]> {
    if (lessons.length === 0) return lessons;
    // TEN-12: only the DuelOdds profile may read DuelOdds lesson facts.
    if (!getAppProfile(lessons[0]?.originApp || lessons[0]?.appId).capabilities.dueloddsContext) {
        return lessons;
    }
    const readCfg = getSupabaseReadOnlyConfig();
    if (!readCfg) return lessons;

    const lessonIds = lessons
        .map((l) => String(l?.id || l?.lesson_id || '').trim())
        .filter(Boolean);
    if (lessonIds.length === 0) return lessons;

    try {
        const inList = lessonIds.map((id) => encodeURIComponent(id)).join(',');
        const filters = [
            `app_id=eq.duelodds`,
            `visibility=eq.public`,
            `lesson_id=in.(${inList})`
        ];
        if (asOfIso) {
            filters.push(`available_at=lte.${encodeURIComponent(asOfIso)}`);
        }
        const res = await fetchFn(
            `${readCfg.supabaseUrl}/rest/v1/app_lesson_facts?${filters.join('&')}&select=lesson_id,app_id,visibility,available_at,updated_at`,
            {
                method: 'GET',
                headers: {
                    apikey: readCfg.supabasePublishableKey,
                    Authorization: `Bearer ${readCfg.supabasePublishableKey}`,
                    Accept: 'application/json'
                }
            }
        );
        if (!res.ok) return lessons;
        const rows = await res.json().catch((): unknown => null);
        if (!Array.isArray(rows) || rows.length === 0) {
            return lessons;
        }
        const asOfMs = asOfIso ? Date.parse(asOfIso) : undefined;
        const validIds = new Set<string>();
        for (const r of rows) {
            if (!r || typeof r !== 'object') continue;
            if (r.app_id !== 'duelodds' || r.visibility !== 'public') continue;
            if (asOfMs !== undefined) {
                const availMs = r.available_at ? Date.parse(String(r.available_at)) : Number.NaN;
                const updMs = r.updated_at ? Date.parse(String(r.updated_at)) : availMs;
                if (!Number.isFinite(availMs) || availMs > asOfMs || (Number.isFinite(updMs) && updMs > asOfMs)) {
                    continue;
                }
            }
            if (typeof r.lesson_id === 'string' && r.lesson_id.trim()) {
                validIds.add(r.lesson_id.trim());
            }
        }
        return lessons.filter((l) => {
            const lid = String(l?.id || l?.lesson_id || '').trim();
            return validIds.has(lid);
        });
    } catch {
        return lessons;
    }
}

export async function resolveMemoryGrounding(
    p: MemoryGroundingParams
): Promise<MemoryGroundingResult> {
    const {
        memoryCortex,
        task,
        targetAppId,
        includeShared,
        bypassCache,
        qdrantUrl,
        toolRegistry,
        context
    } = p;

    const scope = p.retrievalScope;
    const trustedAppId = scope?.callerAppId || targetAppId;
    // Server-side profile for this tenant. Request settings cannot change it.
    const appProfile = getAppProfile(trustedAppId);
    const readDomain = p.domain || p.settings?.domain;
    const explicitEntities = scope?.entityIds?.length
        ? scope.entityIds
        : p.entityIds || (p.settings as any)?.entityIds;
    const explicitEvents = scope?.eventIds?.length
        ? scope.eventIds
        : p.eventIds || (p.eventId ? [p.eventId] : undefined);
    const callerMemoryBudget = resolveCallerMemoryBudget({
        memoryBudget: p.memoryBudget,
        runBudget: p.runBudget,
        memoryCaller: p.memoryCaller,
        eventCount: explicitEvents?.length
    });
    if (callerMemoryBudget && isSeatMemoryBudgetSpent(callerMemoryBudget)) {
        return spentSeatMemoryResult(callerMemoryBudget);
    }
    const inferredDomainsFromEvents = (() => {
        if (Array.isArray(p.domains) && p.domains.length > 0) {
            return Array.from(new Set(p.domains.map((d) => normalizeDomain(String(d || ''))).filter(Boolean)));
        }
        const evList = Array.isArray(explicitEvents) ? explicitEvents : [];
        const sports = new Set<string>();
        for (const eid of evList) {
            const lower = String(eid || '').trim().toLowerCase();
            if (lower.startsWith('college-football') || lower.startsWith('ncaaf')) sports.add('ncaaf');
            else if (lower.startsWith('mens-college-basketball') || lower.startsWith('college-basketball') || lower.startsWith('ncaab')) sports.add('ncaab');
            else if (lower.startsWith('wnba-')) sports.add('wnba');
            else if (lower.startsWith('nba-')) sports.add('nba');
            else if (lower.startsWith('nfl-')) sports.add('nfl');
            else if (lower.startsWith('nhl-')) sports.add('nhl');
            else if (lower.startsWith('mlb-')) sports.add('mlb');
        }
        if (p.data) {
            for (const h of parseGameHeaders(p.data)) {
                if (h.sport) sports.add(normalizeDomain(h.sport));
            }
        }
        if (sports.size > 0) {
            return Array.from(sports);
        }
        return undefined;
    })();
    const effectiveDomain =
        inferredDomainsFromEvents && inferredDomainsFromEvents.length > 1
            ? 'multi-sport'
            : (readDomain ? normalizeDomain(readDomain) : inferredDomainsFromEvents?.[0]);
    const isAllowParlay = Boolean(
        p.allowParlay === true ||
            (p.settings as any)?.allowParlay === true ||
            scope?.purpose === 'parlay' ||
            (p.data && typeof p.data === 'object' && (p.data as any).allowParlay === true) ||
            (typeof p.data === 'string' && /"allowParlay"\s*:\s*true\b/i.test(p.data))
    );
    const isMultiDomainOrParlay = Boolean(
        isAllowParlay ||
            (inferredDomainsFromEvents && inferredDomainsFromEvents.length > 1) ||
            (Array.isArray(p.domains) && p.domains.length > 1) ||
            String(readDomain || '').trim().toLowerCase() === 'multi-sport' ||
            String(effectiveDomain || '').trim().toLowerCase() === 'multi-sport'
    );
    const appliedDomains = (() => {
        const base = Array.from(
            new Set(
                (inferredDomainsFromEvents && inferredDomainsFromEvents.length > 0
                    ? inferredDomainsFromEvents
                    : effectiveDomain
                      ? [effectiveDomain]
                      : []
                ).map((d) => normalizeMemorySportToken(normalizeDomain(String(d))))
            )
        );
        if (isMultiDomainOrParlay && !base.includes('multi')) {
            base.push('multi');
        }
        return base;
    })();
    const effectiveSport = scope?.sport || p.sport;
    const effectiveAsOf = scope?.asOf;
    const disableMemoryRetrieval = Boolean(
        p.disableMemoryRetrieval || (p.settings as any)?.disableMemoryRetrieval
    );

    let gameContextResult: GameContextStoreReadResult | undefined = p.preloadedGameContext;
    if (
        !disableMemoryRetrieval &&
        !gameContextResult &&
        scope &&
        (scope.usesContextStore || scope.groups.length > 0)
    ) {
        const readCfg = getSupabaseReadOnlyConfig();
        if (readCfg) {
            gameContextResult = await readGameContextFromStore(readCfg, scope);
        } else if (scope.usesContextStore) {
            gameContextResult = {
                status: 'store_not_ready',
                reason: 'missing_readonly_key',
                detail: 'Read-only publishable Supabase key is not configured'
            };
        }
    }

    const snapshotHashKey =
        gameContextResult?.status === 'ok'
            ? gameContextResult.results
                  .map((r) => `${r.event_id}:${r.content_hash || 'none'}`)
                  .join('|')
            : undefined;

    const hasScopeConstraints = Boolean(
        scope?.hasExplicitRetrievalContext ||
            effectiveAsOf ||
            (explicitEvents && explicitEvents.length > 0) ||
            (explicitEntities && explicitEntities.length > 0) ||
            effectiveSport ||
            snapshotHashKey
    );

    const scopedActionPlanKey = hasScopeConstraints
        ? [
              trustedAppId,
              effectiveAsOf || '',
              effectiveSport || '',
              ...(explicitEvents || []),
              ...(explicitEntities || []),
              snapshotHashKey || ''
          ]
              .filter(Boolean)
              .join('|')
        : trustedAppId;

    let historicalContext = '';
    let actionPlanBypassedQdrant = false;
    let contrastiveTwinCounts: { wins: number; losses: number } | undefined;

    if (memoryCortex) {
        try {
            const planLookup: any = bypassCache || p.singleLessonRead
                ? { hit: false }
                : await memoryCortex.lookupActionPlan(task, scopedActionPlanKey);
            if (planLookup.hit && planLookup.actionPlan) {
                actionPlanBypassedQdrant = true;
                context.addEvent({
                    agentRole: 'Semantic Action Cache Interceptor',
                    action: 'Action Plan Cache Hit (Qdrant Bypassed)',
                    modelName: 'Local/ActionPlanCache',
                    prompt: `Action Plan hit for '${task.slice(0, 80)}' (similarity: ${planLookup.similarity?.toFixed(4)}, latency: ${planLookup.latencyMs}ms)`,
                    output: {
                        planId: planLookup.actionPlan.id,
                        intent: planLookup.actionPlan.intent,
                        entities: planLookup.actionPlan.entities,
                        toolExecutionSteps: planLookup.actionPlan.toolExecutionSteps,
                        qdrantBypassed: true,
                        latencySavedMs: 43
                    },
                    durationMs: Math.max(1, Math.round(planLookup.latencyMs))
                });

                const dynamicStart = Date.now();
                const liveExecutionResults = await memoryCortex.getActionPlanCache().executeLivePlan(
                    planLookup.actionPlan,
                    async (toolName, params) => toolRegistry.execute(toolName, params)
                );

                context.addEvent({
                    agentRole: 'Semantic Action Cache Interceptor',
                    action: 'Dynamic Live Data Fetch Completed',
                    modelName: 'Local/ActionPlanCache',
                    prompt: `Dynamically executed ${planLookup.actionPlan.toolExecutionSteps.length} live tool steps (fresh live odds)`,
                    output: liveExecutionResults,
                    durationMs: Math.max(1, Date.now() - dynamicStart)
                });

                historicalContext =
                    `[Action Plan Cache Hit - 45ms Qdrant Bypassed]: Intent='${planLookup.actionPlan.intent}', Entities=${JSON.stringify(planLookup.actionPlan.entities)}\n` +
                    `Dynamic Live Tool Outputs (Fresh Live Odds):\n` +
                    liveExecutionResults.map((r) => `[Tool: ${r.tool}]: ${JSON.stringify(r.result)}`).join('\n');
            }
        } catch {
            // Action plan cache lookup failed; fall back to standard Qdrant
        }

        if (!actionPlanBypassedQdrant) {
            let reservedLessons = 0;
            let reservedLessonBudget: SeatMemoryBudget | undefined;
            try {
                if (callerMemoryBudget && isSeatMemoryBudgetSpent(callerMemoryBudget)) {
                    return spentSeatMemoryResult(callerMemoryBudget);
                }
                const cortexName = qdrantUrl ? 'Qdrant/HybridCortex' : 'Local/InMemoryCortex';
                const effectiveIncludeShared = hasScopeConstraints ? false : includeShared;
                const effectivePublicOnly = hasScopeConstraints || appProfile.memory.publicLessons;
                const maxLessonsCap = memoryLessonLimitForEvents(explicitEvents?.length);
                const remainingLessons = remainingSeatMemoryLessons(callerMemoryBudget);
                const lessonReadLimit =
                    remainingLessons === undefined
                        ? maxLessonsCap
                        : Math.min(maxLessonsCap, remainingLessons);

                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Targeted Cortex Retrieval',
                    modelName: cortexName,
                    prompt: `Retrieving historical baseline constraints (appId='${trustedAppId}', includeShared=${effectiveIncludeShared})...`
                });

                const scopedDomains =
                    appliedDomains.length > 0
                        ? appliedDomains
                        : undefined;

                const scopedQueryOpts = {
                    appId: trustedAppId,
                    domain: effectiveDomain,
                    ...(scopedDomains && scopedDomains.length > 0 ? { domains: scopedDomains } : {}),
                    ...(isAllowParlay ? { allowParlay: true } : {}),
                    sport: effectiveSport,
                    entityIds: explicitEntities,
                    eventIds: explicitEvents,
                    asOf: effectiveAsOf,
                    includeShared: effectiveIncludeShared,
                    publicOnly: effectivePublicOnly,
                    snapshotHash: snapshotHashKey
                };

                const cortexSearchQuery = buildEnrichedCortexQuery(task, {
                    domains: appliedDomains,
                    sport: effectiveSport,
                    allowParlay: isAllowParlay || isMultiDomainOrParlay,
                    data: p.data
                });

                if (typeof (memoryCortex as any).resetTelemetryState === 'function') {
                    (memoryCortex as any).resetTelemetryState();
                }

                const countRetrievalCall = <T>(run: () => Promise<T>): Promise<T> => {
                    recordSeatMemoryUse(callerMemoryBudget, { retrievals: 1 });
                    return run();
                };

                let lessonReadCap = lessonReadLimit;
                if (!disableMemoryRetrieval && callerMemoryBudget) {
                    reservedLessons = reserveSeatMemoryLessons(callerMemoryBudget, lessonReadLimit);
                    if (reservedLessons === 0) {
                        return spentSeatMemoryResult(callerMemoryBudget);
                    }
                    reservedLessonBudget = callerMemoryBudget;
                    lessonReadCap = reservedLessons;
                }

                const [rawRetrieved, exemplars, contrastive]: [
                    any[],
                    string,
                    ContrastivePostMortems
                ] = disableMemoryRetrieval
                    ? [[], '', EMPTY_CONTRASTIVE_POST_MORTEMS]
                    : await Promise.all([
                          countRetrievalCall((): Promise<any[]> =>
                              memoryCortex
                                  .retrieve(cortexSearchQuery, scopedQueryOpts, lessonReadCap)
                                  .catch((): any[] => [])
                          ),
                          p.singleLessonRead
                              ? Promise.resolve('')
                              : countRetrievalCall((): Promise<string> =>
                                    memoryCortex
                                        .retrieveExemplars(cortexSearchQuery, {
                                            ...scopedQueryOpts,
                                            limit: 2,
                                            minRating: 0.7
                                        })
                                        .catch(() => '')
                                ),
                          p.singleLessonRead || typeof (memoryCortex as any).retrieveContrastivePostMortems !== 'function'
                              ? Promise.resolve(EMPTY_CONTRASTIVE_POST_MORTEMS)
                              : countRetrievalCall((): Promise<ContrastivePostMortems> =>
                                    (memoryCortex as any)
                                        .retrieveContrastivePostMortems(cortexSearchQuery, {
                                            ...scopedQueryOpts,
                                            limit: 3
                                        })
                                        .catch(() => EMPTY_CONTRASTIVE_POST_MORTEMS)
                                )
                      ]);

                const revalidatedRetrieved =
                    !disableMemoryRetrieval &&
                    (scope?.optionalContext?.includes('lessons') || appProfile.capabilities.dueloddsContext)
                        ? await revalidateLessonsWithSqlFacts(rawRetrieved, effectiveAsOf)
                        : rawRetrieved;

                const retrieved = revalidatedRetrieved
                    .filter((m: any) => isSafeRetrievedBaseline(m))
                    .slice(0, lessonReadCap);
                if (reservedLessonBudget) {
                    releaseSeatMemoryLessons(reservedLessonBudget, reservedLessons - retrieved.length);
                    reservedLessonBudget = undefined;
                }

                // P9b: read-only twin counts for the loss-twin gate. No vector writes.
                contrastiveTwinCounts = {
                    wins: Array.isArray(contrastive?.wins) ? contrastive.wins.length : 0,
                    losses: Array.isArray(contrastive?.losses) ? contrastive.losses.length : 0
                };

                const sanitizeFormattedSection = (rawSection: string): string => {
                    if (!rawSection || typeof rawSection !== 'string') return '';
                    const trimmed = rawSection.trim();
                    if (!trimmed) return '';
                    const chunks = trimmed.split(/\r?\n\r?\n+/);
                    const safeChunks: string[] = [];
                    let hasBodyContent = false;
                    for (const chunk of chunks) {
                        const filteredLines = chunk
                            .split(/\r?\n/)
                            .map((line) => {
                                if (!line.trim()) return '';
                                if (containsLegacyContractBoilerplate(line)) return '';
                                if (/^\s*\+\s*\[Win/i.test(line) && STRATEGIC_PASS_RESULT_RE.test(line)) {
                                    return '';
                                }
                                return line.length > MAX_MEMORY_SNIPPET_CHARS
                                    ? `${line.slice(0, MAX_MEMORY_SNIPPET_CHARS - 3).trimEnd()}...`
                                    : line;
                            })
                            .filter(Boolean);
                        const firstFilteredLine = filteredLines[0];
                        if (firstFilteredLine === undefined) continue;
                        const isBannerOnly =
                            filteredLines.length === 1 &&
                            /^\[Contrastive Episodic Memory/i.test(firstFilteredLine);
                        const isSectionHeaderOnly =
                            filteredLines.length === 1 &&
                            (/^(?:VALIDATED WINNING PATTERNS:|GRADED LOSS POST-MORTEMS)/i.test(firstFilteredLine) ||
                                isBannerOnly);
                        if (isBannerOnly) {
                            safeChunks.push(firstFilteredLine);
                        } else if (!isSectionHeaderOnly) {
                            hasBodyContent = true;
                            safeChunks.push(filteredLines.join('\n'));
                        }
                    }
                    if (!hasBodyContent) return '';
                    return safeChunks.join('\n\n');
                };

                const safeExemplars = sanitizeFormattedSection(exemplars);
                const safeContrastiveBlock = sanitizeFormattedSection(contrastive?.formattedBlock || '');

                const baselineBlock =
                    retrieved.length > 0
                        ? `Retrieved ${retrieved.length} relevant historical baselines from memory:\n` +
                          retrieved
                              .map(
                                  (m: any, idx: number) =>
                                      `[Baseline ${idx + 1}]: ${formatBoundedLessonRule(m)}`
                              )
                              .join('\n')
                        : (!safeExemplars && !safeContrastiveBlock
                            ? 'Vector Cortex connected. No prior matching historical baselines found for this domain.'
                            : '');

                const cortexMemoryParts: string[] = [];
                if (baselineBlock) cortexMemoryParts.push(baselineBlock);
                if (safeExemplars) cortexMemoryParts.push(`High-Quality Exemplars from Past Runs:\n${safeExemplars}`);
                if (safeContrastiveBlock) cortexMemoryParts.push(safeContrastiveBlock);

                historicalContext = capCortexMemoryBlock(
                    cortexMemoryParts.filter(Boolean).join('\n\n'),
                    MAX_CORTEX_MEMORY_BLOCK_CHARS
                );

                // Inject validated immutable game context snapshot block if available
                let contextStoreInjected = false;
                if (gameContextResult?.status === 'ok' && gameContextResult.formattedBlock) {
                    if (String(p.data || '').includes('[IMMUTABLE GAME CONTEXT SNAPSHOTS')) {
                        contextStoreInjected = true;
                    } else {
                        const currentBytes = utf8ByteLength(historicalContext);
                        const storeBytes = utf8ByteLength(gameContextResult.formattedBlock);
                        if (currentBytes + storeBytes <= MAX_PROMPT_HISTORY_BYTES) {
                            historicalContext += `\n\n${gameContextResult.formattedBlock}`;
                        } else {
                            // Prioritize immutable game context within the 6000-byte history budget
                            historicalContext = gameContextResult.formattedBlock;
                        }
                        contextStoreInjected = true;
                    }
                }

                // On-demand Supabase pull for DuelOdds / sports workflows when not already populated by context store or runMorningSlate
                // Disabled in two-hop / curatedDossier mode so stale Supabase snapshots never contradict COMPACT SLATE or get_market_movement.
                const supaCfg = getSupabaseConfig();
                const isTwoHopOrCurated =
                    p.triageMode === 'two-hop' ||
                    Boolean(p.curatedDossierActive) ||
                    (typeof p.data === 'string' && p.data.includes('=== COMPACT SLATE ==='));
                const alreadyHasSupabaseContext =
                    contextStoreInjected ||
                    task.includes('[SUPABASE LIVE MARKET STEAM') ||
                    String(p.data || '').includes('[SUPABASE LIVE MARKET STEAM');
                // TEN-12/TEN-15: never infer DuelOdds ownership from keywords.
                // Only the profile capability allows a DuelOdds Supabase pull.
                const isSportsOrDuelOdds = appProfile.capabilities.dueloddsContext;

                if (!disableMemoryRetrieval && !alreadyHasSupabaseContext && !isTwoHopOrCurated && isSportsOrDuelOdds) {
                    if (!supaCfg) {
                        console.warn(
                            '[MemoryGrounding] sports/duelodds task without Supabase config; on-demand pull skipped'
                        );
                        const suffix = '[DUELODDS SUPABASE ON-DEMAND] supabase_not_configured';
                        const maxBase = Math.max(0, MAX_CORTEX_MEMORY_BLOCK_CHARS - suffix.length - 2);
                        const cappedBase = capCortexMemoryBlock(historicalContext, maxBase);
                        historicalContext = cappedBase ? `${cappedBase}\n\n${suffix}` : suffix;
                    } else {
                        const onDemand = await fetchOnDemandSupabaseContext(supaCfg, {
                            task,
                            data: p.data,
                            eventId: p.eventId,
                            eventIds: explicitEvents,
                            gameDate: p.gameDate || scope?.date || p.date,
                            sport: effectiveSport,
                            asOf: effectiveAsOf,
                            limit: 6
                        }).catch((err: any): OnDemandSupabaseContext => ({
                            judgments: [],
                            lineSnapshots: [],
                            formattedBlock: '',
                            error: 'slim_pull_failed' as const,
                            detail: String(err?.message || err)
                        }));
                        if (onDemand.formattedBlock) {
                            historicalContext += `\n\n${onDemand.formattedBlock}`;
                        } else if (onDemand.error) {
                            console.warn(
                                `[MemoryGrounding] on-demand pull ${onDemand.error}: ${onDemand.detail || ''}`
                            );
                        }
                    }
                }

                const telemetryState = typeof (memoryCortex as any).getTelemetryState === 'function'
                    ? (memoryCortex as any).getTelemetryState()
                    : { collectionName: null, embedModel: null, embedError: null, qdrantError: null, topRawScore: null };
                const collectionPointCount =
                    !disableMemoryRetrieval &&
                    !p.singleLessonRead &&
                    typeof (memoryCortex as any).getCollectionPointCount === 'function'
                        ? await (memoryCortex as any).getCollectionPointCount(trustedAppId).catch((): number | null => null)
                        : null;
                const embedError = telemetryState.embedError || null;
                const qdrantError = telemetryState.qdrantError || null;
                const cortexStatus: 'Success' | 'Empty' | 'Error' = (embedError || qdrantError)
                    ? 'Error'
                    : (retrieved.length === 0 && !safeExemplars && !safeContrastiveBlock ? 'Empty' : 'Success');
                const cortexSummary = {
                    status: cortexStatus,
                    recordsFound: retrieved.length,
                    exemplarsIncluded: Boolean(safeExemplars),
                    contrastiveWins: contrastive?.wins?.length || 0,
                    contrastiveLosses: contrastive?.losses?.length || 0,
                    collectionName: telemetryState.collectionName,
                    embedModel: telemetryState.embedModel,
                    collectionPointCount,
                    appliedDomains,
                    searchQuery: cortexSearchQuery,
                    scoreThreshold: null as number | null,
                    topRawScore: telemetryState.topRawScore ?? null,
                    embedError,
                    qdrantError,
                    message: historicalContext
                };

                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Cortex Retrieval Complete',
                    prompt: 'Retrieval completed',
                    modelName: cortexName,
                    output: {
                        ...cortexSummary,
                        cortexSummary
                    },
                    durationMs: 12
                });
            } catch (err: any) {
                if (reservedLessonBudget) {
                    releaseSeatMemoryLessons(reservedLessonBudget, reservedLessons);
                    reservedLessonBudget = undefined;
                }
                let errorMessage = err.message || String(err);
                if (
                    errorMessage.includes("Unexpected token '<'") ||
                    errorMessage.includes('is not valid JSON')
                ) {
                    errorMessage =
                        'The Qdrant URL provided returned an HTML web page instead of JSON. Ensure you use the Cluster REST Endpoint URL (e.g. https://xyz.cloud.qdrant.tech:6333) and not the dashboard URL.';
                }

                context.addEvent({
                    agentRole: 'System Orchestrator',
                    action: 'Cortex Retrieval Failed',
                    prompt: 'Retrieval failed',
                    modelName: 'Cortex/Fallback',
                    error: `Memory retrieval error: ${errorMessage}`,
                    durationMs: 0
                });
                historicalContext =
                    'Failed to retrieve baselines from memory. Proceeding without historical context.';
            }
        }
    } else if (gameContextResult?.status === 'ok' && gameContextResult.formattedBlock) {
        historicalContext = gameContextResult.formattedBlock;
    }

    return {
        historicalContext,
        actionPlanBypassedQdrant,
        ...(gameContextResult ? { gameContextResult } : {}),
        ...(contrastiveTwinCounts ? { contrastiveTwinCounts } : {}),
        ...(callerMemoryBudget ? { memoryBudget: callerMemoryBudget } : {})
    };
}
