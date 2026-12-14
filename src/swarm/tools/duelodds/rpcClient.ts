/**
 * Supabase RPC transport, credential resolution and row-id helpers.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */

export interface SupabaseRpcConfig {
  supabaseUrl: string;
  key: string;
}

/**
 * Resolves Supabase credentials from environment (publishable anon key only).
 */
export function resolveSupabaseRpcConfig(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): SupabaseRpcConfig | null {
  const url = env.SUPABASE_URL?.trim();
  const publishableKey = (
    env.SUPABASE_PUBLISHABLE_KEY ||
    env.SUPABASE_ANON_KEY ||
    env.SUPABASE_READ_ONLY_KEY ||
    env.PUBLIC_SUPABASE_ANON_KEY ||
    ''
  ).trim();
  const serviceRoleKey = (
    env.SUPABASE_SERVICE_ROLE_KEY ||
    env.SUPABASE_SERVICE_KEY ||
    ''
  ).trim();

  if (!url || !url.startsWith('http') || !publishableKey) {
    return null;
  }
  if (
    (serviceRoleKey && publishableKey === serviceRoleKey) ||
    publishableKey.includes('service_role')
  ) {
    return null;
  }
  return { supabaseUrl: url, key: publishableKey };
}

/**
 * Resolves the server-side service-role config for trusted read paths.
 * The key must stay on the server; never send it to a browser.
 */
export function resolveSupabaseServiceConfig(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): SupabaseRpcConfig | null {
  const url = env.SUPABASE_URL?.trim();
  const key = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || '').trim();

  if (!url || !url.startsWith('http') || !key) {
    return null;
  }
  return { supabaseUrl: url, key };
}

export function isCanonicalOrHexId(id: string): boolean {
  return /^[a-z]+(?:-[a-z]+)*-[0-9]+$/i.test(id) || /^[a-f0-9]{32}$/i.test(id);
}

export function isOptionCitationId(id: string): boolean {
  return /^R[0-9]+$/i.test(id);
}

export function isRpcEmptyResult(d: unknown): boolean {
  if (d === null || d === undefined) return true;
  if (Array.isArray(d)) return d.length === 0;
  if (typeof d === 'object') {
    const obj = d as Record<string, unknown>;
    if (obj.source === 'empty' || obj.status === 'no_rows' || obj.empty === true) return true;
    return Object.keys(obj).length === 0;
  }
  return false;
}

export type SupabaseRpcCallResult<T = any> =
  | {
      ok: true;
      data: T;
      endpoint?: string;
      /** Always absent on success; declared here so a caller can read it without narrowing. */
      status?: number;
      reason?: string;
      error?: undefined;
      message?: undefined;
    }
  | {
      ok: false;
      error: string;
      message: string;
      /** HTTP status from PostgREST, or 0 for a network failure. */
      status?: number;
      /** The exact URL that failed, so a log line names the endpoint. */
      endpoint?: string;
      /** Short, printable reason (response body or network message). */
      reason?: string;
      data?: undefined;
    };

/** One-line printable reason from a failed response body. */
function printableReason(text: string, fallback: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return (clean || fallback).slice(0, 200);
}

/**
 * Executes a Supabase RPC function via PostgREST POST /rest/v1/rpc/<rpcName>.
 */
export async function callSupabaseRpc<T = any>(
  rpcName: string,
  params: Record<string, unknown>,
  options: {
    fetchFn?: typeof fetch;
    env?: Record<string, string | undefined>;
  } = {}
): Promise<SupabaseRpcCallResult<T>> {
  const env = options.env || (typeof process !== 'undefined' ? process.env : {});
  const fetchFn = options.fetchFn || globalThis.fetch;
  const cfg = resolveSupabaseRpcConfig(env);

  if (!cfg) {
    return {
      ok: false,
      error: 'supabase_not_configured',
      message: 'Supabase credentials (SUPABASE_URL and key) are not configured in environment.'
    };
  }

  const startMs = Date.now();
  const endpoint = `${cfg.supabaseUrl}/rest/v1/rpc/${rpcName}`;
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        apikey: cfg.key,
        Authorization: `Bearer ${cfg.key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(params)
    });

    const ms = Date.now() - startMs;
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const reason = printableReason(errText, `http_${res.status}`);
      console.log(`[RPC] endpoint=${endpoint} fn=${rpcName} status=${res.status} empty=true reason=${reason} ms=${ms}`);
      return {
        ok: false,
        error: `rpc_failed_${res.status}`,
        message: `Supabase RPC ${rpcName} failed [${res.status}]: ${errText}`,
        status: res.status,
        endpoint,
        reason
      };
    }

    const data = (await res.json().catch((): null => null)) as T;
    const empty = isRpcEmptyResult(data);
    console.log(`[RPC] endpoint=${endpoint} fn=${rpcName} status=${res.status} empty=${empty} ms=${ms}`);
    return { ok: true, data, endpoint };
  } catch (err: any) {
    const ms = Date.now() - startMs;
    const reason = printableReason(String(err?.message || err), 'network_error');
    console.log(`[RPC] endpoint=${cfg.supabaseUrl}/rest/v1/rpc/${rpcName} fn=${rpcName} status=network empty=true reason=${reason} ms=${ms}`);
    return {
      ok: false,
      error: 'rpc_network_error',
      message: `Supabase RPC ${rpcName} network error: ${err?.message || err}`,
      status: 0,
      endpoint: `${cfg.supabaseUrl}/rest/v1/rpc/${rpcName}`,
      reason
    };
  }
}
