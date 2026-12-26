import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GeminiAdapter, buildGeminiRequestConfig } from './providers/gemini.ts';
import { GroqAdapter, resolveGroqGptOss120bReasoningEffort } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = (summary: string) => JSON.stringify({ summary, insights: [], anomalies: [], picks: [] });

describe('thinking level pass-through', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    ProviderRegistry.register(new NvidiaAdapter());
    ProviderRegistry.register(new GeminiAdapter());
    ProviderRegistry.register(new GroqAdapter());
    ProviderRegistry.register(new CloudflareAdapter());
  });

  it('passes configured high and xhigh levels through Agent and providers unchanged', async () => {
    const seen: any[] = [];
    ProviderRegistry.register({
      providerName: 'mock-think' as any,
      async call(opts: any) {
        seen.push(opts.config);
        return jsonOk('mock-think');
      },
    } as any);

    for (const level of ['high', 'xhigh']) {
      const context = new SwarmContext();
      const agent = new Agent(
        'Manager Node',
        'mock-model',
        'mock-think' as any,
        'k',
        undefined,
        [],
        lbStub,
        'manager'
      );
      agent.preserveFallbackOrder = true;
      await agent.run('Compile the slate', context, {
        responseMimeType: 'application/json',
        bypassCache: true,
        noRetry: true,
        thinkingLevel: level,
        reasoning_effort: level,
      } as any);
    }

    expect(seen[0].thinkingLevel).toBe('high');
    expect(seen[0].reasoning_effort).toBe('high');
    expect(seen[1].thinkingLevel).toBe('xhigh');
    expect(seen[1].reasoning_effort).toBe('xhigh');

    const geminiHigh = buildGeminiRequestConfig('gemini-4-helium', {
      modelName: 'gemini-4-helium',
      prompt: 'Review legs',
      apiKey: 'k',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { thinkingLevel: 'high' },
    });
    expect(geminiHigh.thinkingConfig?.thinkingLevel).toBe('HIGH');

    const geminiXHigh = buildGeminiRequestConfig('gemini-4-helium', {
      modelName: 'gemini-4-helium',
      prompt: 'Review legs',
      apiKey: 'k',
      role: 'Risk Critic',
      agentId: 'critic',
      config: { thinkingLevel: 'xhigh' },
    });
    expect(geminiXHigh.thinkingConfig?.thinkingLevel).toBe('XHIGH');

    expect(resolveGroqGptOss120bReasoningEffort({
      role: 'Manager Node',
      agentId: 'manager',
      config: { reasoning_effort: 'high' },
    })).toBe('high');
    expect(resolveGroqGptOss120bReasoningEffort({
      role: 'Manager Node',
      agentId: 'manager',
      config: { reasoning_effort: 'xhigh' },
    })).toBe('xhigh');
  });

  it('fails the seat over on [EMPTY_REASONING] and keeps the log line', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const capturedBodies: any[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (_url: string, opts: any) => {
      capturedBodies.push(JSON.parse(opts.body));
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          choices: [{ message: { content: '' }, finish_reason: 'length' }],
          usage: { completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } },
        }),
      } as any;
    });

    ProviderRegistry.register({
      providerName: 'mock-fallback' as any,
      async call() {
        return jsonOk('fallback-ok');
      },
    } as any);

    try {
      const context = new SwarmContext();
      const agent = new Agent(
        'Market Proposer',
        'nvidia/nemotron-3.5-super-vl-120b-a12b',
        'nvidia',
        'nvapi-test-key',
        undefined,
        [{ provider: 'mock-fallback' as any, modelName: 'mock-fallback-model', apiKey: 'k' }],
        lbStub,
        'a2'
      );
      agent.preserveFallbackOrder = true;
      const result: any = await agent.run('Propose market picks', context, {
        responseMimeType: 'application/json',
        bypassCache: true,
        noRetry: true,
      });

      expect(result.summary).toBe('fallback-ok');
      const seatBodies = capturedBodies.filter((body) => body.max_tokens > 100);
      expect(seatBodies.length).toBeGreaterThanOrEqual(1);
      for (const body of seatBodies) {
        expect(body.reasoning_effort).toBe('medium');
        expect(body.chat_template_kwargs).toEqual({ enable_thinking: true });
        expect(body.reasoning_budget).toBeUndefined();
      }
      const thinkingLines = warnSpy.mock.calls
        .map((args) => args.join(' '))
        .filter((line) => line.includes('[nvidia-thinking]'));
      expect(thinkingLines.some((line) => line.includes('reason=empty_reasoning_failover'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
