import { collectSecrets, redactSecrets } from './providers.ts';

export interface ServiceProbeBase {
  ok: boolean;
  httpStatus: number | null;
  durationMs: number;
  detail: string;
}

export interface LearningCalibrationProbe extends ServiceProbeBase {
  totalGradedOutcomes: number | null;
  weightKeys: number;
}

export interface CortexDiagnosticsProbe extends ServiceProbeBase {
  calibrationAppId: string | null;
  hasCalibration: boolean;
  seatAccuracyCount: number | null;
  brierTrendCount: number | null;
}

export interface MorningReadinessProbe extends ServiceProbeBase {
  appId: string | null;
  morningCapability: boolean;
  learningCalibrate: boolean;
  morningV2Feature: boolean;
  morningEndpointListed: boolean;
}

export interface LearningMorningProbeSummary {
  learningCalibration: LearningCalibrationProbe;
  cortexDiagnostics: CortexDiagnosticsProbe;
  morningReadiness: MorningReadinessProbe;
}

export interface ProbeOptions {
  baseUrl: string;
  token: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

type JsonProbeResult =
  | { ok: true; httpStatus: number; body: any }
  | { ok: false; httpStatus: number | null; error: string };

function snippet(text: string, secrets: readonly string[], max = 180): string {
  const clean = redactSecrets(text || '', secrets)
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 3)}...` : clean;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function getJsonProbe(
  baseUrl: string,
  path: string,
  options: ProbeOptions
): Promise<JsonProbeResult> {
  const {
    token,
    env = {},
    fetchFn = fetch,
    timeoutMs = 20000,
  } = options;
  const secrets = collectSecrets(env, token);
  const base = baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}${path}`, {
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
      return {
        ok: false,
        httpStatus: res.status,
        error: `HTTP ${res.status}: ${snippet(text, secrets)}`,
      };
    }
    try {
      return { ok: true, httpStatus: res.status, body: JSON.parse(text) };
    } catch {
      return {
        ok: false,
        httpStatus: res.status,
        error: `invalid JSON: ${snippet(text, secrets)}`,
      };
    }
  } catch (err: any) {
    return {
      ok: false,
      httpStatus: null,
      error:
        err?.name === 'AbortError'
          ? `timeout after ${timeoutMs}ms`
          : snippet(err?.message || String(err), secrets),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeLearningCalibration(
  options: ProbeOptions
): Promise<LearningCalibrationProbe> {
  const started = Date.now();
  const res = await getJsonProbe(options.baseUrl, '/calibrate', options);
  if (!res.ok) {
    return {
      ok: false,
      httpStatus: res.httpStatus,
      durationMs: Date.now() - started,
      detail: res.error,
      totalGradedOutcomes: null,
      weightKeys: 0,
    };
  }
  const weights = res.body?.currentWeights;
  const weightKeys = isRecord(weights) ? Object.keys(weights).length : 0;
  const totalGradedOutcomes =
    typeof res.body?.totalGradedOutcomes === 'number' && Number.isFinite(res.body.totalGradedOutcomes)
      ? res.body.totalGradedOutcomes
      : null;
  const ok = isRecord(weights) && totalGradedOutcomes !== null && totalGradedOutcomes >= 0;
  return {
    ok,
    httpStatus: res.httpStatus,
    durationMs: Date.now() - started,
    detail: ok
      ? `weights=${weightKeys} totalGradedOutcomes=${totalGradedOutcomes}`
      : 'missing currentWeights object or numeric totalGradedOutcomes',
    totalGradedOutcomes,
    weightKeys,
  };
}

export async function probeCortexDiagnostics(
  options: ProbeOptions
): Promise<CortexDiagnosticsProbe> {
  const started = Date.now();
  const res = await getJsonProbe(options.baseUrl, '/cortex/diagnostics', options);
  if (!res.ok) {
    return {
      ok: false,
      httpStatus: res.httpStatus,
      durationMs: Date.now() - started,
      detail: res.error,
      calibrationAppId: null,
      hasCalibration: false,
      seatAccuracyCount: null,
      brierTrendCount: null,
    };
  }
  const telemetry = res.body?.learningTelemetry;
  const hasTelemetry = isRecord(telemetry);
  const hasCalibration = hasTelemetry && isRecord(telemetry.calibration);
  const seatAccuracyCount = hasTelemetry && Array.isArray(telemetry.seatAccuracy)
    ? telemetry.seatAccuracy.length
    : null;
  const brierTrendCount = hasTelemetry && Array.isArray(telemetry.brierTrend)
    ? telemetry.brierTrend.length
    : null;
  const calibrationAppId = hasTelemetry && typeof telemetry.calibrationAppId === 'string'
    ? telemetry.calibrationAppId
    : null;
  const ok = hasTelemetry && hasCalibration && seatAccuracyCount !== null && brierTrendCount !== null;
  return {
    ok,
    httpStatus: res.httpStatus,
    durationMs: Date.now() - started,
    detail: ok
      ? `app=${calibrationAppId ?? 'unknown'} seatAccuracy=${seatAccuracyCount} brierTrend=${brierTrendCount}`
      : 'missing learningTelemetry calibration/seatAccuracy/brierTrend',
    calibrationAppId,
    hasCalibration,
    seatAccuracyCount,
    brierTrendCount,
  };
}

export async function probeMorningReadiness(
  options: ProbeOptions
): Promise<MorningReadinessProbe> {
  const started = Date.now();
  const [profileRes, capsRes] = await Promise.all([
    getJsonProbe(options.baseUrl, '/apps/self/profile', options),
    getJsonProbe(options.baseUrl, '/capabilities', options),
  ]);
  const profileBody = profileRes.ok ? profileRes.body : null;
  const capsBody = capsRes.ok ? capsRes.body : null;
  const profile = isRecord(profileBody?.profile) ? profileBody.profile : null;
  const appId = typeof profileBody?.appId === 'string'
    ? profileBody.appId
    : typeof profile?.appId === 'string'
      ? profile.appId
      : null;
  const morningCapability = profile?.capabilities?.morning === true;
  const learningCalibrate = profile?.learning?.calibrate === true;
  const morningV2Feature = capsBody?.features?.morningV2 === true;
  const endpoints = Array.isArray(capsBody?.endpoints) ? capsBody.endpoints : [];
  const morningEndpointListed = endpoints.some(
    (entry: any) =>
      isRecord(entry) &&
      entry.path === '/api/swarm/morning' &&
      String(entry.method || '').toUpperCase() === 'POST'
  );
  const ok =
    profileRes.ok &&
    capsRes.ok &&
    morningCapability &&
    morningV2Feature &&
    morningEndpointListed;
  const errors = [
    !profileRes.ok ? `profile: ${profileRes.error}` : '',
    !capsRes.ok ? `capabilities: ${capsRes.error}` : '',
  ].filter(Boolean);
  const httpStatus = profileRes.ok
    ? capsRes.ok
      ? profileRes.httpStatus
      : capsRes.httpStatus
    : profileRes.httpStatus;
  return {
    ok,
    httpStatus,
    durationMs: Date.now() - started,
    detail: ok
      ? `app=${appId ?? 'unknown'} morning=true morningV2=true endpoint=present`
      : errors.length > 0
        ? errors.join('; ')
        : `app=${appId ?? 'unknown'} morning=${String(morningCapability)} morningV2=${String(morningV2Feature)} endpoint=${String(morningEndpointListed)}`,
    appId,
    morningCapability,
    learningCalibrate,
    morningV2Feature,
    morningEndpointListed,
  };
}

export async function probeLearningMorning(
  options: ProbeOptions
): Promise<LearningMorningProbeSummary> {
  const [learningCalibration, cortexDiagnostics, morningReadiness] = await Promise.all([
    probeLearningCalibration(options),
    probeCortexDiagnostics(options),
    probeMorningReadiness(options),
  ]);
  return { learningCalibration, cortexDiagnostics, morningReadiness };
}
