import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { createAdaptorServer, type ServerType } from '@hono/node-server';
import { getCortexForTenant, resolveCortexForRequest } from './tenantCortex.ts';
import { createTelemetryMiddleware } from '../telemetry.ts';
import { initBenchmarker } from '../benchmark.ts';
import type { SwarmServerOptions, SwarmServerApp } from './types.ts';
import { restoreLearningState } from './learningState.ts';
import {
    CATALOG_CACHE_TTL_MS,
    ensureCatalogProbeFresh,
    probeAllProviders,
    refreshProviderCatalogIfStale
} from './modelsProvider.ts';
import { createAppAuthMiddleware } from './appAuth.ts';
import { requireTenant } from './tenant.ts';
import { getAppProfile } from '../appProfiles.ts';
import { getRunDebugRecord } from '../engine/runDebugRecord.ts';
import { createCorsMiddleware } from './cors.ts';
import { initFeedbackDedupe } from './feedbackDedupe.ts';
import {
    type ServerRouteContext,
    handleServerError,
    registerAnalyzeRoutes,
    registerFeedbackRoutes,
    registerMorningRoutes,
    registerModelsRoutes,
    registerAppsRoutes
} from './routes/index.ts';
import { appProfileStore, type AppProfileBackend } from './appProfileStore.ts';

// Re-export all route helpers for 100% backward compatibility
export * from './routes/helpers.ts';
export * from './routes/types.ts';

export function chicagoParts(now: Date | number): { dateKey: string; hour: number } {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(now instanceof Date ? now : new Date(now));
    const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return {
        dateKey: `${values.year}-${values.month}-${values.day}`,
        hour: Number(values.hour)
    };
}

export function scheduledChicagoProbeDateKey(now: Date | number, lastProbeDateKey: string): string | null {
    const parts = chicagoParts(now);
    return parts.hour === 3 && parts.dateKey !== lastProbeDateKey ? parts.dateKey : null;
}

/** One profile-store readiness path for both /api/health and /api/ready. */
async function readProfileReadiness(profileStore: AppProfileBackend): Promise<{ ok: boolean; reason?: string }> {
    try {
        return await profileStore.readiness();
    } catch (err: any) {
        return { ok: false, reason: err?.message || String(err) };
    }
}

/**
 * Creates a standalone, zero-external-dependency Hono app for headless swarm deployments.
 * Supports both Edge runtimes (Cloudflare Pages/Workers) and Node.js (`server.listen()`).
 */
export function createSwarmServer(options: SwarmServerOptions = {}): SwarmServerApp {
    const app = new Hono() as SwarmServerApp;
    const defaultSettings = options.defaultSettings || {};
    const defaultAi = options.defaultAi;
    const defaultCortex = options.defaultCortex || getCortexForTenant(defaultSettings.appId || 'perfect-swarm', defaultAi);
    const profileStore = options.profileStore || appProfileStore;
    let nodeServer: ServerType | null = null;

    // Load durable records before traffic. /api/ready waits on the same load, so
    // a Render health check holds traffic until the saved profiles are present.
    Promise.resolve(profileStore.initialize?.()).catch((err) =>
        console.warn('[SwarmServer] Profile store load failed:', err?.message || err)
    );

    if (typeof process !== 'undefined' && process.env) {
        initBenchmarker(process.env);
    }

    // Initialize persistent dedupe (if RENDER_DISK_PATH is set)
    initFeedbackDedupe();

    // Restore durable learning state in the background: never blocks boot or requests.
    restoreLearningState().catch((err) =>
        console.warn('[SwarmServer] Background learning-state restore failed:', err?.message || err)
    );

    const serverEnv = typeof process !== 'undefined' ? (process.env as Record<string, any>) : {};
    if (serverEnv.SWARM_STARTUP_PROBE === '1' || serverEnv.SWARM_STARTUP_BENCHMARK === '1') {
        probeAllProviders(serverEnv).catch((err) =>
            console.warn('[catalog] Background catalog warming failed:', err?.message || err)
        );
    }

    // Catch up in the background because the free Render instance may sleep through the scheduled hour.
    ensureCatalogProbeFresh(serverEnv).catch((err) =>
        console.warn('[catalog] startup catch-up failed:', err?.message || err)
    );

    // Keep the in-memory provider catalogue warm on a short TTL. Request handlers
    // read the cached snapshot and never trigger provider probes.
    refreshProviderCatalogIfStale(serverEnv).catch((err) =>
        console.warn('[catalog] background refresh failed:', err?.message || err)
    );

    if (typeof setInterval !== 'undefined') {
        const catalogRefreshTimer = setInterval(() => {
            const env = typeof process !== 'undefined' ? (process.env as Record<string, any>) : {};
            refreshProviderCatalogIfStale(env).catch((err) =>
                console.warn('[catalog] background refresh failed:', err?.message || err)
            );
        }, CATALOG_CACHE_TTL_MS);
        (catalogRefreshTimer as any).unref?.();

        // The free Render instance may sleep through 3 AM; probe once per Chicago date when awake.
        let lastProbeDateKey = '';
        const dailyProbeTimer = setInterval(() => {
            const dateKey = scheduledChicagoProbeDateKey(new Date(), lastProbeDateKey);
            if (!dateKey) return;
            lastProbeDateKey = dateKey;
            const env = typeof process !== 'undefined' ? process.env : {};
            probeAllProviders(env as Record<string, any>).catch((err) =>
                console.warn('[catalog] scheduled probe failed:', err?.message || err)
            );
        }, 15 * 60 * 1000);
        (dailyProbeTimer as any).unref?.();
    }

    app.listen = function (portOrOpts?: any, hostnameOrCb?: any, cb?: any): any {
        let port = typeof portOrOpts === 'number' ? portOrOpts : (options.port ?? 3000);
        let hostname = typeof hostnameOrCb === 'string' ? hostnameOrCb : (options.host ?? '0.0.0.0');
        let callback = typeof hostnameOrCb === 'function' ? hostnameOrCb : (typeof cb === 'function' ? cb : undefined);

        if (typeof portOrOpts === 'function') {
            callback = portOrOpts;
            port = options.port ?? 3000;
        }

        if (!nodeServer) {
            nodeServer = createAdaptorServer({ fetch: app.fetch });
        }
        return nodeServer.listen(port, hostname, callback);
    };

    app.address = function (): any {
        return nodeServer?.address() || { port: options.port ?? 3000 };
    };

    app.close = function (cb?: (err?: Error) => void): any {
        if (nodeServer) {
            return nodeServer.close(cb);
        }
        if (cb) cb();
    };

    // Apply security headers to every response
    app.use('*', async (c, next) => {
        c.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://the-perfect-swarm.onrender.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
        c.header('X-Frame-Options', 'DENY');
        c.header('X-Content-Type-Options', 'nosniff');
        c.header('Referrer-Policy', 'no-referrer');
        await next();
    });

    if (options.cors !== false) {
        app.use('*', createCorsMiddleware());
    }

    // Caller token identifies the app. It does not restrict sibling memory reads.
    // /api/health stays open for the keep-awake ping.
    app.use('*', async (c, next) => {
        if ((c as any).get('callerAppId')) return next();
        return createAppAuthMiddleware()(c, next);
    });

    // Apply telemetry middleware to track request latency across all endpoints
    app.use('*', createTelemetryMiddleware());

    app.onError((err, c) => {
        return handleServerError('Unhandled', err, c);
    });

    app.get('/api/health', async (c) => {
        const profiles = await readProfileReadiness(profileStore);
        return c.json({
            status: 'ok',
            edge: true,
            profiles: profiles.ok ? 'ready' : 'degraded'
        });
    });

    // Render health check. 503 until the profile store and the cortex are usable.
    // /api/health stays 200 for the keep-awake ping and older clients, but reads
    // the same profile-store readiness result as this route.
    app.get('/api/ready', async (c) => {
        const profiles = await readProfileReadiness(profileStore);
        const cortex = defaultCortex?.isAvailable
            ? { ok: true }
            : { ok: false, reason: 'cortex_unavailable' };
        const ok = profiles.ok && cortex.ok;
        return c.json(
            {
                status: ok ? 'ready' : 'degraded',
                profiles: profiles.ok ? 'ready' : 'degraded',
                cortex: cortex.ok ? 'ready' : 'degraded',
                ...(profiles.ok ? {} : { profileReason: profiles.reason }),
                ...(cortex.ok ? {} : { cortexReason: cortex.reason })
            },
            ok ? 200 : 503
        );
    });

    const swarmBodyLimit = bodyLimit({
        maxSize: 10 * 1024 * 1024, // Expanded to 10MB to support high-volume datasets
        onError: (c) => c.json({ error: 'Payload Too Large' }, 413)
    });

    const routeCtx: ServerRouteContext = {
        defaultSettings,
        defaultAi,
        defaultCortex,
        cortexForApp: (appId: string) =>
            resolveCortexForRequest(appId, defaultSettings.appId, defaultCortex, defaultAi),
        profileStore,
        swarmBodyLimit
    };

    // Register modular route controllers
    registerFeedbackRoutes(app, routeCtx);
    registerMorningRoutes(app, routeCtx);
    registerModelsRoutes(app, routeCtx);
    registerAppsRoutes(app, routeCtx);
    registerAnalyzeRoutes(app, routeCtx);

    app.get('/api/debug/runs/:workflowId', (c) => {
        const tenant = requireTenant(c);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        const profile = getAppProfile(tenant.appId);
        if (!profile.capabilities.debugTrace) {
            return c.json({ error: 'Not found' }, 404);
        }
        const wfId = c.req.param('workflowId');
        const rec = getRunDebugRecord(wfId, tenant.appId, tenant.isAdmin);
        if (!rec) {
            return c.json({ error: 'Not found' }, 404);
        }
        return c.json(rec);
    });

    app.all('/api/*', (c) => {
        return c.json({ error: 'Not found' }, 404);
    });

    return app;
}
