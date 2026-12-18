import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseDotenv } from 'dotenv';

export type PrecheckProvider = 'gemini' | 'nvidia' | 'cloudflare' | 'groq' | 'openrouter' | 'cohere' | 'mistral';
export type PrecheckStatus = 'PASS' | 'WARN' | 'FAIL';

export const PRECHECK_PROVIDERS: readonly PrecheckProvider[] = [
  'gemini',
  'nvidia',
  'cloudflare',
  'groq',
  'openrouter',
  'cohere',
  'mistral',
];

export interface ProviderPrecheckResult {
  provider: PrecheckProvider;
  status: PrecheckStatus;
  httpStatus: number | null;
  keyConfigured: boolean | null;
  source: string | null;
  modelCount: number;
  durationMs: number;
  detail: string;
}

export interface ProviderPrecheckSummary {
  overall: PrecheckStatus;
  authOk: boolean;
  globalError?: string;
  token?: string;
  providers: ProviderPrecheckResult[];
}

const SECRET_ENV_KEYS = [
  'GEMINI_API_KEY',
  'NVIDIA_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
  'OPENROUTER_API_KEY',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_WORKERS_AI_TOKEN',
  'SUPABASE_ANON_KEY',
  'VITE_SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SWARM_APP_TOKEN',
  'E2E_PASSWORD',
];

export function loadEnvFiles(cwd: string = process.cwd()): Record<string, string> {
  const fileEnv: Record<string, string> = {};
  const paths = [
    resolve(cwd, '.env'),
    resolve(cwd, '../DuelOdds/.env'),
    resolve(cwd, '../DuelOdds/.env.e2e'),
  ];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      Object.assign(fileEnv, parseDotenv(readFileSync(path, 'utf8')));
    } catch {
      // Ignore unreadable env files; missing config will be reported by name.
    }
  }
  const procEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') procEnv[key] = value;
  }
  return { ...fileEnv, ...procEnv };
}

export function collectSecrets(
  env: Record<string, string | undefined>,
  token?: string
): string[] {
  const secrets: string[] = [];
  for (const key of SECRET_ENV_KEYS) {
    const value = typeof env[key] === 'string' ? env[key]!.trim() : '';
    if (value.length >= 4) secrets.push(value);
  }
  if (token && token.trim().length >= 4) secrets.push(token.trim());
  return Array.from(new Set(secrets)).sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gi, '$1[REDACTED]');
}

function safeSnippet(text: string, secrets: readonly string[], max = 180): string {
  const clean = redactSecrets(text || '', secrets)
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

export interface AuthResult {
  ok: boolean;
  token?: string;
  error?: string;
}

export async function signInSupabase(
  env: Record<string, string | undefined>,
  fetchFn: typeof fetch = fetch
): Promise<AuthResult> {
  const supabaseUrl = String(env.SUPABASE_URL || env.VITE_SUPABASE_URL || '')
    .trim()
    .replace(/\/+$/, '');
  const anonKey = String(env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY || '').trim();
  const email = String(env.E2E_EMAIL || '').trim();
  const password = String(env.E2E_PASSWORD || '').trim();
  const missing: string[] = [];
  if (!supabaseUrl) missing.push('SUPABASE_URL (or VITE_SUPABASE_URL)');
  if (!anonKey) missing.push('VITE_SUPABASE_ANON_KEY (or SUPABASE_ANON_KEY)');
  if (!email) missing.push('E2E_EMAIL');
  if (!password) missing.push('E2E_PASSWORD');
  if (missing.length > 0) {
    return { ok: false, error: `Missing auth env: ${missing.join(', ')}` };
  }

  const secrets = collectSecrets(env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetchFn(`${supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        ok: false,
        error: `Supabase auth failed (HTTP ${res.status}): ${safeSnippet(text, secrets)}`,
      };
    }
    let data: any = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    const token = typeof data?.access_token === 'string' ? data.access_token : '';
    if (!token) {
      return { ok: false, error: 'Supabase auth response missing access_token' };
    }
    return { ok: true, token };
  } catch (err: any) {
    return {
      ok: false,
      error: `Supabase auth request failed: ${safeSnippet(err?.message || String(err), secrets)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function classifyLiveModelsResponse(
  provider: PrecheckProvider,
  body: any
): Pick<ProviderPrecheckResult, 'status' | 'keyConfigured' | 'source' | 'modelCount' | 'detail'> {
  if (!body || typeof body !== 'object') {
    return {
      status: 'FAIL',
      keyConfigured: null,
      source: null,
      modelCount: 0,
      detail: 'response was not a JSON object',
    };
  }
  const keyConfigured = body.keyConfigured === true;
  const source = typeof body.source === 'string' ? body.source : null;
  const modelCount = Array.isArray(body.models) ? body.models.length : 0;
  const sourceLower = (source || '').toLowerCase();
  const responseProvider = typeof body.provider === 'string' ? body.provider.toLowerCase() : '';
  if (responseProvider && responseProvider !== provider) {
    return {
      status: 'FAIL',
      keyConfigured,
      source,
      modelCount,
      detail: `provider mismatch (response=${responseProvider})`,
    };
  }
  if (!keyConfigured) {
    return {
      status: 'FAIL',
      keyConfigured,
      source,
      modelCount,
      detail: `server key not configured (source=${source || 'none'})`,
    };
  }
  if (modelCount <= 0) {
    return {
      status: 'FAIL',
      keyConfigured,
      source,
      modelCount,
      detail: `no models returned (source=${source || 'none'})`,
    };
  }
  if (sourceLower.includes('live_api')) {
    return {
      status: 'PASS',
      keyConfigured,
      source,
      modelCount,
      detail: `live API reachable (${modelCount} models)`,
    };
  }
  if (provider === 'cloudflare' && sourceLower === 'workers_ai_catalog') {
    return {
      status: 'WARN',
      keyConfigured,
      source,
      modelCount,
      detail: `live API not confirmed; Workers AI catalog fallback only (${modelCount} models)`,
    };
  }
  return {
    status: 'FAIL',
    keyConfigured,
    source,
    modelCount,
    detail: `expected live_api source (got ${source || 'none'})`,
  };
}

export interface ProbeProviderOptions {
  provider: PrecheckProvider;
  baseUrl: string;
  token: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

export async function probeProvider(options: ProbeProviderOptions): Promise<ProviderPrecheckResult> {
  const {
    provider,
    baseUrl,
    token,
    env = {},
    fetchFn = fetch,
    timeoutMs = 20000,
  } = options;
  const started = Date.now();
  const secrets = collectSecrets(env, token);
  const base = baseUrl.replace(/\/+$/, '');
  const url = `${base}/models/live?provider=${encodeURIComponent(provider)}&refresh=true`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fail = (
    detail: string,
    httpStatus: number | null = null,
    extra?: Partial<ProviderPrecheckResult>
  ): ProviderPrecheckResult => ({
    provider,
    status: 'FAIL',
    httpStatus,
    keyConfigured: null,
    source: null,
    modelCount: 0,
    durationMs: Date.now() - started,
    detail: safeSnippet(detail, secrets),
    ...extra,
  });
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'X-Cache-Bypass': '1',
      },
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      return fail(`HTTP ${res.status}: ${safeSnippet(text, secrets)}`, res.status);
    }
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {
      return fail(`invalid JSON: ${safeSnippet(text, secrets)}`, res.status);
    }
    const classified = classifyLiveModelsResponse(provider, body);
    return {
      provider,
      httpStatus: res.status,
      durationMs: Date.now() - started,
      ...classified,
    };
  } catch (err: any) {
    return fail(err?.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : err?.message || String(err));
  } finally {
    clearTimeout(timer);
  }
}

export interface RunProviderPrecheckOptions {
  env: Record<string, string | undefined>;
  baseUrl: string;
  token?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  providers?: readonly PrecheckProvider[];
}

export async function runProviderPrecheck(
  options: RunProviderPrecheckOptions
): Promise<ProviderPrecheckSummary> {
  const {
    env,
    baseUrl,
    fetchFn = fetch,
    timeoutMs = 20000,
    providers = PRECHECK_PROVIDERS,
  } = options;
  let token = options.token;
  if (!token) {
    const auth = await signInSupabase(env, fetchFn);
    if (!auth.ok || !auth.token) {
      return {
        overall: 'FAIL',
        authOk: false,
        globalError: auth.error || 'Supabase auth failed',
        providers: [],
      };
    }
    token = auth.token;
  }
  const results = await Promise.all(
    providers.map((provider) =>
      probeProvider({
        provider,
        baseUrl,
        token: token!,
        env,
        fetchFn,
        timeoutMs,
      })
    )
  );
  const passCount = results.filter((item) => item.status === 'PASS').length;
  const warnCount = results.filter((item) => item.status === 'WARN').length;
  const failCount = results.filter((item) => item.status === 'FAIL').length;
  let overall: PrecheckStatus;
  if (failCount === 0 && warnCount === 0) overall = 'PASS';
  else if (passCount > 0 || warnCount > 0) overall = 'WARN';
  else overall = 'FAIL';
  if (results.length === 0) overall = 'FAIL';
  return { overall, authOk: true, token, providers: results };
}

export function formatProviderPrecheckLine(result: ProviderPrecheckResult): string {
  const http = result.httpStatus === null ? 'no-http' : `HTTP ${result.httpStatus}`;
  const source = result.source ? `source=${result.source}` : 'source=none';
  return `${result.provider}: ${result.status} (${http}, keyConfigured=${String(result.keyConfigured)}, ${source}, models=${result.modelCount}, ${result.durationMs}ms) - ${result.detail}`;
}
