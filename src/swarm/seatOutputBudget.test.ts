import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { GeminiAdapter, buildGeminiRequestConfig } from './providers/gemini.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { OpenRouterAdapter } from './providers/openrouter.ts';
import { CohereAdapter } from './providers/cohere.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import {
  ANALYST_CALL_DEADLINE_MS,
  CRITIC_CALL_DEADLINE_MS,
  MANAGER_CALL_DEADLINE_MS,
  getModelOutputProfile,
} from './capabilityRegistry.ts';
import {
  getPracticalMaxOutputTokens,
  getSeatOutputCap,
  resolveThinkingLevel,
} from './seatOutputBudget.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = JSON.stringify({ summary: 'ok', insights: [], anomalies: [], picks: [] });

describe('Stage 1 thinking output budget', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    globalProviderLimiter.reset();
    globalTokenBudgetManager.reset();
    vi.spyOn(globalProviderLimiter, 'run').mockImplementation(async (_req: any, fn: () => Promise<any>) => fn());
  });

  afterEach(() => {
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
    ProviderRegistry.register(new OpenRouterAdapter());
    ProviderRegistry.register(new CohereAdapter());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('raises practical caps to real model capacity for the 1M families without changing real max', () => {
    for (const [provider, model] of [
      ['gemini', 'gemini-3.6-flash'],
      ['gemini', 'gemini-3.8-flash'],
      ['gemini', 'gemini-4-helium'],
      ['nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b'],
      ['nvidia', 'nvidia/nemotron-3-ultra-550b-a55b'],
      ['nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b'],
      ['openrouter', 'nvidia/nemotron-3.5-lightning:free'],
    ] as const) {
      const real = getModelOutputProfile(provider, model).realMaxOutputTokens;
      expect(real).toBeGreaterThan(16_000);
      expect(getPracticalMaxOutputTokens(provider, model, 'Risk Critic', 'critic')).toBe(real);
    }
  });

  it('analyst maxTokens 800 at high sends reserve + answer + margin, and xhigh sends more', async () => {
    const calls: Array<{ maxTokens?: number }> = [];
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        calls.push({ maxTokens: opts.config?.maxTokens });
        return jsonOk;
      },
    } as any);
    const agent = new Agent(
      'Quant Proposer',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia',
      'nv-key',
      undefined,
      [],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;
    await agent.run('Propose quant picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      maxTokens: 800,
      thinkingLevel: 'high',
    }).catch(() => {});
    const high = calls[0]?.maxTokens;
    const highCap = getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
      thinkingLevel: 'high',
    });
    expect(highCap.thinkingTokens).toBe(21_504);
    expect(high).toBeGreaterThanOrEqual(highCap.thinkingTokens + 800);
    expect(high).toBe(22_816);

    calls.length = 0;
    await agent.run('Propose quant picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      maxTokens: 800,
      thinkingLevel: 'xhigh',
    }).catch(() => {});
    const xhigh = calls[0]?.maxTokens;
    expect(xhigh).toBeGreaterThan(high!);
    expect(xhigh).toBe(32_032);
  });

  it('critic 2000 and manager 3584 keep their visible answer room at high and xhigh', async () => {
    const geminiCritic = getSeatOutputCap('gemini', 'gemini-4-helium', 'Risk Critic', 'critic', {
      visibleAnswerCap: 2_000,
      thinkingLevel: 'high',
    });
    expect(geminiCritic.thinkingTokens).toBe(21_504);
    expect(geminiCritic.cap - geminiCritic.thinkingTokens).toBeGreaterThanOrEqual(2_000);
    expect(geminiCritic.cap).toBe(24_016);
    expect(
      getSeatOutputCap('gemini', 'gemini-4-helium', 'Risk Critic', 'critic', {
        visibleAnswerCap: 2_000,
        thinkingLevel: 'xhigh',
      }).cap
    ).toBe(33_232);

    const calls: Array<{ maxTokens?: number }> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        calls.push({ maxTokens: opts.config?.maxTokens });
        return jsonOk;
      },
    } as any);
    const manager = new Agent(
      'Manager Node',
      'gemini-4-helium',
      'gemini',
      'gem-key',
      undefined,
      [],
      lbStub,
      'manager'
    );
    manager.preserveFallbackOrder = true;
    await manager.run('Synthesize', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      maxTokens: 3_584,
      thinkingLevel: 'high',
    }).catch(() => {});
    expect(calls[0]?.maxTokens).toBe(25_600);
    expect(calls[0]!.maxTokens! - 21_504).toBeGreaterThanOrEqual(3_584);

    calls.length = 0;
    await manager.run('Synthesize', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      maxTokens: 3_584,
      thinkingLevel: 'xhigh',
    }).catch(() => {});
    expect(calls[0]?.maxTokens).toBe(34_816);
  });

  it('timeout floor never drops below each role seat deadline but keeps provider ceilings', async () => {
    const runRole = async (role: string, id: string, model: string, pageBudgetMs = 18_000) => {
      const calls: Array<{ timeoutMs?: number }> = [];
      ProviderRegistry.register({
        providerName: 'gemini',
        async call(opts: any) {
          calls.push({ timeoutMs: opts.timeoutMs });
          return jsonOk;
        },
      } as any);
      const agent = new Agent(role, model, 'gemini', 'gem-key', undefined, [], lbStub, id);
      agent.preserveFallbackOrder = true;
      await agent.run('Analyze', new SwarmContext(), {
        responseMimeType: 'application/json',
        bypassCache: true,
        seatTimeoutBudgetMs: pageBudgetMs,
      }).catch(() => {});
      return calls[0]?.timeoutMs;
    };

    expect(await runRole('Quant Proposer', 'a1', 'gemini-4-helium')).toBeGreaterThanOrEqual(ANALYST_CALL_DEADLINE_MS);
    expect(await runRole('Risk Critic', 'critic', 'gemini-4-helium')).toBeGreaterThanOrEqual(CRITIC_CALL_DEADLINE_MS);
    expect(await runRole('Manager Node', 'manager', 'gemini-4-helium')).toBeGreaterThanOrEqual(MANAGER_CALL_DEADLINE_MS);
    // Gemini proposer keeps its 120s request ceiling even with a larger page budget.
    expect(await runRole('Quant Proposer', 'a1', 'gemini-4-helium', 300_000)).toBeLessThanOrEqual(120_000);
  });

  it('OpenRouter uses the seat cap instead of the fixed 8192 default', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }), {
          status: 200,
        });
      })
    );
    await new OpenRouterAdapter().call({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      prompt: 'Audit',
      apiKey: 'sk-or-v1-test',
      role: 'Risk Critic',
      agentId: 'critic',
    } as any);
    expect(bodies[0].max_tokens).toBe(15_648);
    expect(bodies[0].max_tokens).not.toBe(8_192);

    bodies.length = 0;
    await new OpenRouterAdapter().call({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      prompt: 'Audit',
      apiKey: 'sk-or-v1-test',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { maxTokens: 800, thinkingLevel: 'high' },
    } as any);
    expect(bodies[0].max_tokens).toBe(15_648);
  });

  it('keeps billing-preflight and catalog-probe output caps small', async () => {
    const geminiResult = buildGeminiRequestConfig('gemini-4-helium', {
      modelName: 'gemini-4-helium',
      prompt: 'probe',
      apiKey: 'k',
      role: 'catalog-probe',
      config: { maxTokens: 8 },
    });
    expect(geminiResult.maxOutputTokens).toBe(256);

    const nvidiaBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        nvidiaBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      })
    );
    await new NvidiaAdapter().call({
      modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      prompt: 'probe',
      apiKey: 'nv-key',
      role: 'billing-preflight',
      config: { maxTokens: 8 },
    } as any);
    expect(nvidiaBodies[0].max_tokens).toBe(8);

    const openRouterBodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        openRouterBodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      })
    );
    await new OpenRouterAdapter().call({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      prompt: 'probe',
      apiKey: 'sk-or-v1-test',
      role: 'billing-preflight',
      config: { maxTokens: 8 },
    } as any);
    expect(openRouterBodies[0].max_tokens).toBe(8);
  });

  it('analyst high sends the computed wire cap in the actual NVIDIA request body and [seat-shape] log', async () => {
    const bodies: any[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { content: jsonOk }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3299, completion_tokens: 1200 }
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      })
    );
    const agent = new Agent(
      'Market Proposer',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia',
      'nv-key',
      undefined,
      [],
      lbStub,
      'a2'
    );
    agent.preserveFallbackOrder = true;
    await agent.run('Propose market picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      noRetry: true,
      thinkingLevel: 'high',
    }).catch(() => {});
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    expect(bodies.at(-1).max_tokens).toBe(22_816);
    const shapeLines = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]'));
    expect(shapeLines.length).toBeGreaterThanOrEqual(1);
    expect(shapeLines[0]).toContain('provider=nvidia');
    expect(shapeLines[0]).toContain('model=nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(shapeLines[0]).toContain('thinkingLevel=high');
    expect(shapeLines[0]).toContain('visibleCap=800');
    expect(shapeLines[0]).toContain('wireCap=22816');
    expect(shapeLines[0]).toContain('maxTokens=22816');
  });

  it('analyst high sends the computed wire cap in the actual Gemini streaming request config', async () => {
    const configs: any[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const aiClient = {
      models: {
        generateContentStream: vi.fn(async (params: any) => {
          configs.push(params.config);
          return (async function* () {
            yield { text: jsonOk, candidates: [{ content: { parts: [{ text: jsonOk }] }, finishReason: 'STOP' }] };
          })();
        })
      }
    };
    const agent = new Agent(
      'Quant Proposer',
      'gemini-3.8-flash',
      'gemini',
      'gem-key',
      aiClient as any,
      [],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;
    await agent.run('Propose quant picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      noRetry: true,
      thinkingLevel: 'high',
    }).catch(() => {});
    expect(configs.length).toBeGreaterThanOrEqual(1);
    expect(configs.at(-1).maxOutputTokens).toBe(15_648);
    const shapeLines = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]'));
    expect(shapeLines.length).toBeGreaterThanOrEqual(1);
    expect(shapeLines[0]).toContain('provider=gemini');
    expect(shapeLines[0]).toContain('model=gemini-3.8-flash');
    expect(shapeLines[0]).toContain('thinkingLevel=high');
    expect(shapeLines[0]).toContain('visibleCap=800');
    expect(shapeLines[0]).toContain('wireCap=15648');
  });

  it('unconfigured seats keep full high thinking across NVIDIA, Gemini, OpenRouter, Cloudflare, and Groq', async () => {
    expect(resolveThinkingLevel({})).toBe('high');
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Market Proposer', 'a2', {
      visibleAnswerCap: 800,
    })).toMatchObject({ thinkingLevel: 'high', thinkingTokens: 21_504, cap: 22_816 });
    expect(getSeatOutputCap('gemini', 'gemini-3.8-flash', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
    })).toMatchObject({ thinkingLevel: 'high', thinkingTokens: 14_336, cap: 15_648 });
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Market Proposer', 'a2', {
      visibleAnswerCap: 800,
      thinkingLevel: 'high',
    }).cap).toBe(22_816);
    expect(getSeatOutputCap('gemini', 'gemini-3.8-flash', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
      thinkingLevel: 'high',
    }).cap).toBe(15_648);

    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: jsonOk }, finish_reason: 'stop' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );

    await new NvidiaAdapter().call({
      apiKey: 'nvapi-test',
      modelName: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      prompt: 'Audit',
      role: 'Market Proposer',
      agentId: 'a2',
      config: { responseMimeType: 'application/json' },
    });
    const gemini = buildGeminiRequestConfig('gemini-3.8-flash', {
      modelName: 'gemini-3.8-flash',
      prompt: 'Audit',
      apiKey: 'gem-key',
      role: 'Quant Proposer',
      agentId: 'a1',
      config: { responseMimeType: 'application/json' },
    });
    await new OpenRouterAdapter().call({
      apiKey: 'sk-or-v1-test',
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      prompt: 'Audit',
      role: 'Risk Critic',
      agentId: 'critic',
    } as any);
    await new CloudflareAdapter().call({
      apiKey: 'account:token',
      modelName: '@cf/openai/gpt-oss-120b',
      prompt: 'Audit',
      role: 'Risk Critic',
      agentId: 'critic',
    });
    await new GroqAdapter().call({
      apiKey: 'gsk-test',
      modelName: 'openai/gpt-oss-120b',
      prompt: 'Audit',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { groqMode: 'chat', maxTokens: 800 },
    });

    const [nvidiaBody, openRouterBody, cloudflareBody, groqBody] = bodies;
    expect(nvidiaBody.reasoning_effort).toBe('high');
    expect(nvidiaBody.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(gemini.thinkingConfig?.thinkingLevel).toBe('HIGH');
    expect(openRouterBody.reasoning_effort).not.toBe('low');
    expect(openRouterBody.reasoning?.effort).not.toBe('low');
    expect(cloudflareBody.reasoning_effort).toBe('high');
    expect(groqBody.reasoning_effort).toBe('high');
  });

  it('carries agent-profile thinking level into the request body without changing it', async () => {
    const bodies: any[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ choices: [{ message: { content: jsonOk }, finish_reason: 'stop' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      })
    );
    const { resolveSwarmAgents } = await import('./engine/agentResolution.ts');
    const resolved = resolveSwarmAgents({
      nvidiaApiKey: 'nv-key',
      disableFallback: true,
      agents: [
        { id: 'manager', role: 'Manager Node', provider: 'simulated', model: 'mock' },
        {
          id: 'a2',
          role: 'Market Proposer',
          provider: 'nvidia',
          model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
          thinkingLevel: 'high',
          reasoning_effort: 'high',
          maxTokens: 800
        } as any
      ]
    } as any, undefined);
    const a2 = resolved.analysts.find((a) => a.id === 'a2')!;
    expect(a2).toBeDefined();
    await a2.run('Propose market picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      noRetry: true
    }).catch(() => {});
    expect(bodies.at(-1).max_tokens).toBe(22_816);
    expect(bodies.at(-1).reasoning_effort).toBe('high');
    expect(bodies.at(-1).chat_template_kwargs?.enable_thinking).toBe(true);
  });
});
