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

/** Longer Hop-1 RPC attempt budget: 4s was too short under load. */
export const HOP1_RPC_TIMEOUT_MS = 15_000;
/** One 57014 retry gets a longer budget than the first attempt. */
export const HOP1_RPC_RETRY_TIMEOUT_MS = 30_000;

export type SupabaseRpcCallResult<T = any> =
  | {
      ok: true;
      data: T;
      endpoint?: string;
      /** Always absent on success; declared here so a caller can read it without narrowing. */
      status?: number;
      reason?: string;
      attempts?: number;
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
      attempts?: number;
      data?: undefined;
    };

/** One-line printable reason from a failed response body. */
function printableReason(text: string, fallback: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return (clean || fallback).slice(0, 200);
}

/** True only for Postgres statement timeout (SQLSTATE 57014). */
function isStatementTimeoutFailure(bodyText: string, reason: string): boolean {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    if (String(parsed?.code ?? '').trim() === '57014') return true;
    if (/canceling statement due to statement timeout/i.test(String(parsed?.message ?? ''))) return true;
  } catch {
    // Non-JSON error body: fall through to text matching.
  }
  return /\b57014\b|canceling statement due to statement timeout/i.test(`${bodyText} ${reason}`);
}

function logRpcAttempt(fields: {
  rpcName: string;
  attempt: number;
  elapsedMs: number;
  status: number | string;
  endpoint: string;
  empty?: boolean;
  reason?: string;
}): void {
  const parts = [
    '[RPC]',
    `fn=${fields.rpcName}`,
    `attempt=${fields.attempt}`,
    `elapsedMs=${fields.elapsedMs}`,
    `status=${fields.status}`,
    `endpoint=${fields.endpoint}`
  ];
  if (fields.empty !== undefined) parts.push(`empty=${fields.empty}`);
  if (fields.reason) parts.push(`reason=${fields.reason}`);
  console.log(parts.join(' '));
}

/** Reads the game id carried by every Hop-1 tool RPC parameter. */
function rpcGameId(params: Record<string, unknown>): string {
  const raw = params?.p_game_id ?? params?.game_id;
  const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  return text || 'unknown';
}

/** Warns once per failed RPC so a timeout never disappears into the per-attempt log. */
function logRpcFailSoft(fields: {
  rpcName: string;
  gameId: string;
  elapsedMs: number;
  attempts: number;
  status?: number;
  reason?: string;
}): void {
  const parts = [
    '[RPC]',
    'fail-soft',
    `fn=${fields.rpcName}`,
    `game_id=${fields.gameId}`,
    `elapsedMs=${fields.elapsedMs}`,
    `attempts=${fields.attempts}`,
    `status=${fields.status ?? 'unknown'}`
  ];
  if (fields.reason) parts.push(`reason=${fields.reason}`);
  console.warn(parts.join(' '));
}

async function callSupabaseRpcOnce<T>(
  rpcName: string,
  params: Record<string, unknown>,
  cfg: SupabaseRpcConfig,
  fetchFn: typeof fetch,
  attempt: number,
  timeoutMs: number
): Promise<{ result: SupabaseRpcCallResult<T>; statementTimeout: boolean }> {
  const endpoint = `${cfg.supabaseUrl}/rest/v1/rpc/${rpcName}`;
  const startMs = Date.now();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        const error = new Error(`RPC ${rpcName} timed out after ${timeoutMs}ms`);
        error.name = 'AbortError';
        reject(error);
      }, timeoutMs);
    });

    const res = await Promise.race([
      fetchFn(endpoint, {
        method: 'POST',
        headers: {
          apikey: cfg.key,
          Authorization: `Bearer ${cfg.key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(params),
        signal: controller.signal
      }),
      timeoutPromise
    ]);

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const elapsedMs = Date.now() - startMs;
      const reason = printableReason(errText, `http_${res.status}`);
      const statementTimeout = isStatementTimeoutFailure(errText, reason);
      logRpcAttempt({ rpcName, attempt, elapsedMs, status: res.status, endpoint, empty: true, reason });
      return {
        statementTimeout,
        result: {
          ok: false,
          error: `rpc_failed_${res.status}`,
          message: `Supabase RPC ${rpcName} failed [${res.status}]: ${errText}`,
          status: res.status,
          endpoint,
          reason
        }
      };
    }

    const data = (await res.json().catch((): null => null)) as T;
    const elapsedMs = Date.now() - startMs;
    const empty = isRpcEmptyResult(data);
    logRpcAttempt({ rpcName, attempt, elapsedMs, status: res.status, endpoint, empty });
    return { statementTimeout: false, result: { ok: true, data, endpoint } };
  } catch (err: any) {
    const elapsedMs = Date.now() - startMs;
    const timedOut = controller.signal.aborted || err?.name === 'AbortError';
    const reason = printableReason(
      String(err?.message || err),
      timedOut ? `timeout_${timeoutMs}ms` : 'network_error'
    );
    logRpcAttempt({
      rpcName,
      attempt,
      elapsedMs,
      status: timedOut ? 'timeout' : 'network',
      endpoint,
      empty: true,
      reason
    });
    return {
      statementTimeout: false,
      result: {
        ok: false,
        error: timedOut ? 'rpc_timeout' : 'rpc_network_error',
        message: `Supabase RPC ${rpcName} ${timedOut ? 'timeout' : 'network error'}: ${err?.message || err}`,
        status: 0,
        endpoint,
        reason
      }
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Executes a Supabase RPC function via PostgREST POST /rest/v1/rpc/<rpcName>.
 * A 57014 statement timeout gets exactly one retry with the longer retry budget.
 */
export async function callSupabaseRpc<T = any>(
  rpcName: string,
  params: Record<string, unknown>,
  options: {
    fetchFn?: typeof fetch;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    retryTimeoutMs?: number;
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

  const timeoutMs = options.timeoutMs ?? HOP1_RPC_TIMEOUT_MS;
  const retryTimeoutMs = Math.max(options.retryTimeoutMs ?? HOP1_RPC_RETRY_TIMEOUT_MS, timeoutMs);
  const startedAt = Date.now();
  const gameId = rpcGameId(params);

  const first = await callSupabaseRpcOnce<T>(rpcName, params, cfg, fetchFn, 1, timeoutMs);
  if (first.result.ok || !first.statementTimeout) {
    const result = withAttempts(first.result, 1);
    if (!result.ok) {
      logRpcFailSoft({
        rpcName,
        gameId,
        elapsedMs: Date.now() - startedAt,
        attempts: 1,
        status: result.status,
        reason: result.reason || result.error
      });
    }
    return result;
  }

  const second = await callSupabaseRpcOnce<T>(rpcName, params, cfg, fetchFn, 2, retryTimeoutMs);
  const attempts = 2;
  if (second.result.ok) return withAttempts(second.result, attempts);
  const failure: SupabaseRpcCallResult<T> = {
    ok: false,
    error: second.result.error,
    status: second.result.status,
    endpoint: second.result.endpoint,
    reason: second.result.reason,
    attempts,
    message: `${second.result.message} (after ${attempts} attempts including one 57014 statement-timeout retry)`
  };
  logRpcFailSoft({
    rpcName,
    gameId,
    elapsedMs: Date.now() - startedAt,
    attempts,
    status: failure.status,
    reason: failure.reason || failure.error
  });
  return failure;
}

/** Copies a result and tags it with the attempt count, keeping the union shape exact. */
function withAttempts<T>(result: SupabaseRpcCallResult<T>, attempts: number): SupabaseRpcCallResult<T> {
  if (result.ok) {
    return { ok: true, data: result.data, endpoint: result.endpoint, attempts };
  }
  return {
    ok: false,
    error: result.error,
    message: result.message,
    status: result.status,
    endpoint: result.endpoint,
    reason: result.reason,
    attempts
  };
}
