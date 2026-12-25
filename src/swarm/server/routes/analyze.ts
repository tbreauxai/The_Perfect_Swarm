import type { Hono } from 'hono';
import { executeSwarmWorkflow, SwarmEngine, type SwarmWorkflowParams } from '../../engine/index.ts';
import { MemoryCortex } from '../../memory/index.ts';
import { prependCalibrationToData } from '../../feedback/probabilityCalibration.ts';
import { handleSwarmSse } from '../streaming.ts';
import {
    globalRunLimiter,
    runLimitResponse,
    createRunAbort,
    isFullBoardPagedRun,
    RUN_LIMIT_RETRY_AFTER_SECONDS
} from '../runLimits.ts';
import { isAbortError } from '../../utils/abort.ts';

/** A backtest slate is an operator tool, not a batch import. */
export const MAX_BACKTEST_SLATE = 25;
import type { ServerRouteContext } from './types.ts';
import {
    resolveEnvironment,
    isDebugCorrelationEnabled,
    buildEdgeSettings,
    resolveAppIds,
    hydrateAppOutcomes,
    sanitizeClientSettings,
    sanitizeAgent,
    serializeSwarmResult,
    handleServerError,
    refuseUnreadyAnalysts
} from './helpers.ts';
import { SwarmContext } from '../../context.ts';
import { globalAsyncJobs, wantsAsync, newJobId } from '../asyncJobs.ts';
import { getSupabaseConfig, fetchOnDemandSupabaseContext } from '../../morning/supabase.ts';
import {
    isAfternoonMorningBaseEnabled,
    fetchAfternoonMorningRecords,
    buildAfternoonPromptFromContext
} from '../../morning/afternoonBase.ts';
import { isAfternoonSeatScopeEnabled } from '../../engine/seatScope.ts';
import { isAfternoonCriticLegScopeEnabled } from '../../engine/criticLegScope.ts';
import { resolveCortexForRequest } from '../tenantCortex.ts';
import { buildDefaultAgents } from '../../morning/index.ts';
import { isSlimSwarmRequest, validateSlimSwarmRequest, slimIdsStubData, isSeedManifestRequest, validateSeedManifestRequest, seedManifestStubData, type SeedManifest } from '../slimPayload.ts';
import { type ToolRegistry } from '../../tools/index.ts';
import { createToolRegistryForApp, getAppProfile, profileSettings, type AppProfile } from '../../appProfiles.ts';
import { requireTenant } from '../tenant.ts';
import { resolveTrustedRetrievalScope, type TrustedRetrievalScope } from '../../engine/historyScope.ts';
import {
    getSupabaseReadOnlyConfig,
    readGameContextFromStore,
    verifyAndAttachJudgmentProvenance,
    type GameContextStoreReadResult
} from '../../morning/gameContext.ts';

/** TEN-09: one message shape for every closed game-context path. */
const GAME_CONTEXT_DISABLED = 'Game context disabled for this app';

function emitHistoryContextObservabilityLog(
    route: 'analyze' | 'stream',
    scope: TrustedRetrievalScope,
    storeRead: GameContextStoreReadResult
): void {
    const summary: Record<string, unknown> = {
        route,
        callerAppId: scope.callerAppId,
        requestId: scope.requestId || null,
        purpose: scope.purpose || null,
        asOf: scope.asOf,
        groupCount: scope.groups.length,
        eventCount: scope.eventIds.length,
        storeStatus: storeRead.status
    };
    if (storeRead.status === 'ok') {
        summary.readyCount = storeRead.results.filter((r) => r.status === 'ready').length;
        summary.partialCount = storeRead.results.filter((r) => r.status === 'partial').length;
        summary.unavailableCount = storeRead.results.filter((r) => r.status === 'unavailable').length;
        summary.allReadyForSlim = storeRead.allReadyForSlim;
        summary.resolvedEventIds = storeRead.results.map((r) => r.event_id);
        summary.canonicalIdResolved = storeRead.results.some(
            (r) => !scope.eventIds.includes(r.event_id)
        );
    } else {
        summary.reason = 'reason' in storeRead ? storeRead.reason : storeRead.error;
        summary.resolvedEventIds = [];
        summary.canonicalIdResolved = false;
    }
    summary.tools_called = ['read_game_context_v1'];
    console.info('[HistoryContextReader]', JSON.stringify(summary));
}

type FinalizedAnalyzeResult =
    | { ok: true; result: any }
    | { ok: false; reason: string; message: string };

/** Explicit predicate keeps narrowing in the d.ts build where strictNullChecks is off. */
function isFinalizedAnalyzeFailure(
    finalized: FinalizedAnalyzeResult
): finalized is { ok: false; reason: string; message: string } {
    return finalized.ok === false;
}

/**
 * Same result post-processing for synchronous and async analyze runs:
 * attach/verify single-event context provenance, then stamp SeedManifest fields.
 */
function finalizeAnalyzeResult(
    result: any,
    opts: {
        preloadedGameContext?: GameContextStoreReadResult;
        isSeedManifest: boolean;
        candidateId?: string;
    }
): FinalizedAnalyzeResult {
    const { preloadedGameContext, isSeedManifest, candidateId } = opts;
    const singlePreloadedRow =
        preloadedGameContext?.status === 'ok' ? preloadedGameContext.results[0] : undefined;

    if (
        preloadedGameContext?.status === 'ok' &&
        preloadedGameContext.results.length === 1 &&
        singlePreloadedRow !== undefined &&
        result?.finalAnalysis &&
        typeof result.finalAnalysis === 'object'
    ) {
        const singleEventId = singlePreloadedRow.event_id;
        const analysisObj = result.finalAnalysis as Record<string, unknown>;
        const prov = verifyAndAttachJudgmentProvenance(
            {
                event_id:
                    typeof analysisObj.event_id === 'string' && analysisObj.event_id.trim()
                        ? analysisObj.event_id
                        : singleEventId,
                ...analysisObj
            },
            preloadedGameContext.byEventId
        );
        if (!prov.ok) {
            return { ok: false, reason: prov.reason, message: prov.message };
        }
        result.finalAnalysis = prov.judgment;
    }

    if (isSeedManifest && result?.finalAnalysis && typeof result.finalAnalysis === 'object') {
        if (!result.finalAnalysis.candidate_id) {
            result.finalAnalysis.candidate_id = candidateId;
        }
        if (!result.finalAnalysis.tools_called) {
            result.finalAnalysis.tools_called = Array.isArray(result.tools_called) ? result.tools_called : [];
        }
    }

    return { ok: true, result };
}


type AfternoonMorningBaseMetrics = NonNullable<SwarmWorkflowParams['afternoonMorningBase']>;

export function mergeAfternoonMorningBaseData(
    data: string | undefined,
    formattedBlock: string | undefined,
    morningPrompt: string
): { data: string; promptCharsBefore: number; promptCharsAfter: number } {
    const rawData = String(data ?? '');
    const block = String(formattedBlock ?? '');
    // `data` normally carries the stub plus the full formatted game-context block. The morning
    // base replaces that block, so strip it before appending to avoid keeping both copies.
    const legacyData = (block && rawData.includes(block)
        ? rawData.replace(block, '')
        : rawData
    ).trimEnd();
    const promptCharsBefore = legacyData.length + block.length;
    const promptCharsAfter = legacyData.length + morningPrompt.length;
    return {
        data: legacyData ? `${legacyData}\n\n${morningPrompt}` : morningPrompt,
        promptCharsBefore,
        promptCharsAfter
    };
}

/**
 * AFTERNOON_MORNING_BASE: replaces the full context feed in the prompt with the compact
 * morning-record list (one line per priced game + delta blocks for moved games only).
 * Returns null when the flag is off or no stored morning records are available, leaving
 * the existing afternoon path untouched.
 */
async function applyAfternoonMorningBase(opts: {
    env: Record<string, any>;
    data: unknown;
    preloadedGameContext?: GameContextStoreReadResult;
    date?: string;
    eventIds?: string[];
    fetchFn?: typeof fetch;
}): Promise<{ data: string; metrics: AfternoonMorningBaseMetrics; liveBoardData: string } | null> {
    if (!isAfternoonMorningBaseEnabled(opts.env)) return null;
    const storeRead = opts.preloadedGameContext;
    if (!storeRead || storeRead.status !== 'ok' || storeRead.results.length === 0 || typeof opts.data !== 'string') {
        return null;
    }
    const cfg = getSupabaseConfig(opts.env);
    if (!cfg) return null;
    try {
        const date = opts.date || storeRead.results[0]?.game_date;
        const eventIds = opts.eventIds && opts.eventIds.length > 0
            ? opts.eventIds
            : storeRead.results.map((r) => r.event_id);
        const morningRecords = await fetchAfternoonMorningRecords(cfg, {
            date,
            eventIds,
            fetchFn: opts.fetchFn
        });
        if (morningRecords.size === 0) return null;
        const built = buildAfternoonPromptFromContext({
            storeRead,
            morningRecords,
            asOf: storeRead.asOf,
            boardData: opts.data
        });
        const merged = mergeAfternoonMorningBaseData(opts.data, storeRead.formattedBlock, built.prompt);
        return {
            data: merged.data,
            liveBoardData: opts.data,
            metrics: {
                promptCharsBefore: merged.promptCharsBefore,
                promptCharsAfter: merged.promptCharsAfter,
                slateGames: storeRead.results.length,
                gamesIncluded: built.gamesIncluded,
                movedGames: built.movedGames
            }
        };
    } catch {
        return null;
    }
}

/** Slim-v1: pull by eventIds before workflow; 422 slim_pull_* for DuelOdds fallback/proxy retry. */
async function resolveSlimOrReject(
    body: any,
    scope?: TrustedRetrievalScope,
    env?: Record<string, any>,
    fetchFn: typeof fetch = fetch,
    routeName: 'analyze' | 'stream' = 'analyze',
    allowDuelOddsContext = true
): Promise<
    | {
          ok: true;
          task: string;
          data: string;
          eventIds: string[];
          date: string;
          sport: string;
          storeRead?: GameContextStoreReadResult;
      }
    | { ok: false; status: 400 | 403 | 422; error: string; reason?: string }
> {
    if (isSeedManifestRequest(body)) {
        const manifestErr = validateSeedManifestRequest(body);
        if (manifestErr) {
            return { ok: false, status: 400, error: manifestErr, reason: 'invalid_seed_manifest' };
        }
        return {
            ok: true,
            task: body.task || `Analyze candidate ${body.candidate_id} for ${body.market_type || 'game'}`,
            data: seedManifestStubData(body),
            eventIds: [body.game_id],
            date: '',
            sport: body.sport
        };
    }
    // TEN-09: both the store read below and the on-demand fallback are DuelOdds
    // capabilities. A generic app must fetch no game context on either path.
    if (!allowDuelOddsContext) {
        return { ok: false, status: 403, error: GAME_CONTEXT_DISABLED, reason: 'forbidden_app' };
    }
    const useStoreForSlim = Boolean(
        scope &&
            (scope.usesContextStore ||
                scope.purpose === 'parlay' ||
                scope.purpose === 'bet-chat' ||
                scope.requiredContext.length > 0 ||
                scope.snapshotRefs.length > 0 ||
                (scope.hasExplicitRetrievalContext && scope.purpose !== 'morning'))
    );

    if (useStoreForSlim && scope) {
        const readCfg = getSupabaseReadOnlyConfig(env);
        const storeRead = await readGameContextFromStore(readCfg, scope, fetchFn);
        emitHistoryContextObservabilityLog(routeName, scope, storeRead);
        const requiresContextStore =
            scope.purpose === 'parlay' ||
            scope.purpose === 'bet-chat' ||
            scope.requiredContext.length > 0 ||
            scope.snapshotRefs.length > 0 ||
            (scope.hasExplicitRetrievalContext && scope.purpose !== 'morning');

        if (storeRead.status === 'invalid_scope') {
            return {
                ok: false,
                status: 400,
                error: storeRead.error,
                reason: 'invalid_retrieval_scope'
            };
        }

        if (
            storeRead.status !== 'ok' ||
            !storeRead.allReadyForSlim ||
            Object.keys(storeRead.missingRequiredSectionsByEvent).length > 0
        ) {
            if (requiresContextStore) {
                return {
                    ok: false,
                    status: 422,
                    error: 'slim_pull_failed',
                    reason: 'slim_context_ineligible'
                };
            }
        } else {
            const effectiveDate = scope.date || scope.groups[0]?.date || String(body.date || '');
            const effectiveSport = scope.sport || scope.groups[0]?.sport || String(body.sport || '');
            let data = slimIdsStubData({
                payload: 'slim-v1',
                task: body.task,
                date: effectiveDate,
                sport: effectiveSport,
                eventIds: scope.eventIds
            });
            if (storeRead.formattedBlock) {
                data = `${data}\n\n${storeRead.formattedBlock}`;
            }
            return {
                ok: true,
                task: body.task,
                data,
                eventIds: scope.eventIds,
                date: effectiveDate,
                sport: effectiveSport,
                storeRead
            };
        }
    }

    const bad = validateSlimSwarmRequest(body);
    if (bad) return { ok: false, status: 422, error: bad.startsWith('slim_pull_') ? bad : `slim_pull_failed: ${bad}` };
    const eventIds = body.eventIds.map((id: string) => String(id).trim()).filter(Boolean);
    const cfg = getSupabaseConfig();
    const hasExplicitAsOf =
        body?.asOf !== undefined || body?.retrievalContext?.asOf !== undefined;
    const pull = await fetchOnDemandSupabaseContext(
        cfg,
        {
            task: body.task,
            eventIds,
            gameDate: body.date,
            sport: body.sport,
            ...(hasExplicitAsOf && scope?.asOf ? { asOf: scope.asOf } : {}),
            limit: Math.min(25, Math.max(eventIds.length * 2, 8)),
            requireHits: true
        },
        fetchFn
    );
    if (pull.error === 'slim_pull_empty') {
        return { ok: false, status: 422, error: 'slim_pull_empty' };
    }
    if (pull.error) {
        // supabase_not_configured | unfiltered_refused | slim_pull_failed → agreed failed token
        return { ok: false, status: 422, error: 'slim_pull_failed' };
    }
    if (!pull.formattedBlock && pull.judgments.length === 0 && pull.lineSnapshots.length === 0) {
        return { ok: false, status: 422, error: 'slim_pull_empty' };
    }
    // Fail-closed: every requested ID needs judgment OR snapshot grounding (never ungrounded success).
    const hitIds = new Set<string>(
        [
            ...pull.judgments.map((j: any) => String(j?.event_id || '')),
            ...pull.lineSnapshots.map((r: any) => String(r?.event_id || ''))
        ].filter(Boolean)
    );
    const missing = eventIds.filter((id: string) => !hitIds.has(id));
    if (missing.length) {
        console.warn(`[SlimV1] slim_pull_empty: missing evidence for ${missing.join(',')}`);
        return { ok: false, status: 422, error: 'slim_pull_empty' };
    }
    let data = slimIdsStubData(body);
    if (pull.formattedBlock) {
        data = `${data}\n\n${pull.formattedBlock}`;
    }
    return { ok: true, task: body.task, data, eventIds, date: body.date, sport: body.sport };
}

export function registerAnalyzeRoutes(app: Hono, ctx: ServerRouteContext): void {
    const { defaultSettings, defaultAi, defaultCortex, swarmBodyLimit } = ctx;

    app.all('/api/swarm/stream', swarmBodyLimit, async (c) => {
        let params: SwarmWorkflowParams;
        try {
            const env = resolveEnvironment(c);
            const edgeSettings = buildEdgeSettings(env);

            const { callerAppId, originApp } = resolveAppIds(c, defaultSettings);
            const tenant = requireTenant(c, ctx.defaultSettings?.appId);
            if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
            const profile: AppProfile = getAppProfile(tenant.appId);
            if (!profile.capabilities.stream) {
                return c.json({ error: 'Stream disabled for this app', reason: 'forbidden_app', appId: tenant.appId }, 403);
            }
            // P1: the cortex follows the caller, not the boot default.
            const tenantCortex = resolveCortexForRequest(tenant.appId, defaultSettings.appId, defaultCortex, defaultAi);

            if (c.req.method === 'POST') {
                const body = await c.req.json().catch(() => ({}));
                if (body.cortex || body.memoryCortex || body.defaultAi) {
                    return c.json({ error: 'Server-controlled parameter rejected', reason: 'forbidden_setting' }, 400);
                }
                const url = new URL(c.req.url);
                const requestBypass =
                    Boolean(body?.bypassCache) ||
                    url.searchParams.get('cache-bypass') === '1' ||
                    url.searchParams.get('nocache') === '1' ||
                    c.req.header('cache-bypass') === '1' ||
                    c.req.header('x-cache-bypass') === '1' ||
                    c.req.header('nocache') === '1' ||
                    body?.['cache-bypass'] === 1 ||
                    body?.['cache-bypass'] === '1' ||
                    body?.nocache === 1 ||
                    body?.nocache === '1';
                const isSeedManifest = isSeedManifestRequest(body);
                if (isSeedManifest) {
                    const manifestErr = validateSeedManifestRequest(body);
                    if (manifestErr) {
                        return c.json({ error: manifestErr, reason: 'invalid_seed_manifest' }, 400);
                    }
                    (c as any).set?.('candidate_id', body.candidate_id);
                    if (body.game_id) {
                        (c as any).set?.('event_id', body.game_id);
                    }
                }
                const hasExplicitScopeFields =
                    body.retrievalContext !== undefined ||
                    body.snapshotRefs !== undefined ||
                    body.asOf !== undefined ||
                    body.entityIds !== undefined;
                if (hasExplicitScopeFields) {
                    const earlyScope = resolveTrustedRetrievalScope({
                        body,
                        callerAppId,
                        defaultAppId: defaultSettings.appId
                    });
                    if (!earlyScope.ok) {
                        return c.json({ error: earlyScope.error, reason: earlyScope.reason }, earlyScope.status);
                    }
                }
                let task = body.task;
                let data = body.data;
                let slimMeta: { eventIds?: string[]; date?: string; sport?: string } = {};
                let preloadedGameContext: GameContextStoreReadResult | undefined;
                let afternoonMorningBase: AfternoonMorningBaseMetrics | undefined;
                let afternoonLiveBoardData: string | undefined;
                const isSlimRequest = isSlimSwarmRequest(body) || body?.payload === 'slim-v1';
                if (isSeedManifest) {
                    task = body.task || `Analyze candidate ${body.candidate_id} for ${body.market_type || 'game'}`;
                    data = seedManifestStubData(body);
                    slimMeta = { eventIds: [body.game_id], sport: body.sport };
                } else if (isSlimRequest) {
                    // TEN-09: slim-v1 always pulls game context (store or on-demand).
                    if (!profile.capabilities.dueloddsContext) {
                        return c.json(
                            { error: GAME_CONTEXT_DISABLED, reason: 'forbidden_app', appId: tenant.appId },
                            403
                        );
                    }
                    const slimScope = resolveTrustedRetrievalScope({
                        body,
                        callerAppId,
                        defaultAppId: defaultSettings.appId
                    });
                    const candidateSlim = slimScope.ok
                        ? {
                              ...body,
                              date: body.date ?? slimScope.scope.date ?? slimScope.scope.groups[0]?.date,
                              sport: body.sport ?? slimScope.scope.sport ?? slimScope.scope.groups[0]?.sport,
                              eventIds: body.eventIds ?? slimScope.scope.eventIds
                          }
                        : body;
                    if (!isSlimSwarmRequest(candidateSlim)) {
                        if (!slimScope.ok) {
                            return c.json({ error: slimScope.error, reason: slimScope.reason }, slimScope.status);
                        }
                        return c.json({ error: 'slim_pull_failed', payload: 'slim-v1' }, 422);
                    }
                    const slim = await resolveSlimOrReject(
                        candidateSlim,
                        slimScope.ok ? slimScope.scope : undefined,
                        env,
                        fetch,
                        'stream',
                        profile.capabilities.dueloddsContext
                    );
                    if (slim.ok === false) {
                        if (slim.status === 400) {
                            return c.json(
                                { error: slim.error, ...(slim.reason ? { reason: slim.reason } : {}) },
                                400
                            );
                        }
                        return c.json(
                            {
                                error: slim.error,
                                payload: 'slim-v1',
                                ...(slim.reason ? { reason: slim.reason } : {})
                            },
                            slim.status
                        );
                    }
                    task = slim.task;
                    data = slim.data;
                    slimMeta = { eventIds: slim.eventIds, date: slim.date, sport: slim.sport };
                    preloadedGameContext = slim.storeRead;
                } else if (!body.task || body.data === undefined) {
                    return c.json({ error: 'Missing required parameter: task and data' }, 400);
                }
                const scopeCheck = resolveTrustedRetrievalScope({
                    body:
                        body.retrievalContext !== undefined
                            ? body
                            : {
                                  ...body,
                                  ...(isSeedManifest
                                      ? {
                                            eventIds: [body.game_id],
                                            sport: body.sport
                                        }
                                      : {}),
                                  ...(slimMeta.eventIds && !body.eventIds ? { eventIds: slimMeta.eventIds } : {}),
                                  ...(slimMeta.date && !body.date ? { date: slimMeta.date } : {}),
                                  ...(slimMeta.sport && !body.sport ? { sport: slimMeta.sport } : {})
                              },
                    callerAppId,
                    defaultAppId: defaultSettings.appId
                });
                if (!scopeCheck.ok) {
                    return c.json({ error: scopeCheck.error, reason: scopeCheck.reason }, scopeCheck.status);
                }

                if (!isSlimRequest && scopeCheck.scope.usesContextStore) {
                    // TEN-09: the non-slim game-context read is DuelOdds-only.
                    if (!profile.capabilities.dueloddsContext) {
                        return c.json(
                            { error: GAME_CONTEXT_DISABLED, reason: 'forbidden_app', appId: tenant.appId },
                            403
                        );
                    }
                    const storeRead = await readGameContextFromStore(
                        getSupabaseReadOnlyConfig(env),
                        scopeCheck.scope
                    );
                    preloadedGameContext = storeRead;
                    emitHistoryContextObservabilityLog('stream', scopeCheck.scope, storeRead);

                    if (storeRead.status === 'invalid_scope') {
                        return c.json(
                            {
                                error: storeRead.error,
                                reason: 'invalid_retrieval_scope',
                                detail: storeRead.detail
                            },
                            400
                        );
                    }
                    if (scopeCheck.scope.requiredContext.length > 0) {
                        if (storeRead.status === 'outage') {
                            return c.json(
                                { error: 'history_context_read_failed', detail: storeRead.detail },
                                503
                            );
                        }
                        if (storeRead.status === 'store_not_ready') {
                            return c.json(
                                {
                                    error: 'history_context_unavailable',
                                    reason: storeRead.reason,
                                    detail: storeRead.detail
                                },
                                422
                            );
                        }
                        if (
                            storeRead.status === 'ok' &&
                            Object.keys(storeRead.missingRequiredSectionsByEvent).length > 0
                        ) {
                            return c.json(
                                {
                                    error: 'history_context_unavailable',
                                    missingRequiredSections: storeRead.missingRequiredSectionsByEvent
                                },
                                422
                            );
                        }
                    }
                    if (
                        !isAfternoonMorningBaseEnabled(env) &&
                        storeRead.status === 'ok' &&
                        storeRead.formattedBlock &&
                        typeof data === 'string' &&
                        body.settings?.disableMemoryRetrieval
                    ) {
                        data = `${data}\n\n${storeRead.formattedBlock}`;
                    }
                }

                if (
                    isAfternoonMorningBaseEnabled(env) &&
                    !isSeedManifest &&
                    body.metadata?.source !== 'duelodds-morning-judgment' &&
                    (body.settings as any)?.responseSchema !== 'morning_judge'
                ) {
                    const applied = await applyAfternoonMorningBase({
                        env,
                        data,
                        preloadedGameContext,
                        date: scopeCheck.scope.date ?? slimMeta.date,
                        eventIds: scopeCheck.scope.eventIds.length > 0 ? scopeCheck.scope.eventIds : slimMeta.eventIds
                    });
                    if (applied) {
                        data = applied.data;
                        afternoonMorningBase = applied.metrics;
                        afternoonLiveBoardData = applied.liveBoardData;
                    } else if (
                        preloadedGameContext?.status === 'ok' &&
                        preloadedGameContext.formattedBlock &&
                        typeof data === 'string' &&
                        body.settings?.disableMemoryRetrieval
                    ) {
                        data = `${data}\n\n${preloadedGameContext.formattedBlock}`;
                    }
                }

                if (body.callerScorecards !== undefined && (typeof body.callerScorecards !== 'object' || body.callerScorecards === null || Array.isArray(body.callerScorecards))) {
                    return c.json({ error: 'Invalid callerScorecards: must be a structured object', reason: 'invalid_caller_scorecards' }, 400);
                }
                if (body.metadata) {
                    console.log('[SwarmServer Stream Metadata]:', body.metadata);
                }
                const sanitizedSettings = sanitizeClientSettings(body.settings, edgeSettings, {
                    ...defaultSettings,
                    ...profileSettings(profile)
                });
                sanitizedSettings.appId = originApp;
                delete sanitizedSettings.userId;
                delete sanitizedSettings.ownerId;
                delete sanitizedSettings.visibility;
                delete sanitizedSettings.ownership;
                if (Array.isArray(body.agents)) {
                    sanitizedSettings.agents = body.agents.map(sanitizeAgent);
                }
                hydrateAppOutcomes(originApp);

                params = {
                    task,
                    ...(typeof body.userPrompt === 'string' && body.userPrompt.trim() ? { userPrompt: body.userPrompt.trim() } : {}),
                    data: prependCalibrationToData(data, originApp),
                    originApp,
                    callerAppId,
                    domain: body.domain || body.settings?.domain || profile.domain,
                    settings: sanitizedSettings,
                    defaultAi,
                    cortex: tenantCortex,
                    memoryCortex: tenantCortex,
                    profile,
                    tools: isSeedManifest
                        ? createToolRegistryForApp(profile, body.available_tools)
                        : createToolRegistryForApp(profile, body.tools),
                    enableDeepAnalysis: body.enableDeepAnalysis,
                    forceFullSwarm: body.forceFullSwarm,
                    speculativeParallel: body.speculativeParallel,
                    maxSpeculativeConcurrency: body.maxSpeculativeConcurrency,
                    complexityOverride: body.complexityOverride,
                    bypassCache: requestBypass,
                    ...(typeof body.scorecardMode === 'boolean' ? { scorecardMode: body.scorecardMode } : {}),
                    triageMode: body.triageMode,
                    domains: Array.isArray(body.domains) ? body.domains : undefined,
                    ...(typeof body.allowParlay === 'boolean' || scopeCheck.scope.purpose === 'parlay'
                        ? { allowParlay: body.allowParlay ?? scopeCheck.scope.purpose === 'parlay' }
                        : {}),
                    ...(typeof body.allowSameGame === 'boolean' ? { allowSameGame: body.allowSameGame } : {}),
                    ...(Array.isArray(body.sgpEventIds)
                        ? { sgpEventIds: body.sgpEventIds.filter((id: unknown) => typeof id === 'string') }
                        : {}),
                    eventIds: isSeedManifest ? [body.game_id] : (scopeCheck.scope.eventIds.length > 0 ? scopeCheck.scope.eventIds : slimMeta.eventIds),
                    date: scopeCheck.scope.date ?? slimMeta.date,
                    sport: isSeedManifest ? body.sport : (scopeCheck.scope.sport ?? slimMeta.sport),
                    entityIds: scopeCheck.scope.entityIds.length > 0 ? scopeCheck.scope.entityIds : undefined,
                    retrievalContext: scopeCheck.retrievalContext,
                    snapshotRefs: scopeCheck.snapshotRefs,
                    retrievalScope: scopeCheck.scope,
                    ...(body.callerScorecards ? { callerScorecards: body.callerScorecards } : {}),
                    ...(preloadedGameContext ? { preloadedGameContext } : {}),
                    ...(afternoonLiveBoardData ? { afternoonLiveBoardData } : {}),
                    ...(afternoonMorningBase ? { afternoonMorningBase } : {}),
                    ...(isAfternoonSeatScopeEnabled(env) && (body.settings as any)?.responseSchema !== 'morning_judge' && !isSeedManifest ? { afternoonSeatScope: true } : {}),
                    ...(isAfternoonCriticLegScopeEnabled(env) && (body.settings as any)?.responseSchema !== 'morning_judge' && !isSeedManifest ? { afternoonCriticLegScope: true } : {}),
                    ...(isSeedManifest
                        ? {
                              seedManifest: body,
                              candidateId: body.candidate_id,
                              marketType: body.market_type,
                              pricing: body.pricing,
                              flags: body.flags
                          }
                        : {})
                } as SwarmWorkflowParams;
            } else if (c.req.method === 'GET') {
                const url = new URL(c.req.url);
                const task = url.searchParams.get('task') || '';
                const data = url.searchParams.get('data');
                if (!task || data === null) {
                    return c.json({ error: 'Missing required parameter: task and data' }, 400);
                }
                const domain = url.searchParams.get('domain') || undefined;
                const getScope = resolveTrustedRetrievalScope({
                    body: {},
                    callerAppId,
                    defaultAppId: defaultSettings.appId
                });
                const getSettings = sanitizeClientSettings({ domain }, edgeSettings, defaultSettings);
                getSettings.appId = originApp;
                hydrateAppOutcomes(originApp);
                const getBypass =
                    url.searchParams.get('cache-bypass') === '1' ||
                    url.searchParams.get('nocache') === '1' ||
                    c.req.header('cache-bypass') === '1' ||
                    c.req.header('x-cache-bypass') === '1' ||
                    c.req.header('nocache') === '1';
                const getUserPrompt = url.searchParams.get('userPrompt')?.trim();
                params = {
                    task,
                    ...(getUserPrompt ? { userPrompt: getUserPrompt } : {}),
                    data: prependCalibrationToData(data, originApp),
                    originApp,
                    callerAppId,
                    domain,
                    settings: getSettings,
                    defaultAi,
                    cortex: resolveCortexForRequest(originApp, defaultSettings.appId, defaultCortex, defaultAi),
                    bypassCache: getBypass,
                    ...(getScope.ok ? { retrievalScope: getScope.scope } : {})
                };
            } else {
                return c.json({ error: 'Method Not Allowed' }, 405);
            }

            // A run that cannot seat one analyst is a client configuration fault.
            // Refuse it here, before it takes a run slot.
            const analystRefusal = refuseUnreadyAnalysts(c, (params as any).settings);
            if (analystRefusal) return analystRefusal;

            const runAppId = params.callerAppId || originApp || defaultSettings.appId || 'perfect-swarm';
            const runProfile = params.profile || getAppProfile(runAppId);
            const releaseRun = globalRunLimiter.tryAcquire(runAppId, runProfile.limits.maxConcurrentRuns);
            if (!releaseRun) {
                return runLimitResponse(c, runAppId, runProfile.limits.maxConcurrentRuns);
            }
            try {
                // The SSE handler owns the run signal (client disconnect and deadline).
                return await handleSwarmSse(c, params, releaseRun);
            } catch (err) {
                releaseRun();
                throw err;
            }
        } catch (err: any) {
            return handleServerError('Stream', err, c);
        }
    });

    app.post('/api/swarm/analyze', swarmBodyLimit, async (c) => {
        try {
            const env = resolveEnvironment(c);
            const edgeSettings = buildEdgeSettings(env);
            const body = await c.req.json().catch(() => ({}));
            const url = new URL(c.req.url);
            const requestBypass =
                Boolean(body?.bypassCache) ||
                url.searchParams.get('cache-bypass') === '1' ||
                url.searchParams.get('nocache') === '1' ||
                c.req.header('cache-bypass') === '1' ||
                c.req.header('x-cache-bypass') === '1' ||
                c.req.header('nocache') === '1' ||
                body?.['cache-bypass'] === 1 ||
                body?.['cache-bypass'] === '1' ||
                body?.nocache === 1 ||
                body?.nocache === '1';
            const { callerAppId, originApp } = resolveAppIds(c, defaultSettings);
            const tenant = requireTenant(c, ctx.defaultSettings?.appId);
            if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
            const profile: AppProfile = getAppProfile(tenant.appId);
            if (!profile.capabilities.analyze) {
                return c.json({ error: 'Analyze disabled for this app', reason: 'forbidden_app', appId: tenant.appId }, 403);
            }
            // P1: the cortex follows the caller, not the boot default.
            const tenantCortex = resolveCortexForRequest(tenant.appId, defaultSettings.appId, defaultCortex, defaultAi);
            if (body.cortex || body.memoryCortex || body.defaultAi) {
                return c.json({ error: 'Server-controlled parameter rejected', reason: 'forbidden_setting' }, 400);
            }
            const isSeedManifest = isSeedManifestRequest(body);
            if (isSeedManifest) {
                const manifestErr = validateSeedManifestRequest(body);
                if (manifestErr) {
                    return c.json({ error: manifestErr, reason: 'invalid_seed_manifest' }, 400);
                }
                (c as any).set?.('candidate_id', body.candidate_id);
                if (body.game_id) {
                    (c as any).set?.('event_id', body.game_id);
                }
            }
            const hasExplicitScopeFields =
                body.retrievalContext !== undefined ||
                body.snapshotRefs !== undefined ||
                body.asOf !== undefined ||
                body.entityIds !== undefined;
            if (hasExplicitScopeFields) {
                const earlyScope = resolveTrustedRetrievalScope({
                    body,
                    callerAppId,
                    defaultAppId: defaultSettings.appId
                });
                if (!earlyScope.ok) {
                    return c.json({ error: earlyScope.error, reason: earlyScope.reason }, earlyScope.status);
                }
            }
            let task = body.task;
            let data = body.data;
            let slimMeta: { eventIds?: string[]; date?: string; sport?: string } = {};
            let preloadedGameContext: GameContextStoreReadResult | undefined;
            let afternoonMorningBase: AfternoonMorningBaseMetrics | undefined;
            let afternoonLiveBoardData: string | undefined;
            const isSlimRequest = isSlimSwarmRequest(body) || body?.payload === 'slim-v1';
            if (isSeedManifest) {
                task = body.task || `Analyze candidate ${body.candidate_id} for ${body.market_type || 'game'}`;
                data = seedManifestStubData(body);
                slimMeta = { eventIds: [body.game_id], sport: body.sport };
            } else if (isSlimRequest) {
                // TEN-09: slim-v1 always pulls game context (store or on-demand).
                if (!profile.capabilities.dueloddsContext) {
                    return c.json(
                        { error: GAME_CONTEXT_DISABLED, reason: 'forbidden_app', appId: tenant.appId },
                        403
                    );
                }
                const slimScope = resolveTrustedRetrievalScope({
                    body,
                    callerAppId,
                    defaultAppId: defaultSettings.appId
                });
                const candidateSlim = slimScope.ok
                    ? {
                          ...body,
                          date: body.date ?? slimScope.scope.date ?? slimScope.scope.groups[0]?.date,
                          sport: body.sport ?? slimScope.scope.sport ?? slimScope.scope.groups[0]?.sport,
                          eventIds: body.eventIds ?? slimScope.scope.eventIds
                      }
                    : body;
                if (!isSlimSwarmRequest(candidateSlim)) {
                    if (!slimScope.ok) {
                        return c.json({ error: slimScope.error, reason: slimScope.reason }, slimScope.status);
                    }
                    return c.json({ error: 'slim_pull_failed', payload: 'slim-v1' }, 422);
                }
                const slim = await resolveSlimOrReject(
                    candidateSlim,
                    slimScope.ok ? slimScope.scope : undefined,
                    env,
                    fetch,
                    'analyze',
                    profile.capabilities.dueloddsContext
                );
                if (slim.ok === false) {
                    if (slim.status === 400) {
                        return c.json(
                            { error: slim.error, ...(slim.reason ? { reason: slim.reason } : {}) },
                            400
                        );
                    }
                    return c.json(
                        {
                            error: slim.error,
                            payload: 'slim-v1',
                            ...(slim.reason ? { reason: slim.reason } : {})
                        },
                        slim.status
                    );
                }
                task = slim.task;
                data = slim.data;
                slimMeta = { eventIds: slim.eventIds, date: slim.date, sport: slim.sport };
                preloadedGameContext = slim.storeRead;
            } else if (!body.task || body.data === undefined) {
                return c.json({ error: 'Missing required parameter: task and data' }, 400);
            }
            const scopeCheck = resolveTrustedRetrievalScope({
                body:
                    body.retrievalContext !== undefined
                        ? body
                        : {
                              ...body,
                              ...(isSeedManifest
                                  ? {
                                        eventIds: [body.game_id],
                                        sport: body.sport
                                    }
                                  : {}),
                              ...(slimMeta.eventIds && !body.eventIds ? { eventIds: slimMeta.eventIds } : {}),
                              ...(slimMeta.date && !body.date ? { date: slimMeta.date } : {}),
                              ...(slimMeta.sport && !body.sport ? { sport: slimMeta.sport } : {})
                          },
                callerAppId,
                defaultAppId: defaultSettings.appId
            });
            if (!scopeCheck.ok) {
                return c.json({ error: scopeCheck.error, reason: scopeCheck.reason }, scopeCheck.status);
            }

            if (!isSlimRequest && scopeCheck.scope.usesContextStore) {
                // TEN-09: the non-slim game-context read is DuelOdds-only.
                if (!profile.capabilities.dueloddsContext) {
                    return c.json(
                        { error: GAME_CONTEXT_DISABLED, reason: 'forbidden_app', appId: tenant.appId },
                        403
                    );
                }
                const storeRead = await readGameContextFromStore(
                    getSupabaseReadOnlyConfig(env),
                    scopeCheck.scope
                );
                preloadedGameContext = storeRead;
                emitHistoryContextObservabilityLog('analyze', scopeCheck.scope, storeRead);

                if (storeRead.status === 'invalid_scope') {
                    return c.json(
                        {
                            error: storeRead.error,
                            reason: 'invalid_retrieval_scope',
                            detail: storeRead.detail
                        },
                        400
                    );
                }
                if (scopeCheck.scope.requiredContext.length > 0) {
                    if (storeRead.status === 'outage') {
                        return c.json(
                            { error: 'history_context_read_failed', detail: storeRead.detail },
                            503
                        );
                    }
                    if (storeRead.status === 'store_not_ready') {
                        return c.json(
                            {
                                error: 'history_context_unavailable',
                                reason: storeRead.reason,
                                detail: storeRead.detail
                            },
                            422
                        );
                    }
                    if (
                        storeRead.status === 'ok' &&
                        Object.keys(storeRead.missingRequiredSectionsByEvent).length > 0
                    ) {
                        return c.json(
                            {
                                error: 'history_context_unavailable',
                                missingRequiredSections: storeRead.missingRequiredSectionsByEvent
                            },
                            422
                        );
                    }
                }
                if (
                    !isAfternoonMorningBaseEnabled(env) &&
                    storeRead.status === 'ok' &&
                    storeRead.formattedBlock &&
                    typeof data === 'string' &&
                    body.settings?.disableMemoryRetrieval
                ) {
                    data = `${data}\n\n${storeRead.formattedBlock}`;
                }
            }

            if (body.callerScorecards !== undefined && (typeof body.callerScorecards !== 'object' || body.callerScorecards === null || Array.isArray(body.callerScorecards))) {
                return c.json({ error: 'Invalid callerScorecards: must be a structured object', reason: 'invalid_caller_scorecards' }, 400);
            }

            if (body.metadata) {
                console.log('[SwarmServer Analyze Metadata]:', body.metadata);
            }

            const sanitizedSettings = sanitizeClientSettings(body.settings, edgeSettings, {
                ...defaultSettings,
                ...profileSettings(profile)
            });
            sanitizedSettings.appId = originApp;
            delete sanitizedSettings.userId;
            delete sanitizedSettings.ownerId;
            delete sanitizedSettings.visibility;
            delete sanitizedSettings.ownership;
            if (Array.isArray(body.agents)) {
                sanitizedSettings.agents = body.agents.map(sanitizeAgent);
            }
            if (
                body.metadata?.source === 'duelodds-morning-judgment' &&
                (!Array.isArray(sanitizedSettings.agents) || sanitizedSettings.agents.length === 0)
            ) {
                let groqSeatCount = 0;
                sanitizedSettings.agents = buildDefaultAgents(env).filter((a) => {
                    if (a.provider === 'groq' || a.model.includes('gpt-oss')) {
                        groqSeatCount++;
                        return groqSeatCount === 1;
                    }
                    return true;
                });
                (sanitizedSettings as any).responseSchema = 'morning_judge';
            }

            hydrateAppOutcomes(originApp);

            const isMorningJudge = (sanitizedSettings as any).responseSchema === 'morning_judge';
            if (isAfternoonMorningBaseEnabled(env) && !isMorningJudge && !isSeedManifest) {
                const applied = await applyAfternoonMorningBase({
                    env,
                    data,
                    preloadedGameContext,
                    date: scopeCheck.scope.date ?? slimMeta.date,
                    eventIds: scopeCheck.scope.eventIds.length > 0 ? scopeCheck.scope.eventIds : slimMeta.eventIds
                });
                if (applied) {
                    data = applied.data;
                    afternoonMorningBase = applied.metrics;
                    afternoonLiveBoardData = applied.liveBoardData;
                } else if (
                    preloadedGameContext?.status === 'ok' &&
                    preloadedGameContext.formattedBlock &&
                    typeof data === 'string' &&
                    body.settings?.disableMemoryRetrieval
                ) {
                    data = `${data}\n\n${preloadedGameContext.formattedBlock}`;
                }
            }
            const incomingEnableDeepAnalysis = body.enableDeepAnalysis === true || sanitizedSettings.enableDeepAnalysis === true;
            if (isMorningJudge) {
                if (incomingEnableDeepAnalysis) {
                    console.warn('[SwarmServer Analyze] enableDeepAnalysis=true was requested; forcing enableDeepAnalysis=false for morning_judge run');
                }
                sanitizedSettings.enableDeepAnalysis = false;
            }
            const asyncMode = wantsAsync(c);
            const context = new SwarmContext();
            if (asyncMode) {
                // Pre-assign the engine's workflowId so the 202 id equals result.workflowId.
                (context as any).id = newJobId('wf', Date.now());
            }
            const workflowParams: SwarmWorkflowParams = {
                context,
                task,
                ...(typeof body.userPrompt === 'string' && body.userPrompt.trim() ? { userPrompt: body.userPrompt.trim() } : {}),
                data: prependCalibrationToData(data, originApp),
                originApp,
                callerAppId,
                domain: body.domain || body.settings?.domain || profile.domain,
                settings: sanitizedSettings,
                defaultAi,
                cortex: tenantCortex,
                memoryCortex: tenantCortex,
                profile,
                tools: isSeedManifest
                    ? createToolRegistryForApp(profile, body.available_tools)
                    : createToolRegistryForApp(profile, body.tools),
                enableDeepAnalysis: isMorningJudge ? false : body.enableDeepAnalysis,
                forceFullSwarm: body.forceFullSwarm,
                speculativeParallel: body.speculativeParallel,
                maxSpeculativeConcurrency: body.maxSpeculativeConcurrency,
                complexityOverride: body.complexityOverride,
                bypassCache: requestBypass,
                ...(typeof body.scorecardMode === 'boolean' ? { scorecardMode: body.scorecardMode } : {}),
                triageMode: body.triageMode,
                domains: Array.isArray(body.domains) ? body.domains : undefined,
                ...(typeof body.allowParlay === 'boolean' || scopeCheck.scope.purpose === 'parlay'
                    ? { allowParlay: body.allowParlay ?? scopeCheck.scope.purpose === 'parlay' }
                    : {}),
                ...(typeof body.allowSameGame === 'boolean' ? { allowSameGame: body.allowSameGame } : {}),
                ...(Array.isArray(body.sgpEventIds)
                    ? { sgpEventIds: body.sgpEventIds.filter((id: unknown) => typeof id === 'string') }
                    : {}),
                eventIds: isSeedManifest ? [body.game_id] : (scopeCheck.scope.eventIds.length > 0 ? scopeCheck.scope.eventIds : slimMeta.eventIds),
                date: scopeCheck.scope.date ?? slimMeta.date,
                sport: isSeedManifest ? body.sport : (scopeCheck.scope.sport ?? slimMeta.sport),
                entityIds: scopeCheck.scope.entityIds.length > 0 ? scopeCheck.scope.entityIds : undefined,
                retrievalContext: scopeCheck.retrievalContext,
                snapshotRefs: scopeCheck.snapshotRefs,
                retrievalScope: scopeCheck.scope,
                ...(body.callerScorecards ? { callerScorecards: body.callerScorecards } : {}),
                ...(preloadedGameContext ? { preloadedGameContext } : {}),
                ...(afternoonLiveBoardData ? { afternoonLiveBoardData } : {}),
                ...(afternoonMorningBase ? { afternoonMorningBase } : {}),
                ...(isAfternoonSeatScopeEnabled(env) && !isMorningJudge && !isSeedManifest ? { afternoonSeatScope: true } : {}),
                ...(isAfternoonCriticLegScopeEnabled(env) && !isMorningJudge && !isSeedManifest ? { afternoonCriticLegScope: true } : {}),
                ...(isSeedManifest
                    ? {
                          seedManifest: body,
                          candidateId: body.candidate_id,
                          marketType: body.market_type,
                          pricing: body.pricing,
                          flags: body.flags
                      }
                    : {})
            } as SwarmWorkflowParams;

            // Refuse an unconfigured run with a named 400 before it takes a slot,
            // so it never counts against the app's concurrency ceiling.
            const analystRefusal = refuseUnreadyAnalysts(c, sanitizedSettings);
            if (analystRefusal) return analystRefusal;

            const releaseRun = globalRunLimiter.tryAcquire(tenant.appId, profile.limits.maxConcurrentRuns);
            if (!releaseRun) {
                return runLimitResponse(c, tenant.appId, profile.limits.maxConcurrentRuns);
            }
            const runAbort = createRunAbort(
                env,
                asyncMode ? undefined : (c.req as any).raw?.signal,
                { async: asyncMode, morningJudge: isMorningJudge, fullBoard: isFullBoardPagedRun(workflowParams) }
            );
            workflowParams.signal = runAbort.signal;

            if (asyncMode) {
                const workflowId = (context as any).id as string;
                const started = globalAsyncJobs.start(workflowId, originApp, async () => {
                    try {
                        const result = await executeSwarmWorkflow(workflowParams);
                        const finalized = finalizeAnalyzeResult(result, {
                            preloadedGameContext,
                            isSeedManifest,
                            candidateId: body.candidate_id
                        });
                        if (isFinalizedAnalyzeFailure(finalized)) {
                            throw new Error(
                                finalized.message
                                    ? `${finalized.reason}: ${finalized.message}`
                                    : finalized.reason
                            );
                        }
                        // Same body the sync path would send (serializeSwarmResult normalizes status/degraded/bigint).
                        const shim = {
                            newResponse: (b: string) => new Response(b),
                            json: (o: unknown) => new Response(JSON.stringify(o))
                        };
                        return await serializeSwarmResult(shim, finalized.result).json();
                    } finally {
                        runAbort.cleanup();
                        releaseRun();
                    }
                });
                if (!started) {
                    runAbort.cleanup();
                    releaseRun();
                    c.header('Retry-After', String(RUN_LIMIT_RETRY_AFTER_SECONDS));
                    return c.json(
                        {
                            error: 'Async job queue is full',
                            reason: 'async_queue_full',
                            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
                        },
                        429
                    );
                }
                c.header('Preference-Applied', 'respond-async');
                c.header('Location', `/api/swarm/analyze/status/${workflowId}`);
                if (isDebugCorrelationEnabled(env)) {
                    c.header('X-Workflow-Id', workflowId);
                }
                return c.json({ workflowId, status: 'pending' }, 202);
            }

            let result: any;
            try {
                result = await executeSwarmWorkflow(workflowParams);
            } catch (workflowErr: any) {
                if (isAbortError(workflowErr) || runAbort.signal.aborted) {
                    return c.json(
                        {
                            error: 'Run aborted',
                            reason: String(runAbort.signal.reason || workflowErr?.message || 'run_aborted')
                        },
                        408
                    );
                }
                console.error('[SwarmServer Analyze Workflow Error]:', workflowErr);
                return c.json({ error: workflowErr.message || 'Swarm workflow execution failed' }, 500);
            } finally {
                runAbort.cleanup();
                releaseRun();
            }

            const finalized = finalizeAnalyzeResult(result, {
                preloadedGameContext,
                isSeedManifest,
                candidateId: body.candidate_id
            });
            if (isFinalizedAnalyzeFailure(finalized)) {
                return c.json({ error: finalized.reason, detail: finalized.message }, 422);
            }
            return serializeSwarmResult(c, finalized.result);
        } catch (err: any) {
            return handleServerError('Analyze', err, c);
        }
    });

    // Async poll for Prefer: respond-async jobs (analyze and morning). Same auth as every /api route.
    app.get('/api/swarm/analyze/status/:workflowId', (c) => {
        const { originApp } = resolveAppIds(c, defaultSettings);
        const workflowId = c.req.param('workflowId');
        if (isDebugCorrelationEnabled(resolveEnvironment(c)) && workflowId) {
            c.header('X-Workflow-Id', workflowId);
        }
        const job = globalAsyncJobs.get(workflowId, originApp);
        if (!job) return c.json({ error: 'Unknown workflowId' }, 404);
        if (job.status === 'done') return c.json({ status: 'done', result: job.result }, 200);
        if (job.status === 'error') return c.json({ status: 'error', error: job.error }, 200);
        return c.json({ status: 'pending' }, 200);
    });

    app.post('/api/swarm/backtest', swarmBodyLimit, async (c) => {
        try {
            const body = await c.req.json().catch(() => ({}));
            const slate = Array.isArray(body)
                ? body
                : (Array.isArray(body.slate)
                    ? body.slate
                    : (Array.isArray(body.games) ? body.games : null));

            if (!slate || slate.length === 0) {
                return c.json({ error: 'Missing or empty slate array in request body' }, 400);
            }
            if (slate.length > MAX_BACKTEST_SLATE) {
                return c.json(
                    {
                        error: 'Backtest slate too large',
                        reason: 'backtest_slate_too_large',
                        max: MAX_BACKTEST_SLATE,
                        count: slate.length
                    },
                    413
                );
            }

            const { callerAppId, originApp } = resolveAppIds(c, defaultSettings);

            const env = resolveEnvironment(c);
            const edgeSettings = buildEdgeSettings(env);

            const sanitizedSettings = sanitizeClientSettings(body.settings, edgeSettings, defaultSettings);
            if (Array.isArray(body.agents)) {
                sanitizedSettings.agents = body.agents.map(sanitizeAgent);
            }

            // Create sandboxed in-memory cortex with isolatedStore to prevent polluting live memory or Qdrant
            const sandboxedCortex = new MemoryCortex({
                defaultAppId: originApp,
                isolatedStore: true
            });

            const engine = new SwarmEngine(
                sanitizedSettings,
                body.defaultAi || defaultAi,
                sandboxedCortex
            );

            const results: any[] = [];

            for (const item of slate) {
                const gameId = item.gameId || item.id || `game-${results.length + 1}`;
                const task = item.task || body.task || `Historical backtest analysis for ${gameId}`;
                const data = item.data !== undefined ? (typeof item.data === 'string' ? item.data : JSON.stringify(item.data)) : '';

                const gameSettings = item.settings ? sanitizeClientSettings(item.settings, edgeSettings, sanitizedSettings) : sanitizedSettings;
                if (Array.isArray(item.agents)) {
                    gameSettings.agents = item.agents.map(sanitizeAgent);
                }

                // Pass scorecardMode only when the caller sent a boolean so the
                // engine can still resolve settings/task defaults when it is omitted.
                const scorecardMode = item.scorecardMode ?? body.scorecardMode;
                try {
                    const runResult = await engine.execute({
                        task,
                        data,
                        originApp,
                        callerAppId,
                        domain: item.domain || body.domain || gameSettings.domain,
                        settings: gameSettings,
                        cortex: sandboxedCortex,
                        memoryCortex: sandboxedCortex,
                        tools: item.tools || body.tools,
                        enableDeepAnalysis: item.enableDeepAnalysis ?? body.enableDeepAnalysis,
                        forceFullSwarm: item.forceFullSwarm ?? body.forceFullSwarm,
                        speculativeParallel: item.speculativeParallel ?? body.speculativeParallel,
                        maxSpeculativeConcurrency: item.maxSpeculativeConcurrency ?? body.maxSpeculativeConcurrency,
                        complexityOverride: item.complexityOverride ?? body.complexityOverride,
                        bypassCache: item.bypassCache ?? body.bypassCache ?? true,
                        ...(typeof scorecardMode === 'boolean' ? { scorecardMode } : {})
                    });

                    const closingLine = item.closingLine ?? item.closing_line;
                    const actualOutcome = item.actualOutcome ?? item.outcome;
                    let grading: any = undefined;

                    if (actualOutcome || closingLine !== undefined) {
                        grading = {
                            closingLine,
                            actualOutcome,
                            simulatedAt: new Date().toISOString()
                        };
                    }

                    results.push({
                        gameId,
                        status: runResult.status || 'complete',
                        workflowId: runResult.workflowId ? String(runResult.workflowId) : undefined,
                        finalAnalysis: runResult.finalAnalysis,
                        grading,
                        metrics: runResult.metrics,
                        degraded: runResult.degraded || []
                    });
                } catch (itemErr: any) {
                    results.push({
                        gameId,
                        status: 'error',
                        error: itemErr.message || String(itemErr)
                    });
                }
            }

            return c.json({
                ok: true,
                simulatedCount: results.length,
                results
            }, 200);
        } catch (err: any) {
            return handleServerError('Backtest', err, c);
        }
    });
}
