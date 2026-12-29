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
} from './seatRuntime.ts';
import { getModelOutputProfile } from './providers/profiles/registry.ts';
import {
  getPracticalMaxOutputTokens,
  getSeatOutputCap,
  resolveSeatThinkingLevel,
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

  it('analyst maxTokens 800 at medium sends reserve + answer + margin, and xhigh sends more', async () => {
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
      thinkingLevel: 'medium',
    }).catch(() => {});
    const medium = calls[0]?.maxTokens;
    const mediumCap = getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
      thinkingLevel: 'medium',
    });
    expect(mediumCap.thinkingTokens).toBe(12_288);
    expect(medium).toBeGreaterThanOrEqual(mediumCap.thinkingTokens + 800);
    expect(medium).toBe(24_576);

    calls.length = 0;
    await agent.run('Propose quant picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      maxTokens: 800,
      thinkingLevel: 'xhigh',
    }).catch(() => {});
    const xhigh = calls[0]?.maxTokens;
    expect(xhigh).toBeGreaterThan(medium!);
    expect(xhigh).toBe(32_032);
  });

  it('critic 2000 and manager 3584 keep their visible answer room at medium and xhigh', async () => {
    const geminiCritic = getSeatOutputCap('gemini', 'gemini-4-helium', 'Risk Critic', 'critic', {
      visibleAnswerCap: 2_000,
      thinkingLevel: 'medium',
    });
    expect(geminiCritic.thinkingTokens).toBe(12_288);
    expect(geminiCritic.cap - geminiCritic.thinkingTokens).toBeGreaterThanOrEqual(2_000);
    expect(geminiCritic.cap).toBe(14_800);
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
      thinkingLevel: 'medium',
    }).catch(() => {});
    expect(calls[0]?.maxTokens).toBe(16_384);
    expect(calls[0]!.maxTokens! - 12_288).toBeGreaterThanOrEqual(3_584);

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
    expect(bodies[0].max_tokens).toBe(12_800);
    expect(bodies[0].max_tokens).not.toBe(8_192);

    bodies.length = 0;
    await new OpenRouterAdapter().call({
      modelName: 'nvidia/nemotron-3.5-lightning:free',
      prompt: 'Audit',
      apiKey: 'sk-or-v1-test',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { maxTokens: 800, thinkingLevel: 'medium' },
    } as any);
    expect(bodies[0].max_tokens).toBe(9_504);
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

  it('analyst medium sends the computed wire cap in the actual NVIDIA request body and [seat-shape] log', async () => {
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
      thinkingLevel: 'medium',
    }).catch(() => {});
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    expect(bodies.at(-1).max_tokens).toBe(24_576);
    const shapeLines = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]'));
    expect(shapeLines.length).toBeGreaterThanOrEqual(1);
    expect(shapeLines[0]).toContain('provider=nvidia');
    expect(shapeLines[0]).toContain('model=nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(shapeLines[0]).toContain('thinkingLevel=medium');
    expect(shapeLines[0]).toContain('visibleCap=800');
    expect(shapeLines[0]).toContain('wireCap=24576');
    expect(shapeLines[0]).toContain('maxTokens=24576');
  });

  it('analyst medium sends the computed wire cap in the actual Gemini streaming request config', async () => {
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
      thinkingLevel: 'medium',
    }).catch(() => {});
    expect(configs.length).toBeGreaterThanOrEqual(1);
    expect(configs.at(-1).maxOutputTokens).toBe(16_384);
    const shapeLines = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]'));
    expect(shapeLines.length).toBeGreaterThanOrEqual(1);
    expect(shapeLines[0]).toContain('provider=gemini');
    expect(shapeLines[0]).toContain('model=gemini-3.8-flash');
    expect(shapeLines[0]).toContain('thinkingLevel=medium');
    expect(shapeLines[0]).toContain('visibleCap=800');
    expect(shapeLines[0]).toContain('wireCap=16384');
  });

  it('gives manager and JSON seats enough visible answer room above the largest observed manager output', async () => {
    const manager = getSeatOutputCap('gemini', 'gemini-3.5-flash-lite', 'Manager Node', 'manager', {});
    expect(manager.seatClass).toBe('manager');
    expect(manager.thinkingTokens).toBe(4_096);
    expect(manager.answerTokens).toBe(4_096);
    expect(manager.answerTokens).toBeGreaterThan(837);
    expect(manager.marginTokens).toBe(512);
    expect(manager.cap).toBe(8_704);

    const critic = getSeatOutputCap('gemini', 'gemini-3.5-flash-lite', 'Risk Critic', 'critic', {});
    expect(critic.answerTokens).toBe(4_096);
    expect(critic.answerTokens).toBeGreaterThan(837);
    expect(critic.marginTokens).toBe(512);
    expect(critic.cap).toBe(8_704);

    const analyst = getSeatOutputCap('gemini', 'gemini-3.5-flash-lite', 'Quant Proposer', 'a1', { visibleAnswerCap: 800 });
    expect(analyst.seatClass).toBe('analyst');
    expect(analyst.cap).toBe(16_384);
    expect(getPracticalMaxOutputTokens('gemini', 'gemini-3.5-flash-lite', 'Quant Proposer', 'a1')).toBe(16_384);
  });

  it('unconfigured a2 NVIDIA super-vl resolves low with the 24,576 time-derived wire cap while other seats stay medium', async () => {
    expect(resolveThinkingLevel({})).toBe('medium');
    const a2Context = {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      seat: 'a2',
      role: 'Market Proposer',
    };
    expect(resolveSeatThinkingLevel({}, a2Context)).toBe('low');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      seat: 'a1',
      role: 'Quant Proposer',
    })).toBe('medium');
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Market Proposer', 'a2', {
      visibleAnswerCap: 800,
    })).toMatchObject({ thinkingLevel: 'low', thinkingTokens: 6_144, answerTokens: 800, marginTokens: 512, cap: 24_576 });
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
    })).toMatchObject({ thinkingLevel: 'medium', thinkingTokens: 12_288, cap: 24_576 });
    expect(getSeatOutputCap('gemini', 'gemini-3.8-flash', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
    })).toMatchObject({ thinkingLevel: 'medium', thinkingTokens: 8_192, cap: 16_384 });
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Market Proposer', 'a2', {
      visibleAnswerCap: 800,
      thinkingLevel: 'medium',
    }).cap).toBe(24_576);
    expect(getSeatOutputCap('gemini', 'gemini-3.8-flash', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
      thinkingLevel: 'medium',
    }).cap).toBe(16_384);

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
    expect(nvidiaBody.reasoning_effort).toBe('low');
    expect(nvidiaBody.max_tokens).toBe(24_576);
    expect(nvidiaBody.chat_template_kwargs).toBeUndefined();
    expect(gemini.thinkingConfig?.thinkingLevel).toBe('MEDIUM');
    expect(openRouterBody.reasoning_effort).not.toBe('low');
    expect(openRouterBody.reasoning?.effort).not.toBe('low');
    expect(cloudflareBody.reasoning_effort).toBe('medium');
    expect(groqBody.reasoning_effort).toBe('medium');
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
          thinkingLevel: 'medium',
          reasoning_effort: 'medium',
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
    expect(bodies.at(-1).max_tokens).toBe(24_576);
    expect(bodies.at(-1).reasoning_effort).toBe('medium');
    expect(bodies.at(-1).chat_template_kwargs).toBeUndefined();
  });

  it('defaults the a1 NVIDIA lightning fallback to low (4,096 reserve, 32,768 wire cap)', async () => {
    const a1Lightning = {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      seat: 'a1',
      role: 'Quant Proposer',
    };
    expect(resolveSeatThinkingLevel({}, a1Lightning)).toBe('low');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      seat: 'critic',
      role: 'Risk Critic',
    })).toBe('medium');
    expect(getSeatOutputCap('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'Quant Proposer', 'a1', {
      visibleAnswerCap: 800,
    })).toMatchObject({
      thinkingLevel: 'low',
      thinkingTokens: 4_096,
      answerTokens: 800,
      marginTokens: 512,
      cap: 32_768,
    });

    const bodies: any[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { content: jsonOk }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      })
    );
    await new NvidiaAdapter().call({
      apiKey: 'nvapi-test',
      modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      prompt: 'Propose quant picks',
      role: 'Quant Proposer',
      agentId: 'a1',
      config: { responseMimeType: 'application/json' },
    });
    expect(bodies[0].reasoning_effort).toBe('low');
    expect(bodies[0].max_tokens).toBe(32_768);
    const shapeLine = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .find((line) => line.includes('[seat-shape]'));
    expect(shapeLine).toContain('seat=a1 provider=nvidia model=nvidia/nemotron-3.5-lightning-30b-a3b thinkingLevel=low visibleCap=0 wireCap=32768');
  });

  it('defaults both NVIDIA swarm seats to low while non-NVIDIA seats stay medium', () => {
    expect(resolveSeatThinkingLevel({}, {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
      seat: 'a1',
      role: 'Quant Proposer',
    })).toBe('low');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      seat: 'a2',
      role: 'Market Proposer',
    })).toBe('low');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'nvidia',
      model: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
      seat: 'critic',
      role: 'Risk Critic',
    })).toBe('medium');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      seat: 'a1',
      role: 'Quant Proposer',
    })).toBe('medium');
    expect(resolveSeatThinkingLevel({}, {
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      seat: 'critic',
      role: 'Risk Critic',
    })).toBe('medium');
  });

  it('gives a1 Groq and OpenRouter fallbacks the 4,096 JSON visible cap and 16k thinking wire floor', () => {
    expect(getSeatOutputCap('groq', 'openai/gpt-oss-120b', 'Quant Proposer', 'a1', {})).toMatchObject({
      seatClass: 'analyst',
      thinkingLevel: 'medium',
      thinkingTokens: 2_048,
      answerTokens: 4_096,
      marginTokens: 512,
      cap: 16_384,
    });
    expect(getSeatOutputCap('openrouter', 'openrouter/free', 'Quant Proposer', 'a1', {})).toMatchObject({
      seatClass: 'analyst',
      thinkingLevel: 'medium',
      thinkingTokens: 8_192,
      answerTokens: 4_096,
      marginTokens: 512,
      cap: 16_384,
    });
  });

  it('manager on Gemini flash-lite sends the 4,096-token visible cap and 8,704 wire cap in the stream config and [seat-shape] log', async () => {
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
      'Manager Node',
      'gemini-3.5-flash-lite',
      'gemini',
      'gem-key',
      aiClient as any,
      [],
      lbStub,
      'manager'
    );
    agent.preserveFallbackOrder = true;
    await agent.run('Synthesize picks', new SwarmContext(), {
      responseMimeType: 'application/json',
      bypassCache: true,
      noRetry: true,
    }).catch(() => {});
    const jsonConfigs = configs.filter((cfg) => cfg.responseMimeType === 'application/json');
    expect(jsonConfigs.length).toBeGreaterThanOrEqual(1);
    expect(jsonConfigs.at(-1).maxOutputTokens).toBe(8_704);
    const shapeLines = warnSpy.mock.calls
      .map((args) => args.join(' '))
      .filter((line) => line.includes('[seat-shape]') && line.includes('seat=manager'));
    expect(shapeLines.length).toBeGreaterThanOrEqual(1);
    expect(shapeLines[0]).toContain('provider=gemini');
    expect(shapeLines[0]).toContain('model=gemini-3.5-flash-lite');
    expect(shapeLines[0]).toContain('thinkingLevel=medium');
    expect(shapeLines[0]).toContain('visibleCap=4096');
    expect(shapeLines[0]).toContain('wireCap=8704');
    expect(shapeLines[0]).toContain('maxTokens=8704');
  });
});
