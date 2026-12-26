import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GroqAdapter } from './groq.ts';
import { OpenRouterAdapter } from './openrouter.ts';
import { CohereAdapter } from './cohere.ts';
import { CloudflareAdapter } from './cloudflare.ts';
import { NvidiaAdapter } from './nvidia.ts';
import { globalProviderLimiter, LimiterSkipError } from './limiter.ts';
import type { ProviderAdapter } from './adapter.ts';

interface ProviderCase {
  provider: string;
  adapter: ProviderAdapter;
  model: string;
  apiKey: string;
}

const PROVIDERS: ProviderCase[] = [
  { provider: 'groq', adapter: new GroqAdapter(), model: 'llama-3.3-70b-versatile', apiKey: 'gsk_test_key' },
  { provider: 'openrouter', adapter: new OpenRouterAdapter(), model: 'nvidia/nemotron-3.5-lightning:free', apiKey: 'sk-or-v1-test' },
  { provider: 'cohere', adapter: new CohereAdapter(), model: 'command-a-03-2025', apiKey: 'cohere-test-key' },
  { provider: 'cloudflare', adapter: new CloudflareAdapter(), model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', apiKey: 'test-account:test-token' },
  { provider: 'nvidia', adapter: new NvidiaAdapter(), model: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nvapi-test-key' },
];

const FAILURES: Array<{ label: string; status: number; body: string; headers?: Record<string, string> }> = [
  { label: '401 unauthorized', status: 401, body: JSON.stringify({ error: { message: 'invalid api key' } }) },
  { label: '402 billing', status: 402, body: JSON.stringify({ error: { message: 'payment required: billing not enabled' } }) },
  { label: '404 model missing', status: 404, body: JSON.stringify({ error: { message: 'model not found' } }) },
  { label: 'quota 400', status: 400, body: JSON.stringify({ error: { message: 'quota exceeded for this project' } }) },
  { label: '429 rate limit', status: 429, body: JSON.stringify({ error: { message: 'insufficient quota: too many requests' } }), headers: { 'retry-after': '1000' } },
];

describe('provider fast park on 401/402/404/quota', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    globalProviderLimiter.reset();
    globalProviderLimiter.beginBillingRunScope({});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalProviderLimiter.reset();
  });

  for (const p of PROVIDERS) {
    for (const failure of FAILURES) {
      it(`${p.provider}: ${failure.label} parks at once and skips the next call in 0ms`, async () => {
        const fetchMock = vi.fn(async () => new Response(failure.body, {
          status: failure.status,
          headers: { 'content-type': 'application/json', ...(failure.headers || {}) }
        }));
        globalThis.fetch = fetchMock as unknown as typeof fetch;
        const startedAt = Date.now();
        await expect(globalProviderLimiter.run(
          { provider: p.provider, model: p.model, estTokens: 10 },
          () => p.adapter.call({
            modelName: p.model,
            prompt: 'Propose picks',
            apiKey: p.apiKey,
            config: { responseMimeType: 'application/json' },
            role: 'Quant Proposer',
            agentId: 'a1',
            timeoutMs: 45_000
          })
        )).rejects.toBeTruthy();
        expect(Date.now() - startedAt).toBeLessThan(2000);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        // Parked immediately: a second call is skipped without any fetch or wait.
        const skipStartedAt = Date.now();
        await expect(globalProviderLimiter.run(
          { provider: p.provider, model: p.model, estTokens: 10 },
          async () => 'never'
        )).rejects.toBeInstanceOf(LimiterSkipError);
        expect(Date.now() - skipStartedAt).toBeLessThan(100);
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
    }
  }
});
