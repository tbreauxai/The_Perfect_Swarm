import type { Hono } from 'hono';
import {
    runMorningSlate,
    tryAcquireMorningLock,
    releaseMorningLock,
    morningClaims
} from '../../morning/index.ts';
import type { ServerRouteContext } from './types.ts';
import { resolveEnvironment, isDebugCorrelationEnabled, handleServerError, resolveAppIds } from './helpers.ts';
import { globalAsyncJobs, wantsAsync, newJobId } from '../asyncJobs.ts';
import { requireTenant, tenantErrorResponse } from '../tenant.ts';
import { DUELODDS_APP_ID, getAppProfile } from '../../appProfiles.ts';
import { resolveEnvironment as readEnv } from './helpers.ts';
import { globalRunLimiter, runLimitResponse, RUN_LIMIT_RETRY_AFTER_SECONDS } from '../runLimits.ts';

function parseMorningEventIds(raw: unknown): string[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const ids = raw.map((id: unknown) => String(id).trim()).filter(Boolean);
    return Array.from(new Set(ids));
}

/** Accepts eventIds and the DuelOdds retryEventIds alias. retryEventIds also implies resume mode. */
function resolveMorningResumeBody(body: any): { resume: boolean; eventIds?: string[] } {
    const eventIds = parseMorningEventIds(body?.eventIds);
    const retryEventIds = parseMorningEventIds(body?.retryEventIds);
    const combined = eventIds !== undefined && retryEventIds !== undefined
        ? Array.from(new Set([...eventIds, ...retryEventIds]))
        : eventIds ?? retryEventIds;
    const resume = body?.resume === true || retryEventIds !== undefined;
    return { resume, ...(combined !== undefined ? { eventIds: combined } : {}) };
}

export function registerMorningRoutes(app: Hono, ctx: ServerRouteContext): void {
    app.post('/api/swarm/morning', async (c) => {
        // TEN-03: the morning slate writes DuelOdds rows and holds one global
        // lock. Check the tenant before the lock so a foreign app changes nothing.
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return tenantErrorResponse(c, { status: 401, reason: 'missing_caller_app' });
        const profile = getAppProfile(tenant.appId);
        const envForMorning = readEnv(c);
        const dueloddsAppId = String(envForMorning.DUELODDS_APP_ID || DUELODDS_APP_ID).trim();
        if (tenant.appId !== dueloddsAppId || !profile.capabilities.morning) {
            return tenantErrorResponse(c, { status: 403, reason: 'forbidden_app' }, tenant.appId);
        }
        // One per-app run quota for every entry point: sync and async morning runs
        // count against limits.maxConcurrentRuns exactly like the swarm routes.
        const releaseRun = globalRunLimiter.tryAcquire(tenant.appId, profile.limits.maxConcurrentRuns);
        if (!releaseRun) {
            return runLimitResponse(c, tenant.appId, profile.limits.maxConcurrentRuns);
        }
        // R3-S1: single-flight. A second call while a run is in flight returns 202 and does no work.
        if (!tryAcquireMorningLock()) {
            releaseRun();
            // Explicitly not accepted: no workflowId, accepted=false, so the caller cannot treat it as a run.
            return c.json({ status: 'already_running', accepted: false }, 202);
        }
        if (wantsAsync(c)) {
            // Async: the lock is held until the background run settles, then released in its finally.
            let workflowId: string;
            try {
                const body = await c.req.json().catch(() => ({}));
                const env = resolveEnvironment(c);
                const { originApp } = resolveAppIds(c, ctx.defaultSettings);
                const resumeBody = resolveMorningResumeBody(body);
                const resumeEventIds = resumeBody.eventIds;
                workflowId = newJobId('morning', Date.now());
                const started = globalAsyncJobs.start(workflowId, originApp, async () => {
                    try {
                        return await runMorningSlate({
                            dateInput: body?.date,
                            env,
                            claims: morningClaims,
                            ...(ctx.cortexForApp ? { memoryCortex: ctx.cortexForApp(dueloddsAppId) } : {}),
                            ...(body?.enableDeepAnalysis !== undefined ? { enableDeepAnalysis: Boolean(body.enableDeepAnalysis) } : {}),
                            ...(body?.perGameBeta !== undefined ? { perGameBeta: Boolean(body.perGameBeta) } : {}),
                            ...(resumeBody.resume ? { resume: true } : {}),
                            ...(resumeEventIds !== undefined ? { eventIds: resumeEventIds } : {}),
                            ...(body?.settings && typeof body.settings === 'object' ? { settings: body.settings } : {})
                        });
                    } finally {
                        releaseMorningLock();
                        releaseRun();
                    }
                });
                if (!started) {
                    releaseMorningLock();
                    releaseRun();
                    c.header('Retry-After', String(RUN_LIMIT_RETRY_AFTER_SECONDS));
                    return c.json(
                        { error: 'Async job queue is full', reason: 'async_queue_full' },
                        429
                    );
                }
            } catch (err: any) {
                releaseMorningLock();
                releaseRun();
                return handleServerError('Morning Slate', err, c);
            }
            c.header('Preference-Applied', 'respond-async');
            c.header('Location', `/api/swarm/analyze/status/${workflowId}`);
            if (isDebugCorrelationEnabled(resolveEnvironment(c))) {
                c.header('X-Workflow-Id', workflowId);
            }
            return c.json({ workflowId, status: 'pending' }, 202);
        }
        try {
            const body = await c.req.json().catch(() => ({}));
            const env = resolveEnvironment(c);
            const resumeBody = resolveMorningResumeBody(body);
            const resumeEventIds = resumeBody.eventIds;
            const result = await runMorningSlate({
                dateInput: body?.date,
                env,
                claims: morningClaims,
                ...(ctx.cortexForApp ? { memoryCortex: ctx.cortexForApp(dueloddsAppId) } : {}),
                ...(body?.enableDeepAnalysis !== undefined ? { enableDeepAnalysis: Boolean(body.enableDeepAnalysis) } : {}),
                ...(body?.perGameBeta !== undefined ? { perGameBeta: Boolean(body.perGameBeta) } : {}),
                ...(resumeBody.resume ? { resume: true } : {}),
                ...(resumeEventIds !== undefined ? { eventIds: resumeEventIds } : {}),
                ...(body?.settings && typeof body.settings === 'object' ? { settings: body.settings } : {})
            });
            if (isDebugCorrelationEnabled(env)) {
                const wfId = String((result as any)?.workflowId || newJobId('morning', Date.now()));
                c.header('X-Workflow-Id', wfId);
            }
            return c.json(result, 200);
        } catch (err: any) {
            return handleServerError('Morning Slate', err, c);
        } finally {
            releaseMorningLock();
            releaseRun();
        }
    });
}
