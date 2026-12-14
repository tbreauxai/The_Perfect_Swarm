/**
 * Per-app caller tokens. A token identifies who is calling and which app
 * namespaces it may act on: its own, plus anything in its allow-list.
 *
 * Both existing formats keep working unchanged:
 *   SWARM_APP_TOKENS="duelodds:secret-one,perfect-swarm:secret-two"
 *   SWARM_APP_TOKENS='{"duelodds":"a:b","fantasy":"c"}'
 *
 * Cross-app access is opt-in. The compact form adds the allow-list as a final
 * `|`-separated segment, which real tokens do not contain, so tokens with a
 * colon keep their current meaning:
 *   SWARM_APP_TOKENS="dashboard:secret:duelodds|perfect-swarm"
 *   SWARM_APP_TOKENS="dashboard:secret:duelodds|"   # one extra namespace
 *   SWARM_APP_TOKENS="admin:secret:*"               # every namespace
 * The JSON form accepts an object value for the same thing and needs no
 * trailing separator:
 *   SWARM_APP_TOKENS='{"dashboard":{"token":"secret","allow":["duelodds"]}}'
 */
export type AppCaller = { appId: string; allow: string[] };

export type AppTokenEntry = { token: string; allow: string[] };

const ALLOW_SEPARATOR = '|';

function trimAllowList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const allow = value
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean);
    return Array.from(new Set(allow));
}

export function parseAppTokens(raw: string | undefined | null): Map<string, AppTokenEntry> {
    const tokens = new Map<string, AppTokenEntry>();
    if (!raw || !raw.trim()) return tokens;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed) as Record<string, unknown>;
            for (const [appId, value] of Object.entries(parsed)) {
                if (!appId) continue;
                if (typeof value === 'string' && value) {
                    tokens.set(appId, { token: value, allow: [] });
                    continue;
                }
                if (value && typeof value === 'object') {
                    const entry = value as { token?: unknown; allow?: unknown };
                    if (typeof entry.token === 'string' && entry.token) {
                        tokens.set(appId, { token: entry.token, allow: trimAllowList(entry.allow) });
                    }
                }
            }
            return tokens;
        } catch {
            return tokens;
        }
    }
    for (const part of trimmed.split(',')) {
        const piece = part.trim();
        if (!piece) continue;
        const splitAt = piece.indexOf(':');
        if (splitAt <= 0) continue;
        const appId = piece.slice(0, splitAt).trim();
        let rest = piece.slice(splitAt + 1).trim();
        if (!appId || !rest) continue;
        let allow: string[] = [];
        const lastColon = rest.lastIndexOf(':');
        if (lastColon >= 0) {
            const tail = rest.slice(lastColon + 1).trim();
            if (tail.includes(ALLOW_SEPARATOR) || tail === '*') {
                allow = Array.from(
                    new Set(
                        tail
                            .split(ALLOW_SEPARATOR)
                            .map((id) => id.trim())
                            .filter(Boolean)
                    )
                );
                rest = rest.slice(0, lastColon).trim();
            }
        }
        if (!rest) continue;
        tokens.set(appId, { token: rest, allow });
    }
    return tokens;
}

export function tokensEqual(a: string, b: string): boolean {
    const enc = new TextEncoder();
    const left = enc.encode(a);
    const right = enc.encode(b);
    const len = Math.max(left.length, right.length);
    let diff = left.length ^ right.length;
    for (let i = 0; i < len; i++) diff |= (left[i] || 0) ^ (right[i] || 0);
    return diff === 0;
}

export function resolveCaller(authorization: string | undefined, tokens: Map<string, AppTokenEntry>): AppCaller | null {
    if (!authorization || tokens.size === 0) return null;
    const match = authorization.match(/^Bearer\s+(\S+)\s*$/i);
    if (!match) return null;
    const presented = match[1];
    if (presented === undefined) return null;
    for (const [appId, entry] of tokens) {
        if (tokensEqual(presented, entry.token)) {
            // A caller always owns its own namespace; the allow-list is additive.
            return { appId, allow: Array.from(new Set([appId, ...entry.allow])) };
        }
    }
    return null;
}

export function callerCanAccessApp(caller: AppCaller, targetAppId?: string | null): boolean {
    if (!targetAppId) return true;
    if (targetAppId === caller.appId) return true;
    return caller.allow.includes('*') || caller.allow.includes(targetAppId);
}

/**
 * Resolves the app namespace a request may act on.
 *
 * - No caller (auth disabled or open mode): the requested app is used as-is.
 * - Caller asking for its own namespace or nothing: its own namespace.
 * - Caller asking for another namespace: allowed only when the token's
 *   allow-list covers it, otherwise `ok: false` and the route answers 403.
 */
export type AppScope =
    | { ok: true; appId: string | undefined }
    | { ok: false; appId: string };

export function scopeAppId(c: any, requestedAppId?: unknown): AppScope {
    const callerAppId = c?.get?.('callerAppId') as string | undefined;
    const allow = (c?.get?.('callerAllow') as string[] | undefined) || [];
    const requested =
        typeof requestedAppId === 'string' && requestedAppId.trim() ? requestedAppId.trim() : undefined;

    if (!callerAppId) return { ok: true, appId: requested };
    if (!requested || requested === callerAppId) return { ok: true, appId: callerAppId };
    if (allow.includes('*') || allow.includes(requested)) return { ok: true, appId: requested };
    return { ok: false, appId: requested };
}

export function forbiddenAppResponse(c: any, appId: string) {
    return c.json({ error: 'Forbidden app namespace', reason: 'forbidden_app', appId }, 403);
}

/** Admin powers come from SWARM_ADMIN_APPS, never from a `*` allow-list. */
export function isAdminApp(appId: string | undefined | null, env?: Record<string, any>): boolean {
    if (!appId) return false;
    const source = env || (typeof process !== 'undefined' ? (process.env as Record<string, any>) : {});
    const raw = source?.SWARM_ADMIN_APPS;
    if (typeof raw !== 'string' || !raw.trim()) return false;
    return raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
        .includes(String(appId).trim());
}

export function readAuthEnv(env: Record<string, any> | undefined): { tokens: Map<string, AppTokenEntry>; required: boolean } {
    const source = env || {};
    const tokens = parseAppTokens(source.SWARM_APP_TOKENS);
    const disabled = source.SWARM_AUTH_DISABLED === 'true' && source.NODE_ENV !== 'production';
    const required = !disabled;
    return { tokens, required };
}

let authDisabledWarned = false;

function warnAuthDisabledOnce(appId: string): void {
    if (authDisabledWarned) return;
    authDisabledWarned = true;
    console.warn(
        `[SwarmAuth] SWARM_AUTH_DISABLED=true (non-production). Requests act as local tenant '${appId}'.`
    );
}

export function createAppAuthMiddleware() {
    return async (c: any, next: any) => {
        if (c.get && c.get('callerAppId')) return next();
        const path = c.req.path || '/';
        // Only API routes are authenticated. The dashboard HTML must load
        // before the browser can attach the token from localStorage.
        if (c.req.method === 'OPTIONS' || path === '/api/health' || path === '/api/ready' || !path.startsWith('/api/')) return next();
        const env = Object.assign({}, typeof process !== 'undefined' ? process.env : {}, c.env || {});
        const { tokens, required } = readAuthEnv(env);
        if (!required) {
            // Development only: one local tenant, so requireTenant(c) stays pure
            // and no route has to special-case auth being off.
            const localAppId = String(env.SWARM_DEFAULT_APP_ID || 'perfect-swarm').trim() || 'perfect-swarm';
            c.set('callerAppId', localAppId);
            c.set('callerAllow', [localAppId]);
            c.set('callerIsAdmin', false);
            warnAuthDisabledOnce(localAppId);
            return next();
        }
        if (tokens.size === 0) {
            return c.json({ error: 'auth not configured' }, 503);
        }
        const caller = resolveCaller(c.req.header('authorization') || c.req.header('Authorization'), tokens);
        if (!caller) return c.json({ error: 'Unauthorized' }, 401);
        // `?appId=` selects a namespace, so it is checked here for every route: a
        // token may only name its own app unless the token allow-lists another one.
        const requestedAppId = typeof c.req.query === 'function' ? c.req.query('appId') : undefined;
        if (!callerCanAccessApp(caller, requestedAppId)) {
            return forbiddenAppResponse(c, requestedAppId as string);
        }
        c.set('callerAppId', caller.appId);
        c.set('callerAllow', caller.allow);
        c.set('callerIsAdmin', isAdminApp(caller.appId, env));
        await next();
    };
}
