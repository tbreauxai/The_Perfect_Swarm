import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import { executeSwarmWorkflow } from './engine/index.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = (summary: string) => JSON.stringify({ summary, picks: [] });

describe('L42: Gemini timeout/failover and reasoning-burning NVIDIA fallback recovery', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(async (_req: any, fn: () => Promise<any>) => fn());
  });

  afterEach(() => {
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
    vi.unstubAllEnvs();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
    vi.restoreAllMocks();
  });

  it('retries a Gemini timeout once on the same target with a bounded 20s budget', async () => {
    const geminiModels: string[] = [];
    const geminiTimeouts: number[] = [];
    let groqCalls = 0;

    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        geminiModels.push(opts.modelName);
        geminiTimeouts.push(opts.timeoutMs);
        if (geminiModels.length === 1) {
          const err: any = new Error('[TIMEOUT] Gemini request timed out after 20000ms.');
          err.name = 'TimeoutError';
          throw err;
        }
        return jsonOk('gemini-retry-ok');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return jsonOk('groq-ok');
      },
    } as any);

    const agent = new Agent(
      'Quant Proposer',
      'gemini-4-hydrogen',
      'gemini',
      'gemini-key',
      undefined,
      [{ provider: 'groq', modelName: 'llama-3.3-70b-versatile', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Propose slate picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(geminiModels).toEqual(['gemini-4-hydrogen', 'gemini-4-hydrogen']);
    expect(geminiTimeouts.every((t) => t === 20000)).toBe(true);
    expect(groqCalls).toBe(0);
    expect(result.summary).toBe('gemini-retry-ok');
  });

  it('skips a Gemini sibling after an adapter-retried timeout and fails over past an empty NVIDIA Super fallback', async () => {
    const geminiModels: string[] = [];
    let nvidiaCalls = 0;
    let nvidiaTimeoutMs = 0;
    let nvidiaConfig: any;
    let groqCalls = 0;

    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        geminiModels.push(opts.modelName);
        if (opts.modelName === 'gemini-4-hydrogen') {
          const err: any = new Error('[TIMEOUT] Gemini request timed out after 20000ms.');
          err.name = 'TimeoutError';
          err.retryAttempted = true;
          err.reason = 'timeout';
          throw err;
        }
        return jsonOk('unexpected-gemini-sibling');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        nvidiaCalls++;
        nvidiaTimeoutMs = opts.timeoutMs;
        nvidiaConfig = opts.config;
        throw new Error(
          '[EMPTY_COMPLETION] nvidia/nemotron-3.5-super-vl-120b-a12b finish_reason=length completion_tokens=4096 reasoning_tokens=4096'
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return jsonOk('groq-after-nvidia-empty');
      },
    } as any);

    const agent = new Agent(
      'Quant Proposer',
      'gemini-4-hydrogen',
      'gemini',
      'gemini-key',
      undefined,
      [
        { provider: 'gemini', modelName: 'gemini-3.8-flash', apiKey: 'gemini-key' },
        { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b', apiKey: 'nv-key' },
        { provider: 'groq', modelName: 'llama-3.3-70b-versatile', apiKey: 'groq-key' },
      ],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Propose slate picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(geminiModels).toEqual(['gemini-4-hydrogen']);
    expect(nvidiaCalls).toBe(1);
    expect(nvidiaTimeoutMs).toBeLessThanOrEqual(NVIDIA_SUPER_FALLBACK_TIMEOUT_MS);
    expect(nvidiaConfig?.reasoning).toEqual({ enabled: false, exclude: true });
    expect(nvidiaConfig?.maxTokens).toBeLessThan(4096);
    expect(groqCalls).toBe(1);
    expect(result.summary).toBe('groq-after-nvidia-empty');
  });

  it('recovers from a transient Gemini 503 plus one NVIDIA empty completion instead of failing the seat', async () => {
    let geminiCalls = 0;
    let nvidiaCalls = 0;
    let groqCalls = 0;

    ProviderRegistry.register({
      providerName: 'gemini',
      async call() {
        geminiCalls++;
        const err: any = new Error('503 Service Unavailable: The model is experiencing high traffic.');
        err.status = 503;
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call() {
        nvidiaCalls++;
        throw new Error(
          '[EMPTY_COMPLETION] nvidia/nemotron-3.5-super-vl-120b-a12b finish_reason=length completion_tokens=4096 reasoning_tokens=4096'
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return jsonOk('groq-survivor');
      },
    } as any);

    const agent = new Agent(
      'Market Proposer',
      'gemini-3.8-flash',
      'gemini',
      'gemini-key',
      undefined,
      [
        { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b', apiKey: 'nv-key' },
        { provider: 'groq', modelName: 'llama-3.3-70b-versatile', apiKey: 'groq-key' },
      ],
      lbStub,
      'a2'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Propose market picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(geminiCalls).toBeGreaterThanOrEqual(1);
    expect(nvidiaCalls).toBe(1);
    expect(groqCalls).toBe(1);
    expect(result.summary).toBe('groq-survivor');
  });

  it('keeps both analysts alive through a Gemini timeout/503 plus one NVIDIA empty completion', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_l42_test');
    vi.stubEnv('GEMINI_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('CLOUDFLARE_API_KEY', '');
    vi.stubEnv('NVIDIA_API_KEY', '');
    vi.stubEnv('NVIDIA_NIM_API_KEY', '');

    const goodReport = (tag: string) => JSON.stringify({
      insights: [`${tag} insight`],
      anomalies: [],
      summary: `${tag} summary`,
      ui_title: `${tag} title`,
      components: [],
    });
    let nvidiaCalls = 0;
    let groqCalls = 0;
    ProviderRegistry.register({
      providerName: 'ps-ok-mock',
      async call(options: any) {
        return goodReport(options.role || 'ok');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        if (/gemini-4-hydrogen/i.test(String(options.modelName))) {
          const err: any = new Error('[TIMEOUT] Gemini request timed out after 20000ms.');
          err.name = 'TimeoutError';
          err.retryAttempted = true;
          err.reason = 'timeout';
          throw err;
        }
        const err: any = new Error('503 Service Unavailable: The model is experiencing high traffic.');
        err.status = 503;
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call() {
        nvidiaCalls++;
        throw new Error(
          '[EMPTY_COMPLETION] nvidia/nemotron-3.5-super-vl-120b-a12b finish_reason=length completion_tokens=4096 reasoning_tokens=4096'
        );
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        groqCalls++;
        return goodReport(`groq-fallback ${options.role || ''}`);
      },
    } as any);

    const nsvFallback = {
      provider: 'nvidia',
      modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      apiKey: 'nv-key',
    };
    const agents = [
      { id: 'manager', role: 'Manager Node', provider: 'ps-ok-mock', apiKey: 'k', model: 'mock-mgr' },
      {
        id: 'a1',
        role: 'Quant Proposer',
        provider: 'gemini',
        apiKey: 'gem-key',
        model: 'gemini-4-hydrogen',
        fallbackProviders: [
          { provider: 'gemini', modelName: 'gemini-3.8-flash', apiKey: 'gem-key' },
          nsvFallback,
        ],
      },
      {
        id: 'a2',
        role: 'Market Proposer',
        provider: 'gemini',
        apiKey: 'gem-key',
        model: 'gemini-3.8-flash',
        fallbackProviders: [nsvFallback],
      },
    ];

    const result: any = await executeSwarmWorkflow({
      task: 'L42 test: recover both analyst seats',
      data: 'short payload for a single chunk',
      forceFullSwarm: true,
      bypassCache: true,
      settings: { appId: 'l42-recovery', agents },
    } as any);

    expect(nvidiaCalls).toBeGreaterThanOrEqual(2);
    expect(groqCalls).toBeGreaterThanOrEqual(2);
    expect(result.status).toBe('complete');
    expect(result.partial).toBe(false);
  });
});
