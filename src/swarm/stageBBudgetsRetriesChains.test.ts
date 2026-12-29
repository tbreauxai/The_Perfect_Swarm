import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  getObservedThinkingTokensPerSecond,
  getSeatOutputCap,
  recordObservedThinkingRate,
  resetObservedThinkingRates,
  THINKING_RATE_SEEDS,
  THINKING_RATE_EWMA_ALPHA,
} from './seatOutputBudget.ts';
import {
  computeGroqChatMaxTokens,
  computeGroqMaxTokens,
  computeGroqScorecardMaxTokens,
  GROQ_MIN_VIABLE_OUTPUT_TOKENS,
  GROQ_OUTPUT_CAP_TOKENS,
  GroqAdapter,
} from './providers/groq.ts';
import { LimiterSkipError, globalProviderLimiter } from './providers/limiter.ts';
import {
  classifyCallFailure,
  executeProviderCall,
  resolveCallPolicy,
  resolveSameModelRetryGate,
} from './providers/callExecutor.ts';
import {
  CRITIC_CHAIN,
  DEFAULT_ANALYST_SAFETY_FALLBACKS,
  MANAGER_CHAIN,
  decideCallTransition,
} from './seatChainPolicy.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';

const okJson = JSON.stringify({ summary: 'ok', insights: [], anomalies: [], picks: [] });

describe('Stage B EWMA thinking rates', () => {
  beforeEach(() => resetObservedThinkingRates());
  afterEach(() => resetObservedThinkingRates());

  it('seeds every provider/model pair from the plan values', () => {
    expect(getObservedThinkingTokensPerSecond('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(THINKING_RATE_SEEDS.superVl);
    expect(getObservedThinkingTokensPerSecond('openrouter', 'nvidia/nemotron-3.5-super-vl:free')).toBe(64);
    expect(getObservedThinkingTokensPerSecond('gemini', 'gemini-3.8-flash')).toBe(105);
    expect(getObservedThinkingTokensPerSecond('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b')).toBe(135);
    expect(getObservedThinkingTokensPerSecond('gemini', 'gemini-3.5-flash-lite')).toBe(175);
    expect(getObservedThinkingTokensPerSecond('groq', 'openai/gpt-oss-120b')).toBe(350);
    expect(getObservedThinkingTokensPerSecond('openrouter', 'openrouter/free')).toBe(55);
  });

  it('uses the first measured rate, then EWMA smoothing', () => {
    recordObservedThinkingRate('gemini', 'gemini-3.8-flash', 2000, 10000); // 200 tok/s
    expect(getObservedThinkingTokensPerSecond('gemini', 'gemini-3.8-flash')).toBe(200);
    recordObservedThinkingRate('gemini', 'gemini-3.8-flash', 1000, 10000); // 100 tok/s
    const expected = 200 * (1 - THINKING_RATE_EWMA_ALPHA) + 100 * THINKING_RATE_EWMA_ALPHA;
    expect(getObservedThinkingTokensPerSecond('gemini', 'gemini-3.8-flash')).toBeCloseTo(expected, 6);
  });
});

describe('Stage B time-derived wire caps', () => {
  it('uses 24,576 for super-vl at low and 16,384 for gemini-3.8-flash while keeping thinking reserve', () => {
    const superVl = getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Market Proposer', 'a2', {
      visibleAnswerCap: 800,
    });
    expect(superVl.thinkingLevel).toBe('low');
    expect(superVl.thinkingTokens).toBe(6_144);
    expect(superVl.cap).toBe(24_576);

    const gemini = getSeatOutputCap('gemini', 'gemini-3.8-flash', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
    });
    expect(gemini.thinkingLevel).toBe('medium');
    expect(gemini.thinkingTokens).toBe(8_192);
    expect(gemini.cap).toBe(16_384);
  });

  it('does not raise probe roles to the time-derived wire caps', () => {
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'billing-preflight', 'a2', {
      visibleAnswerCap: 8,
    }).cap).toBeLessThan(24_576);
  });
});

describe('Stage B Groq TPM cap and minimum viable skip', () => {
  const originalFetch = globalThis.fetch;
  beforeEach(() => globalProviderLimiter.reset());
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalProviderLimiter.reset();
  });

  it('caps pure budget functions at min(4,608, 7,000 - T_prompt)', () => {
    expect(computeGroqChatMaxTokens(4_000)).toBe(GROQ_OUTPUT_CAP_TOKENS);
    expect(computeGroqScorecardMaxTokens(8_000, 4_000)).toBe(4_608);
    expect(computeGroqChatMaxTokens(18_000)).toBe(2_500);
    const options: any = { modelName: 'openai/gpt-oss-120b', config: { maxTokens: 8_000 } };
    expect(computeGroqMaxTokens(options, 1_500)).toBe(4_608);
  });

  it('skips with LimiterSkipError when the TPM remainder leaves fewer than 1,624 tokens', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as any;
    await expect(new GroqAdapter().call({
      modelName: 'openai/gpt-oss-120b',
      prompt: 'x'.repeat(18_000),
      systemInstruction: 's'.repeat(7_000), // 6,250 prompt tokens -> 750 remainder
      apiKey: 'gsk-test',
      role: 'Data Analyst',
      config: { groqMode: 'chat' },
    })).rejects.toBeInstanceOf(LimiterSkipError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(GROQ_MIN_VIABLE_OUTPUT_TOKENS).toBe(1_624);
  });
});

describe('Stage B retry gate', () => {
  const baseGate = {
    remainingWindowMs: 400_000,
    ttftMs: 5_000,
    neededMs: 100_000,
    answerMs: 20_000,
  };

  it('allows one schema retry only for finish_reason stop with ttft + 1.25*needed + answer room', () => {
    const failure = classifyCallFailure(new Error('SCHEMA_VALIDATION_FAILED: missing field'), { provider: 'gemini' });
    expect(decideCallTransition({
      failure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      finishReason: 'stop',
      ...baseGate,
    })).toMatchObject({ action: 'retry', reason: 'validation_retry' });

    expect(decideCallTransition({
      failure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      finishReason: 'length',
      ...baseGate,
    })).toMatchObject({ action: 'failover' });

    expect(decideCallTransition({
      failure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      finishReason: 'stop',
      remainingWindowMs: 149_999, // required = 5,000 + 125,000 + 20,000 = 150,000
      ttftMs: 5_000,
      neededMs: 100_000,
      answerMs: 20_000,
    })).toMatchObject({ action: 'failover' });
  });

  it('denies same-model schema retry on a <=50 RPD provider when a fallback exists', () => {
    const failure = classifyCallFailure(new Error('SCHEMA_VALIDATION_FAILED: bad json'), { provider: 'openrouter' });
    expect(decideCallTransition({
      failure,
      attempt: 1,
      maxAttempts: 2,
      hasNextProvider: true,
      validationRetryKind: 'schema',
      finishReason: 'stop',
      providerRequestsPerDay: 50,
      ...baseGate,
    })).toMatchObject({ action: 'failover' });
  });

  it('formula is remaining >= ttft + 1.25 * needed + answer', () => {
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'deadlineAt', { value: 1_000_000, configurable: true });
    expect(resolveSameModelRetryGate({
      signal: controller.signal,
      now: 850_000,
      ttftMs: 5_000,
      neededMs: 100_000,
      answerMs: 20_000,
    })).toMatchObject({ allowed: true, requiredMs: 150_000, remainingMs: 150_000 });
    expect(resolveSameModelRetryGate({
      signal: controller.signal,
      now: 850_001,
      ttftMs: 5_000,
      neededMs: 100_000,
      answerMs: 20_000,
    })).toMatchObject({ allowed: false, remainingMs: 149_999 });
  });

  it('never retries first_chunk or chunk_idle timeouts inside the executor', async () => {
    for (const kind of ['first_chunk', 'chunk_idle'] as const) {
      let attempts = 0;
      const err: any = new Error(`[TIMEOUT] stream ${kind} timed out`);
      err.name = 'TimeoutError';
      err.timeoutAbort = true;
      err.reason = 'timeout';
      err.streamTimeout = true;
      err.streamNoRetryTimeout = true;
      err.streamTimeoutKind = kind;
      await expect(executeProviderCall({
        policy: { ...resolveCallPolicy({ provider: 'nvidia' }), timeoutRetry: true },
        options: { modelName: 'm', prompt: 'p', apiKey: 'k' } as any,
        initialDirective: null,
        attempt: async () => {
          attempts += 1;
          throw err;
        },
      })).rejects.toThrow(/TIMEOUT/);
      expect(attempts).toBe(1);
    }
  });

  it('allows at most one transient 502/503 retry and only when the window gate fits', async () => {
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'deadlineAt', { value: Date.now() + 10_000_000, configurable: true });
    let attempts = 0;
    const value = await executeProviderCall({
      policy: { ...resolveCallPolicy({ provider: 'nvidia' }), transientRetry: true },
      options: {
        modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        prompt: 'p',
        apiKey: 'k',
        role: 'Market Proposer',
        agentId: 'a2',
        signal: controller.signal,
        config: { maxTokens: 800, __seatOutputCapApplied: true, __visibleAnswerCap: 800, __seatThinkingReserveTokens: 21_504 } as any,
      } as any,
      initialDirective: null,
      attempt: async () => {
        attempts += 1;
        if (attempts === 1) {
          const err: any = new Error('[SERVER_ERROR_503] overloaded');
          err.status = 503;
          throw err;
        }
        return 'ok';
      },
    });
    expect(value).toBe('ok');
    expect(attempts).toBe(2);

    const tight = new AbortController();
    Object.defineProperty(tight.signal, 'deadlineAt', { value: Date.now() + 60_000, configurable: true });
    let deniedAttempts = 0;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(executeProviderCall({
        policy: { ...resolveCallPolicy({ provider: 'nvidia' }), transientRetry: true },
        options: {
          modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          prompt: 'p',
          apiKey: 'k',
          role: 'Market Proposer',
          agentId: 'a2',
          signal: tight.signal,
          config: { maxTokens: 800, __seatOutputCapApplied: true, __visibleAnswerCap: 800, __seatThinkingReserveTokens: 21_504 } as any,
        } as any,
        initialDirective: null,
        attempt: async () => {
          deniedAttempts += 1;
          const err: any = new Error('[SERVER_ERROR_503] overloaded');
          err.status = 503;
          throw err;
        },
      })).rejects.toThrow(/503/);
      expect(deniedAttempts).toBe(1);
      expect(warnSpy.mock.calls.map((a) => a.join(' ')).some((line) => line.includes('[retry-gate]') && line.includes('reason=window'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('Stage B role-specific reasoning chains', () => {
  it('replaces old non-reasoning entries and puts manager primary/fallback 1 first', () => {
    const manager = MANAGER_CHAIN.map((e) => `${e.provider}:${e.model}`);
    expect(manager[0]).toBe('gemini:gemini-3.5-flash-lite');
    expect(manager[1]).toBe('openrouter:nvidia/nemotron-3.5-super-vl:free');
    expect(manager).toContain('cloudflare:@cf/openai/gpt-oss-120b');
    expect(manager).toContain('cloudflare:@cf/qwen/qwen3.8-27b');
    expect(manager).not.toContain('cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast');
    expect(manager).not.toContain('cohere:command-a-03-2025');

    const safety = DEFAULT_ANALYST_SAFETY_FALLBACKS.map((e) => `${e.provider}:${e.model}`);
    expect(safety).toContain('cloudflare:@cf/openai/gpt-oss-120b');
    expect(safety).toContain('cloudflare:@cf/qwen/qwen3.8-27b');
    expect(safety).not.toContain('cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast');

    const critic = CRITIC_CHAIN.map((e) => `${e.provider}:${e.model}`);
    expect(critic[0]).toBe('cloudflare:@cf/openai/gpt-oss-120b');
    expect(critic).not.toContain('cohere:command-a-03-2025');
  });

  it('sends medium reasoning_effort for Cloudflare qwen3.8-27b', async () => {
    const bodies: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: okJson }, finish_reason: 'stop' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }));
    try {
      await new CloudflareAdapter().call({
        apiKey: 'account:token',
        modelName: '@cf/qwen/qwen3.8-27b',
        prompt: 'Audit',
        role: 'Risk Critic',
        agentId: 'critic',
      } as any);
      expect(bodies[0].reasoning_effort).toBe('medium');
      expect(bodies[0].max_tokens).toBeGreaterThan(4_096);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
