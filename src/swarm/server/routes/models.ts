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
import { ensureCatalogProbeFresh, fetchProviderModels } from '../modelsProvider.ts';
import { discoverLiveModels, LiveModelsError, redactSecretValues } from '../liveModels.ts';
import type { ServerRouteContext } from './types.ts';
import { resolveEnvironment, handleServerError } from './helpers.ts';
import { scopeAppId, forbiddenAppResponse } from '../appAuth.ts';

export function registerModelsRoutes(app: Hono, ctx: ServerRouteContext): void {
    const { defaultCortex } = ctx;

    const handleLiveModels = async (c: any) => {
        const env = resolveEnvironment(c);
        try {
            const provider = c.req.query('provider');
            if (!provider) {
                return c.json({ error: 'Missing required query parameter: provider' }, 400);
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

            const env = resolveEnvironment(c);
            ensureCatalogProbeFresh(env).catch((err) =>
                console.warn('[catalog] request catch-up failed:', err?.message || err)
            );
            // Model listing uses server secrets only; ignore x-provider-key
            const models = await fetchProviderModels(provider, undefined, env, { boundedWaitMs: 8000 });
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
        return c.json(buildSwarmCapabilitiesManifest({ env }));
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
        return c.json(buildSwarmOpenApiSpec({ env, serverUrl }));
    });

    app.get('/api/swarm/metrics', (c) => {
        const payloadStats = globalPayloadCache.getStats();
        const semanticStats = globalSemanticCache.getStats();
        const tieredMetrics = globalTieredCache.getMetrics();
        const actionPlanStats = globalActionPlanCache.getStats();

        const totalHits = payloadStats.hits + semanticStats.hits + tieredMetrics.l1Hits + tieredMetrics.l2Hits + tieredMetrics.l3Hits + actionPlanStats.hits;
        const totalMisses = payloadStats.misses + semanticStats.misses + tieredMetrics.misses + actionPlanStats.misses;
        globalTelemetryCollector.syncCacheMetrics(totalHits, totalMisses);

        const snapshot = globalTelemetryCollector.getSnapshot();
        return c.json({
            ...snapshot,
            analystAccuracy: analystLedger.getMetrics(),
            specialistProfiles: globalSpecialistProfiler.getAllProfiles()
        });
    });

    const handleCortexIngest = async (c: any) => {
        try {
            const cortex = defaultCortex;
            if (!cortex) {
                return c.json({ error: 'Cortex not initialized' }, 503);
            }
            const body = await c.req.json().catch(() => ({}));
            const rawLessons = Array.isArray(body?.lessons)
                ? body.lessons
                : (Array.isArray(body?.items) ? body.items : []);
            if (rawLessons.length === 0) {
                return c.json({ error: 'Request body must include non-empty lessons[] array' }, 400);
            }
            // Writes never cross namespaces: a body appId the caller may not use is
            // ignored and the lesson lands in the caller's own namespace, as before.
            const appScope = scopeAppId(c, body?.appId);
            const callerAppId = (c as any).get?.('callerAppId') as string | undefined;
            const targetAppId = appScope.ok ? appScope.appId : callerAppId;
            const result = await cortex.ingestLessons(rawLessons, targetAppId);
            return c.json({ ok: true, ...result });
        } catch (err: any) {
            return handleServerError('Cortex Ingest', err, c);
        }
    };

    app.post('/api/cortex/ingest', handleCortexIngest);
    app.post('/api/swarm/cortex/ingest', handleCortexIngest);

    app.get('/api/swarm/cortex/diagnostics', async (c) => {
        try {
            const appScope = scopeAppId(c, c.req.query('appId'));
            if (!appScope.ok) return forbiddenAppResponse(c, appScope.appId);
            const cortex = defaultCortex;
            if (!cortex) {
                return c.json({ error: 'Cortex not initialized' }, 503);
            }
            const diagnostics = await buildCortexDiagnostics(cortex, appScope.appId);
            return c.json(diagnostics);
        } catch (err: any) {
            return handleServerError('Cortex Diagnostics', err, c);
        }
    });
}
