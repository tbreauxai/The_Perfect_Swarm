import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter, NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_MIN_TIMEOUT_MS, NVIDIA_ULTRA_MAX_TIMEOUT_MS } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { OpenRouterAdapter } from './providers/openrouter.ts';
import { CohereAdapter } from './providers/cohere.ts';
import { globalProviderLimiter, PROMPT_EXCEEDS_LIMIT_REASON, PROVIDER_LIMITS } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import { getCriticPromptLimitInfo } from './promptFitPolicy.ts';
import { TokenEstimator } from './compression/tokenEstimator.ts';
import {
  COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
  CRITIC_VERDICT_SYSTEM_INSTRUCTION,
} from './engine/constants.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ pass: true, criticApproved: true, verdict: 'approve', summary: 'ok', ...extra });

describe('Agent critic prompt-aware failover and NVIDIA Ultra timeout', () => {
  beforeEach(() => {
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
  });

  afterEach(() => {
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
    ProviderRegistry.register(new OpenRouterAdapter());
    ProviderRegistry.register(new CohereAdapter());
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
  });

  it('fits the critic prompt for Groq instead of switching provider on prompt size', async () => {
    let groqCalls = 0;
    let cloudflareCalls = 0;
    let groqPrompt = '';
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        groqCalls++;
        groqPrompt = opts.prompt;
        return jsonOk();
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call() {
        cloudflareCalls++;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'critic-model',
      'groq',
      'groq-test',
      undefined,
      [{ provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const context = new SwarmContext();
    const heavyPrompt = `Audit this slate:\n${'data '.repeat(1500)}`;

    const result: any = await agent.run(heavyPrompt, context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(groqCalls).toBe(1);
    expect(cloudflareCalls).toBe(0);
    expect(result.criticApproved).toBe(true);
    expect(groqPrompt.length).toBeLessThanOrEqual(getCriticPromptLimitInfo('groq').maxPromptChars);
    expect(
      context.events.some(
        (e) =>
          e.action === 'Provider Skipped' &&
          (e as any).failover?.reason === PROMPT_EXCEEDS_LIMIT_REASON
      )
    ).toBe(false);
    expect(
      context.events.some(
        (e) => e.action === 'Critic Prompt Compacted for Provider Budget' && (e as any).output?.fits === true
      )
    ).toBe(true);
  });

  it('compacts the critic prompt to fit Groq when no later target can accept the raw prompt', async () => {
    let capturedPrompt = '';
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        capturedPrompt = opts.prompt;
        return jsonOk();
      },
    } as any);

    const agent = new Agent('Risk Critic', 'critic-model', 'groq', 'groq-test', undefined, [], lbStub, 'critic');
    const heavyPrompt = `HEAD-MARKER ${'slate evidence '.repeat(900)} TAIL-MARKER`;
    const result: any = await agent.run(heavyPrompt, new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(capturedPrompt.length).toBeLessThanOrEqual(getCriticPromptLimitInfo('groq').maxPromptChars);
    expect(capturedPrompt).toContain('critic prompt compacted');
    expect(capturedPrompt).toContain('HEAD-MARKER');
    expect(capturedPrompt).toContain('TAIL-MARKER');
  });

  it('compacts before retrying a fallback provider that cannot take the raw critic prompt', async () => {
    let cloudflarePrompt = '';
    let groqPrompt = '';
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call(opts: any) {
        cloudflarePrompt = opts.prompt;
        throw new Error('Request timed out after 55000ms [TIMEOUT]');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        groqPrompt = opts.prompt;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'cf-model',
      'cloudflare',
      'cf-test',
      undefined,
      [{ provider: 'groq', modelName: 'critic-model', apiKey: 'groq-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const heavyPrompt = `HEAD ${'evidence '.repeat(1100)} TAIL`;

    const result: any = await agent.run(heavyPrompt, new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(cloudflarePrompt.length).toBe(heavyPrompt.length);
    expect(groqPrompt.length).toBeLessThanOrEqual(getCriticPromptLimitInfo('groq').maxPromptChars);
    expect(groqPrompt).toContain('critic prompt compacted');
  });

  it('L39b: swaps in the compact critic system and fits prompt+system when full critic system does not fit Groq', async () => {
    let groqCalls = 0;
    let cloudflareCalls = 0;
    let capturedPrompt = '';
    let capturedSystem = '';
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        groqCalls++;
        capturedPrompt = opts.prompt;
        capturedSystem = opts.systemInstruction || '';
        return jsonOk();
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call() {
        cloudflareCalls++;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'openai/gpt-oss-120b',
      'groq',
      'groq-test',
      undefined,
      [{ provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    agent.setSystemInstruction(CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    const heavyPrompt = `Task:\n<user_task>\nAudit this timeless slate\n</user_task>\n\nProposed Picks (audit these legs):\n- R1 Home Team 0 -3.5\n\nGame Slate:\n${'R1 SPR Home Team 0 -3.5 (-110) form data '.repeat(220)}\n\nOUTPUT CONTRACT:\nJSON only`;
    const context = new SwarmContext();

    const result: any = await agent.run(heavyPrompt, context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(groqCalls).toBe(1);
    expect(cloudflareCalls).toBe(0);
    expect(capturedSystem).toBe(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    expect(capturedSystem.length + capturedPrompt.length).toBeLessThanOrEqual(
      getCriticPromptLimitInfo('groq').maxPromptChars
    );
    expect(
      TokenEstimator.estimatePayloadTokens(`${capturedSystem}\n${capturedPrompt}`)
    ).toBeLessThanOrEqual(PROVIDER_LIMITS.groq!.maxInputTokens!);
    expect(
      context.events.some(
        (e) =>
          e.action === 'Provider Skipped' &&
          (e as any).failover?.fromProvider === 'groq' &&
          (e as any).failover?.reason === PROMPT_EXCEEDS_LIMIT_REASON
      )
    ).toBe(false);
    const compactEvent = context.events.find(
      (e) => e.action === 'Critic Prompt Compacted for Provider Budget' && (e as any).output?.systemSwapped === true
    );
    expect(compactEvent).toBeTruthy();
    expect((compactEvent as any).output.fits).toBe(true);
  });

  it('L39b: after Cloudflare timeout on a full critic system, compacts system+prompt for Groq without a Groq skip', async () => {
    let cloudflareSystem = '';
    let cloudflarePrompt = '';
    let groqPrompt = '';
    let groqSystem = '';
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call(opts: any) {
        cloudflareSystem = opts.systemInstruction || '';
        cloudflarePrompt = opts.prompt;
        throw new Error('Request timed out after 55000ms [TIMEOUT]');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        groqPrompt = opts.prompt;
        groqSystem = opts.systemInstruction || '';
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'cf-model',
      'cloudflare',
      'cf-test',
      undefined,
      [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    agent.setSystemInstruction(CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    const heavyPrompt = `Task:\n<user_task>\nAudit proposed legs\n</user_task>\n\nProposed Picks (audit these legs):\n- R3 Home Team 0 -3.5\n\nGame Slate:\n${'R3 SPR Home Team 0 -3.5 (-110) row evidence '.repeat(220)}\n\nOUTPUT CONTRACT:\nJSON only`;
    const context = new SwarmContext();

    const result: any = await agent.run(heavyPrompt, context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(cloudflareSystem).toBe(CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    expect(cloudflarePrompt).toBe(heavyPrompt);
    expect(groqSystem).toBe(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    expect(groqSystem.length + groqPrompt.length).toBeLessThanOrEqual(getCriticPromptLimitInfo('groq').maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${groqSystem}\n${groqPrompt}`)).toBeLessThanOrEqual(
      PROVIDER_LIMITS.groq!.maxInputTokens!
    );
    expect(
      context.events.some(
        (e) =>
          e.action === 'Provider Skipped' &&
          (e as any).failover?.fromProvider === 'groq' &&
          (e as any).failover?.reason === PROMPT_EXCEEDS_LIMIT_REASON
      )
    ).toBe(false);
  });

  it('L50: bad critic output with billing/HTTP-like snippets never cools down or degrades the provider', async () => {
    const model = 'openai/gpt-oss-120b';
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        return '404 NOT_FOUND billing 401 429 quota exceeded 503';
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call() {
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      model,
      'groq',
      'groq-test',
      undefined,
      [{ provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const context = new SwarmContext();
    const result: any = await agent.run('Audit R1 for this game only', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(globalProviderLimiter.getSkipReason('groq', model)).toBeNull();
  });

  it('L39b: rejects corrupted/quoted critic JSON before accepting it and fails over', async () => {
    let groqCalls = 0;
    let cloudflareCalls = 0;
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return '{\\"seat\\":\\"critic\\",\\"picks\\":[{\\"row\\":\\"SPR TR -4.5(-110)\\"}]}';
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call() {
        cloudflareCalls++;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'openai/gpt-oss-120b',
      'groq',
      'groq-test',
      undefined,
      [{ provider: 'cloudflare', modelName: 'cf-model', apiKey: 'cf-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const context = new SwarmContext();
    const result: any = await agent.run('Audit R1 for this game only', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(groqCalls).toBe(1);
    expect(cloudflareCalls).toBe(1);
    expect(
      context.events.some(
        (e) =>
          e.action === 'Provider Failover Triggered' &&
          (e as any).failover?.fromProvider === 'groq' &&
          (e as any).failover?.reason === 'unparsed_json'
      )
    ).toBe(true);
  });

  it('gives Risk Critic on NVIDIA Ultra the 60-90s default timeout, fails over without a model cooldown, and keeps the seat usable', async () => {
    let capturedTimeoutMs: number | undefined;
    let geminiCalls = 0;
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        capturedTimeoutMs = opts.timeoutMs;
        throw new Error('NVIDIA API timed out after 55000ms [TIMEOUT]');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'gemini',
      async call() {
        geminiCalls++;
        return jsonOk();
      },
    } as any);

    const model = 'nvidia/nemotron-3-ultra-550b-a55b';
    const agent = new Agent(
      'Risk Critic',
      model,
      'nvidia',
      'nvapi-test',
      undefined,
      [{ provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'gemini-test' }],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Audit this slate', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      timeoutMs: 15000,
    });

    expect(capturedTimeoutMs).toBe(NVIDIA_ULTRA_TIMEOUT_MS);
    expect(capturedTimeoutMs).toBeGreaterThanOrEqual(NVIDIA_ULTRA_MIN_TIMEOUT_MS);
    expect(capturedTimeoutMs).toBeLessThanOrEqual(NVIDIA_ULTRA_MAX_TIMEOUT_MS);
    expect(capturedTimeoutMs).toBeGreaterThanOrEqual(60000);
    expect(capturedTimeoutMs).toBeLessThanOrEqual(90000);
    expect(geminiCalls).toBe(1);
    expect(result.criticApproved).toBe(true);
    expect(globalProviderLimiter.getSkipReason('nvidia', model)).toBeNull();
  });

  it('gives Manager Node on NVIDIA Ultra JSON calls the 60-90s timeout', async () => {
    let capturedTimeoutMs: number | undefined;
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        capturedTimeoutMs = opts.timeoutMs;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Manager Node',
      'nvidia/nemotron-3-ultra-550b-a55b',
      'nvidia',
      'nvapi-test',
      undefined,
      [],
      lbStub,
      'manager'
    );
    const result: any = await agent.run('Compile final analysis', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      timeoutMs: 15000,
    });

    expect(result.criticApproved).toBe(true);
    expect(capturedTimeoutMs).toBe(NVIDIA_ULTRA_TIMEOUT_MS);
    expect(capturedTimeoutMs).toBeGreaterThanOrEqual(60000);
    expect(capturedTimeoutMs).toBeLessThanOrEqual(90000);
  });

  it('gives Manager Node JSON calls on Nemotron 3.5 Super the 60-90s timeout', async () => {
    let capturedTimeoutMs: number | undefined;
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        capturedTimeoutMs = opts.timeoutMs;
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Manager Node',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia',
      'nvapi-test',
      undefined,
      [],
      lbStub,
      'manager'
    );
    const result: any = await agent.run('Compile final analysis', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      timeoutMs: 15000,
    });

    expect(result.criticApproved).toBe(true);
    expect(capturedTimeoutMs).toBe(NVIDIA_ULTRA_TIMEOUT_MS);
    expect(capturedTimeoutMs).toBeGreaterThanOrEqual(60000);
    expect(capturedTimeoutMs).toBeLessThanOrEqual(90000);
  });

  it('429 on OpenRouter critic skips an unfit Groq backup and answers on the next provider with the same content', async () => {
    let openrouterCalls = 0;
    let groqCalls = 0;
    let geminiCalls = 0;
    let geminiPrompt = '';
    let geminiSystem = '';
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call() {
        openrouterCalls++;
        throw Object.assign(
          new Error('[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: free-models-per-day'),
          { status: 429 },
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return jsonOk();
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        geminiCalls++;
        geminiPrompt = opts.prompt;
        geminiSystem = opts.systemInstruction || '';
        return jsonOk();
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'nvidia/nemotron-3.5-lightning:free',
      'openrouter',
      'sk-or-v1-test',
      undefined,
      [
        { provider: 'groq', modelName: 'openai/gpt-oss-20b', apiKey: 'groq-test' },
        { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'gemini-test' },
      ],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const longEnumeratedSystem = 'CRITIC VERDICT OUTPUT FORMAT\n' + 'rule '.repeat(1500);
    agent.setSystemInstruction(longEnumeratedSystem);
    const prompt = 'Critic task: audit R1. Return one verdict per enumerated row. Game Slate:\nR1 SPR Home -3.5';
    const context = new SwarmContext();

    const result: any = await agent.run(prompt, context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.criticApproved).toBe(true);
    expect(openrouterCalls).toBe(1);
    expect(groqCalls).toBe(0);
    expect(geminiCalls).toBe(1);
    expect(geminiPrompt).toBe(prompt);
    expect(geminiSystem).toBe(longEnumeratedSystem);
    const unfitSkip = context.events.find(
      (event) => event.action === 'Seat Content Unfit for Model' && (event as any).output?.provider === 'groq',
    );
    expect(unfitSkip).toBeTruthy();
    expect((unfitSkip as any).output?.capacityFallback).toBe(true);
    expect(
      context.events.some(
        (event) =>
          event.action === 'Critic Prompt Compacted for Provider Budget' &&
          (event as any).output?.provider === 'groq',
      ),
    ).toBe(false);
    expect(
      context.events.some((event) => event.action === 'Provider Chain Exhausted'),
    ).toBe(false);
  });

  it('reports all_providers_exhausted with per-provider reasons when every critic provider returns 429', async () => {
    const called: string[] = [];
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call() {
        called.push('openrouter');
        throw Object.assign(
          new Error('[RATE_LIMIT_429] OpenRouter rate limit / credit exhaustion: free-models-per-day'),
          { status: 429 },
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'gemini',
      async call() {
        called.push('gemini');
        throw Object.assign(new Error('[RATE_LIMIT_429] Gemini quota exceeded: daily request quota exhausted'), {
          status: 429,
        });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cohere',
      async call() {
        called.push('cohere');
        throw Object.assign(new Error('[RATE_LIMIT_429] Cohere too many requests: trial quota reached'), {
          status: 429,
        });
      },
    } as any);

    const agent = new Agent(
      'Risk Critic',
      'nvidia/nemotron-3.5-lightning:free',
      'openrouter',
      'sk-or-v1-test',
      undefined,
      [
        { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'gemini-test' },
        { provider: 'cohere', modelName: 'command-a-03-2025', apiKey: 'cohere-test' },
      ],
      lbStub,
      'critic'
    );
    agent.preserveFallbackOrder = true;
    const context = new SwarmContext();
    let caught: any = null;
    try {
      await agent.run('Audit R1 for this game only', context, {
        responseMimeType: 'application/json',
        bypassCache: true,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeTruthy();
    expect(caught.outcome).toBe('all_providers_exhausted');
    expect(caught.message).toContain('all_providers_exhausted');
    expect(caught.message).toContain('openrouter');
    expect(caught.message).toContain('free-models-per-day');
    expect(caught.message).toContain('gemini');
    expect(caught.message).toContain('quota exceeded');
    expect(caught.message).toContain('cohere');
    expect(caught.message).toContain('too many requests');
    expect(called).toEqual(['openrouter', 'gemini', 'cohere']);
    expect(Array.isArray(caught.providerFailures)).toBe(true);
    expect(caught.providerFailures).toHaveLength(3);
    expect(caught.providerFailures.every((failure: any) => failure.status === 429 && failure.kind === 'capacity')).toBe(true);
    const exhaustedEvent = context.events.find(
      (event) => event.action === 'Provider Chain Exhausted' && (event as any).output?.outcome === 'all_providers_exhausted',
    );
    expect(exhaustedEvent).toBeTruthy();
    expect((exhaustedEvent as any).output?.providerFailures).toHaveLength(3);
  });

  it('does not open a model cooldown after an Ultra timeout fails without a fallback', async () => {
    let capturedTimeoutMs: number | undefined;
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        capturedTimeoutMs = opts.timeoutMs;
        throw new Error('NVIDIA API timed out after 75000ms [TIMEOUT]');
      },
    } as any);

    const model = 'nvidia/nemotron-3-ultra-550b-a55b';
    const agent = new Agent(
      'Risk Critic',
      model,
      'nvidia',
      'nvapi-test',
      undefined,
      [],
      lbStub,
      'critic'
    );
    await expect(
      agent.run('Audit this slate', new SwarmContext(), {
        responseMimeType: 'application/json',
        bypassCache: true,
        timeoutMs: 15000,
      })
    ).rejects.toThrow(/timed out|\[TIMEOUT\]/);

    expect(capturedTimeoutMs).toBe(NVIDIA_ULTRA_TIMEOUT_MS);
    expect(globalProviderLimiter.getSkipReason('nvidia', model)).toBeNull();
  });
});
