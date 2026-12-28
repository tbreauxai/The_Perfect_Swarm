import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  MAX_CALL_ATTEMPTS,
  RETRY_429_MAX_WAIT_MS,
  classifyCallFailure,
  executeProviderCall,
  resolveCallPolicy,
  resolveTimeoutRetryBudget,
  TIMEOUT_RETRY_RESERVE_MS
} from './callExecutor.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { GeminiAdapter } from './gemini.ts';
import { OpenRouterAdapter } from './openrouter.ts';
import { NvidiaAdapter } from './nvidia.ts';

const makeOptions = (overrides: Record<string, any> = {}): any => ({
  modelName: 'test-model',
  prompt: 'test prompt',
  apiKey: 'test-key',
  timeoutMs: 1_000,
  config: {},
  ...overrides
});

const openAiConfig = (overrides: Record<string, any> = {}): any => ({
  providerName: 'nvidia',
  providerLabel: 'NVIDIA',
  endpoint: 'https://example.test/chat/completions',
  apiKey: 'test-key',
  modelName: 'test-model',
  messages: [{ role: 'user', content: 'test prompt' }],
  maxTokens: 100,
  isJson: false,
  timeoutMs: 1_000,
  retryOnTimeout: true,
  ...overrides
});

const jsonResponse = (body: any, status = 200, headers: Record<string, string> = {}): any => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  clone: () => jsonResponse(body, status, headers),
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  json: async () => body
});

const openAiSuccess = (content = '{"ok":true}'): any => jsonResponse({
  choices: [{ message: { content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 }
});

const errorResponse = (status: number, body: string, headers: Record<string, string> = {}): any => jsonResponse(body, status, headers);

const classifyTimeoutError = (): any => Object.assign(new Error('[TIMEOUT] request timed out after 100ms'), {
  name: 'TimeoutError',
  timeoutAbort: true,
  reason: 'timeout'
});

describe('callExecutor policy and failure classification', () => {
  it('resolves one policy per call with the existing retry matrix', () => {
    expect(MAX_CALL_ATTEMPTS).toBe(2);
    expect(RETRY_429_MAX_WAIT_MS).toBe(8000);

    const gemini = resolveCallPolicy({ provider: 'gemini' });
    expect(gemini.maxAttempts).toBe(2);
    expect(gemini.timeoutRetry).toBe(true);
    expect(gemini.transientBackoffKind).toBe('gemini_jitter');
    expect(gemini.formatDowngrade).toBe(true);
    expect(gemini.retry429).toBe(false);

    const groq = resolveCallPolicy({ provider: 'groq' });
    expect(groq.timeoutRetry).toBe(false);
    expect(groq.retry429).toBe(false);
    expect(groq.transientBackoffKind).toBe('fixed');
    expect(groq.transientBackoffMs).toBe(1000);

    const nvidiaNoTimeout = resolveCallPolicy({ provider: 'nvidia', timeoutRetry: false });
    expect(nvidiaNoTimeout.timeoutRetry).toBe(false);
    expect(nvidiaNoTimeout.maxAttempts).toBe(2);
    const nvidiaTimeout = resolveCallPolicy({ provider: 'nvidia', timeoutRetry: true });
    expect(nvidiaTimeout.timeoutRetry).toBe(true);

    expect(resolveCallPolicy({ provider: 'openrouter', aliasFallbackModel: 'openrouter/free' }).aliasFallbackModel).toBe('openrouter/free');
    expect(resolveCallPolicy({ provider: 'openrouter', noRetry: true, aliasFallbackModel: 'openrouter/free' })).toMatchObject({
      maxAttempts: 1,
      timeoutRetry: false,
      formatDowngrade: false,
      retry429: false,
      transientRetry: false
    });
    expect(resolveCallPolicy({ provider: 'openrouter', noRetry: true, aliasFallbackModel: 'openrouter/free' }).aliasFallbackModel).toBeUndefined();

    expect(resolveCallPolicy({ provider: 'gemini', role: 'billing-preflight' })).toMatchObject({
      maxAttempts: 1,
      timeoutRetry: false,
      formatDowngrade: false,
      retry429: false,
      transientRetry: false
    });
    expect(resolveCallPolicy({ provider: 'gemini', transientRetry: false, formatDowngrade: false, retry429: false })).toMatchObject({
      maxAttempts: 2,
      transientRetry: false,
      formatDowngrade: false,
      retry429: false
    });
  });

  it('classifies failures once for retry, capacity, bad output, auth, fit and abort', () => {
    const provider = 'gemini';
    expect(classifyCallFailure(classifyTimeoutError(), { provider })).toMatchObject({
      kind: 'timeout', timeout: true, retryAfterMs: null
    });
    expect(classifyCallFailure({ status: 400, message: 'response_format json_schema not supported', formatRejection: true }, { provider: 'cohere', isJson: true })).toMatchObject({
      kind: 'format_rejection', status: 400, formatRejection: true, fatal: true
    });
    expect(classifyCallFailure({ status: 404, message: 'OpenRouter API Error (404): nvidia/model not found' }, { provider: 'openrouter' })).toMatchObject({
      kind: 'alias_eligible', aliasEligible: true, status: 404
    });
    expect(classifyCallFailure({ status: 404, message: 'OpenRouter API Error (404): nvidia/model not found' }, { provider: 'groq' }).aliasEligible).toBe(false);

    const rate = classifyCallFailure({ status: 429, message: '[RATE_LIMIT_429] too many requests', retryAfterMs: 1200 }, { provider: 'groq' });
    expect(rate).toMatchObject({ kind: 'rate_limit', rateLimit: true, rateLimit429: true, capacity: true, retryAfterMs: 1200, transient: false });

    const billing429 = classifyCallFailure({ status: 429, message: 'free_tier limit: 0', retryAfterMs: 1200 }, { provider: 'gemini' });
    expect(billing429).toMatchObject({ billingOrAuth: true, kind: 'billing_auth' });
    expect(billing429.kind).not.toBe('rate_limit');

    expect(classifyCallFailure({ status: 503, message: '[SERVER_ERROR_503] unavailable' }, { provider: 'groq' })).toMatchObject({
      kind: 'transient', transient: true, status: 503
    });
    expect(classifyCallFailure({ status: 502, message: '[SERVER_ERROR_502] bad gateway' }, { provider: 'gemini' })).toMatchObject({
      kind: 'transient', transient: true, status: 502
    });
    expect(classifyCallFailure({ status: 500, message: 'Internal error' }, { provider: 'gemini' })).toMatchObject({
      kind: 'unknown', transient: false, status: 500
    });
    expect(classifyCallFailure({ status: 500, message: 'Internal error' }, { provider: 'groq' })).toMatchObject({
      kind: 'unknown', transient: false, status: 500
    });

    expect(classifyCallFailure({ parseFailed: true, message: '[PARSE_FAILED:max_tokens] truncated' }, { provider: 'gemini' })).toMatchObject({
      kind: 'max_tokens', badOutput: true, maxTokens: true, parseFailure: true, truncatedJson: true
    });
    expect(classifyCallFailure(
      Object.assign(new Error('Gemini API Error (400): response truncated at MAX_TOKENS before JSON closed'), { status: 400 }),
      { provider: 'gemini', isJson: true }
    )).toMatchObject({
      kind: 'max_tokens', maxTokens: true, truncatedJson: true, formatRejection: false, fatal: false, status: 400
    });
    expect(classifyCallFailure(new Error('[EMPTY_COMPLETION] blank'), { provider: 'nvidia' })).toMatchObject({
      kind: 'empty_completion', badOutput: true, emptyCompletion: true, reasoningExhausted: false
    });
    expect(classifyCallFailure(
      Object.assign(new Error('[EMPTY_REASONING] nvidia/model finish_reason=length'), { reason: 'reasoning_exhausted' }),
      { provider: 'nvidia' }
    )).toMatchObject({
      kind: 'reasoning_exhausted', badOutput: true, reasoningExhausted: true, emptyCompletion: false
    });
    expect(classifyCallFailure(new Error('SCHEMA_VALIDATION_FAILED: bad field'), { provider: 'gemini' })).toMatchObject({
      kind: 'bad_output', badOutput: true, parseFailure: false
    });

    expect(classifyCallFailure({ status: 401, message: 'invalid api key' }, { provider: 'groq' })).toMatchObject({
      kind: 'billing_auth', billingOrAuth: true, fatal: true
    });
    expect(classifyCallFailure({ status: 404, message: 'model not found' }, { provider: 'groq' })).toMatchObject({
      kind: 'fatal', fatal: true, status: 404
    });
    expect(classifyCallFailure(new Error('prompt_exceeds_provider_limit: 9000 chars'), { provider: 'groq' })).toMatchObject({
      kind: 'unknown', promptSize: true, capOrTpm: true
    });
    expect(classifyCallFailure(new Error('[LIMITER_SKIP] model on cooldown'), { provider: 'gemini' })).toMatchObject({
      kind: 'limiter_skip', limiterSkip: true, transient: false
    });
    expect(classifyCallFailure(new Error('seat_content_unfit_for_model'), { provider: 'groq' })).toMatchObject({
      kind: 'fit', fit: true
    });
    expect(classifyCallFailure(Object.assign(new Error('Run aborted'), { name: 'AbortError' }), { provider: 'gemini' })).toMatchObject({
      kind: 'abort', abort: true, timeout: false
    });
  });
});

describe('executeProviderCall single retry owner', () => {
  it('makes at most two attempts total and surfaces the second error unchanged', async () => {
    const first = new Error('[SERVER_ERROR_503] first');
    const second = new Error('[TIMEOUT] second timed out');
    const attempt = vi.fn()
      .mockRejectedValueOnce(first)
      .mockRejectedValueOnce(second);
    const sleep = vi.fn(async () => {});

    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'groq' }),
      initialDirective: { useJson: false },
      attempt,
      sleep
    })).rejects.toBe(second);

    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  it('stops after two attempts on combined failure sequences instead of a third retry', async () => {
    const first = Object.assign(new Error('response_format json_schema not supported'), { status: 400, formatRejection: true });
    const second = classifyTimeoutError();
    const attempt = vi.fn()
      .mockRejectedValueOnce(first)
      .mockRejectedValueOnce(second);
    const sleep = vi.fn(async () => {});
    const directive = { format: 'schema', model: 'm' };

    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'cohere', timeoutRetry: false }),
      initialDirective: directive,
      advanceDirective: (d) => ({ ...d, format: 'none' }),
      attempt,
      sleep
    })).rejects.toBe(second);

    expect(attempt).toHaveBeenCalledTimes(2);
    expect(attempt.mock.calls[1]?.[0]).toEqual({ format: 'none', model: 'm' });
    expect(sleep).not.toHaveBeenCalled();
  });

  it('continues the second loop check after a 503 then timeout sequence with no third attempt', async () => {
    const attempt = vi.fn()
      .mockRejectedValueOnce(new Error('[SERVER_ERROR_503] unavailable'))
      .mockRejectedValueOnce(classifyTimeoutError());
    const sleep = vi.fn(async () => {});
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'nvidia', timeoutRetry: false }),
      initialDirective: null,
      attempt,
      sleep
    })).rejects.toThrow(/TIMEOUT/);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('applies Gemini 503 jitter and non-Gemini fixed transient delay', async () => {
    for (const [randomValue, expectedDelay] of [[0, 1200], [1, 2000]] as const) {
      const attempt = vi.fn().mockRejectedValue(new Error('[SERVER_ERROR_503] unavailable'));
      const sleep = vi.fn(async () => {});
      await expect(executeProviderCall({
        policy: resolveCallPolicy({ provider: 'gemini', timeoutRetry: true }),
        initialDirective: null,
        attempt,
        sleep,
        random: () => randomValue
      })).rejects.toThrow(/503/);
      expect(attempt).toHaveBeenCalledTimes(2);
      expect(sleep).toHaveBeenCalledWith(expectedDelay);
    }

    const groqAttempt = vi.fn().mockRejectedValue(new Error('[SERVER_ERROR_503] unavailable'));
    const groqSleep = vi.fn(async () => {});
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'groq' }),
      initialDirective: null,
      attempt: groqAttempt,
      sleep: groqSleep
    })).rejects.toThrow(/503/);
    expect(groqAttempt).toHaveBeenCalledTimes(2);
    expect(groqSleep).toHaveBeenCalledWith(1000);
  });

  it('never retries a 429 or quota error with backoff for any provider, even with a short retry-after', async () => {
    for (const provider of ['groq', 'openrouter', 'cohere', 'cloudflare', 'nvidia', 'gemini']) {
      for (const error of [
        Object.assign(new Error('[RATE_LIMIT_429] slow down'), { status: 429, retryAfterMs: 1500 }),
        Object.assign(new Error('[RATE_LIMIT_429] slow down'), { status: 429, retryAfterMs: 9000 }),
        Object.assign(new Error('[RATE_LIMIT_429] slow down'), { status: 429 }),
        Object.assign(new Error('[RATE_LIMIT_429] slow down'), { status: 429, retryAfterMs: 0 }),
        Object.assign(new Error('free_tier limit: 0'), { status: 429, retryAfterMs: 1000 }),
        Object.assign(new Error('quota: limit: 0'), { status: 429, retryAfterMs: 1000 })
      ]) {
        const attempt = vi.fn().mockRejectedValue(error);
        const sleep = vi.fn(async () => {});
        await expect(executeProviderCall({
          policy: resolveCallPolicy({ provider }),
          initialDirective: null,
          attempt,
          sleep,
          random: () => 0
        })).rejects.toBe(error);
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
      }
    }
  });

  it('does not retry a 429 from Gemini even with a short retry-after', async () => {
    const error = Object.assign(
      new Error('[RATE_LIMIT_429] Gemini quota/rate limit exceeded'),
      { status: 429, retryAfterMs: 1000 }
    );
    const attempt = vi.fn().mockRejectedValue(error);
    const sleep = vi.fn(async () => {});
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'gemini', timeoutRetry: false }),
      initialDirective: null,
      attempt,
      sleep,
      random: () => 0
    })).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not retry 429 when retry429 is disabled', async () => {
    const error = Object.assign(new Error('[RATE_LIMIT_429] slow down'), { status: 429, retryAfterMs: 1000 });
    const attempt = vi.fn().mockRejectedValue(error);
    const sleep = vi.fn(async () => {});
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'gemini', retry429: false }),
      initialDirective: null,
      attempt,
      sleep
    })).rejects.toBe(error);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('follows the timeout eligibility matrix and marks retryAttempted only after a retry', async () => {
    const cases: Array<{ provider: string; timeoutRetry?: boolean; role?: string; noRetry?: boolean; expectedAttempts: number }> = [
      { provider: 'gemini', expectedAttempts: 2 },
      { provider: 'nvidia', timeoutRetry: true, expectedAttempts: 2 },
      { provider: 'nvidia', timeoutRetry: false, expectedAttempts: 1 },
      { provider: 'groq', expectedAttempts: 1 },
      { provider: 'gemini', role: 'billing-preflight', expectedAttempts: 1 },
      { provider: 'gemini', noRetry: true, expectedAttempts: 1 }
    ];
    for (const testCase of cases) {
      const timeout = classifyTimeoutError();
      const attempt = vi.fn().mockRejectedValue(timeout);
      const policy = resolveCallPolicy({
        provider: testCase.provider,
        timeoutRetry: testCase.timeoutRetry,
        role: testCase.role,
        noRetry: testCase.noRetry
      });
      let caught: any;
      try {
        await executeProviderCall({ policy, initialDirective: null, attempt });
      } catch (err) {
        caught = err;
      }
      expect(attempt).toHaveBeenCalledTimes(testCase.expectedAttempts);
      if (testCase.expectedAttempts === 2) {
        if (testCase.provider === 'gemini') expect(caught?.retryAttempted).toBe(true);
        else expect(caught?.retryAttempted).toBeUndefined();
        expect(caught?.reason).toBe('timeout');
      } else {
        expect(caught?.retryAttempted).toBeUndefined();
      }
    }

    const attemptSuccess = vi.fn()
      .mockRejectedValueOnce(classifyTimeoutError())
      .mockResolvedValueOnce('ok');
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'gemini' }),
      initialDirective: null,
      attempt: attemptSuccess
    })).resolves.toBe('ok');
    expect(attemptSuccess).toHaveBeenCalledTimes(2);
  });

  it('advances the directive once for format downgrade and never retries bad output, fit, or limiter skips', async () => {
    const directiveLog: string[] = [];
    const formatError = Object.assign(new Error('response_format unsupported'), { status: 400, formatRejection: true });
    const attempt = vi.fn(async (directive: { mode: string }) => {
      directiveLog.push(directive.mode);
      if (directive.mode === 'schema') throw formatError;
      return 'ok';
    });
    await expect(executeProviderCall({
      policy: resolveCallPolicy({ provider: 'cohere' }),
      initialDirective: { mode: 'schema' },
      advanceDirective: (d) => ({ mode: 'json_object' }),
      attempt
    })).resolves.toBe('ok');
    expect(directiveLog).toEqual(['schema', 'json_object']);

    for (const error of [
      new Error('[EMPTY_COMPLETION] blank'),
      new Error('[EMPTY_REASONING] nvidia/model finish_reason=length'),
      new Error('[PARSE_FAILED:max_tokens] truncated'),
      new Error('seat_content_unfit_for_model'),
      new Error('[LIMITER_SKIP] model on cooldown')
    ]) {
      const blockedAttempt = vi.fn().mockRejectedValue(error);
      const sleep = vi.fn(async () => {});
      await expect(executeProviderCall({
        policy: resolveCallPolicy({ provider: 'gemini' }),
        initialDirective: null,
        attempt: blockedAttempt,
        sleep
      })).rejects.toBe(error);
      expect(blockedAttempt).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    }
  });

  it('aborts immediately and never calls the attempt when the run signal is aborted', async () => {
    const controller = new AbortController();
    const attempt = vi.fn().mockResolvedValue('ok');
    const options = makeOptions({ signal: controller.signal });
    controller.abort();
    await expect(executeProviderCall({
      options,
      policy: resolveCallPolicy({ provider: 'groq' }),
      initialDirective: null,
      attempt
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(attempt).not.toHaveBeenCalled();

    const secondController = new AbortController();
    const secondAttempt = vi.fn(async () => {
      secondController.abort();
      throw new Error('[SERVER_ERROR_503] unavailable');
    });
    const sleep = vi.fn(async () => {});
    await expect(executeProviderCall({
      options: makeOptions({ signal: secondController.signal }),
      policy: resolveCallPolicy({ provider: 'groq' }),
      initialDirective: null,
      attempt: secondAttempt,
      sleep
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(secondAttempt).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('adapter retry integration', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it('reports a timeout hook once per timed-out attempt and makes two Gemini attempts', async () => {
    const generateContent = vi.fn().mockRejectedValue(classifyTimeoutError());
    const onTimeoutAttempt = vi.fn();
    const adapter = new GeminiAdapter();
    const client = { models: { generateContent } };
    let caught: any;
    try {
      await adapter.call(makeOptions({
        modelName: 'gemini-4-hydrogen',
        aiClient: client,
        timeoutMs: 100,
        onTimeoutAttempt
      }));
    } catch (err) {
      caught = err;
    }
    expect(generateContent).toHaveBeenCalledTimes(2);
    expect(onTimeoutAttempt).toHaveBeenCalledTimes(2);
    expect(onTimeoutAttempt.mock.calls.every(([payload]) => payload.provider === 'gemini' && payload.model === 'gemini-4-hydrogen')).toBe(true);
    expect(caught?.adapterTimeoutReported).toBe(true);
    expect(caught?.retryAttempted).toBe(true);
    expect(caught?.reason).toBe('timeout');

    const billingGenerate = vi.fn().mockRejectedValue(classifyTimeoutError());
    const billingTimeout = vi.fn();
    await expect(adapter.call(makeOptions({
      modelName: 'gemini-4-hydrogen',
      role: 'billing-preflight',
      aiClient: { models: { generateContent: billingGenerate } },
      timeoutMs: 100,
      onTimeoutAttempt: billingTimeout
    }))).rejects.toThrow(/TIMEOUT/);
    expect(billingGenerate).toHaveBeenCalledTimes(1);
    expect(billingTimeout).toHaveBeenCalledTimes(1);

    const noRetryGenerate = vi.fn().mockRejectedValue(classifyTimeoutError());
    await expect(adapter.call(makeOptions({
      modelName: 'gemini-4-hydrogen',
      aiClient: { models: { generateContent: noRetryGenerate } },
      config: { noRetry: true },
      timeoutMs: 100
    }))).rejects.toThrow(/TIMEOUT/);
    expect(noRetryGenerate).toHaveBeenCalledTimes(1);
  });

  it('reports each timed-out OpenAI-compatible attempt and makes at most two HTTP attempts', async () => {
    const onTimeoutAttempt = vi.fn();
    globalThis.fetch = vi.fn().mockRejectedValue(classifyTimeoutError()) as any;
    const adapter = new NvidiaAdapter();
    let caught: any;
    try {
      await adapter.call(makeOptions({
        modelName: 'nvidia/nemotron-3.5-ultra-550b',
        role: 'Manager Node',
        onTimeoutAttempt
      }));
    } catch (err) {
      caught = err;
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(onTimeoutAttempt).toHaveBeenCalledTimes(2);
    expect(caught?.adapterTimeoutReported).toBe(true);
    expect(caught?.reason).toBe('timeout');
  });

  it('retries a transient 500/503 once inside the OpenAI-compatible adapter and no third time', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(errorResponse(503, 'overloaded')) as any;
    vi.useFakeTimers();
    const promise = executeOpenAiCompatibleChat(makeOptions(), openAiConfig());
    const expectation = expect(promise).rejects.toThrow(/SERVER_ERROR_503/);
    await vi.advanceTimersByTimeAsync(1000);
    await expectation;
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    // Gemini retries transient 500 once; non-Gemini 500 without a 503/overloaded signal is not retried.
    globalThis.fetch = vi.fn().mockResolvedValue(errorResponse(500, 'internal error')) as any;
    await expect(executeOpenAiCompatibleChat(makeOptions(), openAiConfig({
      providerName: 'groq',
      providerLabel: 'Groq',
      retryOnTimeout: false
    }))).rejects.toThrow(/SERVER_ERROR_500/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('downgrades strict schema to json_object once and stops on the second 400', async () => {
    const bodies: any[] = [];
    globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
      bodies.push(JSON.parse(opts.body));
      const body = bodies.length === 1
        ? 'response_format json_schema is not supported'
        : 'response_format json_object is not supported';
      return errorResponse(400, body);
    }) as any;
    const config = openAiConfig({
      providerName: 'cohere',
      providerLabel: 'Cohere',
      isJson: true,
      responseFormat: { type: 'json_schema', json_schema: { name: 'x', schema: { type: 'object' } } }
    });
    await expect(executeOpenAiCompatibleChat(makeOptions({
      config: { responseMimeType: 'application/json', strictJsonSchema: true, responseJsonSchema: { type: 'object' } }
    }), config)).rejects.toThrow(/Cohere API Error \(400\): response_format json_object is not supported/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(bodies[0].response_format.type).toBe('json_schema');
    expect(bodies[1].response_format).toEqual({ type: 'json_object' });
  });

  it('retries OpenRouter Nvidia 404 with openrouter/free exactly once', async () => {
    const bodies: any[] = [];
    globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
      const body = JSON.parse(opts.body);
      bodies.push(body);
      if (bodies.length === 1) {
        return errorResponse(404, 'model nvidia/nemotron not found');
      }
      return openAiSuccess();
    }) as any;
    const adapter = new OpenRouterAdapter();
    await expect(adapter.call(makeOptions({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      apiKey: 'sk-or-v1-test'
    }))).resolves.toBe('{"ok":true}');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(bodies.map((b) => b.model)).toEqual(['nvidia/nemotron-3.5-lightning:free', 'openrouter/free']);

    const failingBodies: any[] = [];
    globalThis.fetch = vi.fn(async (_url: any, opts: any) => {
      failingBodies.push(JSON.parse(opts.body));
      return errorResponse(404, 'model nvidia/nemotron not found');
    }) as any;
    await expect(adapter.call(makeOptions({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      apiKey: 'sk-or-v1-test'
    }))).rejects.toThrow(/404/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(failingBodies.map((b) => b.model)).toEqual(['nvidia/nemotron-3.5-lightning:free', 'openrouter/free']);
  });

  it('computes timeout retry budget from the observed thinking rate and remaining seat window', () => {
    const controller = new AbortController();
    const now = 1_000_000;
    const base = {
      signal: controller.signal,
      retryTimeoutMs: 240_000,
      observedThinkingTokensPerSecond: 64,
      thinkingTokensToFinish: 6_144,
      seat: 'a2',
      runId: 'wf-budget',
      now
    };
    // 6,144 thinking tokens at 64 tok/s = 96s retry + 120s tail reserve = 216s.
    Object.defineProperty(controller.signal, 'deadlineAt', { value: now + 215_999, configurable: true });
    const skipped = resolveTimeoutRetryBudget(base);
    expect(TIMEOUT_RETRY_RESERVE_MS).toBe(120_000);
    expect(skipped).toMatchObject({
      allowed: false,
      remainingMs: 215_999,
      estimatedAttemptMs: 96_000,
      neededMs: 216_000,
      reserveMs: 120_000,
      observedThinkingTokensPerSecond: 64,
      thinkingTokensToFinish: 6_144,
      seat: 'a2',
      runId: 'wf-budget'
    });

    Object.defineProperty(controller.signal, 'deadlineAt', { value: now + 250_589, configurable: true });
    expect(resolveTimeoutRetryBudget(base)).toMatchObject({
      allowed: true,
      remainingMs: 250_589,
      neededMs: 216_000
    });

    // A retry that does not fit the seat's own remaining window is refused.
    expect(resolveTimeoutRetryBudget({ ...base, seatRemainingMs: 180_000 })?.allowed).toBe(false);
    expect(resolveTimeoutRetryBudget({ ...base, seatRemainingMs: 220_000 })?.allowed).toBe(true);

    // Observed attempt tokens/elapsed derive the same real rate without an explicit rate.
    Object.defineProperty(controller.signal, 'deadlineAt', { value: now + 250_589, configurable: true });
    expect(resolveTimeoutRetryBudget({
      signal: controller.signal,
      retryTimeoutMs: 240_000,
      now,
      seat: 'a2',
      runId: 'wf-budget',
      observedThinkingTokens: 6_400,
      observedAttemptMs: 100_000,
      thinkingTokensToFinish: 6_400
    })).toMatchObject({ allowed: true, estimatedAttemptMs: 100_000, neededMs: 220_000 });
  });

  it('skips the a2 NVIDIA timeout retry when the remaining run budget cannot hold it plus reserves', async () => {
    const adapter = new NvidiaAdapter();
    let attempts = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      attempts++;
      const err = new Error('Request timed out');
      err.name = 'TimeoutError';
      throw err;
    }) as any;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'deadlineAt', { value: Date.now() + 200_000, configurable: true });
    let caught: any;
    try {
      try {
        await adapter.call(makeOptions({
          modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          prompt: 'Propose market picks',
          role: 'Market Proposer',
          agentId: 'a2',
          runId: 'wf-budget-a2',
          timeoutMs: 150_000,
          signal: controller.signal,
          config: { responseMimeType: 'application/json', maxTokens: 4096, seatName: 'a2' }
        }));
      } catch (err) {
        caught = err;
      }
      expect(attempts).toBe(1);
      expect(caught?.timeoutRetrySkippedForBudget).toBe(true);
      const lines = warnSpy.mock.calls.map((args) => args.join(' '));
      const skipLine = lines.find((line) => line.includes('retry skipped'));
      expect(skipLine).toBeDefined();
      expect(skipLine).toContain('seat=a2');
      expect(skipLine).toContain('retry skipped');
      expect(skipLine).toContain('remainingMs=');
      expect(skipLine).toContain('neededMs=456000');
      expect(skipLine).toContain('estimatedAttemptMs=336000');
      expect(skipLine).toContain('thinkingRate=64');
      expect(skipLine).toContain('thinkingTokens=21504');
      expect(skipLine).toContain('runId=wf-budget-a2');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('still retries a timed-out call when the retry plus reserves fit the run budget', async () => {
    const adapter = new NvidiaAdapter();
    let attempts = 0;
    globalThis.fetch = vi.fn().mockImplementation(async () => {
      attempts++;
      if (attempts === 1) {
        const err = new Error('Request timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return openAiSuccess('{"seat":"a2"}');
    }) as any;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'deadlineAt', { value: Date.now() + 500_000, configurable: true });
    try {
      const result = await adapter.call(makeOptions({
        modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        prompt: 'Propose market picks',
        role: 'Market Proposer',
        agentId: 'a2',
        runId: 'wf-budget-fits',
        timeoutMs: 150_000,
        signal: controller.signal,
        config: { responseMimeType: 'application/json', maxTokens: 4096, seatName: 'a2' }
      }));
      expect(result).toContain('a2');
      expect(attempts).toBe(2);
      expect(warnSpy.mock.calls.map((args) => args.join(' ')).some((line) => line.includes('retry skipped'))).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
