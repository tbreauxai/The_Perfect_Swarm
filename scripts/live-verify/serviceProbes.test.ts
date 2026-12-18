import { describe, expect, it, vi } from 'vitest';
import {
  probeCortexDiagnostics,
  probeLearningCalibration,
  probeLearningMorning,
  probeMorningReadiness,
} from './serviceProbes.ts';

const opts = {
  baseUrl: 'https://duelodds.pages.dev/api/proxy/swarm',
  token: 'session-token-secret',
  env: { GROQ_API_KEY: 'gsk_secret_value' },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function routeFetch(overrides: Record<string, () => Response> = {}) {
  return vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input);
    const path = new URL(url).pathname.replace('/api/proxy/swarm', '');
    if (overrides[path]) return overrides[path]!();
    if (path === '/calibrate') {
      return jsonResponse({ currentWeights: { accuracy: 0.5, brier: 0.3 }, totalGradedOutcomes: 12 });
    }
    if (path === '/cortex/diagnostics') {
      return jsonResponse({
        learningTelemetry: {
          calibrationAppId: 'duelodds',
          calibration: { logitBias: 0.02 },
          seatAccuracy: [{ role: 'Quant Proposer', total: 3 }],
          brierTrend: [{ label: '2026-12-18' }],
        },
      });
    }
    if (path === '/apps/self/profile') {
      return jsonResponse({
        appId: 'duelodds',
        profile: { capabilities: { morning: true }, learning: { calibrate: true } },
      });
    }
    if (path === '/capabilities') {
      return jsonResponse({
        features: { morningV2: true },
        endpoints: [{ id: 'morning', method: 'POST', path: '/api/swarm/morning' }],
      });
    }
    return jsonResponse({ error: 'not found' }, 404);
  });
}

describe('live-verify learning/morning service probes', () => {
  it('probes calibration, cortex diagnostics, and morning readiness with token auth', async () => {
    const fetchFn = routeFetch();
    const summary = await probeLearningMorning({
      ...opts,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    expect(summary.learningCalibration).toMatchObject({
      ok: true,
      httpStatus: 200,
      totalGradedOutcomes: 12,
      weightKeys: 2,
    });
    expect(summary.cortexDiagnostics).toMatchObject({
      ok: true,
      httpStatus: 200,
      calibrationAppId: 'duelodds',
      hasCalibration: true,
      seatAccuracyCount: 1,
      brierTrendCount: 1,
    });
    expect(summary.morningReadiness).toMatchObject({
      ok: true,
      httpStatus: 200,
      appId: 'duelodds',
      morningCapability: true,
      learningCalibrate: true,
      morningV2Feature: true,
      morningEndpointListed: true,
    });

    const urls = fetchFn.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual(
      expect.arrayContaining([
        'https://duelodds.pages.dev/api/proxy/swarm/calibrate',
        'https://duelodds.pages.dev/api/proxy/swarm/cortex/diagnostics',
        'https://duelodds.pages.dev/api/proxy/swarm/apps/self/profile',
        'https://duelodds.pages.dev/api/proxy/swarm/capabilities',
      ])
    );
    for (const [, init] of fetchFn.mock.calls) {
      expect((init as RequestInit).headers).toMatchObject({
        Authorization: 'Bearer session-token-secret',
      });
    }
  });

  it('fails closed with redacted details on HTTP errors or malformed payloads', async () => {
    const secret = 'gsk_secret_value';
    const fetchFn = vi.fn(async (input: any) => {
      const url = String(input);
      if (url.endsWith('/calibrate')) {
        return jsonResponse({ error: `upstream down ${secret}` }, 503);
      }
      if (url.endsWith('/cortex/diagnostics')) {
        return jsonResponse({ learningTelemetry: { calibration: null, seatAccuracy: [] } });
      }
      if (url.endsWith('/apps/self/profile')) {
        return jsonResponse({ appId: 'duelodds', profile: { capabilities: { morning: false }, learning: { calibrate: true } } });
      }
      if (url.endsWith('/capabilities')) {
        return new Response('not json', { status: 200 });
      }
      return jsonResponse({ error: 'not found' }, 404);
    });

    const calibration = await probeLearningCalibration({
      ...opts,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(calibration.ok).toBe(false);
    expect(calibration.httpStatus).toBe(503);
    expect(calibration.detail).not.toContain(secret);
    expect(calibration.detail).toContain('[REDACTED]');

    const diagnostics = await probeCortexDiagnostics({
      ...opts,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(diagnostics.ok).toBe(false);
    expect(diagnostics.hasCalibration).toBe(false);
    expect(diagnostics.brierTrendCount).toBeNull();

    const morning = await probeMorningReadiness({
      ...opts,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(morning.ok).toBe(false);
    expect(morning.httpStatus).toBe(200);
    expect(morning.morningCapability).toBe(false);
    expect(morning.morningV2Feature).toBe(false);
    expect(morning.morningEndpointListed).toBe(false);
    expect(morning.detail).toContain('capabilities');
  });

  it('requires the morning endpoint to be listed as POST /api/swarm/morning', async () => {
    const fetchFn = routeFetch({
      '/capabilities': () =>
        jsonResponse({
          features: { morningV2: true },
          endpoints: [{ id: 'morning', method: 'GET', path: '/api/swarm/morning' }],
        }),
    });
    const morning = await probeMorningReadiness({
      ...opts,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    expect(morning.ok).toBe(false);
    expect(morning.morningV2Feature).toBe(true);
    expect(morning.morningEndpointListed).toBe(false);
  });
});
