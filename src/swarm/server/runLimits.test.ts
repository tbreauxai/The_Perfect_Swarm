import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    AppRunLimiter,
    globalRunLimiter,
    RUN_LIMIT_RETRY_AFTER_SECONDS,
    ANALYST_WINDOW_MS,
    DEFAULT_RUN_DEADLINE_MS,
    OFFLINE_RUN_DEADLINE_MS,
    FULL_BOARD_RUN_DEADLINE_MS,
    createRunAbort,
    isFullBoardPagedRun,
    readRunDeadlineMs
} from './runLimits.ts';
import { AsyncJobStore } from './asyncJobs.ts';
import { createSwarmServer } from './app.ts';
import { MemoryCortex } from '../memory.ts';
import { isAbortError } from '../utils/abort.ts';
import { executeSwarmWorkflow } from '../engine/index.ts';
import { GeminiAdapter } from '../providers/gemini.ts';

const events = (count: number) => Array.from({ length: count }, (_, i) => `game-${i}`);

afterEach(() => {
    globalRunLimiter.reset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe('per-app run limits', () => {
    it('counts and releases one app at a time', () => {
        const limiter = new AppRunLimiter();
        const first = limiter.tryAcquire('app-a', 1);
        expect(first).not.toBeNull();
        expect(limiter.activeCount('app-a')).toBe(1);
        expect(limiter.tryAcquire('app-a', 1)).toBeNull();
        expect(limiter.tryAcquire('app-b', 1)).not.toBeNull();

        first?.();
        first?.(); // idempotent
        expect(limiter.activeCount('app-a')).toBe(0);
        expect(limiter.tryAcquire('app-a', 1)).not.toBeNull();
    });

    it('returns 429 with Retry-After at the profile limit', async () => {
        vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
        vi.stubEnv('SWARM_DEFAULT_APP_ID', 'duelodds');
        const app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'duelodds', isolatedStore: true })
        });

        // duelodds ships with maxConcurrentRuns: 8.
        const releases = Array.from({ length: 8 }, () => globalRunLimiter.tryAcquire('duelodds', 8));
        expect(releases.every(Boolean)).toBe(true);

        const res = await app.request('/api/swarm/analyze', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                task: 'limit probe',
                data: 'x',
                agents: [{ id: 'a1', role: 'Analyst', provider: 'simulated', model: 'mock' }]
            })
        });
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).toBe(String(RUN_LIMIT_RETRY_AFTER_SECONDS));
        const body = await res.json();
        expect(body.reason).toBe('run_limit_exceeded');
        expect(body.limit).toBe(8);

        for (const release of releases) release?.();
        expect(globalRunLimiter.activeCount('duelodds')).toBe(0);
    });

    it('returns 429 from the morning async entry when the app is at its limit', async () => {
        vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
        vi.stubEnv('SWARM_DEFAULT_APP_ID', 'duelodds');
        const app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'duelodds', isolatedStore: true })
        });

        const releases = Array.from({ length: 8 }, () => globalRunLimiter.tryAcquire('duelodds', 8));
        expect(releases.every(Boolean)).toBe(true);

        const res = await app.request('/api/swarm/morning', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
            body: JSON.stringify({ date: '2026-12-14' })
        });
        expect(res.status).toBe(429);
        expect(res.headers.get('retry-after')).toBe(String(RUN_LIMIT_RETRY_AFTER_SECONDS));
        expect(await res.json()).toEqual({
            error: 'Too many concurrent runs',
            reason: 'run_limit_exceeded',
            appId: 'duelodds',
            limit: 8,
            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
        });

        for (const release of releases) release?.();
        expect(globalRunLimiter.activeCount('duelodds')).toBe(0);
    });

    it('reports the slots in use and the ceiling on the metrics route', async () => {
        vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
        vi.stubEnv('SWARM_DEFAULT_APP_ID', 'duelodds');
        const app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'duelodds', isolatedStore: true })
        });

        const idle = await app.request('/api/swarm/metrics');
        expect(idle.status).toBe(200);
        expect((await idle.json()).runLimits).toEqual({
            appId: 'duelodds',
            activeRuns: 0,
            maxConcurrentRuns: 8,
            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
        });

        const releases = Array.from({ length: 3 }, () => globalRunLimiter.tryAcquire('duelodds', 8));
        const busy = await app.request('/api/swarm/metrics');
        expect((await busy.json()).runLimits).toEqual({
            appId: 'duelodds',
            activeRuns: 3,
            maxConcurrentRuns: 8,
            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
        });

        for (const release of releases) release?.();
    });

    it('caps the pending async queue', async () => {
        const jobs = [0, 1].map(() => {
            let resolve!: () => void;
            const promise = new Promise<void>((done) => { resolve = done; });
            return { promise, resolve };
        });
        const store = new AsyncJobStore(() => 0, 2);

        expect(store.start('job-1', 'app-a', () => jobs[0]!.promise)).toBe(true);
        expect(store.start('job-2', 'app-a', () => jobs[1]!.promise)).toBe(true);
        expect(store.start('job-3', 'app-a', () => new Promise<void>(() => {}))).toBe(false);
        expect(store.pendingCount()).toBe(2);

        for (const job of jobs) job.resolve();
        await store.drain();
        expect(store.pendingCount()).toBe(0);
    });

    it('caps the backtest slate', async () => {
        vi.stubEnv('SWARM_AUTH_DISABLED', 'true');
        vi.stubEnv('SWARM_DEFAULT_APP_ID', 'perfect-swarm');
        const app = createSwarmServer({
            defaultCortex: new MemoryCortex({ defaultAppId: 'perfect-swarm', isolatedStore: true })
        });
        const slate = Array.from({ length: 26 }, (_, i) => ({ gameId: `g-${i}`, data: 'x' }));
        const res = await app.request('/api/swarm/backtest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ slate })
        });
        expect(res.status).toBe(413);
        const body = await res.json();
        expect(body.reason).toBe('backtest_slate_too_large');
        expect(body.max).toBe(25);
    });
});

describe('run abort', () => {
    it('stops an already-aborted run before provider calls', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
        const controller = new AbortController();
        controller.abort('client_disconnected');

        let caught: any;
        try {
            await executeSwarmWorkflow({
                task: 'abort probe',
                data: 'x',
                settings: {},
                signal: controller.signal
            } as any);
        } catch (err) {
            caught = err;
        }
        expect(isAbortError(caught)).toBe(true);
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('keeps the 620s default (500s analyst window) for ordinary synchronous runs', () => {
        expect(ANALYST_WINDOW_MS).toBe(500000);
        expect(DEFAULT_RUN_DEADLINE_MS).toBe(620000);
        expect(FULL_BOARD_RUN_DEADLINE_MS).toBe(680000);
        expect(readRunDeadlineMs({})).toBe(DEFAULT_RUN_DEADLINE_MS);
        expect(readRunDeadlineMs({ SWARM_RUN_DEADLINE_MS: '300000' })).toBe(300000);
    });

    it('gives morning_judge and async runs at least 750s', () => {
        expect(readRunDeadlineMs({}, { morningJudge: true })).toBe(OFFLINE_RUN_DEADLINE_MS);
        expect(readRunDeadlineMs({}, { async: true })).toBe(OFFLINE_RUN_DEADLINE_MS);
        expect(readRunDeadlineMs({ SWARM_RUN_DEADLINE_MS: '60000' }, { async: true })).toBe(
            OFFLINE_RUN_DEADLINE_MS
        );
        expect(readRunDeadlineMs({ SWARM_RUN_DEADLINE_MS: '900000' }, { async: true })).toBe(900000);
    });

    it('classifies only multi-page scorecard boards as full-board paged runs', () => {
        const events = (count: number) => Array.from({ length: count }, (_, i) => `game-${i}`);
        expect(isFullBoardPagedRun({ eventIds: events(64), scorecardMode: true })).toBe(true);
        expect(isFullBoardPagedRun({ eventIds: events(8), settings: { scorecardMode: true } })).toBe(true);
        expect(isFullBoardPagedRun({ eventIds: events(7), scorecardMode: true })).toBe(false);
        expect(isFullBoardPagedRun({ eventIds: events(7), task: 'anomaly detection' })).toBe(false);
        expect(isFullBoardPagedRun({ eventIds: events(64), scorecardMode: false })).toBe(false);
        expect(isFullBoardPagedRun({ eventIds: events(8), settings: { workflow: 'anomaly' } })).toBe(true);
        expect(isFullBoardPagedRun(undefined)).toBe(false);
    });

    it('gives full-board scorecard runs at least 680s for the paged manager pass', () => {
        expect(readRunDeadlineMs({}, { fullBoard: true })).toBe(FULL_BOARD_RUN_DEADLINE_MS);
        expect(readRunDeadlineMs({ SWARM_RUN_DEADLINE_MS: '240000' }, { fullBoard: true })).toBe(
            FULL_BOARD_RUN_DEADLINE_MS
        );
        expect(readRunDeadlineMs({ SWARM_RUN_DEADLINE_MS: '900000' }, { fullBoard: true })).toBe(900000);
    });

    it('Gate 1 deadline: inferred scorecard on a full board gets 680s', () => {
        const anomalyTask = { eventIds: events(8), task: 'Routine batch anomaly detection health check' };
        expect(isFullBoardPagedRun(anomalyTask)).toBe(true);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(anomalyTask) })).toBe(
            FULL_BOARD_RUN_DEADLINE_MS
        );

        const workflowDefault = { eventIds: events(8), settings: { workflow: 'anomaly' } };
        expect(isFullBoardPagedRun(workflowDefault)).toBe(true);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(workflowDefault) })).toBe(
            FULL_BOARD_RUN_DEADLINE_MS
        );
    });

    it('Gate 1 deadline: explicit scorecard false gets the default 620s even when settings say true', () => {
        const params = { eventIds: events(8), scorecardMode: false, settings: { scorecardMode: true } };
        expect(isFullBoardPagedRun(params)).toBe(false);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(params) })).toBe(DEFAULT_RUN_DEADLINE_MS);
    });

    it('Gate 1 deadline: morning judging stays at the default even when settings say scorecard true', () => {
        const params = {
            eventIds: events(8),
            settings: { scorecardMode: true, responseSchema: 'morning_judge' }
        };
        expect(isFullBoardPagedRun(params)).toBe(false);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(params) })).toBe(DEFAULT_RUN_DEADLINE_MS);
    });

    it('Gate 1 deadline: explicit scorecard true keeps 680s', () => {
        const byParam = { eventIds: events(8), scorecardMode: true };
        expect(isFullBoardPagedRun(byParam)).toBe(true);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(byParam) })).toBe(
            FULL_BOARD_RUN_DEADLINE_MS
        );

        const bySettings = { eventIds: events(8), settings: { scorecardMode: true } };
        expect(isFullBoardPagedRun(bySettings)).toBe(true);
        expect(readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun(bySettings) })).toBe(
            FULL_BOARD_RUN_DEADLINE_MS
        );
    });

    it('does not fire the full-board deadline before 680s', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1_000_000);
            const runAbort = createRunAbort({}, undefined, { fullBoard: true });
            expect((runAbort.signal as any).deadlineAt).toBe(1_000_000 + FULL_BOARD_RUN_DEADLINE_MS);
            vi.advanceTimersByTime(DEFAULT_RUN_DEADLINE_MS + 1);
            expect(runAbort.signal.aborted).toBe(false);
            vi.advanceTimersByTime(FULL_BOARD_RUN_DEADLINE_MS - DEFAULT_RUN_DEADLINE_MS - 1);
            expect(runAbort.signal.aborted).toBe(true);
            expect(runAbort.signal.reason).toBe('run_deadline_exceeded');
            runAbort.cleanup();
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not fire the async run deadline before 750s', () => {
        vi.useFakeTimers();
        try {
            const runAbort = createRunAbort({ SWARM_RUN_DEADLINE_MS: '240000' }, undefined, {
                async: true
            });
            vi.advanceTimersByTime(DEFAULT_RUN_DEADLINE_MS + 1);
            expect(runAbort.signal.aborted).toBe(false);
            vi.advanceTimersByTime(OFFLINE_RUN_DEADLINE_MS - DEFAULT_RUN_DEADLINE_MS - 1);
            expect(runAbort.signal.aborted).toBe(true);
            expect(runAbort.signal.reason).toBe('run_deadline_exceeded');
            runAbort.cleanup();
        } finally {
            vi.useRealTimers();
        }
    });

    it('still fires the default deadline for an ordinary synchronous run', () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1_000_000);
            const runAbort = createRunAbort({});
            expect((runAbort.signal as any).deadlineAt).toBe(1_000_000 + DEFAULT_RUN_DEADLINE_MS);
            vi.advanceTimersByTime(DEFAULT_RUN_DEADLINE_MS - 1);
            expect(runAbort.signal.aborted).toBe(false);
            vi.advanceTimersByTime(1);
            expect(runAbort.signal.aborted).toBe(true);
            runAbort.abort();
            runAbort.cleanup();
        } finally {
            vi.useRealTimers();
        }
    });

    it('skips the Gemini call when its signal is already aborted', async () => {
        const generateContent = vi.fn();
        const adapter = new GeminiAdapter();
        let caught: any;
        try {
            await adapter.call({
                modelName: 'gemini-4-flash',
                prompt: 'abort probe',
                apiKey: 'test-key',
                aiClient: { models: { generateContent } } as any,
                signal: AbortSignal.abort()
            });
        } catch (err) {
            caught = err;
        }
        expect(isAbortError(caught)).toBe(true);
        expect(generateContent).not.toHaveBeenCalled();
    });
});
