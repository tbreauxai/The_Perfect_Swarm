import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter, NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_MIN_TIMEOUT_MS, NVIDIA_ULTRA_MAX_TIMEOUT_MS } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { globalProviderLimiter, PROMPT_EXCEEDS_LIMIT_REASON, PROVIDER_LIMITS } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import { seatBudget } from './context/promptBudget.ts';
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
    expect(groqPrompt.length).toBeLessThanOrEqual(seatBudget('groq').maxPromptChars);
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
    expect(capturedPrompt.length).toBeLessThanOrEqual(seatBudget('groq').maxPromptChars);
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
    expect(groqPrompt.length).toBeLessThanOrEqual(seatBudget('groq').maxPromptChars);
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
      seatBudget('groq').maxPromptChars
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
    expect(groqSystem.length + groqPrompt.length).toBeLessThanOrEqual(seatBudget('groq').maxPromptChars);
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
