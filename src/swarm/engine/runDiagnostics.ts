import type { EarlierSeatAnswer, SwarmEvent } from '../types.ts';
import { estimateTokens } from '../providers/limiter.ts';
import { redactErrorSnippet, extractHttpStatus } from '../agent.ts';

export interface SeatTimingDiagnostic {
    seat: string;
    role: string;
    provider: string;
    model: string;
    durationMs: number;
    inputTokens: number;
    status: 'ok' | 'failover' | 'error' | 'timeout' | 'parse_failed';
}

export interface FailoverDiagnostic {
    seat: string;
    from: string;
    to: string;
    status: number | null;
    reason?: string;
    error: string;
    durationMs: number;
}

export interface SeatAttemptDiagnostic {
    seat: string;
    role: string;
    provider: string;
    model: string;
    attempt: number;
    outcome: 'success' | 'error';
    elapsedMs: number;
    errorType?: 'timeout' | 'empty_completion' | '429' | 'other';
    failover: boolean;
    reason?: string;
    /** Character count of system instruction + user prompt sent for this attempt. */
    promptChars?: number;
    /** Prompt token estimate when provider usage is not returned on a failed attempt. */
    estimatedPromptTokens?: number;
    promptTokens?: number;
    completionTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
    /** HTTP status returned by the provider for a failed attempt. */
    httpStatus?: number | null;
    /** Redacted provider error message for a failed attempt. */
    errorMessage?: string;
    /** Redacted provider response body when the provider returned one. */
    errorBody?: string;
    /** True when the same provider or model answered another game earlier in this run. */
    earlierProviderOrModelAnswered?: boolean;
    /** Details of that earlier answer, or null when none matched. */
    earlierProviderOrModelAnswer?: EarlierSeatAnswer | null;
    /** Number of seat calls in flight at the moment the attempt failed. */
    inFlightSeatCalls?: number;
    /** Number of in-flight seat calls for this attempt's provider at failure. */
    inFlightProviderCalls?: number;
}

export interface SeatFallbackSummary {
    seat: string;
    /** Total attempts that served this seat. */
    attempts: number;
    /** Attempts served by a failover provider/model. */
    failovers: number;
    /** Why attempts failed or failed over, counted by error type/reason. */
    reasons: Record<string, number>;
}

export interface CompactRunDiagnostics {
    totalMs: number;
    hop1ToolsMs: number;
    seatTimings: SeatTimingDiagnostic[];
    failovers: FailoverDiagnostic[];
    seatAttempts: SeatAttemptDiagnostic[];
    fallbackSummary: Record<string, SeatFallbackSummary>;
    /** Per-run timeout summary line naming slow providers/models and waited ms. */
    timeoutSummary: string;
    diversityDegraded?: boolean;
    diversityDegradedNotes?: string[];
    afternoonBase?: Record<string, any>;
}

export interface SeatModelDiagnostic {
    seat: string;
    role: string;
    provider: string;
    model: string;
    status: SeatTimingDiagnostic['status'];
    durationMs: number;
    substitutions: number;
    timeouts: number;
    configured?: string;
}

export interface ModelSubstitutionDiagnostic {
    seat: string;
    from: string;
    to: string;
    status: number | null;
    reason?: string;
    timeout: boolean;
    error: string;
    durationMs: number;
}

export interface InFlightSeatSnapshot {
    seat: string;
    provider?: string | null;
    model?: string | null;
    startedAt?: number;
}

export const MAX_DIAGNOSTICS_BYTES = 1950;

export function canonicalizeSeatId(role: string): string {
    const raw = String(role || '').trim();
    const lower = raw.toLowerCase();
    if (!lower) return 'unknown';
    if (lower === 'a1' || lower.includes('quant')) return 'a1';
    if (lower === 'a2' || lower.includes('market')) return 'a2';
    if (lower.includes('verification') || lower.includes('verifier')) return 'verifier';
    if (lower.includes('critic') || lower.includes('risk')) return 'critic';
    if (lower.includes('manager') || lower.includes('compiler')) return 'manager';
    if (lower.includes('grader')) return 'grader';
    return lower.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'seat';
}

function parseProviderAndModel(modelName?: string): { provider: string; model: string } {
    const raw = String(modelName || '').trim();
    if (!raw) return { provider: 'unknown', model: 'unknown' };
    const arrowIdx = raw.lastIndexOf('->');
    const segment = arrowIdx >= 0 ? raw.slice(arrowIdx + 2).trim() : raw;
    const spacedSlash = segment.match(/^([a-z0-9_-]+)\s+\/\s+(.+)$/i);
    if (spacedSlash) {
        const provider = spacedSlash[1];
        const model = spacedSlash[2];
        if (provider !== undefined && model !== undefined) {
            return { provider: provider.trim(), model: model.trim() };
        }
    }
    const tightSlash = segment.match(/^(gemini|groq|cloudflare|cohere|openrouter|nvidia|github|simulated)\/(.+)$/i);
    if (tightSlash) {
        const provider = tightSlash[1];
        const model = tightSlash[2];
        if (provider !== undefined && model !== undefined) {
            return { provider: provider.trim(), model: model.trim() };
        }
    }
    return { provider: 'unknown', model: segment };
}

function formatEndpoint(provider?: string | null, model?: string | null): string {
    const p = String(provider || '').trim();
    const m = String(model || '').trim();
    if (p && m) {
        if (m.toLowerCase().startsWith(`${p.toLowerCase()}/`)) return m;
        return `${p}/${m}`;
    }
    if (p) return p;
    if (m) return m;
    return 'unknown';
}

/**
 * Builds one per-run timeout summary line. Names each provider/model that timed out
 * and the longest wait (ms) seen for that endpoint.
 */
export function buildTimeoutSummaryLine(attempts: SeatAttemptDiagnostic[]): string {
    const timedOut = (Array.isArray(attempts) ? attempts : []).filter(
        (attempt) => attempt.outcome === 'error' && attempt.errorType === 'timeout'
    );
    if (timedOut.length === 0) return '[Timeout Summary] none';
    const groups = new Map<string, { endpoint: string; count: number; maxElapsedMs: number }>();
    for (const attempt of timedOut) {
        const endpoint = formatEndpoint(attempt.provider, attempt.model);
        const existing = groups.get(endpoint);
        if (!existing) {
            groups.set(endpoint, { endpoint, count: 1, maxElapsedMs: attempt.elapsedMs });
        } else {
            existing.count += 1;
            existing.maxElapsedMs = Math.max(existing.maxElapsedMs, attempt.elapsedMs);
        }
    }
    return `[Timeout Summary] ${Array.from(groups.values())
        .map((group) => `${group.endpoint} waitedMs=${group.maxElapsedMs} (timeouts=${group.count})`)
        .join('; ')}`;
}

/**
 * S4: Builds a diagnostics object from SwarmContext events for inline emission on
 * `rawFinalAnalysisPayload` (`finalAnalysis.diagnostics`) and `run_timeout` error payloads.
 * Redacts keys/tokens and caps each error string to <= 160 chars. Failover and seat timing
 * entries are never dropped to satisfy a byte cap; full failover diagnostics are retained.
 */
export function buildCompactRunDiagnostics(params: {
    events: SwarmEvent[];
    totalMs: number;
    hop1ToolsMs?: number;
    maxBytes?: number;
    activeInFlight?: InFlightSeatSnapshot[];
    nowMs?: number;
}): CompactRunDiagnostics {
    const events = Array.isArray(params.events) ? params.events : [];
    const totalMs = Math.max(0, Math.round(Number.isFinite(params.totalMs) ? params.totalMs : 0));
    const nowMs = params.nowMs ?? Date.now();

    let inferredHop1Ms = 0;
    const seatTimings: SeatTimingDiagnostic[] = [];
    const failovers: FailoverDiagnostic[] = [];
    const seatAttempts: SeatAttemptDiagnostic[] = [];
    const attemptCountBySeat = new Map<string, number>();
    const diversityDegradedNotes: string[] = [];

    interface PendingSeatFailure {
        from: string;
        to: string;
        status: number | null;
        reason?: string;
        error: string;
        durationMs: number;
        failoverIdx?: number;
        isCooldownSkip?: boolean;
    }

    const configuredEndpointBySeat = new Map<string, string>();
    const episodeStartFailoverIdxBySeat = new Map<string, number>();
    const pendingFailuresBySeat = new Map<string, PendingSeatFailure[]>();

    for (let i = 0; i < events.length; i++) {
        const ev = events[i];
        if (!ev || typeof ev !== 'object') continue;
        const action = String(ev.action || '');
        const role = String(ev.agentRole || '').trim();
        const seat = canonicalizeSeatId(role);

        if (action === 'diversity_degraded') {
            const out = ev.output && typeof ev.output === 'object' ? ev.output : {};
            const note = typeof (out as any).detail === 'string'
                ? (out as any).detail
                : (typeof ev.prompt === 'string' ? ev.prompt : 'diversity_degraded');
            const cleanNote = redactErrorSnippet(note, 240);
            if (cleanNote && !diversityDegradedNotes.includes(cleanNote)) {
                diversityDegradedNotes.push(cleanNote);
            }
            continue;
        }

        if (action === 'Started execution') {
            const { provider, model } = parseProviderAndModel(ev.modelName);
            const configured = formatEndpoint(provider, model);
            if (configured !== 'unknown' && configured !== 'unknown/unknown') {
                configuredEndpointBySeat.set(seat, configured);
            }
            episodeStartFailoverIdxBySeat.set(seat, failovers.length);
            pendingFailuresBySeat.set(seat, []);
            continue;
        }

        if (action === 'Seat Attempt') {
            const out = ev.output && typeof ev.output === 'object' ? ev.output : {};
            const parsed = parseProviderAndModel(ev.modelName);
            const provider = String((out as any).provider || parsed.provider || 'unknown').trim() || 'unknown';
            const model = String((out as any).model || parsed.model || 'unknown').trim() || 'unknown';
            const outcome = (out as any).outcome === 'error' ? 'error' : 'success';
            const elapsedRaw = (out as any).elapsedMs ?? ev.durationMs;
            const elapsedMs = typeof elapsedRaw === 'number' && Number.isFinite(elapsedRaw)
                ? Math.max(0, Math.round(elapsedRaw))
                : 0;
            const errorTypeRaw = String((out as any).errorType || '');
            const errorType = errorTypeRaw === 'timeout' || errorTypeRaw === 'empty_completion' || errorTypeRaw === '429' || errorTypeRaw === 'other'
                ? errorTypeRaw as SeatAttemptDiagnostic['errorType']
                : (outcome === 'error' ? 'other' : undefined);
            const attemptNumber = typeof (out as any).attempt === 'number' && Number.isFinite((out as any).attempt)
                ? Math.max(1, Math.round((out as any).attempt))
                : (attemptCountBySeat.get(seat) || 0) + 1;
            attemptCountBySeat.set(seat, Math.max(attemptNumber, attemptCountBySeat.get(seat) || 0));
            const numberField = (key: string): number | undefined => {
                const raw = (out as any)[key];
                return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : undefined;
            };
            const promptChars = numberField('promptChars');
            const estimatedPromptTokens = numberField('estimatedPromptTokens');
            const promptTokens = numberField('promptTokens');
            const completionTokens = numberField('completionTokens');
            const reasoningTokens = numberField('reasoningTokens');
            const totalTokens = numberField('totalTokens');
            const reason = typeof (out as any).reason === 'string' && (out as any).reason.trim()
                ? (out as any).reason.trim()
                : undefined;
            const hasOwn = (key: string) => Object.prototype.hasOwnProperty.call(out, key);
            const rawHttpStatus = (out as any).httpStatus;
            const httpStatus = typeof rawHttpStatus === 'number' && Number.isFinite(rawHttpStatus)
                ? Math.round(rawHttpStatus)
                : null;
            const rawErrorMessage = (out as any).errorMessage;
            const errorMessage = typeof rawErrorMessage === 'string' && rawErrorMessage.trim()
                ? rawErrorMessage.trim()
                : undefined;
            const rawErrorBody = (out as any).errorBody;
            const errorBody = typeof rawErrorBody === 'string' && rawErrorBody.trim()
                ? rawErrorBody.trim()
                : undefined;
            const rawEarlierAnswered = (out as any).earlierProviderOrModelAnswered;
            const earlierProviderOrModelAnswered = typeof rawEarlierAnswered === 'boolean'
                ? rawEarlierAnswered
                : undefined;
            const rawEarlierAnswer = (out as any).earlierProviderOrModelAnswer;
            let earlierProviderOrModelAnswer: EarlierSeatAnswer | null | undefined;
            if (hasOwn('earlierProviderOrModelAnswer')) {
                if (rawEarlierAnswer && typeof rawEarlierAnswer === 'object') {
                    const earlierProvider = String((rawEarlierAnswer as any).provider || '').trim();
                    const earlierModel = String((rawEarlierAnswer as any).model || '').trim();
                    const earlierElapsedRaw = (rawEarlierAnswer as any).elapsedMs;
                    if (earlierProvider && earlierModel && typeof earlierElapsedRaw === 'number' && Number.isFinite(earlierElapsedRaw)) {
                        const earlierGameId = typeof (rawEarlierAnswer as any).gameId === 'string' && (rawEarlierAnswer as any).gameId.trim()
                            ? (rawEarlierAnswer as any).gameId.trim()
                            : undefined;
                        const earlierAnswerSnippet = typeof (rawEarlierAnswer as any).answerSnippet === 'string' && (rawEarlierAnswer as any).answerSnippet.trim()
                            ? redactErrorSnippet((rawEarlierAnswer as any).answerSnippet, 160)
                            : undefined;
                        earlierProviderOrModelAnswer = {
                            provider: earlierProvider,
                            model: earlierModel,
                            elapsedMs: Math.max(0, Math.round(earlierElapsedRaw)),
                            ...(earlierGameId ? { gameId: earlierGameId } : {}),
                            ...(earlierAnswerSnippet ? { answerSnippet: earlierAnswerSnippet } : {})
                        };
                    } else {
                        earlierProviderOrModelAnswer = null;
                    }
                } else {
                    earlierProviderOrModelAnswer = null;
                }
            }
            const rawInFlight = (out as any).inFlightSeatCalls;
            const inFlightSeatCalls = typeof rawInFlight === 'number' && Number.isFinite(rawInFlight)
                ? Math.max(0, Math.round(rawInFlight))
                : undefined;
            const rawInFlightProvider = (out as any).inFlightProviderCalls;
            const inFlightProviderCalls = typeof rawInFlightProvider === 'number' && Number.isFinite(rawInFlightProvider)
                ? Math.max(0, Math.round(rawInFlightProvider))
                : undefined;
            seatAttempts.push({
                seat,
                role: role || seat,
                provider,
                model,
                attempt: attemptNumber,
                outcome,
                elapsedMs,
                ...(errorType ? { errorType } : {}),
                failover: (out as any).failover === true,
                ...(reason ? { reason } : {}),
                ...(promptChars !== undefined ? { promptChars } : {}),
                ...(estimatedPromptTokens !== undefined ? { estimatedPromptTokens } : {}),
                ...(promptTokens !== undefined ? { promptTokens } : {}),
                ...(completionTokens !== undefined ? { completionTokens } : {}),
                ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
                ...(totalTokens !== undefined ? { totalTokens } : {}),
                ...(hasOwn('httpStatus') ? { httpStatus } : {}),
                ...(errorMessage ? { errorMessage } : {}),
                ...(errorBody ? { errorBody } : {}),
                ...(earlierProviderOrModelAnswered !== undefined ? { earlierProviderOrModelAnswered } : {}),
                ...(earlierProviderOrModelAnswer !== undefined ? { earlierProviderOrModelAnswer } : {}),
                ...(inFlightSeatCalls !== undefined ? { inFlightSeatCalls } : {}),
                ...(inFlightProviderCalls !== undefined ? { inFlightProviderCalls } : {})
            });
            continue;
        }

        if (
            action === 'Completed execution' ||
            action.startsWith('Completed execution via failover') ||
            action === 'Failed execution'
        ) {
            const { provider, model } = parseProviderAndModel(ev.modelName);
            const durationMs = typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)
                ? Math.max(0, Math.round(ev.durationMs))
                : 0;
            const inputTokens = typeof ev.prompt === 'string' && ev.prompt.length > 0
                ? estimateTokens(ev.prompt)
                : 0;
            const isParseFailedErr =
                typeof ev.error === 'string' && /parse_failed|unparsed_json|unparsed output|max_tokens/i.test(ev.error);

            const executedEndpoint = formatEndpoint(provider, model);
            const configuredEndpoint = configuredEndpointBySeat.get(seat);
            const shiftedFromConfigured = Boolean(
                action !== 'Failed execution' &&
                configuredEndpoint &&
                configuredEndpoint !== 'unknown' &&
                configuredEndpoint !== 'unknown/unknown' &&
                executedEndpoint !== 'unknown' &&
                executedEndpoint !== 'unknown/unknown' &&
                configuredEndpoint !== executedEndpoint
            );

            const status: SeatTimingDiagnostic['status'] = action === 'Failed execution'
                ? (isParseFailedErr ? 'parse_failed' : 'error')
                : ((action.includes('failover') || shiftedFromConfigured) ? 'failover' : 'ok');

            seatTimings.push({
                seat,
                role: role || seat,
                provider,
                model,
                durationMs,
                inputTokens,
                status
            });

            if (action !== 'Failed execution') {
                const episodeStartIdx = episodeStartFailoverIdxBySeat.get(seat) ?? 0;
                const episodeFailovers = failovers
                    .slice(episodeStartIdx)
                    .filter(f => f.seat === seat);

                // Backfill any unresolved 'to: "none"' records in this episode with actual executed endpoint
                for (const fo of episodeFailovers) {
                    if ((!fo.to || fo.to === 'none' || fo.to === 'unknown') && executedEndpoint !== 'unknown') {
                        fo.to = executedEndpoint;
                    }
                }

                // Safeguard: if this seat completed via failover or executed on a different provider/model than
                // configured and still has no failover entry for this episode, promote its skip/failure event
                // or synthesize one so diagnostics.failovers is never [] when a seat failed over.
                if (status === 'failover' && episodeFailovers.length === 0) {
                    const seatFailures = pendingFailuresBySeat.get(seat) || [];
                    const preferredFailure =
                        seatFailures.find(pf => configuredEndpoint && pf.from === configuredEndpoint) ||
                        seatFailures[0];
                    if (preferredFailure) {
                        const foEntry: FailoverDiagnostic = {
                            seat,
                            from: preferredFailure.from,
                            to: (preferredFailure.to && preferredFailure.to !== 'none' && preferredFailure.to !== 'unknown')
                                ? preferredFailure.to
                                : executedEndpoint,
                            status: preferredFailure.status,
                            ...(preferredFailure.reason ? { reason: preferredFailure.reason } : {}),
                            error: preferredFailure.error,
                            durationMs: preferredFailure.durationMs
                        };
                        failovers.push(foEntry);
                    } else {
                        failovers.push({
                            seat,
                            from: configuredEndpoint || 'unknown',
                            to: executedEndpoint,
                            status: null,
                            error: redactErrorSnippet(ev.error || 'Failover transition executed without failure event', 160),
                            durationMs: 0
                        });
                    }
                }
            }

            episodeStartFailoverIdxBySeat.set(seat, failovers.length);
            pendingFailuresBySeat.set(seat, []);
            continue;
        }

        if (action === 'Seat Content Unfit for Model') {
            const out = ev.output && typeof ev.output === 'object' ? ev.output : {};
            const provider = String((out as any).provider || '').trim();
            const model = String((out as any).model || '').trim();
            const parsed = provider ? { provider, model } : parseProviderAndModel(ev.modelName);
            const fromEp = formatEndpoint(parsed.provider, parsed.model);
            const rawErr = String((out as any).reason || ev.prompt || 'seat_content_unfit_for_model');
            const reasonCode = /seat_content_unfit_for_model|critic_content_unfit_for_model/.test(rawErr)
                ? 'seat_content_unfit_for_model'
                : 'content_unfit_for_model';
            const pendingList = pendingFailuresBySeat.get(seat) || [];
            pendingList.push({
                from: fromEp,
                to: 'none',
                status: null,
                reason: reasonCode,
                error: redactErrorSnippet(rawErr, 160),
                durationMs: 0
            });
            pendingFailuresBySeat.set(seat, pendingList);
            continue;
        }

        if (action === 'Provider Skipped') {
            const fo = ev.failover || (ev.output && typeof ev.output === 'object' ? ev.output : undefined);
            const rawReason = typeof fo?.reason === 'string' ? fo.reason.trim() : '';
            const promptStr = typeof ev.prompt === 'string' ? ev.prompt : '';
            const snippetStr = typeof fo?.errorSnippet === 'string' ? fo.errorSnippet : '';
            const fromProvider = String(fo?.fromProvider || fo?.provider || '').trim();
            const fromModel = String(fo?.fromModel || fo?.model || '').trim();
            const toProvider = String(fo?.toProvider || fo?.fallbackProvider || '').trim();
            const toModel = String(fo?.toModel || fo?.fallbackModel || '').trim();
            const parsedFrom = fromProvider
                ? { provider: fromProvider, model: fromModel }
                : parseProviderAndModel(ev.modelName);
            const isNamedProviderSkip =
                rawReason === 'auth_failure' ||
                rawReason === 'billing_failure' ||
                rawReason === 'daily_cap_reached' ||
                rawReason === 'rate_limited' ||
                promptStr.includes('auth_failure') ||
                promptStr.includes('billing_failure') ||
                promptStr.includes('daily_cap_reached') ||
                promptStr.includes('rate_limited');
            const namedProviderSkipReason = /\b(auth_failure|billing_failure|daily_cap_reached|rate_limited)\b/.exec(rawReason)?.[1]
                || /\b(auth_failure|billing_failure|daily_cap_reached|rate_limited)\b/.exec(promptStr)?.[1];
            const isBillingCooldownSkip =
                rawReason === '[BILLING_COOLDOWN_SKIP]' ||
                rawReason.includes('[BILLING_COOLDOWN_SKIP]') ||
                snippetStr.includes('[BILLING_COOLDOWN_SKIP]') ||
                promptStr.includes('[BILLING_COOLDOWN_SKIP]') ||
                namedProviderSkipReason === 'auth_failure' ||
                namedProviderSkipReason === 'billing_failure';
            const isCooldownSkip =
                isBillingCooldownSkip ||
                isNamedProviderSkip ||
                rawReason === '[COOLDOWN_SKIP]' ||
                rawReason.includes('[COOLDOWN_SKIP]') ||
                snippetStr.includes('[COOLDOWN_SKIP]') ||
                promptStr.includes('[COOLDOWN_SKIP]');
            const rawErr = fo?.errorSnippet || rawReason || promptStr || '[SKIPPED]';
            const rawStatus = fo?.status;
            const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
                ? rawStatus
                : extractHttpStatus(rawErr);
            const reasonCode = namedProviderSkipReason
                || (isBillingCooldownSkip
                    ? '[BILLING_COOLDOWN_SKIP]'
                    : (isCooldownSkip
                        ? '[COOLDOWN_SKIP]'
                        : (/^(?:LIMITER_SKIP|dead_model|unparsed_json|max_tokens|[a-z0-9_:-]{3,40})$/i.test(rawReason) ? rawReason : undefined)));
            const skipDurationMs = typeof fo?.durationMs === 'number' && Number.isFinite(fo.durationMs)
                ? Math.max(0, Math.round(fo.durationMs))
                : (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? Math.max(0, Math.round(ev.durationMs)) : 0);

            const fromEp = formatEndpoint(parsedFrom.provider, parsedFrom.model);
            const toEp = toProvider ? formatEndpoint(toProvider, toModel) : 'none';
            const errorText = redactErrorSnippet(rawErr, 160);

            const pendingList = pendingFailuresBySeat.get(seat) || [];
            const pendingRec: PendingSeatFailure = {
                from: fromEp,
                to: toEp,
                status,
                ...(reasonCode ? { reason: reasonCode } : {}),
                error: errorText,
                durationMs: skipDurationMs,
                isCooldownSkip
            };

            if (isCooldownSkip) {
                pendingRec.failoverIdx = failovers.length;
                failovers.push({
                    seat,
                    from: fromEp,
                    to: toEp,
                    status,
                    reason: reasonCode || '[COOLDOWN_SKIP]',
                    error: errorText,
                    durationMs: skipDurationMs
                });
            }
            pendingList.push(pendingRec);
            pendingFailuresBySeat.set(seat, pendingList);
            continue;
        }

        if (action === 'Provider Failover Triggered') {
            const fo = ev.failover || (ev.output && typeof ev.output === 'object' ? ev.output : undefined);
            const fromProvider = String(fo?.fromProvider || fo?.failedProvider || '').trim();
            const fromModel = String(fo?.fromModel || fo?.failedModel || '').trim();
            const toProvider = String(fo?.toProvider || fo?.fallbackProvider || '').trim();
            const toModel = String(fo?.toModel || fo?.fallbackModel || '').trim();

            // Agent.run emits a raw error event followed by a seat-attempt record and then a cascade event
            // with toProvider/toModel. Deduplicate by skipping the raw event when the matching cascade for
            // the same seat/from follows it in the same attempt.
            if (!toProvider) {
                let cascade: any = null;
                for (let j = i + 1; j < events.length && j <= i + 4; j++) {
                    const next = events[j];
                    if (!next) break;
                    if (next.action === 'Seat Attempt') continue;
                    if (next.action === 'Provider Failover Triggered' && next.agentRole === ev.agentRole) {
                        cascade = next;
                    }
                    break;
                }
                if (cascade) {
                    const nextFo = cascade.failover || (cascade.output && typeof cascade.output === 'object' ? cascade.output : undefined);
                    if (
                        nextFo?.toProvider &&
                        String(nextFo.fromProvider || '').trim() === fromProvider &&
                        String(nextFo.fromModel || '').trim() === fromModel
                    ) {
                        continue;
                    }
                }
            }

            const parsedFrom = fromProvider
                ? { provider: fromProvider, model: fromModel }
                : parseProviderAndModel(ev.modelName);
            const rawStatus = fo?.status;
            const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
                ? rawStatus
                : extractHttpStatus(ev.error || fo?.errorSnippet || fo?.reason);
            const rawReason = typeof fo?.reason === 'string' ? fo.reason.trim() : '';
            const isExplicitReasonCode =
                rawReason === 'unparsed_json' ||
                rawReason === 'max_tokens' ||
                rawReason === '[COOLDOWN_SKIP]' ||
                rawReason === '[BILLING_COOLDOWN_SKIP]' ||
                /^[a-z0-9_:-]{3,40}$/i.test(rawReason);
            const rawErr = fo?.errorSnippet || ev.error || rawReason || '';
            const error = redactErrorSnippet(rawErr, isExplicitReasonCode && (rawReason === 'unparsed_json' || rawReason === 'max_tokens') ? 120 : 160);
            const durationMs = typeof fo?.durationMs === 'number' && Number.isFinite(fo.durationMs)
                ? Math.max(0, Math.round(fo.durationMs))
                : (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? Math.max(0, Math.round(ev.durationMs)) : 0);

            const foEntry: FailoverDiagnostic = {
                seat,
                from: formatEndpoint(parsedFrom.provider, parsedFrom.model),
                to: toProvider ? formatEndpoint(toProvider, toModel) : 'none',
                status,
                ...(isExplicitReasonCode ? { reason: rawReason } : {}),
                error,
                durationMs
            };
            const failoverIdx = failovers.length;
            failovers.push(foEntry);

            const pendingList = pendingFailuresBySeat.get(seat) || [];
            pendingList.push({
                from: foEntry.from,
                to: foEntry.to,
                status: foEntry.status,
                ...(foEntry.reason ? { reason: foEntry.reason } : {}),
                error: foEntry.error,
                durationMs: foEntry.durationMs,
                failoverIdx
            });
            pendingFailuresBySeat.set(seat, pendingList);
            continue;
        }

        if (
            (action.includes('Tool') || action.includes('Hop 1') || action.includes('Dossier')) &&
            typeof ev.durationMs === 'number' &&
            Number.isFinite(ev.durationMs)
        ) {
            inferredHop1Ms += Math.max(0, Math.round(ev.durationMs));
        }
    }

    if (Array.isArray(params.activeInFlight)) {
        for (const inflight of params.activeInFlight) {
            if (!inflight || !inflight.seat) continue;
            const seat = canonicalizeSeatId(inflight.seat);
            const durationMs = typeof inflight.startedAt === 'number' && Number.isFinite(inflight.startedAt)
                ? Math.max(0, Math.round(nowMs - inflight.startedAt))
                : totalMs;
            seatTimings.push({
                seat,
                role: inflight.seat,
                provider: String(inflight.provider || 'unknown'),
                model: String(inflight.model || 'unknown'),
                durationMs,
                inputTokens: 0,
                status: 'timeout'
            });
        }
    }

    // Final safeguard: ensure every seatTimings entry with status === 'failover'
    // has a corresponding record in failovers[] (never synthesize when status === 'ok').
    const coveredSeats = new Set<string>(failovers.map(f => f.seat));
    for (const st of seatTimings) {
        const executedEp = formatEndpoint(st.provider, st.model);
        const configuredEp = configuredEndpointBySeat.get(st.seat);
        const needsFailoverRecord = st.status === 'failover';
        if (needsFailoverRecord && !coveredSeats.has(st.seat)) {
            const pendingList = pendingFailuresBySeat.get(st.seat) || [];
            const firstFailure = pendingList[0];
            failovers.push({
                seat: st.seat,
                from: firstFailure?.from || configuredEp || 'unknown',
                to: (firstFailure?.to && firstFailure.to !== 'none' && firstFailure.to !== 'unknown')
                    ? firstFailure.to
                    : executedEp,
                status: firstFailure?.status ?? null,
                ...(firstFailure?.reason ? { reason: firstFailure.reason } : {}),
                error: redactErrorSnippet(firstFailure?.error || 'Failover transition detected from seat execution', 160),
                durationMs: firstFailure?.durationMs ?? 0
            });
            coveredSeats.add(st.seat);
        }
    }

    const hop1ToolsMs = typeof params.hop1ToolsMs === 'number' && Number.isFinite(params.hop1ToolsMs)
        ? Math.max(0, Math.round(params.hop1ToolsMs))
        : inferredHop1Ms;

    const fallbackSummary = buildSeatFallbackSummary({ seatAttempts, failovers, seatTimings });
    const timeoutSummary = buildTimeoutSummaryLine(seatAttempts);

    return {
        totalMs,
        hop1ToolsMs,
        seatTimings,
        failovers,
        seatAttempts,
        fallbackSummary,
        timeoutSummary,
        ...(diversityDegradedNotes.length > 0
            ? { diversityDegraded: true, diversityDegradedNotes }
            : {})
    };
}

function parseEndpoint(endpoint: string): { provider: string; model: string } {
    const raw = String(endpoint || '').trim();
    const idx = raw.indexOf('/');
    if (idx <= 0) return { provider: 'unknown', model: raw || 'unknown' };
    return { provider: raw.slice(0, idx), model: raw.slice(idx + 1) };
}

function isTimeoutFailover(failover: FailoverDiagnostic | ModelSubstitutionDiagnostic): boolean {
    const errorText = String((failover as any).error || '');
    const reasonText = String((failover as any).reason || '');
    return failover.status === 408 || /(?:timeout|timed out|\[timeout\])/i.test(errorText) || /(?:timeout|timed out)/i.test(reasonText);
}

/**
 * Builds the top-level `seat_models` and `model_substitutions` result fields from
 * the full run diagnostics: each seat's actual provider/model, substitution count,
 * timeout count, and every substitution/timeout transition in execution order.
 */
/**
 * Counts seat attempts, failover-served attempts, and failure reasons per seat.
 * Falls back to seat timings/failover records when an older event stream has no Seat Attempt entries.
 */
export function buildSeatFallbackSummary(params: {
    seatAttempts?: SeatAttemptDiagnostic[];
    failovers?: FailoverDiagnostic[];
    seatTimings?: SeatTimingDiagnostic[];
}): Record<string, SeatFallbackSummary> {
    const summaries = new Map<string, SeatFallbackSummary>();
    const ensure = (seat: string): SeatFallbackSummary => {
        let entry = summaries.get(seat);
        if (!entry) {
            entry = { seat, attempts: 0, failovers: 0, reasons: {} };
            summaries.set(seat, entry);
        }
        return entry;
    };
    const countReason = (entry: SeatFallbackSummary, reason: string) => {
        const key = reason || 'other';
        entry.reasons[key] = (entry.reasons[key] || 0) + 1;
    };
    const attempts = Array.isArray(params.seatAttempts) ? params.seatAttempts : [];
    if (attempts.length > 0) {
        for (const attempt of attempts) {
            const entry = ensure(attempt.seat);
            entry.attempts += 1;
            if (attempt.failover) entry.failovers += 1;
            if (attempt.outcome === 'error') {
                countReason(entry, attempt.errorType || attempt.reason || 'other');
            }
        }
        return Object.fromEntries(summaries.entries());
    }
    for (const failover of params.failovers || []) {
        const entry = ensure(failover.seat);
        entry.attempts += 1;
        entry.failovers += failover.to && failover.to !== 'none' && failover.to !== failover.from ? 1 : 0;
        countReason(entry, failover.reason || failover.error || 'other');
    }
    for (const timing of params.seatTimings || []) {
        const entry = ensure(timing.seat);
        if (!(params.failovers || []).some((f) => f.seat === timing.seat)) {
            entry.attempts += 1;
        }
        if (timing.status === 'failover' && !(params.failovers || []).some((f) => f.seat === timing.seat)) {
            entry.failovers += 1;
        }
        if (timing.status === 'timeout') countReason(entry, 'timeout');
        else if (timing.status === 'error' || timing.status === 'parse_failed') countReason(entry, timing.status);
    }
    return Object.fromEntries(summaries.entries());
}

export function buildSeatModelSummary(diagnostics: CompactRunDiagnostics): {
    seat_models: Record<string, SeatModelDiagnostic>;
    model_substitutions: ModelSubstitutionDiagnostic[];
    fallback_summary: Record<string, SeatFallbackSummary>;
} {
    const seatModels: Record<string, SeatModelDiagnostic> = {};
    for (const st of diagnostics.seatTimings || []) {
        const previous = seatModels[st.seat];
        const provider = st.provider && st.provider !== 'unknown'
            ? st.provider
            : (previous?.provider || st.provider || 'unknown');
        const model = st.model && st.model !== 'unknown'
            ? st.model
            : (previous?.model || st.model || 'unknown');
        seatModels[st.seat] = {
            seat: st.seat,
            role: st.role || previous?.role || st.seat,
            provider,
            model,
            status: st.status,
            durationMs: Math.max(0, Math.round(st.durationMs || 0)),
            substitutions: previous?.substitutions ?? 0,
            timeouts: previous?.timeouts ?? 0,
            ...(previous?.configured ? { configured: previous.configured } : {})
        };
    }

    const modelSubstitutions: ModelSubstitutionDiagnostic[] = [];
    for (const failover of diagnostics.failovers || []) {
        const timeout = isTimeoutFailover(failover);
        const from = failover.from || 'unknown';
        const to = failover.to || 'none';
        const fromParsed = parseEndpoint(from);
        const toParsed = parseEndpoint(to);
        const substituted = Boolean(to && to !== 'none' && to !== 'unknown' && to !== from);
        if (!seatModels[failover.seat]) {
            const executed = substituted ? toParsed : fromParsed;
            seatModels[failover.seat] = {
                seat: failover.seat,
                role: failover.seat,
                provider: executed.provider,
                model: executed.model,
                status: timeout ? 'timeout' : (substituted ? 'failover' : 'error'),
                durationMs: Math.max(0, Math.round(failover.durationMs || 0)),
                substitutions: 0,
                timeouts: 0,
                configured: from
            };
        }
        const seat = seatModels[failover.seat]!;
        if (substituted) {
            seat.substitutions += 1;
            if (!seatModels[failover.seat] || seat.provider === 'unknown') {
                if (toParsed.provider !== 'unknown') {
                    seat.provider = toParsed.provider;
                    seat.model = toParsed.model;
                }
            }
        }
        if (timeout) seat.timeouts += 1;
        modelSubstitutions.push({
            seat: failover.seat,
            from,
            to,
            status: failover.status,
            ...(failover.reason ? { reason: failover.reason } : {}),
            timeout,
            error: failover.error,
            durationMs: Math.max(0, Math.round(failover.durationMs || 0))
        });
    }
    for (const seat of Object.values(seatModels)) {
        if (seat.timeouts === 0 && seat.status === 'timeout') {
            seat.timeouts = 1;
        }
    }

    return {
        seat_models: seatModels,
        model_substitutions: modelSubstitutions,
        fallback_summary: diagnostics.fallbackSummary || buildSeatFallbackSummary({
            seatAttempts: diagnostics.seatAttempts,
            failovers: diagnostics.failovers,
            seatTimings: diagnostics.seatTimings
        })
    };
}
