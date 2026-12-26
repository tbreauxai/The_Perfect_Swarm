import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter, QUANT_NVIDIA_TIMEOUT_MS } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import { executeSwarmWorkflow } from './engine/index.ts';
import { resolveSwarmAgents } from './engine/agentResolution.ts';
import { runSeatWithTools } from './engine/seatToolLoop.ts';
import { ToolRegistry } from './tools/registry.ts';
import { NVIDIA_SEAT_MAX_OUTPUT_TOKENS } from './capabilityRegistry.ts';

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

  it('gives an a1 Gemini proposer timeout one 120s attempt through the real adapter and executor, then fails over', async () => {
    let groqCalls = 0;
    let realCalls = 0;
    let realMaxOutputTokens = 0;
    const generateContent = vi.fn().mockImplementation(async (params: any) => {
      if (params?.config?.maxOutputTokens <= 256) {
        return { text: 'ok' };
      }
      realCalls += 1;
      realMaxOutputTokens = params?.config?.maxOutputTokens;
      throw Object.assign(new Error('[TIMEOUT] Gemini request timed out after 20000ms.'), { name: 'TimeoutError' });
    });
    const aiClient = { models: { generateContent } };
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    ProviderRegistry.register(new GeminiAdapter());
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
      aiClient as any,
      [{ provider: 'groq', modelName: 'llama-3.3-70b-versatile', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Propose slate picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(realCalls).toBe(1);
    expect(realMaxOutputTokens).toBeGreaterThanOrEqual(12000);
    expect(timeoutSpy.mock.calls.some((call: any[]) => call[1] === 120000)).toBe(true);
    expect(groqCalls).toBe(1);
    expect(result.summary).toBe('groq-ok');
  });

  it('skips a Gemini sibling after an adapter-retried timeout and fails over past an empty NVIDIA Super fallback with the quant 100s timeout', async () => {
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
    expect(nvidiaTimeoutMs).toBe(QUANT_NVIDIA_TIMEOUT_MS);
    expect(nvidiaTimeoutMs).toBeGreaterThanOrEqual(100_000);
    expect(nvidiaConfig?.reasoning).toBeUndefined();
    expect(nvidiaConfig?.maxTokens).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
    expect(NVIDIA_SEAT_MAX_OUTPUT_TOKENS).toBe(16_000);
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

  it('L43: skips a Groq TPM wait promptly and recovers via NVIDIA Super when Gemini 503/timeout and Groq budget is 0', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_l43_test');
    vi.stubEnv('GEMINI_API_KEY', 'gem_l43_test');
    vi.stubEnv('NVIDIA_API_KEY', 'nv_l43_test');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf_l43_test');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cfacct_l43_test');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');

    const calls: string[] = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        calls.push(`gemini:${opts.modelName}`);
        if (/gemini-4-hydrogen/i.test(String(opts.modelName))) {
          const err: any = new Error('[TIMEOUT] Gemini request timed out after 20000ms.');
          err.name = 'TimeoutError';
          err.retryAttempted = true;
          err.reason = 'timeout';
          throw err;
        }
        const err: any = new Error('503 Service Unavailable: high traffic');
        err.status = 503;
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        calls.push('groq');
        throw new Error('groq should be skipped when TPM budget is 0');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        calls.push(`nvidia:${opts.modelName}`);
        return jsonOk('nvidia-super-survivor');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call(opts: any) {
        calls.push(`cloudflare:${opts.modelName}`);
        return jsonOk('cloudflare-survivor');
      },
    } as any);

    const resolved = resolveSwarmAgents(
      {
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        ],
      } as any,
      undefined,
    );
    const a1 = resolved.analysts.find((a) => a.id === 'a1')!;
    const a2 = resolved.analysts.find((a) => a.id === 'a2')!;
    expect(a1.modelName).toBe('gemini-3.5-flash-lite');
    expect(a2.modelName).toBe('openai/gpt-oss-120b');
    expect(a1.getFallbacks().some((f) => f.provider === 'nvidia' && /super/i.test(String(f.modelName)))).toBe(true);
    expect(a1.getFallbacks().some((f) => f.provider === 'cloudflare')).toBe(true);

    // Deplete Groq's TPM bucket so the fallback would otherwise wait ~60s or degrade.
    globalTokenBudgetManager.recordUsage('groq', 8000, 'a2', 'openai/gpt-oss-120b');
    const context = new SwarmContext();
    const started = Date.now();
    const result: any = await a1.run('Propose slate picks', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });
    const elapsedMs = Date.now() - started;
    expect(result.summary).toBe('nvidia-super-survivor');
    expect(elapsedMs).toBeLessThan(2000);
    expect(calls.some((c) => c.startsWith('nvidia:'))).toBe(true);
    expect(calls).not.toContain('groq');

    // Direct Groq TPM exhaustion: skip promptly to the next fallback without sleeping.
    const groqAgent = new Agent(
      'Market Proposer',
      'openai/gpt-oss-120b',
      'groq',
      'gsk_l43_test',
      undefined,
      [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b', apiKey: 'nv_l43_test' }],
      lbStub,
      'a2',
    );
    const groqCtx = new SwarmContext();
    const groqStarted = Date.now();
    const groqResult: any = await groqAgent.run('Propose market picks', groqCtx, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });
    expect(groqResult.summary).toBe('nvidia-super-survivor');
    expect(Date.now() - groqStarted).toBeLessThan(2000);
    expect(
      groqCtx.events.some(
        (e: any) =>
          e.action === 'Provider Skipped' &&
          e.output?.provider === 'groq' &&
          /skipped_tpm_wait|token budget remaining/.test(String(e.output?.reason || '')),
      ),
    ).toBe(true);
  });

  it('L43: workflow keeps a1 Gemini and a2 Groq alive via NVIDIA Super safety fallback when Groq TPM is 0', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_l43_wf');
    vi.stubEnv('GEMINI_API_KEY', 'gem_l43_wf');
    vi.stubEnv('NVIDIA_API_KEY', 'nv_l43_wf');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf_l43_wf');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cfacct_l43_wf');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');

    const goodReport = (tag: string) =>
      JSON.stringify({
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
        const err: any = new Error('503 Service Unavailable: high traffic');
        err.status = 503;
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(options: any) {
        nvidiaCalls++;
        return goodReport(`nvidia ${options.role || ''}`);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call(options: any) {
        return goodReport(`cloudflare ${options.role || ''}`);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        return goodReport('groq');
      },
    } as any);

    globalTokenBudgetManager.recordUsage('groq', 8000, 'a2', 'openai/gpt-oss-120b');
    const result: any = await executeSwarmWorkflow({
      task: 'L43 test: recover both default analyst seats',
      data: 'short payload for a single chunk',
      forceFullSwarm: true,
      bypassCache: true,
      settings: {
        appId: 'l43-recovery',
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'ps-ok-mock', apiKey: 'k', model: 'mock-mgr' },
          { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        ],
      },
    } as any);

    expect(nvidiaCalls).toBeGreaterThanOrEqual(2);
    expect(groqCalls).toBe(0);
    expect(result.status).toBe('complete');
    expect(result.partial).toBe(false);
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

  it('L43b: a1 Gemini 503 plus slow siblings reaches non-Gemini fallback before the 75s seat timeout', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.setSystemTime(0);
      vi.stubEnv('GROQ_API_KEY', 'gsk_l43b_seat');
      vi.stubEnv('GEMINI_API_KEY', 'gem_l43b_seat');
      vi.stubEnv('NVIDIA_API_KEY', 'nv_l43b_seat');
      vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf_l43b_seat');
      vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cfacct_l43b_seat');
      vi.stubEnv('MISTRAL_API_KEY', '');
      vi.stubEnv('OPENROUTER_API_KEY', '');

      const calls: string[] = [];
      ProviderRegistry.register({
        providerName: 'gemini',
        async call(opts: any) {
          calls.push(`gemini:${opts.modelName}`);
          if (/gemini-3\.5-flash-lite/i.test(String(opts.modelName))) {
            await new Promise((resolve) => setTimeout(resolve, 19935));
            const err: any = new Error('503 Service Unavailable: high traffic');
            err.status = 503;
            throw err;
          }
          // Simulate the old live gap: each Gemini sibling burns its full timeout.
          const siblingMs = /gemini-4-hydrogen/i.test(String(opts.modelName)) ? 18000 : 36000;
          await new Promise((resolve) => setTimeout(resolve, siblingMs));
          const err: any = new Error('[TIMEOUT] Gemini request timed out.');
          err.name = 'TimeoutError';
          err.retryAttempted = true;
          err.reason = 'timeout';
          throw err;
        },
      } as any);
      ProviderRegistry.register({
        providerName: 'groq',
        async call() {
          calls.push('groq');
          return jsonOk('groq-l43b');
        },
      } as any);
      ProviderRegistry.register({
        providerName: 'nvidia',
        async call() {
          calls.push('nvidia');
          return jsonOk('nvidia-super-survivor');
        },
      } as any);
      ProviderRegistry.register({
        providerName: 'cloudflare',
        async call() {
          calls.push('cloudflare');
          return jsonOk('cloudflare-survivor');
        },
      } as any);

      const resolved = resolveSwarmAgents(
        {
          agents: [
            { id: 'manager', role: 'Manager Node', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
            { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
            { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
          ],
        } as any,
        undefined,
      );
      const a1 = resolved.analysts.find((analyst) => analyst.id === 'a1')!;
      globalTokenBudgetManager.recordUsage('groq', 8000, 'a2', 'openai/gpt-oss-120b');
      const context = new SwarmContext();
      let settled = false;
      const pending = runSeatWithTools({
        agent: a1,
        seat: 'a1',
        prompt: 'Propose slate picks for L43b',
        registry: new ToolRegistry([]),
        context,
        runConfig: { responseMimeType: 'application/json', bypassCache: true },
      }).then((value) => {
        settled = true;
        return value;
      });

      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBe(true);
      const res = await pending;
      expect(Date.now()).toBeLessThan(75_000);
      expect(calls[0]).toBe('gemini:gemini-3.5-flash-lite');
      expect(calls).not.toContain('gemini:gemini-4-hydrogen');
      expect(calls).not.toContain('gemini:gemini-3.8-flash');
      expect(calls.some((c) => c === 'nvidia' || c === 'cloudflare' || c === 'groq')).toBe(true);
      expect(JSON.stringify(res.report)).toContain('survivor');
      expect(context.events.some((e: any) => /Analyst Failed \(seat degraded\)/.test(String(e.action)))).toBe(false);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('L43b: workflow keeps a1 alive on non-Gemini fallback after Gemini 503 without trying slow siblings', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_l43b_wf');
    vi.stubEnv('GEMINI_API_KEY', 'gem_l43b_wf');
    vi.stubEnv('NVIDIA_API_KEY', 'nv_l43b_wf');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf_l43b_wf');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cfacct_l43b_wf');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');

    const goodReport = (tag: string) =>
      JSON.stringify({
        insights: [`${tag} insight`],
        anomalies: [],
        summary: `${tag} summary`,
        ui_title: `${tag} title`,
        components: [],
      });
    const calls: string[] = [];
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
        calls.push(`gemini:${options.modelName}`);
        if (/gemini-3\.5-flash-lite/i.test(String(options.modelName))) {
          const err: any = new Error('503 Service Unavailable: high traffic');
          err.status = 503;
          throw err;
        }
        const err: any = new Error('[TIMEOUT] Gemini request timed out.');
        err.name = 'TimeoutError';
        err.retryAttempted = true;
        err.reason = 'timeout';
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(options: any) {
        nvidiaCalls++;
        calls.push('nvidia');
        return goodReport(`nvidia ${options.role || ''}`);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call(options: any) {
        calls.push('cloudflare');
        return goodReport(`cloudflare ${options.role || ''}`);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls++;
        calls.push('groq');
        return goodReport('groq');
      },
    } as any);

    globalTokenBudgetManager.recordUsage('groq', 8000, 'a2', 'openai/gpt-oss-120b');
    const result: any = await executeSwarmWorkflow({
      task: 'L43b test: recover a1 from Gemini 503 before slow siblings',
      data: 'short payload for a single chunk',
      forceFullSwarm: true,
      bypassCache: true,
      settings: {
        appId: 'l43b-recovery',
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'ps-ok-mock', apiKey: 'k', model: 'mock-mgr' },
          { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
        ],
      },
    } as any);

    expect(result.status).toBe('complete');
    expect(result.partial).toBe(false);
    expect(result.degraded || []).not.toContain('a1');
    expect(
      (result.events || []).some((e: any) => /Analyst Failed \(seat degraded\)/.test(String(e.action))),
    ).toBe(false);
    expect(calls.filter((call) => call.startsWith('gemini:'))).toEqual(['gemini:gemini-3.5-flash-lite']);
    expect(nvidiaCalls).toBeGreaterThanOrEqual(1);
    expect(groqCalls).toBe(0);
  });

  it('L43b: a1 Gemini timeout fails over to non-Gemini before siblings without opening a model cooldown', async () => {
    vi.stubEnv('GROQ_API_KEY', 'gsk_l43b_timeout');
    vi.stubEnv('GEMINI_API_KEY', 'gem_l43b_timeout');
    vi.stubEnv('NVIDIA_API_KEY', 'nv_l43b_timeout');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf_l43b_timeout');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cfacct_l43b_timeout');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    (globalProviderLimiter.run as any).mockRestore?.();

    const calls: string[] = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        calls.push(`gemini:${opts.modelName}`);
        const err: any = new Error('[TIMEOUT] Gemini request timed out after 20000ms.');
        err.name = 'TimeoutError';
        err.retryAttempted = true;
        err.reason = 'timeout';
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        calls.push('groq');
        return jsonOk('groq-timeout-survivor');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call() {
        calls.push('nvidia');
        return jsonOk('nvidia-timeout-survivor');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'cloudflare',
      async call() {
        calls.push('cloudflare');
        return jsonOk('cloudflare-timeout-survivor');
      },
    } as any);

    const resolved = resolveSwarmAgents(
      {
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
          { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-120b' },
        ],
      } as any,
      undefined,
    );
    const a1 = resolved.analysts.find((analyst) => analyst.id === 'a1')!;
    const result: any = await a1.run('Propose slate picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(String(result.summary || '')).toContain('timeout-survivor');
    expect(calls[0]).toBe('gemini:gemini-3.5-flash-lite');
    expect(calls).not.toContain('gemini:gemini-4-hydrogen');
    expect(calls).not.toContain('gemini:gemini-3.8-flash');
    expect(calls.slice(1).every((call) => !call.startsWith('gemini:'))).toBe(true);
    expect(globalProviderLimiter.getSkipReason('gemini', 'gemini-3.5-flash-lite')).toBeNull();
  });
});
