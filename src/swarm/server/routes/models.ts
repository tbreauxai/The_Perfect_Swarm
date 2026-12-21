import type { Hono } from 'hono';
import { DEFAULT_PROVIDER_MODELS } from '../../agent.ts';
import { globalPayloadCache, globalSemanticCache } from '../../cache.ts';
import { globalTieredCache } from '../../tieredCache.ts';
import { globalActionPlanCache } from '../../actionPlanCache.ts';
import { globalTelemetryCollector } from '../../telemetry.ts';
import { analystLedger } from '../../feedback.ts';
import { globalSpecialistProfiler } from '../../loadBalancer.ts';
import { buildCortexDiagnostics } from '../cortexDiagnostics.ts';
import { buildSwarmCapabilitiesManifest, buildSwarmOpenApiSpec } from '../capabilities.ts';
import { getProviderCatalogSnapshot } from '../modelsProvider.ts';
import { isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from '../../providers/registry.ts';
import { discoverLiveModels, LiveModelsError, redactSecretValues } from '../liveModels.ts';
import type { ServerRouteContext } from './types.ts';
import { resolveEnvironment, handleServerError } from './helpers.ts';
import { scopeAppId, forbiddenAppResponse } from '../appAuth.ts';
import { requireTenant, resolveTenantRequest, tenantErrorResponse } from '../tenant.ts';
import { createToolRegistryForApp, getAppProfile } from '../../appProfiles.ts';
import { resolveCortexForRequest } from '../tenantCortex.ts';
import { globalRunLimiter, RUN_LIMIT_RETRY_AFTER_SECONDS } from '../runLimits.ts';

export function registerModelsRoutes(app: Hono, ctx: ServerRouteContext): void {
    const { defaultCortex } = ctx;

    const handleLiveModels = async (c: any) => {
        const env = resolveEnvironment(c);
        try {
            const provider = c.req.query('provider');
            if (!provider) {
                return c.json({ error: 'Missing required query parameter: provider' }, 400);
            }
            if (isRemovedProvider(provider)) {
                return c.json({ error: `${NO_REMAINING_PROVIDER_OUTCOME}: provider '${provider}' was removed from the provider roster` }, 400);
            }
            const refresh = String(c.req.query('refresh') || '').toLowerCase() === 'true';
            const probe = String(c.req.query('probe') || '').toLowerCase() === 'true';
            const result = await discoverLiveModels(provider, env, { refresh, probe });
            return c.json(result);
        } catch (err: any) {
            const safeMsg = redactSecretValues(err?.message || err, env);
            if (err instanceof LiveModelsError) {
                return c.json({ error: safeMsg }, err.status as any);
            }
            return handleServerError('LiveModels', new Error(safeMsg), c);
        }
    };

    app.get('/api/swarm/models/live', handleLiveModels);
    app.get('/api/models/live', handleLiveModels);

    app.get('/api/swarm/models', async (c) => {
        try {
            const provider = c.req.query('provider');
            if (!provider) {
                return c.json({ error: 'Missing required query parameter: provider' }, 400);
            }
            if (isRemovedProvider(provider)) {
                return c.json({ error: `${NO_REMAINING_PROVIDER_OUTCOME}: provider '${provider}' was removed from the provider roster` }, 400);
            }

            const env = resolveEnvironment(c);
            // Model listing reads only the in-memory catalogue snapshot. Background
            // startup/timer probes keep it fresh and never block this request.
            const snapshot = getProviderCatalogSnapshot(provider, env);
            c.header('X-Catalog-Status', snapshot.status);
            c.header('X-Catalog-TTL-Ms', String(snapshot.ttlMs));
            if (snapshot.lastProbeAt) {
                c.header('X-Catalog-Last-Probe', new Date(snapshot.lastProbeAt).toISOString());
            }
            // Model listing uses server secrets only; ignore x-provider-key.
            const models = snapshot.models.map((model: any) => ({
                ...model,
                catalogStatus: snapshot.status
            }));
            return c.json(models);
        } catch (err: any) {
            return handleServerError('Models', err, c);
        }
    });

    app.get('/api/swarm/config', (c) => {
        return c.json({ defaultModels: DEFAULT_PROVIDER_MODELS });
    });

    app.get('/api/swarm/capabilities', (c) => {
        const env = resolveEnvironment(c);
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        return c.json(
            buildSwarmCapabilitiesManifest({ env, toolRegistry: createToolRegistryForApp(getAppProfile(tenant.appId)) })
        );
    });

    app.get('/api/swarm/openapi.json', (c) => {
        const env = resolveEnvironment(c);
        let serverUrl = 'http://127.0.0.1:3000';
        try {
            const parsed = new URL(c.req.url);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
                serverUrl = parsed.origin;
            }
        } catch {
            // fallback to default serverUrl
        }
        const tenant = requireTenant(c, ctx.defaultSettings?.appId);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        return c.json(
            buildSwarmOpenApiSpec({
                env,
                serverUrl,
                toolRegistry: createToolRegistryForApp(getAppProfile(tenant.appId))
            })
        );
    });

    app.get('/api/swarm/metrics', (c) => {
        const resolved = resolveTenantRequest(c, c.req.query("appId"), { fallbackAppId: ctx.defaultSettings?.appId });
        if (!resolved.ok) {
            return tenantErrorResponse(c, resolved, typeof c.req.query('appId') === 'string' ? c.req.query('appId') : undefined);
        }
        const metricsAppId = resolved.targetAppId;
        const payloadStats = globalPayloadCache.getStats();
        const semanticStats = globalSemanticCache.getStats();
        const tieredMetrics = globalTieredCache.getMetrics();
        const actionPlanStats = globalActionPlanCache.getStats();

        const totalHits = payloadStats.hits + semanticStats.hits + tieredMetrics.l1Hits + tieredMetrics.l2Hits + tieredMetrics.l3Hits + actionPlanStats.hits;
        const totalMisses = payloadStats.misses + semanticStats.misses + tieredMetrics.misses + actionPlanStats.misses;
        globalTelemetryCollector.syncCacheMetrics(totalHits, totalMisses);

        const snapshot = globalTelemetryCollector.getSnapshot();
        // D3: the per-app run limiter was invisible, so a live 429 could only be
        // seen by firing runs. Report the slots in use against the profile ceiling.
        const runLimits = {
            appId: metricsAppId,
            activeRuns: globalRunLimiter.activeCount(metricsAppId),
            maxConcurrentRuns: getAppProfile(metricsAppId).limits.maxConcurrentRuns,
            retryAfterSeconds: RUN_LIMIT_RETRY_AFTER_SECONDS
        };
        return c.json({
            ...snapshot,
            appId: metricsAppId,
            runLimits,
            analystAccuracy: analystLedger.getMetrics(metricsAppId),
            specialistProfiles: globalSpecialistProfiler.getAllProfiles(metricsAppId),
            globalCache: { payload: payloadStats, semantic: semanticStats, tiered: tieredMetrics, actionPlan: actionPlanStats }
        });
    });

    const handleCortexIngest = async (c: any) => {
        try {
            const body = await c.req.json().catch(() => ({}));
            const rawLessons = Array.isArray(body?.lessons)
                ? body.lessons
                : (Array.isArray(body?.items) ? body.items : []);
            if (rawLessons.length === 0) {
                return c.json({ error: 'Request body must include non-empty lessons[] array' }, 400);
            }
            // TEN-01: a write lands in the trusted namespace only. A foreign
            // target is 403, and `global`/`shared` needs admin + sharedWrite.
            const resolved = resolveTenantRequest(c, body?.appId, { write: true, fallbackAppId: ctx.defaultSettings?.appId });
            if (!resolved.ok) {
                return tenantErrorResponse(
                    c,
                    resolved,
                    typeof body?.appId === 'string' ? body.appId : undefined
                );
            }
            if (!resolved.profile.capabilities.ingest) {
                return c.json({ error: 'Ingest disabled for this app', reason: 'forbidden_app', appId: resolved.tenant.appId }, 403);
            }
            const cortex = resolveCortexForRequest(
                resolved.targetAppId,
                ctx.defaultSettings?.appId,
                defaultCortex,
                ctx.defaultAi
            );
            if (!cortex) {
                return c.json({ error: 'Cortex not initialized' }, 503);
            }
            const isSharedTarget = resolved.targetAppId === 'global' || resolved.targetAppId === 'shared';
            const result = await cortex.ingestLessons(rawLessons, resolved.targetAppId, {
                allowShared: isSharedTarget
            });
            return c.json({ ok: true, appId: resolved.targetAppId, ...result });
        } catch (err: any) {
            return handleServerError('Cortex Ingest', err, c);
        }
    };

    app.post('/api/cortex/ingest', handleCortexIngest);
    app.post('/api/swarm/cortex/ingest', handleCortexIngest);

    app.get('/api/swarm/cortex/diagnostics', async (c) => {
        try {
            const resolved = resolveTenantRequest(c, c.req.query("appId"), { fallbackAppId: ctx.defaultSettings?.appId });
            if (!resolved.ok) {
                return tenantErrorResponse(c, resolved, typeof c.req.query('appId') === 'string' ? c.req.query('appId') : undefined);
            }
            const cortex = resolveCortexForRequest(
                resolved.targetAppId,
                ctx.defaultSettings?.appId,
                defaultCortex,
                ctx.defaultAi
            );
            if (!cortex) {
                return c.json({ error: 'Cortex not initialized' }, 503);
            }
            const diagnostics = await buildCortexDiagnostics(cortex, resolved.targetAppId);
            return c.json(diagnostics);
        } catch (err: any) {
            return handleServerError('Cortex Diagnostics', err, c);
        }
    });
}
