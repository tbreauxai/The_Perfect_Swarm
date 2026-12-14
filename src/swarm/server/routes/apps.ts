/**
 * P1: per-app profile routes.
 *
 * The token is the only identity. An app reads and edits its own profile; an
 * admin app may list all profiles and edit the privileged fields.
 */
import type { Hono } from 'hono';
import type { ServerRouteContext } from './types.ts';
import { requireTenant } from '../tenant.ts';
import {
    appProfileStore,
    parseProfilePatch,
    ProfileStoreUnavailableError,
    PRIVILEGED_PROFILE_FIELDS
} from '../appProfileStore.ts';

const PRIVILEGED = new Set<string>(PRIVILEGED_PROFILE_FIELDS);

/** Explicit guard: the declaration build does not narrow the union by itself. */
function isRejected(result: ReturnType<typeof parseProfilePatch>): result is { ok: false; issues: string[] } {
    return result.ok === false;
}

function readTargetAppId(c: any): string {
    return String(c.req.param('appId') || '').trim();
}

export function registerAppsRoutes(app: Hono, ctx: ServerRouteContext): void {
    const store = ctx.profileStore || appProfileStore;

    app.get('/api/swarm/apps', (c) => {
        const tenant = requireTenant(c);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        if (!tenant.isAdmin) return c.json({ error: 'Admin required', reason: 'admin_required' }, 403);
        return c.json({ apps: store.list() });
    });

    app.get('/api/swarm/apps/self/profile', (c) => {
        const tenant = requireTenant(c);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        return c.json({ appId: tenant.appId, profile: store.get(tenant.appId) });
    });

    app.get('/api/swarm/apps/:appId/profile', (c) => {
        const tenant = requireTenant(c);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        const appId = readTargetAppId(c);
        if (!appId) return c.json({ error: 'Invalid app id', reason: 'invalid_app_id' }, 400);
        if (appId !== tenant.appId && !tenant.isAdmin) {
            return c.json({ error: 'Forbidden app profile', reason: 'forbidden_app', appId }, 403);
        }
        return c.json({ appId, profile: store.get(appId) });
    });

    app.put('/api/swarm/apps/:appId/profile', async (c) => {
        const tenant = requireTenant(c);
        if (!tenant) return c.json({ error: 'Unauthorized', reason: 'missing_caller_app' }, 401);
        const appId = readTargetAppId(c);
        if (!appId) return c.json({ error: 'Invalid app id', reason: 'invalid_app_id' }, 400);
        if (appId !== tenant.appId && !tenant.isAdmin) {
            return c.json({ error: 'Forbidden app profile', reason: 'forbidden_app', appId }, 403);
        }

        let body: any;
        try {
            body = await c.req.json();
        } catch {
            return c.json({ error: 'Invalid JSON body', reason: 'invalid_json' }, 400);
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
            return c.json({ error: 'Invalid profile', reason: 'invalid_profile', issues: ['body: must be a JSON object'] }, 400);
        }
        if (body.appId !== undefined) {
            if (body.appId !== appId) {
                return c.json({ error: 'App id cannot change', reason: 'app_id_mismatch', appId }, 400);
            }
            const { appId: _ignored, ...rest } = body;
            body = rest;
        }

        const parsed = parseProfilePatch(body);
        if (isRejected(parsed)) {
            return c.json({ error: 'Invalid profile', reason: 'invalid_profile', issues: parsed.issues }, 400);
        }

        if (!tenant.isAdmin) {
            const privileged = Object.keys(parsed.patch).filter((field) => PRIVILEGED.has(field));
            if (privileged.length > 0) {
                return c.json(
                    { error: 'Admin required', reason: 'admin_required', fields: privileged },
                    403
                );
            }
        }

        try {
            const profile = await store.update(appId, parsed.patch, tenant.appId);
            return c.json({ appId, profile });
        } catch (err) {
            if (err instanceof ProfileStoreUnavailableError) {
                return c.json({ error: 'Profile store unavailable', reason: 'profile_store_unavailable' }, 503);
            }
            throw err;
        }
    });
}
