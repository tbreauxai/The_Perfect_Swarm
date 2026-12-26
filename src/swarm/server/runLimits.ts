/**
 * Per-app run admission. One process-wide registry counts live runs per app;
 * the profile's limits.maxConcurrentRuns is the ceiling. Over the ceiling the
 * route answers 429 with Retry-After instead of queueing an unbounded run.
 */

import { isScorecardMode } from '../engine/scorecard.ts';
import { RUN_CRITIC_STAGE_RESERVE_MS, RUN_AGGREGATION_RESERVE_MS } from '../capabilityRegistry.ts';

export const RUN_LIMIT_RETRY_AFTER_SECONDS = 5;
/**
 * 500s analyst window holds one full 380s NVIDIA reasoning-seat deadline plus the 120s tail
 * reserves (critic stage and aggregation). A second full-thinking attempt cannot fit
 * (needs 456s at the measured 64 tok/s), so the retry-budget guard skips it inside
 * DEFAULT_RUN_DEADLINE_MS.
 */
export const ANALYST_WINDOW_MS = 500000;
export const DEFAULT_RUN_DEADLINE_MS =
    ANALYST_WINDOW_MS + RUN_CRITIC_STAGE_RESERVE_MS + RUN_AGGREGATION_RESERVE_MS;
/** Offline morning/grading seats can run 3 x 210s; async pollers wait up to 720s. */
export const OFFLINE_RUN_DEADLINE_MS = 750000;
/** Full-board scorecard runs need 680s: 620s default plus 60s extra for the paged manager pass. */
export const FULL_BOARD_RUN_DEADLINE_MS = DEFAULT_RUN_DEADLINE_MS + 60_000;
/** Games per manager page in the full-board planner. */
export const FULL_BOARD_MANAGER_MAX_GAMES_PER_PAGE = 7;

export interface RunDeadlineOptions {
    /** Prefer: respond-async runs continue after the HTTP reply. */
    async?: boolean;
    /** Offline morning_judge runs use longer seat deadlines. */
    morningJudge?: boolean;
    /** Scorecard run with more games than one manager page can hold. */
    fullBoard?: boolean;
}

/** True when a scorecard request can need multi-page full-board manager synthesis. */
export function isFullBoardPagedRun(
    params: {
        eventIds?: string[];
        scorecardMode?: boolean;
        task?: string;
        workflow?: string;
        anomalyDetection?: boolean;
        settings?: { scorecardMode?: boolean; responseSchema?: string; workflow?: string };
    } | undefined
): boolean {
    const count = Array.isArray(params?.eventIds) ? params.eventIds.length : 0;
    // Use the same resolved scorecard gate as the engine so inferred scorecard
    // runs get the 680s full-board budget. Explicit false and morning_judge runs
    // resolve to classic and stay at the 620s default.
    const scorecard = isScorecardMode(params, params?.settings as any);
    return scorecard && count > FULL_BOARD_MANAGER_MAX_GAMES_PER_PAGE;
}

export class AppRunLimiter {
    private active = new Map<string, number>();

    activeCount(appId: string): number {
        return this.active.get(String(appId || '').trim()) || 0;
    }

    /** Returns a release function, or null when the app is at its limit. */
    tryAcquire(appId: string, limit: number): (() => void) | null {
        const id = String(appId || '').trim();
        if (!id) return null;
        const ceiling = Math.max(1, Math.floor(Number(limit) || 1));
        const used = this.active.get(id) || 0;
        if (used >= ceiling) return null;
        this.active.set(id, used + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = (this.active.get(id) || 1) - 1;
            if (next <= 0) this.active.delete(id);
            else this.active.set(id, next);
        };
    }

    reset(): void {
        this.active.clear();
    }
}

export const globalRunLimiter = new AppRunLimiter();

export function runLimitResponse(c: any, appId: string, limit: number) {
    c.header('Retry-After', String(RUN_LIMIT_RETRY_AFTER_SECONDS));
    return c.json(
        {
            error: 'Too many concurrent runs',
            reason: 'run_limit_exceeded',
            appId,
            limit,
            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
        },
        429
    );
}

export function readRunDeadlineMs(
    env?: Record<string, any>,
    options: RunDeadlineOptions = {}
): number {
    const raw = Number(env?.SWARM_RUN_DEADLINE_MS);
    const configured = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RUN_DEADLINE_MS;
    if (options.async || options.morningJudge) {
        return Math.max(configured, OFFLINE_RUN_DEADLINE_MS);
    }
    if (options.fullBoard) {
        return Math.max(configured, FULL_BOARD_RUN_DEADLINE_MS);
    }
    return configured;
}

/** One controller per run: deadline plus an optional client-disconnect signal. */
export function createRunAbort(
    env: Record<string, any> | undefined,
    clientSignal?: AbortSignal | null,
    options: RunDeadlineOptions = {}
): { signal: AbortSignal; abort: (reason?: string) => void; cleanup: () => void } {
    const controller = new AbortController();
    const deadlineMs = readRunDeadlineMs(env, options);
    // L42: seats read this absolute deadline to reserve tail budget for the
    // critic stage and cluster aggregation instead of consuming the whole run.
    try {
        (controller.signal as any).deadlineAt = Date.now() + deadlineMs;
    } catch {
        try {
            Object.defineProperty(controller.signal, 'deadlineAt', {
                value: Date.now() + deadlineMs,
                enumerable: false,
                configurable: true
            });
        } catch {
            // Ignore non-extensible AbortSignal implementations.
        }
    }
    const abort = (reason?: string) => {
        if (!controller.signal.aborted) controller.abort(reason || 'run_aborted');
    };
    let clientListener: (() => void) | undefined;
    if (clientSignal) {
        clientListener = () => {
            if (!controller.signal.aborted) controller.abort('client_disconnected');
        };
        if (clientSignal.aborted) clientListener();
        else clientSignal.addEventListener('abort', clientListener, { once: true });
    }
    const timer = setTimeout(() => abort('run_deadline_exceeded'), deadlineMs);
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
    return {
        signal: controller.signal,
        abort,
        cleanup: () => {
            clearTimeout(timer);
            if (clientSignal && clientListener) clientSignal.removeEventListener('abort', clientListener);
        }
    };
}
