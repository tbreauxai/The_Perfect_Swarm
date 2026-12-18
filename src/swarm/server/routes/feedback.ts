import type { Hono } from 'hono';
import { globalFeedbackEngine, analystLedger, isPipelineAccuracyRole, triggerOfflineFailureReflection } from '../../feedback.ts';
import { recordDistilledGuardrail, type DistilledDomainGuardrail } from '../../feedback/offlineReflection.ts';
import { globalSpecialistProfiler } from '../../loadBalancer.ts';
import {
    outcomeToScore,
    recordProbabilityObservation,
    fitCalibration,
    observationsForApp
} from '../../feedback/probabilityCalibration.ts';
import {
    generateDedupeKey,
    isFeedbackInFlight,
    setFeedbackInFlight,
    removeFeedbackInFlight,
    isFeedbackProcessed,
    markFeedbackProcessed
} from '../feedbackDedupe.ts';
import type { ServerRouteContext } from './types.ts';
import { handleServerError, resolveEnvironment } from './helpers.ts';
import { runGradeBackfill, GradeBackfillError } from '../../morning/gradeBackfill.ts';
import { scopeAppId, forbiddenAppResponse } from '../appAuth.ts';
import { requireTenant } from '../tenant.ts';
import { getAppProfile } from '../../appProfiles.ts';
import { resolveCortexForRequest } from '../tenantCortex.ts';
import { getPendingLearningRun, isLearningPromotionEnabled } from '../../feedback/learningLoop.ts';
import { deriveMarketLabel } from '../../feedback/marketLabel.ts';
import { getFeedbackOutbox } from '../feedbackOutbox.ts';

const VALID_OUTCOMES = ['win', 'loss', 'push'] as const;

export function normalizeGeneralizedOutcome(params: {
    outcome?: unknown;
    rubricScore?: unknown;
    numericActual?: unknown;
    numericPredicted?: unknown;
    correctionText?: unknown;
}): {
    valid: boolean;
    error?: string;
    effectiveOutcome?: 'win' | 'loss' | 'push';
    accuracyScore?: number;
    rubricScore?: number;
    numericActual?: number;
    numericPredicted?: number;
    numericErrorRatio?: number;
    correctionText?: string;
    shouldReflect: boolean;
} {
    const hasOutcome = params.outcome !== undefined && params.outcome !== null && params.outcome !== '';
    const hasRubric = params.rubricScore !== undefined && params.rubricScore !== null && params.rubricScore !== '';
    const hasActual = params.numericActual !== undefined && params.numericActual !== null && params.numericActual !== '';
    const hasPredicted = params.numericPredicted !== undefined && params.numericPredicted !== null && params.numericPredicted !== '';
    const correctionStr = typeof params.correctionText === 'string' ? params.correctionText.trim().slice(0, 2000) : '';
    const hasCorrection = correctionStr.length > 0;

    if (hasOutcome && !VALID_OUTCOMES.includes(params.outcome as any)) {
        return { valid: false, error: 'Invalid outcome (expected win, loss, or push)', shouldReflect: false };
    }

    let rubricScore: number | undefined;
    if (hasRubric) {
        const num = Number(params.rubricScore);
        if (!Number.isFinite(num) || num < 0 || num > 1) {
            return { valid: false, error: 'Invalid rubricScore (must be finite number in [0, 1])', shouldReflect: false };
        }
        rubricScore = num;
    }

    let numericActual: number | undefined;
    let numericPredicted: number | undefined;
    let numericErrorRatio: number | undefined;
    if (hasActual || hasPredicted) {
        if (!hasActual || !hasPredicted) {
            return { valid: false, error: 'Both numericActual and numericPredicted must be supplied together', shouldReflect: false };
        }
        const a = Number(params.numericActual);
        const p = Number(params.numericPredicted);
        if (!Number.isFinite(a) || !Number.isFinite(p)) {
            return { valid: false, error: 'numericActual and numericPredicted must be finite numbers', shouldReflect: false };
        }
        numericActual = a;
        numericPredicted = p;
        numericErrorRatio = Number((Math.abs(a - p) / Math.max(Math.abs(a), 1)).toFixed(4));
    }

    if (!hasOutcome && rubricScore === undefined && numericErrorRatio === undefined && !hasCorrection) {
        return { valid: false, error: 'Invalid workflowId or outcome/feedback payload', shouldReflect: false };
    }

    let accuracyScore: number;
    if (rubricScore !== undefined) {
        accuracyScore = Number(rubricScore.toFixed(4));
    } else if (numericErrorRatio !== undefined) {
        accuracyScore = Number(Math.max(0, 1 - Math.min(1, numericErrorRatio)).toFixed(4));
    } else {
        accuracyScore = params.outcome === 'win' ? 1.0 : params.outcome === 'loss' ? 0.0 : 0.5;
    }

    const effectiveOutcome: 'win' | 'loss' | 'push' = hasOutcome
        ? (params.outcome as 'win' | 'loss' | 'push')
        : accuracyScore >= 0.7
            ? 'win'
            : accuracyScore < 0.5 || hasCorrection
                ? 'loss'
                : 'push';

    const shouldReflect =
        effectiveOutcome === 'loss' ||
        (rubricScore !== undefined && rubricScore < 0.6) ||
        hasCorrection ||
        (numericErrorRatio !== undefined && numericErrorRatio >= 0.25);

    return {
        valid: true,
        effectiveOutcome,
        accuracyScore,
        ...(rubricScore !== undefined ? { rubricScore } : {}),
        ...(numericActual !== undefined ? { numericActual } : {}),
        ...(numericPredicted !== undefined ? { numericPredicted } : {}),
        ...(numericErrorRatio !== undefined ? { numericErrorRatio } : {}),
        ...(hasCorrection ? { correctionText: correctionStr } : {}),
        shouldReflect
    };
}

type FeedbackOutcomeLabel = 'win' | 'loss' | 'push';

export interface FeedbackSeatOutcome {
    seat: string;
    outcome: FeedbackOutcomeLabel;
}

function feedbackOutcomeLabel(value: unknown): FeedbackOutcomeLabel | null {
    const raw = String(value ?? '').trim().toLowerCase();
    if (raw === 'win' || raw === 'won') return 'win';
    if (raw === 'loss' || raw === 'lost') return 'loss';
    if (raw === 'push' || raw === 'pushed' || raw === 'void') return 'push';
    return null;
}

/** Prediction correctness is the outcome used for memory, accuracy and policy. */
export function resolveFeedbackPredictionInput(params: {
    outcome?: unknown;
    predictionOutcome?: unknown;
    predictionCorrect?: unknown;
}): unknown {
    if (typeof params.predictionCorrect === 'boolean') {
        const rawOutcome = String(params.outcome ?? '').trim().toLowerCase();
        if (rawOutcome === 'push') return 'push';
        return params.predictionCorrect ? 'win' : 'loss';
    }
    if (params.predictionOutcome !== undefined && params.predictionOutcome !== null && params.predictionOutcome !== '') {
        return params.predictionOutcome;
    }
    return params.outcome;
}

function finiteOptionalNumber(value: unknown): number | undefined {
    if (value === null || value === undefined || value === '') return undefined;
    const num = Number(value);
    return Number.isFinite(num) ? num : undefined;
}

/** Home-perspective outcome for probability calibration (never prediction correctness). */
export function resolveFeedbackProbabilityOutcome(params: {
    probabilityOutcome?: unknown;
    homeWin?: unknown;
    homeScore?: unknown;
    awayScore?: unknown;
}): FeedbackOutcomeLabel | undefined {
    const explicit = feedbackOutcomeLabel(params.probabilityOutcome);
    if (explicit) return explicit;
    const homeScore = finiteOptionalNumber(params.homeScore);
    const awayScore = finiteOptionalNumber(params.awayScore);
    if (homeScore !== undefined && awayScore !== undefined) {
        return homeScore > awayScore ? 'win' : homeScore < awayScore ? 'loss' : 'push';
    }
    if (typeof params.homeWin === 'boolean') return params.homeWin ? 'win' : 'loss';
    return undefined;
}

export function normalizeSeatOutcomeEntries(value: unknown): FeedbackSeatOutcome[] {
    const out: FeedbackSeatOutcome[] = [];
    const add = (seat: unknown, outcome: unknown, predictionCorrect?: unknown) => {
        if (typeof seat !== 'string' || !seat.trim()) return;
        const label =
            feedbackOutcomeLabel(outcome) ??
            (typeof predictionCorrect === 'boolean' ? (predictionCorrect ? 'win' : 'loss') : null);
        if (!label) return;
        const cleanSeat = seat.trim();
        const idx = out.findIndex((entry) => entry.seat === cleanSeat);
        if (idx >= 0) out[idx] = { seat: cleanSeat, outcome: label };
        else out.push({ seat: cleanSeat, outcome: label });
    };
    if (Array.isArray(value)) {
        for (const entry of value) {
            if (!entry || typeof entry !== 'object') continue;
            const record = entry as Record<string, unknown>;
            add(
                record.seat ?? record.role ?? record.agentRole,
                record.outcome ?? record.result ?? record.label,
                record.predictionCorrect
            );
        }
    } else if (value && typeof value === 'object') {
        for (const [seat, outcome] of Object.entries(value as Record<string, unknown>)) add(seat, outcome);
    }
    return out;
}

export function resolveSeatOutcomesFromPicks(
    picksRaw: unknown,
    result: { isTie: boolean; homeWin: boolean }
): FeedbackSeatOutcome[] {
    const out: FeedbackSeatOutcome[] = [];
    const add = (seat: unknown, pick: unknown) => {
        if (typeof seat !== 'string' || !seat.trim()) return;
        let side: 'home' | 'away' | null = null;
        if (typeof pick === 'string') {
            const raw = pick.trim().toLowerCase();
            if (raw === 'home' || raw === 'away') side = raw;
        } else if (pick && typeof pick === 'object') {
            const record = pick as Record<string, unknown>;
            const raw = String(record.side ?? record.pick ?? record.lean ?? '').trim().toLowerCase();
            if (raw === 'home' || raw === 'away') side = raw;
        }
        if (!side) return;
        const outcome: FeedbackOutcomeLabel = result.isTie
            ? 'push'
            : (side === 'home') === result.homeWin
                ? 'win'
                : 'loss';
        const cleanSeat = seat.trim();
        const idx = out.findIndex((entry) => entry.seat === cleanSeat);
        if (idx >= 0) out[idx] = { seat: cleanSeat, outcome };
        else out.push({ seat: cleanSeat, outcome });
    };
    if (Array.isArray(picksRaw)) {
        for (const entry of picksRaw) {
            if (!entry || typeof entry !== 'object') continue;
            const record = entry as Record<string, unknown>;
            add(
                record.seat ?? record.role ?? record.agentRole,
                record.pick ?? record.side ?? record.lean ?? record.prediction ?? record.selection
            );
        }
    } else if (picksRaw && typeof picksRaw === 'object') {
        for (const [seat, pick] of Object.entries(picksRaw as Record<string, unknown>)) add(seat, pick);
    }
    return out;
}

export function registerFeedbackRoutes(app: Hono, ctx: ServerRouteContext): void {
    const { defaultAi, defaultCortex } = ctx;

    /** Admin-only read of the persisted shadow proposals. */
    app.get('/api/swarm/learning/proposals', async (c) => {
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        if (!tenant.isAdmin) return c.json({ error: 'Admin required', reason: 'admin_required' }, 403);
        const appId = String(c.req.query('appId') || tenant.appId).trim();
        const requested = Number(c.req.query('limit'));
        const limit = Number.isFinite(requested) && requested > 0 ? Math.min(500, Math.floor(requested)) : 50;
        const proposals = await globalFeedbackEngine.getRecentShadowProposals({ appId, limit });
        return c.json({
            count: proposals.length,
            proposals: proposals.map((proposal) => ({
                workflowId: proposal.workflowId,
                createdAt: proposal.createdAt,
                ...(proposal.reward !== undefined ? { reward: proposal.reward } : {}),
                parameters: proposal.parameters
            }))
        });
    });

    /**
     * Admin-only grade backfill for one past date. Grades only games ESPN reports as completed,
     * from the same slate fetcher and the same gradeAndRecordFinalGames the morning run uses.
     */
    app.post('/api/swarm/learning/grade-backfill', async (c) => {
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        if (!tenant.isAdmin) return c.json({ error: 'Admin required', reason: 'admin_required' }, 403);
        const body = await c.req.json().catch(() => ({}));
        const date = String(c.req.query('date') || body?.date || '').trim();
        const parsedMs = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
        if (!Number.isFinite(parsedMs) || new Date(parsedMs).toISOString().slice(0, 10) !== date) {
            return c.json({ error: 'Invalid date (expected YYYY-MM-DD)', reason: 'invalid_date' }, 400);
        }
        try {
            const result = await runGradeBackfill({ date, env: resolveEnvironment(c) });
            return c.json(result);
        } catch (err: any) {
            if (err instanceof GradeBackfillError) {
                return c.json({ error: err.message, reason: err.reason }, err.status as any);
            }
            return handleServerError('Grade backfill', err, c);
        }
    });

    app.post('/api/swarm/feedback', async (c) => {
        const callerAppId = (c as any).get('callerAppId') as string | undefined;
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        const profile = getAppProfile(tenant.appId);
        // Retry any learning update that failed on an earlier request.
        try {
            await getFeedbackOutbox().drain(async (payload) => {
                await globalFeedbackEngine.processFeedback({
                    ...payload,
                    durationMs: payload.durationMs ?? 0,
                    targetTier: payload.targetTier ?? 'complex',
                    recordOutcome: false
                });
            });
        } catch (drainErr: any) {
            console.warn('[FeedbackOutbox] Drain failed:', drainErr?.message || drainErr);
        }
        // P1: lesson reads and writes land in the caller's cortex.
        const tenantCortex =
            ctx.cortexForApp?.(tenant.appId) ||
            defaultCortex ||
            resolveCortexForRequest(tenant.appId, ctx.defaultSettings?.appId, defaultCortex, defaultAi);
        let dedupKey: string | undefined = undefined;

        try {
            const body = await c.req.json().catch(() => ({}));
            const {
                workflowId,
                outcome,
                rubricScore,
                numericActual,
                numericPredicted,
                correctionText,
                domain,
                gradedAt,
                predictedProbability,
                sportKey,
                market,
                reason,
                reasonSource,
                oddsBucket,
                lessonId,
                closingLineValue,
                predictionCorrect,
                predictionOutcome: predictionOutcomeRaw,
                probabilityOutcome: probabilityOutcomeRaw,
                homeWin: homeWinRaw,
                homeScore: homeScoreRaw,
                awayScore: awayScoreRaw,
                seatOutcomes: seatOutcomesRaw,
                seatPicks: seatPicksRaw,
                legOutcomes: legOutcomesRaw,
                seatProposals: seatProposalsRaw,
                ensembleProb: ensembleProbRaw,
                ci95: ci95Raw,
                seatVotes: seatVotesRaw,
                deleteLessonId
            } = body;
            const pickId = body.pickId || body.pick_id;

            // TEN-02: identity and capability are checked before any delete.
            if (deleteLessonId) {
                if (!profile.capabilities.deleteLesson) {
                    return c.json({ error: 'Lesson delete disabled for this app', reason: 'forbidden_app', appId: tenant.appId }, 403);
                }
                const deleted = await tenantCortex.deleteOwned(String(deleteLessonId), tenant.appId);
                if (!deleted) {
                    // A foreign lesson looks exactly like a missing one.
                    return c.json({ error: 'Lesson not found' }, 404);
                }
                return c.json({ ok: true, deleted: deleteLessonId, appId: tenant.appId });
            }

            const normalized = normalizeGeneralizedOutcome({
                outcome: resolveFeedbackPredictionInput({
                    outcome,
                    predictionOutcome: predictionOutcomeRaw,
                    predictionCorrect
                }),
                rubricScore,
                numericActual,
                numericPredicted,
                correctionText
            });

            if (!workflowId || !normalized.valid || !normalized.effectiveOutcome) {
                return c.json({ error: normalized.error || 'Invalid workflowId or outcome' }, 400);
            }
            const effectiveOutcome = normalized.effectiveOutcome;
            const accuracyScore = normalized.accuracyScore ?? 0.5;
            const finiteOptional = (value: unknown): number | undefined => finiteOptionalNumber(value);
            const numericClv = finiteOptional(closingLineValue);
            const numericPredictedProb = finiteOptional(predictedProbability);
            const numericHomeScore = finiteOptional(homeScoreRaw);
            const numericAwayScore = finiteOptional(awayScoreRaw);
            const calibrationOutcome: FeedbackOutcomeLabel = resolveFeedbackProbabilityOutcome({
                probabilityOutcome: probabilityOutcomeRaw,
                homeWin: homeWinRaw,
                homeScore: numericHomeScore,
                awayScore: numericAwayScore,
            }) ?? effectiveOutcome;
            const resolvedHomeWin = calibrationOutcome === 'win';
            const predictionCorrectResolved = effectiveOutcome === 'push' ? undefined : effectiveOutcome === 'win';
            const oddsBucketPrice = typeof oddsBucket === 'string' || typeof oddsBucket === 'number'
                ? oddsBucket
                : undefined;
            const marketLabelInfo = deriveMarketLabel({
                outcome: effectiveOutcome,
                closingLineValue: numericClv,
                priceAtPick: oddsBucketPrice,
                bookOdds: oddsBucketPrice,
                fairProb: numericPredictedProb,
                predictedProbability: numericPredictedProb
            });

            if (!callerAppId) {
                return c.json({ error: 'Unauthorized: missing callerAppId' }, 401);
            }
            const originApp = callerAppId;

            dedupKey = generateDedupeKey(callerAppId, workflowId, pickId, effectiveOutcome, body);

            if (isFeedbackInFlight(dedupKey)) {
                return c.json({ error: 'Conflict: Feedback processing in progress, retry later' }, 409);
            }

            if (await isFeedbackProcessed(dedupKey)) {
                return c.json({ ok: true, duplicate: true, message: 'Feedback already processed', workflowId, pickId }, 200);
            }

            setFeedbackInFlight(dedupKey);

            // 1. Grade the point in MemoryCortex
            let gradeResult = { found: false, alreadyProcessed: false };
            {
                gradeResult = await tenantCortex.gradeMemoryByWorkflowId({
                    workflowId,
                    originApp,
                    outcome: effectiveOutcome,
                    gradedAt,
                    ...(numericClv !== undefined ? { closingLineValue: numericClv } : {}),
                    ...(oddsBucketPrice !== undefined ? { priceAtPick: oddsBucketPrice } : {}),
                    ...(numericPredictedProb !== undefined ? { predictedProbability: numericPredictedProb } : {}),
                    ...(marketLabelInfo.marketLabel ? { marketLabel: marketLabelInfo.marketLabel } : {})
                });
            }

            // 2. Query in-memory knowledge repository (scoped to originApp). A cold boot starts
            // with an empty repository, so read the saved outcome record back from Qdrant.
            const repository = globalFeedbackEngine.getKnowledgeRepository();
            const allWorkflowRecords = repository.queryOutcomes().filter((o: any) => o.workflowId === workflowId);
            const workflowRecords = allWorkflowRecords.filter((o: any) => {
                const recordApp = o.appId || o.originApp;
                return Boolean(recordApp && recordApp === originApp);
            });
            let durableRecord: any = null;
            if (workflowRecords.length === 0) {
                const learningStore = repository.getLearningStore();
                if (learningStore) {
                    try {
                        durableRecord = await learningStore.loadOutcomeByWorkflowId(workflowId, originApp);
                    } catch {
                        durableRecord = null;
                    }
                    const recordApp = durableRecord?.appId || durableRecord?.originApp;
                    if (durableRecord && recordApp !== originApp) durableRecord = null;
                }
            }

            if (!gradeResult.found && workflowRecords.length === 0 && !durableRecord) {
                return c.json({ error: 'Workflow not found' }, 404);
            }

            // 3. Handle idempotency
            if (
                gradeResult.alreadyProcessed ||
                workflowRecords.some((o: any) => o.feedbackProcessed) ||
                durableRecord?.feedbackProcessed === true
            ) {
                return c.json({ ok: true, duplicate: true, message: 'Feedback already processed', workflowId, alreadyProcessed: true });
            }

            // Write the graded lesson first, unprocessed. The feedback pass below
            // is the only thing that marks it processed, so a crash leaves it
            // visible to the learning loop.
            let lessonStored = false;
            if (lessonId) {
                const storedLesson = await tenantCortex.upsertGradedLesson(lessonId, {
                    id: lessonId,
                    lessonId,
                    workflowId,
                    betId: pickId || (body as any).betId || lessonId,
                    sportKey,
                    domain: domain || sportKey,
                    rule: (body as any).rule || normalized.correctionText || reason,
                    reason,
                    reasonSource,
                    oddsBucket,
                    category: (body as any).category || 'betting_lesson',
                    date: gradedAt || new Date().toISOString(),
                    gradedAt: typeof gradedAt === 'string' ? gradedAt : new Date().toISOString(),
                    type: 'graded_lesson',
                    appId: originApp,
                    memoryType: 'graded_lesson',
                    feedbackProcessed: false,
                    closingLineValue: numericClv,
                    outcome: effectiveOutcome,
                    rawOutcome: effectiveOutcome,
                    marketLabel: marketLabelInfo.marketLabel,
                    ...(oddsBucketPrice !== undefined ? { priceAtPick: oddsBucketPrice } : {}),
                    ...(numericPredictedProb !== undefined ? { predictedProbability: numericPredictedProb } : {}),
                    qualityRating: accuracyScore
                });
                lessonStored = Boolean(storedLesson);
            }

            const score = outcomeToScore(calibrationOutcome);
            const statedProbability = Number(predictedProbability);
            if (score != null && Number.isFinite(statedProbability) && statedProbability > 0 && statedProbability < 1) {
                recordProbabilityObservation({
                    workflowId,
                    appId: originApp,
                    predictedProbability: statedProbability,
                    outcome: score,
                    sportKey: typeof sportKey === 'string' ? sportKey : undefined,
                    market: typeof market === 'string' ? market : undefined,
                    gradedAt: typeof gradedAt === 'string' ? gradedAt : new Date().toISOString()
                });
            }

            // 4. Update in-memory feedback engine & profiler if workflow record exists
            let compositeReward: number | undefined = undefined;
            let components: any = undefined;

            // Seat proposals come from the request, the live record, else the saved outcome.
            // A cold boot must still credit the seats that made the call.
            const persistedProposals = [
                ...(Array.isArray((workflowRecords[0] as any)?.seatProposals) ? (workflowRecords[0] as any).seatProposals : []),
                ...(Array.isArray(durableRecord?.seatProposals) ? durableRecord.seatProposals : []),
            ];
            const seatProposals = [
                ...(Array.isArray(seatProposalsRaw) ? seatProposalsRaw : []),
                ...persistedProposals,
            ].filter((p: any) => p && typeof p.role === 'string' && p.role.trim().length > 0);
            const legOutcomes = [
                ...(Array.isArray(legOutcomesRaw) ? legOutcomesRaw : []),
                ...(Array.isArray(durableRecord?.legOutcomes) ? durableRecord.legOutcomes : []),
            ];
            // Per-seat outcomes: explicit seatOutcomes/seatPicks win over legacy whole-room credit.
            // No seat pick -> no seat ledger writes.
            const persistedSeatOutcomes = [
                ...normalizeSeatOutcomeEntries((workflowRecords[0] as any)?.seatOutcomes),
                ...normalizeSeatOutcomeEntries(durableRecord?.seatOutcomes),
            ];
            const requestSeatOutcomes = normalizeSeatOutcomeEntries(seatOutcomesRaw);
            const seatOutcomeMap = new Map<string, FeedbackOutcomeLabel>();
            for (const entry of [...persistedSeatOutcomes, ...requestSeatOutcomes]) {
                seatOutcomeMap.set(entry.seat, entry.outcome);
            }
            const persistedSeatPicks = (workflowRecords[0] as any)?.seatPicks ?? durableRecord?.seatPicks;
            const derivedSeatOutcomes = resolveSeatOutcomesFromPicks(
                seatPicksRaw ?? persistedSeatPicks,
                { isTie: calibrationOutcome === 'push', homeWin: resolvedHomeWin }
            );
            for (const entry of derivedSeatOutcomes) {
                if (!seatOutcomeMap.has(entry.seat)) seatOutcomeMap.set(entry.seat, entry.outcome);
            }
            const seatOutcomesForRecord = [...seatOutcomeMap.entries()]
                .map(([seat, outcome]) => ({ seat, outcome }))
                .filter((entry) => !isPipelineAccuracyRole(entry.seat));
            const normalizeLedgerMarket = (value: unknown): string | null => {
                const raw = String(value ?? '').trim().toLowerCase();
                if (!raw) return null;
                if (raw === 'h2h' || raw === 'moneyline' || raw === 'ml') return 'moneyline';
                if (raw === 'spreads' || raw === 'spread') return 'spread';
                if (raw === 'totals' || raw === 'total') return 'total';
                return raw;
            };
            const legOutcomeValue = (value: unknown): 'win' | 'loss' | 'push' | null => {
                const raw = String(value ?? '').trim().toLowerCase();
                if (raw === 'won' || raw === 'win') return 'win';
                if (raw === 'lost' || raw === 'loss') return 'loss';
                if (raw === 'push' || raw === 'pushed' || raw === 'void') return 'push';
                return null;
            };
            const seatNamesForLeg = (leg: any): string[] => {
                const explicit = Array.isArray(leg?.proposingSeats)
                    ? leg.proposingSeats.filter((s: unknown) => typeof s === 'string' && s.trim().length > 0)
                    : [];
                const legEvent = String(leg?.eventId ?? '').trim().toLowerCase();
                const legSide = String(leg?.pickName ?? leg?.side ?? '').trim().toLowerCase();
                const matched = seatProposals
                    .filter((p: any) => {
                        const pEvent = String(p.eventId ?? '').trim().toLowerCase();
                        const pSide = String(p.side ?? p.pickName ?? '').trim().toLowerCase();
                        if (legEvent && pEvent && legEvent !== pEvent) return false;
                        return Boolean(legSide && pSide && legSide === pSide);
                    })
                    .map((p: any) => String(p.role).trim());
                return [...new Set([...(explicit as string[]), ...matched])];
            };
            // 3.1: the three verdict signals, normalized once. An absent or malformed value
            // stays absent; a JSON null must never become 0.
            const finiteSignalNumber = (value: unknown): number | null => {
                if (value === null || value === undefined || value === '') return null;
                const parsed = Number(value);
                return Number.isFinite(parsed) ? parsed : null;
            };
            const ensembleProbSignal = finiteSignalNumber(ensembleProbRaw);
            const ci95Signal = ((): [number, number] | null => {
                if (!Array.isArray(ci95Raw) || ci95Raw.length !== 2) return null;
                const low = finiteSignalNumber(ci95Raw[0]);
                const high = finiteSignalNumber(ci95Raw[1]);
                if (low === null || high === null || low > high) return null;
                return [low, high];
            })();
            const seatVotesSignal = Array.isArray(seatVotesRaw)
                ? seatVotesRaw
                      .filter(
                          (vote: any) =>
                              vote &&
                              typeof vote === 'object' &&
                              typeof vote.seat === 'string' &&
                              vote.seat.trim().length > 0 &&
                              finiteSignalNumber(vote.prob) !== null,
                      )
                      .map((vote: any) => {
                          const out: Record<string, any> = { seat: String(vote.seat).trim(), prob: Number(vote.prob) };
                          if (typeof vote.weight === 'number' && Number.isFinite(vote.weight)) out.weight = vote.weight;
                          if (typeof vote.side === 'string' && vote.side.trim()) out.side = vote.side.trim();
                          const homeProb = finiteSignalNumber(vote.homeProbability);
                          if (homeProb !== null && homeProb > 0 && homeProb < 1) out.homeProbability = homeProb;
                          const awayProb = finiteSignalNumber(vote.awayProbability);
                          if (awayProb !== null && awayProb > 0 && awayProb < 1) out.awayProbability = awayProb;
                          return out;
                      })
                : [];
            const gradedMs = Number.isFinite(Date.parse(String(gradedAt))) ? Date.parse(String(gradedAt)) : Date.now();
            const creditedSeats = new Set<string>();
            const explicitSeatOutcomes = new Map<string, FeedbackOutcomeLabel>();
            for (const entry of seatOutcomesForRecord) explicitSeatOutcomes.set(entry.seat, entry.outcome);
            const legOutcomesBySeat = new Map<string, FeedbackOutcomeLabel[]>();
            let perLegCredits = 0;
            for (const leg of legOutcomes) {
                const legOutcome = legOutcomeValue(leg?.outcome);
                if (!legOutcome) continue;
                const seats = seatNamesForLeg(leg);
                if (seats.length === 0) continue;
                perLegCredits += 1;
                for (const role of seats) {
                    if (isPipelineAccuracyRole(role)) continue;
                    // Per-leg credit lands on the stratified row only; the seat's base accuracy
                    // row gets one result per workflow below, not one per leg.
                    analystLedger.recordScopedOutcome(originApp, role, legOutcome, {
                        sport: typeof leg?.sportKey === 'string' ? leg.sportKey : (typeof sportKey === 'string' ? sportKey : null),
                        market: normalizeLedgerMarket(typeof leg?.market === 'string' ? leg.market : market),
                        at: gradedMs,
                    });
                    creditedSeats.add(role);
                    if (!explicitSeatOutcomes.has(role)) {
                        const prior = legOutcomesBySeat.get(role) ?? [];
                        prior.push(legOutcome);
                        legOutcomesBySeat.set(role, prior);
                    }
                }
            }
            for (const [seat, outcome] of explicitSeatOutcomes) {
                analystLedger.recordOutcome(originApp, seat, outcome);
                globalSpecialistProfiler.recordAccuracy(seat, outcome, originApp);
                creditedSeats.add(seat);
            }
            for (const [seat, outcomes] of legOutcomesBySeat) {
                const combined: FeedbackOutcomeLabel = outcomes.includes('loss')
                    ? 'loss'
                    : outcomes.includes('win')
                        ? 'win'
                        : 'push';
                analystLedger.recordOutcome(originApp, seat, combined);
                globalSpecialistProfiler.recordAccuracy(seat, combined, originApp);
            }

            if (perLegCredits > 0) {
                compositeReward = accuracyScore;
                components = { accuracyReward: accuracyScore, perLegSeats: creditedSeats.size };
            }
            const learningSeatRoles = [...creditedSeats];

            // The graded result is the real reward signal. Send it to this app's
            // optimizer only; the parameter set is the one the run actually used.
            const gradedRecord: any = workflowRecords[0] ?? durableRecord;
            const pendingRun = getPendingLearningRun(workflowId);
            let policyUpdated = false;
            let queuedForRetry = false;
            try {
                const fbResult = await globalFeedbackEngine.processFeedback({
                    workflowId,
                    task: gradedRecord?.task || 'Graded feedback',
                    appId: originApp,
                    durationMs: Number(gradedRecord?.metrics?.durationMs) || 0,
                    targetTier: gradedRecord?.metrics?.targetTier || 'complex',
                    tokenSavings: Number(gradedRecord?.metrics?.tokenSavings) || 0,
                    tokensConsumed: Number(gradedRecord?.metrics?.tokensConsumed) || 0,
                    qualityScore: gradedRecord?.metrics?.qualityScore,
                    accuracyScore,
                    errorCount: Number(gradedRecord?.metrics?.errorCount) || 0,
                    hardErrorCount: gradedRecord?.metrics?.hardErrorCount,
                    failoverCount: gradedRecord?.metrics?.failoverCount,
                    anomalyCount: Number(gradedRecord?.metrics?.anomalyCount) || 0,
                    outcome: effectiveOutcome,
                    agentRoles: learningSeatRoles,
                    parametersUsed: gradedRecord?.parametersUsed || globalFeedbackEngine.getPolicyOptimizer(originApp).getCurrentPolicy(),
                    proposedParameters: pendingRun?.proposedParameters,
                    promotionEnabled: pendingRun?.promotionEnabled ?? isLearningPromotionEnabled(),
                    recordOutcome: false
                });
                compositeReward = fbResult.reward.compositeReward;
                components = fbResult.reward.components;
                policyUpdated = fbResult.policyUpdated;
            } catch (learningErr: any) {
                try {
                    await getFeedbackOutbox().enqueue({
                        workflowId,
                        task: gradedRecord?.task || 'Graded feedback',
                        appId: originApp,
                        outcome: effectiveOutcome,
                        accuracyScore,
                        durationMs: Number(gradedRecord?.metrics?.durationMs) || 0,
                        targetTier: gradedRecord?.metrics?.targetTier || 'complex',
                        tokenSavings: Number(gradedRecord?.metrics?.tokenSavings) || 0,
                        tokensConsumed: Number(gradedRecord?.metrics?.tokensConsumed) || 0,
                        qualityScore: gradedRecord?.metrics?.qualityScore,
                        errorCount: Number(gradedRecord?.metrics?.errorCount) || 0,
                        hardErrorCount: gradedRecord?.metrics?.hardErrorCount,
                        failoverCount: gradedRecord?.metrics?.failoverCount,
                        anomalyCount: Number(gradedRecord?.metrics?.anomalyCount) || 0,
                        agentRoles: learningSeatRoles,
                        parametersUsed: gradedRecord?.parametersUsed || globalFeedbackEngine.getPolicyOptimizer(originApp).getCurrentPolicy(),
                        proposedParameters: pendingRun?.proposedParameters,
                        promotionEnabled: pendingRun?.promotionEnabled ?? isLearningPromotionEnabled()
                    });
                    queuedForRetry = true;
                } catch (outboxErr: any) {
                    console.warn('[FeedbackOutbox] Enqueue failed:', outboxErr?.message || outboxErr);
                }
                console.warn('[Feedback] Learning update failed:', learningErr?.message || learningErr);
            }

            if (lessonStored && !queuedForRetry) {
                try {
                    await tenantCortex.markGradedLessonFeedbackProcessed(lessonId, originApp);
                } catch (markErr: any) {
                    console.warn('[Feedback] Lesson mark failed:', markErr?.message || markErr);
                }
            }

            if (workflowRecords.length > 0) {
                for (const r of workflowRecords) {
                    (r as any).feedbackProcessed = true;
                    (r as any).gradedAt = gradedAt || Date.now();
                    if (!(r as any).metrics) {
                        (r as any).metrics = {};
                    }
                    (r as any).metrics.accuracyScore = accuracyScore;
                    (r as any).outcome = effectiveOutcome;
                    (r as any).probabilityOutcome = calibrationOutcome;
                    (r as any).homeWin = resolvedHomeWin;
                    (r as any).predictionCorrect = predictionCorrectResolved;
                    if (numericHomeScore !== undefined) (r as any).homeScore = numericHomeScore;
                    if (numericAwayScore !== undefined) (r as any).awayScore = numericAwayScore;
                    if (seatOutcomesForRecord.length > 0) (r as any).seatOutcomes = seatOutcomesForRecord;
                    if (normalized.rubricScore !== undefined) (r as any).rubricScore = normalized.rubricScore;
                    if (normalized.numericActual !== undefined) (r as any).numericActual = normalized.numericActual;
                    if (normalized.numericPredicted !== undefined) (r as any).numericPredicted = normalized.numericPredicted;
                    if (normalized.correctionText) (r as any).correctionText = normalized.correctionText;
                    if (domain) (r as any).domain = domain;
                    if (Number.isFinite(statedProbability)) (r as any).predictedProbability = statedProbability;
                    if (sportKey) (r as any).sportKey = sportKey;
                    if (market) (r as any).market = market;
                    if (pickId) (r as any).pickId = pickId;
                    if (reason !== undefined) (r as any).reason = reason;
                    if (reasonSource !== undefined) (r as any).reasonSource = reasonSource;
                    if (oddsBucket !== undefined) (r as any).oddsBucket = oddsBucket;
                    if (lessonId !== undefined) (r as any).lessonId = lessonId;
                    if (closingLineValue !== undefined) (r as any).closingLineValue = closingLineValue;
                    (r as any).marketLabel = marketLabelInfo.marketLabel;
                    if (legOutcomes.length > 0) (r as any).legOutcomes = legOutcomes;
                    if (seatProposals.length > 0) (r as any).seatProposals = seatProposals;
                    if (ensembleProbSignal !== null) (r as any).ensembleProb = ensembleProbSignal;
                    if (ci95Signal) (r as any).ci95 = ci95Signal;
                    if (seatVotesSignal.length > 0) (r as any).seatVotes = seatVotesSignal;
                    repository.persistOutcome(r as any);
                }
            } else if (durableRecord) {
                durableRecord.feedbackProcessed = true;
                durableRecord.outcome = effectiveOutcome;
                durableRecord.probabilityOutcome = calibrationOutcome;
                durableRecord.homeWin = resolvedHomeWin;
                durableRecord.predictionCorrect = predictionCorrectResolved;
                if (numericHomeScore !== undefined) durableRecord.homeScore = numericHomeScore;
                if (numericAwayScore !== undefined) durableRecord.awayScore = numericAwayScore;
                if (seatOutcomesForRecord.length > 0) durableRecord.seatOutcomes = seatOutcomesForRecord;
                durableRecord.gradedAt = gradedAt || Date.now();
                if (!durableRecord.metrics) durableRecord.metrics = {};
                durableRecord.metrics.accuracyScore = accuracyScore;
                if (Number.isFinite(statedProbability)) durableRecord.predictedProbability = statedProbability;
                if (sportKey) durableRecord.sportKey = sportKey;
                if (market) durableRecord.market = market;
                if (pickId) durableRecord.pickId = pickId;
                durableRecord.marketLabel = marketLabelInfo.marketLabel;
                if (numericClv !== undefined) durableRecord.closingLineValue = numericClv;
                if (legOutcomes.length > 0) durableRecord.legOutcomes = legOutcomes;
                if (seatProposals.length > 0) durableRecord.seatProposals = seatProposals;
                if (ensembleProbSignal !== null) durableRecord.ensembleProb = ensembleProbSignal;
                if (ci95Signal) durableRecord.ci95 = ci95Signal;
                if (seatVotesSignal.length > 0) durableRecord.seatVotes = seatVotesSignal;
                // Record it in memory too, so a retry with a different body sees it as processed.
                await repository.recordOutcome(durableRecord);
            }

            let immediateGuardrail: DistilledDomainGuardrail | undefined;
            if (normalized.shouldReflect) {
                const effectiveDomain = String(domain || sportKey || (workflowRecords[0] as any)?.domain || durableRecord?.domain || 'general_tabular').trim();
                const ruleSummary = normalized.correctionText
                    ? `Enforce caller correction (${effectiveDomain}): ${normalized.correctionText}`
                    : normalized.numericErrorRatio !== undefined
                        ? `Audit numeric variance (${effectiveDomain}, error=${Math.round(normalized.numericErrorRatio * 100)}%) against Fact Ledger before finalizing.`
                        : `Re-verify assumptions (${effectiveDomain}): ${String(reason || 'prior outcome graded negative').slice(0, 140)}`;
                immediateGuardrail = {
                    id: `guardrail:${workflowId}:${Date.now()}`,
                    appId: originApp,
                    domain: effectiveDomain,
                    rule: ruleSummary,
                    triggerCondition: `domain=${effectiveDomain}`,
                    verificationCheck: normalized.correctionText
                        ? `Confirm output addresses: ${normalized.correctionText.slice(0, 120)}`
                        : `Cross-check predictions with [ROW_#] evidence and deterministic rollups.`,
                    severity: effectiveOutcome === 'loss' || (normalized.rubricScore ?? 1) < 0.4 ? 'high' : 'medium',
                    createdAt: new Date().toISOString(),
                    ...(normalized.rubricScore !== undefined ? { rubricScore: normalized.rubricScore } : {}),
                    ...(normalized.numericErrorRatio !== undefined ? { numericErrorRatio: normalized.numericErrorRatio } : {})
                };
                recordDistilledGuardrail(immediateGuardrail);

                {
                    triggerOfflineFailureReflection({
                        workflowId,
                        originApp,
                        outcome: effectiveOutcome,
                        domain: effectiveDomain,
                        rubricScore: normalized.rubricScore,
                        numericActual: normalized.numericActual,
                        numericPredicted: normalized.numericPredicted,
                        correctionText: normalized.correctionText,
                        reason,
                        workflowRecord: workflowRecords[0] ?? durableRecord,
                        cortex: tenantCortex
                    }).catch(err => {
                        console.warn('[OfflineReflection] Non-blocking reflection failed:', err);
                    });
                }
            }

            markFeedbackProcessed(dedupKey);

            return c.json({
                ok: true,
                workflowId,
                outcome: effectiveOutcome,
                probabilityOutcome: calibrationOutcome,
                ...(predictionCorrectResolved !== undefined ? { predictionCorrect: predictionCorrectResolved } : {}),
                marketLabel: marketLabelInfo.marketLabel,
                accuracyScore,
                ...(normalized.rubricScore !== undefined ? { rubricScore: normalized.rubricScore } : {}),
                ...(normalized.numericErrorRatio !== undefined ? { numericErrorRatio: normalized.numericErrorRatio } : {}),
                reflectionTriggered: normalized.shouldReflect,
                ...(immediateGuardrail ? { distilledGuardrail: immediateGuardrail } : {}),
                compositeReward: compositeReward ?? accuracyScore,
                components: components ?? { accuracyReward: accuracyScore },
                ledgerUpdated: learningSeatRoles.length > 0,
                policyUpdated,
                ...(queuedForRetry ? { queuedForRetry: true } : {}),
                calibration: fitCalibration(observationsForApp(originApp))
            });
        } catch (err: any) {
            return handleServerError('Feedback', err, c);
        } finally {
            if (dedupKey) {
                removeFeedbackInFlight(dedupKey);
            }
        }
    });

    app.post('/api/swarm/calibrate', async (c) => {
        try {
            const body = await c.req.json().catch(() => ({}));
            const { appId, observations, iterations = 400, autoApply = true, minSamples = 2 } = body;
            const tenant = requireTenant(c, ctx.defaultSettings?.appId);
            if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
            const profile = getAppProfile(tenant.appId);
            if (!profile.learning.calibrate && !tenant.isAdmin) {
                return c.json({ error: 'Calibration disabled for this app', reason: 'forbidden_app', appId: tenant.appId }, 403);
            }
            // Without an explicit namespace a caller calibrates only its own; a
            // foreign one is rejected unless the token's allow-list covers it.
            const appScope = scopeAppId(c, appId);
            if (!appScope.ok) return forbiddenAppResponse(c, appScope.appId);
            if (Array.isArray(observations) && observations.length > 0 && !tenant.isAdmin) {
                return c.json({ error: 'Admin required for explicit observations', reason: 'admin_required' }, 403);
            }
            // A non-admin can never write process-global policy weights.
            const effectiveAutoApply = tenant.isAdmin || profile.learning.applyPolicy ? autoApply : false;

            let result;
            if (Array.isArray(observations) && observations.length > 0) {
                result = globalFeedbackEngine.calibrateRewardWeights(observations, {
                    iterations,
                    autoApply: effectiveAutoApply,
                    appId: appScope.appId
                });
            } else {
                result = globalFeedbackEngine.calibrateFromKnowledgeRepository({ appId: appScope.appId, minSamples, iterations, autoApply: effectiveAutoApply });
                if (!result) {
                    return c.json({
                        ok: false,
                        error: `Insufficient graded samples in knowledge repository (minimum required: ${minSamples})`,
                        currentWeights: globalFeedbackEngine.getRewardWeights(appScope.appId)
                    }, 400);
                }
            }

            return c.json({
                ok: true,
                ...result,
                currentWeights: globalFeedbackEngine.getRewardWeights(appScope.appId)
            });
        } catch (err: any) {
            return handleServerError('Calibrate', err, c);
        }
    });

    app.get('/api/swarm/calibrate', (c) => {
        const appScope = scopeAppId(c, c.req.query('appId'));
        if (!appScope.ok) return forbiddenAppResponse(c, appScope.appId);
        const allOutcomes = globalFeedbackEngine.getKnowledgeRepository().queryOutcomes({ appId: appScope.appId, limit: 1000 });
        const gradedCount = allOutcomes.filter((o: any) => o.feedbackProcessed).length;
        return c.json({
            currentWeights: globalFeedbackEngine.getRewardWeights(appScope.appId),
            totalGradedOutcomes: gradedCount
        });
    });
}
