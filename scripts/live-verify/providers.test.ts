import { describe, expect, it, vi } from 'vitest';
import { REMOVED_PROVIDERS } from '../../src/swarm/providers/registry.ts';
import {
  classifyLiveModelsResponse,
  collectSecrets,
  formatProviderPrecheckLine,
  PRECHECK_PROVIDERS,
  probeProvider,
  redactSecrets,
  runProviderPrecheck,
  signInSupabase,
} from './providers.ts';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('live-verify provider precheck', () => {
  it('classifies live_api pass, cloudflare catalog warn, and fallback failures', () => {
    expect(
      classifyLiveModelsResponse('cohere', {
        provider: 'cohere',
        keyConfigured: true,
        source: 'live_api',
        models: [{ id: 'command-a-03-2025' }],
      })
    ).toMatchObject({ status: 'PASS', keyConfigured: true, modelCount: 1 });
    expect(
      classifyLiveModelsResponse('gemini', {
        provider: 'gemini',
        keyConfigured: true,
        source: 'live_api+official_pricing_md',
        models: [{ id: 'gemini-3.5-flash-lite' }],
      })
    ).toMatchObject({ status: 'PASS', keyConfigured: true, modelCount: 1 });
    expect(
      classifyLiveModelsResponse('cloudflare', {
        provider: 'cloudflare',
        keyConfigured: true,
        source: 'workers_ai_catalog',
        models: [{ id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }],
      })
    ).toMatchObject({ status: 'WARN', source: 'workers_ai_catalog' });
    expect(
      classifyLiveModelsResponse('nvidia', {
        provider: 'nvidia',
        keyConfigured: true,
        source: 'models_dev_fallback',
        models: [{ id: 'nvidia/llama' }],
      })
    ).toMatchObject({ status: 'FAIL', source: 'models_dev_fallback' });
    expect(
      classifyLiveModelsResponse('groq', {
        provider: 'groq',
        keyConfigured: false,
        source: 'unconfigured',
        models: [],
      })
    ).toMatchObject({ status: 'FAIL', keyConfigured: false });
    expect(
      classifyLiveModelsResponse('groq', {
        provider: 'openrouter',
        keyConfigured: true,
        source: 'live_api',
        models: [{ id: 'x' }],
      })
    ).toMatchObject({ status: 'FAIL' });
  });

  it('redacts provider secrets, bearer tokens, and query keys', () => {
    const env = { GROQ_API_KEY: 'gsk_super_secret_value', E2E_PASSWORD: 'pw_secret_value' };
    const token = 'eyJ.token.value';
    const secrets = collectSecrets(env, token);
    const out = redactSecrets(
      `Authorization: Bearer ${token} key=${env.GROQ_API_KEY} password=${env.E2E_PASSWORD}`,
      secrets
    );
    expect(out).not.toContain('gsk_super_secret_value');
    expect(out).not.toContain('pw_secret_value');
    expect(out).not.toContain('eyJ.token.value');
    expect(out).toContain('[REDACTED]');
  });

  it('signs in with Supabase and reports missing env names only', async () => {
    const missing = await signInSupabase({});
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('SUPABASE_URL');
    expect(missing.error).toContain('E2E_PASSWORD');

    const fetchFn = vi.fn(async () => jsonResponse({ access_token: 'session-token-123' }));
    const auth = await signInSupabase(
      {
        SUPABASE_URL: 'https://example.supabase.co',
        VITE_SUPABASE_ANON_KEY: 'anon-key-value',
        E2E_EMAIL: 'test@example.com',
        E2E_PASSWORD: 'pw_secret_value',
      },
      fetchFn as unknown as typeof fetch
    );
    expect(auth).toEqual({ ok: true, token: 'session-token-123' });
    const call = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(call[0]).toBe('https://example.supabase.co/auth/v1/token?grant_type=password');
    expect(String(call[1].body)).toContain('test@example.com');
  });

  it('probeProvider redacts secrets from HTTP error details', async () => {
    const env = { GROQ_API_KEY: 'gsk_secret_should_not_leak' };
    const fetchFn = vi.fn(async () =>
      jsonResponse({ error: 'bad key gsk_secret_should_not_leak' }, 500)
    );
    const result = await probeProvider({
      provider: 'groq',
      baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
      token: 'token-secret-value',
      env,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(result.status).toBe('FAIL');
    expect(result.httpStatus).toBe(500);
    expect(result.detail).not.toContain('gsk_secret_should_not_leak');
    expect(result.detail).not.toContain('token-secret-value');
    expect(result.detail).toContain('[REDACTED]');
  });

  it('runProviderPrecheck returns WARN on partial provider outage and FAIL when all fail', async () => {
    const env = {
      SUPABASE_URL: 'https://example.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'anon-key-value',
      E2E_EMAIL: 'test@example.com',
      E2E_PASSWORD: 'pw_secret_value',
      GROQ_API_KEY: 'gsk_secret_should_not_leak',
    };
    const makeFetch = (failAll: boolean) =>
      vi.fn(async (input: any) => {
        const url = String(input);
        if (url.includes('/auth/v1/token')) {
          return jsonResponse({ access_token: 'session-token-123' });
        }
        if (failAll) {
          return jsonResponse({ error: `upstream down ${env.GROQ_API_KEY}` }, 503);
        }
        if (url.includes('provider=cloudflare')) {
          return jsonResponse({
            provider: 'cloudflare',
            keyConfigured: true,
            source: 'workers_ai_catalog',
            models: [{ id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }],
          });
        }
        if (url.includes('provider=nvidia')) {
          return jsonResponse({ error: `upstream down ${env.GROQ_API_KEY}` }, 503);
        }
        const provider = new URL(url).searchParams.get('provider');
        return jsonResponse({
          provider,
          keyConfigured: true,
          source: 'live_api',
          models: [{ id: `${provider}-model` }],
        });
      });

    const partial = await runProviderPrecheck({
      env,
      baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
      fetchFn: makeFetch(false) as unknown as typeof fetch,
      timeoutMs: 1000,
    });
    expect(partial.authOk).toBe(true);
    expect(partial.overall).toBe('WARN');
    expect(partial.providers).toHaveLength(6);
    expect(partial.providers.find((item) => item.provider === 'nvidia')?.status).toBe('FAIL');
    expect(partial.providers.find((item) => item.provider === 'cloudflare')?.status).toBe('WARN');
    expect(partial.token).toBe('session-token-123');
    const lines = partial.providers.map(formatProviderPrecheckLine).join('\n');
    expect(lines).not.toContain(env.GROQ_API_KEY);
    expect(lines).not.toContain('session-token-123');

    const allFail = await runProviderPrecheck({
      env,
      baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
      fetchFn: makeFetch(true) as unknown as typeof fetch,
      timeoutMs: 1000,
    });
    expect(allFail.overall).toBe('FAIL');
  });

  it('provider precheck excludes removed Mistral (REMOVED_PROVIDERS) from /models/live', async () => {
    for (const removed of REMOVED_PROVIDERS) {
      expect(PRECHECK_PROVIDERS as readonly string[]).not.toContain(removed);
    }
    expect(PRECHECK_PROVIDERS).toHaveLength(6);
    const fetchFn = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.includes('/auth/v1/token')) {
        return jsonResponse({ access_token: 'session-token-123' });
      }
      const provider = new URL(url).searchParams.get('provider');
      return jsonResponse({
        provider,
        keyConfigured: true,
        source: 'live_api',
        models: [{ id: `${provider}-model` }],
      });
    });
    const summary = await runProviderPrecheck({
      env: {
        SUPABASE_URL: 'https://example.supabase.co',
        VITE_SUPABASE_ANON_KEY: 'anon-key-value',
        E2E_EMAIL: 'test@example.com',
        E2E_PASSWORD: 'pw_secret_value',
      },
      baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
      fetchFn: fetchFn as unknown as typeof fetch,
      timeoutMs: 1000,
    });
    expect(summary.authOk).toBe(true);
    expect(summary.providers.map((item) => item.provider)).toEqual([...PRECHECK_PROVIDERS]);
    expect(summary.providers.find((item) => item.provider === 'cohere')).toMatchObject({
      status: 'PASS',
      modelCount: 1,
    });
    for (const removed of REMOVED_PROVIDERS) {
      expect(
        fetchFn.mock.calls.some(([url]) => String(url).includes(`provider=${removed}`))
      ).toBe(false);
    }
  });

  it('runProviderPrecheck fails closed on auth error', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400));
    const summary = await runProviderPrecheck({
      env: {
        SUPABASE_URL: 'https://example.supabase.co',
        VITE_SUPABASE_ANON_KEY: 'anon-key-value',
        E2E_EMAIL: 'test@example.com',
        E2E_PASSWORD: 'pw_secret_value',
      },
      baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(summary.authOk).toBe(false);
    expect(summary.overall).toBe('FAIL');
    expect(summary.providers).toHaveLength(0);
    expect(summary.globalError).toContain('Supabase auth failed');
    expect(summary.globalError).not.toContain('pw_secret_value');
  });
});
