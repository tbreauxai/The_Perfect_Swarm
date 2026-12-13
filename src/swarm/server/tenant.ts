import { getAppProfile, type AppProfile } from '../appProfiles.ts';
import { isAdminApp } from './appAuth.ts';

/**
 * Trusted request identity. It comes only from the bearer token (or the
 * development fallback set by the auth middleware). A request body `appId`
 * is never identity.
 */
export interface Tenant {
    appId: string;
    allow: string[];
    isAdmin: boolean;
}

export type ResolvedTenantRequest =
    | {
          ok: true;
          tenant: Tenant;
          profile: AppProfile;
          targetAppId: string;
      }
    | { ok: false; status: 401 | 403; reason: string };

const SHARED_NAMESPACES = new Set(['global', 'shared']);

export function requireTenant(c: any, fallbackAppId?: string): Tenant | null {
    const resolved = c?.get?.('callerAppId') || fallbackAppId;
    if (!resolved || !String(resolved).trim()) return null;
    const appId = String(resolved).trim();
    const storedAllow = (c?.get?.('callerAllow') as string[] | undefined) || [appId];
    const allow = Array.from(new Set([appId, ...storedAllow]));
    const isAdmin = c?.get?.('callerIsAdmin') === true || isAdminApp(appId);
    return { appId, allow, isAdmin };
}

export function isSharedNamespace(appId: string | undefined | null): boolean {
    return Boolean(appId && SHARED_NAMESPACES.has(String(appId).trim().toLowerCase()));
}

/**
 * One place for the read/write namespace rules.
 * - reads: own namespace, or an allow-listed one
 * - writes: own namespace only; `global`/`shared` needs admin + sharedWrite
 */
export function resolveTenantRequest(
    c: any,
    requestedAppId?: unknown,
    options?: { write?: boolean; fallbackAppId?: string }
): ResolvedTenantRequest {
    const tenant = requireTenant(c, options?.fallbackAppId);
    if (!tenant) return { ok: false, status: 401, reason: 'missing_caller_app' };
    const profile = getAppProfile(tenant.appId);
    const requested =
        typeof requestedAppId === 'string' && requestedAppId.trim() ? requestedAppId.trim() : undefined;

    if (options?.write) {
        if (!requested || requested === tenant.appId) {
            return { ok: true, tenant, profile, targetAppId: tenant.appId };
        }
        if (isSharedNamespace(requested)) {
            if (tenant.isAdmin && profile.capabilities.sharedWrite) {
                return { ok: true, tenant, profile, targetAppId: requested };
            }
            return { ok: false, status: 403, reason: 'shared_write_forbidden' };
        }
        if (tenant.isAdmin) {
            return { ok: true, tenant, profile, targetAppId: requested };
        }
        return { ok: false, status: 403, reason: 'forbidden_app' };
    }

    if (!requested || requested === tenant.appId) {
        return { ok: true, tenant, profile, targetAppId: tenant.appId };
    }
    if (tenant.allow.includes('*') || tenant.allow.includes(requested)) {
        return { ok: true, tenant, profile, targetAppId: requested };
    }
    return { ok: false, status: 403, reason: 'forbidden_app' };
}

export function tenantErrorResponse(
    c: any,
    result: ResolvedTenantRequest | { status: 401 | 403; reason: string },
    appId?: string
) {
    // The declaration build runs with strict mode off, so it does not narrow the
    // discriminated union at the call sites. Check the error shape here instead.
    if (!('status' in result)) {
        return c.json({ error: 'Unexpected tenant state' }, 500);
    }
    if (result.status === 401) {
        return c.json({ error: 'Unauthorized', reason: result.reason }, 401);
    }
    return c.json(
        {
            error: result.reason === 'shared_write_forbidden' ? 'Shared namespace write forbidden' : 'Forbidden app namespace',
            reason: result.reason,
            ...(appId ? { appId } : {})
        },
        403
    );
}
