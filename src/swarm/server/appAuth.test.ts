import { describe, expect, it } from 'vitest';
import {
    parseAppTokens,
    resolveCaller,
    tokensEqual,
    createAppAuthMiddleware,
    callerCanAccessApp,
    scopeAppId
} from './appAuth.ts';

describe('app auth tokens', () => {
    it('parses comma-separated app tokens', () => {
        const tokens = parseAppTokens('duelodds:secret-one,perfect-swarm:secret-two');
        expect(tokens.get('duelodds')).toEqual({ token: 'secret-one', allow: [] });
        expect(tokens.get('perfect-swarm')).toEqual({ token: 'secret-two', allow: [] });
    });

    it('parses a JSON token map', () => {
        const tokens = parseAppTokens('{"duelodds":"a:b","fantasy":"c"}');
        expect(tokens.get('duelodds')).toEqual({ token: 'a:b', allow: [] });
        expect(tokens.get('fantasy')).toEqual({ token: 'c', allow: [] });
    });

    it('parses an allow-list in the compact form', () => {
        const tokens = parseAppTokens('dashboard:secret:duelodds|perfect-swarm,admin:s3cret:*,single:tok:other|');
        expect(tokens.get('dashboard')).toEqual({ token: 'secret', allow: ['duelodds', 'perfect-swarm'] });
        expect(tokens.get('admin')).toEqual({ token: 's3cret', allow: ['*'] });
        expect(tokens.get('single')).toEqual({ token: 'tok', allow: ['other'] });
    });

    it('keeps a token that itself contains a colon intact', () => {
        const tokens = parseAppTokens('duelodds:a:b,plain:secret');
        expect(tokens.get('duelodds')).toEqual({ token: 'a:b', allow: [] });
        expect(tokens.get('plain')).toEqual({ token: 'secret', allow: [] });
    });

    it('parses a JSON token map with allow-lists', () => {
        const tokens = parseAppTokens('{"dash":{"token":"t","allow":["duelodds"]},"plain":"p"}');
        expect(tokens.get('dash')).toEqual({ token: 't', allow: ['duelodds'] });
        expect(tokens.get('plain')).toEqual({ token: 'p', allow: [] });
    });

    it('identifies the caller and includes its own namespace in the allow-list', () => {
        const tokens = parseAppTokens('duelodds:secret-one,dashboard:dash-token:duelodds|');
        expect(resolveCaller('Bearer secret-one', tokens)).toEqual({ appId: 'duelodds', allow: ['duelodds'] });
        expect(resolveCaller('Bearer dash-token', tokens)).toEqual({
            appId: 'dashboard',
            allow: ['dashboard', 'duelodds']
        });
        expect(resolveCaller('Bearer wrong', tokens)).toBeNull();
        expect(resolveCaller(undefined, tokens)).toBeNull();
    });

    it('compares tokens without matching a prefix', () => {
        expect(tokensEqual('secret', 'secret')).toBe(true);
        expect(tokensEqual('secret', 'secret-extra')).toBe(false);
    });
});

describe('callerCanAccessApp', () => {
    const caller = { appId: 'app-a', allow: ['app-a', 'app-b'] };

    it('always allows the caller own namespace', () => {
        expect(callerCanAccessApp(caller, 'app-a')).toBe(true);
    });

    it('allows an explicit allow-list entry and rejects everything else', () => {
        expect(callerCanAccessApp(caller, 'app-b')).toBe(true);
        expect(callerCanAccessApp(caller, 'app-c')).toBe(false);
    });

    it('treats a missing target as unconstrained', () => {
        expect(callerCanAccessApp(caller, undefined)).toBe(true);
    });
});

describe('scopeAppId', () => {
    const ctx = (callerAppId?: string, callerAllow?: string[]) => ({
        get: (key: string) => (key === 'callerAppId' ? callerAppId : key === 'callerAllow' ? callerAllow : undefined)
    });

    it('defaults an authenticated caller to its own namespace', () => {
        expect(scopeAppId(ctx('app-a', ['app-a']), undefined)).toEqual({ ok: true, appId: 'app-a' });
        expect(scopeAppId(ctx('app-a', ['app-a']), '  ')).toEqual({ ok: true, appId: 'app-a' });
        expect(scopeAppId(ctx('app-a', ['app-a']), 'app-a')).toEqual({ ok: true, appId: 'app-a' });
    });

    it('rejects a foreign namespace that is not allow-listed', () => {
        expect(scopeAppId(ctx('app-a', ['app-a']), 'app-b')).toEqual({ ok: false, appId: 'app-b' });
    });

    it('allows a namespace named by the token allow-list', () => {
        expect(scopeAppId(ctx('dash', ['dash', 'app-b']), 'app-b')).toEqual({ ok: true, appId: 'app-b' });
        expect(scopeAppId(ctx('admin', ['*']), 'app-c')).toEqual({ ok: true, appId: 'app-c' });
    });

    it('passes the requested namespace through when auth is disabled', () => {
        expect(scopeAppId(ctx(undefined, undefined), 'app-b')).toEqual({ ok: true, appId: 'app-b' });
        expect(scopeAppId(ctx(undefined, undefined), undefined)).toEqual({ ok: true, appId: undefined });
    });
});

describe('app auth middleware scope', () => {
    const runMiddleware = async (middleware: any, path: string, authorization?: string, env?: any) => {
        const [routePath, queryString] = path.split('?');
        const params = new URLSearchParams(queryString || '');
        const c: any = {
            req: {
                method: 'GET',
                path: routePath,
                query: (key: string) => params.get(key) || undefined,
                header: (name: string) => authorization
            },
            env: env || {},
            json: (body: unknown, status: number) => ({ body, status }),
            set: (): void => undefined,
            get: (): undefined => undefined
        };
        let nextCalled = false;
        const result = await middleware(c, async () => { nextCalled = true; });
        return { nextCalled, result };
    };

    it('lets the dashboard load and still blocks API routes', async () => {
        const previous = process.env.SWARM_APP_TOKENS;
        const previousNodeEnv = process.env.NODE_ENV;
        process.env.SWARM_APP_TOKENS = 'perfect-swarm:secret';
        process.env.NODE_ENV = 'production';
        const middleware = createAppAuthMiddleware();

        try {
            expect((await runMiddleware(middleware, '/')).nextCalled).toBe(true);
            expect((await runMiddleware(middleware, '/assets/index.js')).nextCalled).toBe(true);
            expect((await runMiddleware(middleware, '/api/health')).nextCalled).toBe(true);
            expect((await runMiddleware(middleware, '/api/swarm/metrics')).nextCalled).toBe(false);
            expect((await runMiddleware(middleware, '/api/swarm/metrics', 'Bearer secret')).nextCalled).toBe(true);
        } finally {
            if (previous === undefined) delete process.env.SWARM_APP_TOKENS;
            else process.env.SWARM_APP_TOKENS = previous;
            if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = previousNodeEnv;
        }
    });

    it('enforces fail-closed rules correctly', async () => {
        const middleware = createAppAuthMiddleware();

        // production + no env -> /api/swarm/analyze 503, /api/health 200
        let res = await runMiddleware(middleware, '/api/swarm/analyze', undefined, { NODE_ENV: 'production' });
        expect(res.nextCalled).toBe(false);
        expect(res.result).toEqual({ body: { error: 'auth not configured' }, status: 503 });

        res = await runMiddleware(middleware, '/api/health', undefined, { NODE_ENV: 'production' });
        expect(res.nextCalled).toBe(true);

        // production + tokens + no header -> 401
        res = await runMiddleware(middleware, '/api/swarm/analyze', undefined, { NODE_ENV: 'production', SWARM_APP_TOKENS: 'app:secret' });
        expect(res.nextCalled).toBe(false);
        expect(res.result).toEqual({ body: { error: 'Unauthorized' }, status: 401 });

        // production + valid token -> 200 (next called)
        res = await runMiddleware(middleware, '/api/swarm/analyze', 'Bearer secret', { NODE_ENV: 'production', SWARM_APP_TOKENS: 'app:secret' });
        expect(res.nextCalled).toBe(true);

        // production + SWARM_AUTH_DISABLED=true -> still enforced (503 without tokens)
        res = await runMiddleware(middleware, '/api/swarm/analyze', undefined, { NODE_ENV: 'production', SWARM_AUTH_DISABLED: 'true' });
        expect(res.nextCalled).toBe(false);
        expect(res.result).toEqual({ body: { error: 'auth not configured' }, status: 503 });

        // NODE_ENV=development + SWARM_AUTH_DISABLED=true -> allowed
        res = await runMiddleware(middleware, '/api/swarm/analyze', undefined, { NODE_ENV: 'development', SWARM_AUTH_DISABLED: 'true' });
        expect(res.nextCalled).toBe(true);

        // development + no flag + no tokens -> 503
        res = await runMiddleware(middleware, '/api/swarm/analyze', undefined, { NODE_ENV: 'development' });
        expect(res.nextCalled).toBe(false);
        expect(res.result).toEqual({ body: { error: 'auth not configured' }, status: 503 });
    });

    it('rejects a foreign appId query parameter for every api route', async () => {
        const env = { NODE_ENV: 'production', SWARM_APP_TOKENS: 'app-a:token-a,dash:dash-token:app-b|' };
        const middleware = createAppAuthMiddleware();

        let res = await runMiddleware(middleware, '/api/swarm/analyze?appId=app-b', 'Bearer token-a', env);
        expect(res.nextCalled).toBe(false);
        expect(res.result).toEqual({
            body: { error: 'Forbidden app namespace', reason: 'forbidden_app', appId: 'app-b' },
            status: 403
        });

        res = await runMiddleware(middleware, '/api/swarm/analyze?appId=app-a', 'Bearer token-a', env);
        expect(res.nextCalled).toBe(true);

        res = await runMiddleware(middleware, '/api/swarm/analyze?appId=app-b', 'Bearer dash-token', env);
        expect(res.nextCalled).toBe(true);
    });

    it('records the caller allow-list on the context', async () => {
        const set = { appId: undefined as string | undefined, allow: undefined as string[] | undefined };
        const c: any = {
            req: {
                method: 'GET',
                path: '/api/swarm/metrics',
                query: (): undefined => undefined,
                header: () => 'Bearer dash-token'
            },
            env: { NODE_ENV: 'production', SWARM_APP_TOKENS: 'dashboard:dash-token:other-app|' },
            json: (body: unknown, status: number) => ({ body, status }),
            set: (key: string, value: any) => {
                if (key === 'callerAppId') set.appId = value;
                if (key === 'callerAllow') set.allow = value;
            },
            get: (): undefined => undefined
        };
        let nextCalled = false;
        await createAppAuthMiddleware()(c, async () => { nextCalled = true; });
        expect(nextCalled).toBe(true);
        expect(set).toEqual({ appId: 'dashboard', allow: ['dashboard', 'other-app'] });
    });
});
