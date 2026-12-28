import { afterEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../swarm/agent.ts';
import { ProviderRegistry } from '../swarm/providers/registry.ts';
import { DEFAULT_SEAT_MAX_OUTPUT_TOKENS } from '../swarm/providers/profiles/registry.ts';

describe('wf-1796494731630 (deb19): Quant openrouter/free reasoning cap & peer-safe failover', () => {
  const originalFlag = process.env.SWARM_QUANT_OPENROUTER_REASONING;

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalFlag === undefined) {
      delete process.env.SWARM_QUANT_OPENROUTER_REASONING;
    } else {
      process.env.SWARM_QUANT_OPENROUTER_REASONING = originalFlag;
    }
  });

  it('S0-A: Quant on openrouter/free gets maxTokens >= 4096 when SWARM_QUANT_OPENROUTER_REASONING=true', async () => {
    process.env.SWARM_QUANT_OPENROUTER_REASONING = 'true';

    const capturedMaxTokens: number[] = [];
    vi.spyOn(ProviderRegistry, 'get').mockImplementation((_provider: string) => ({
      call: async (req: any) => {
        capturedMaxTokens.push(req?.config?.maxTokens ?? 0);
        return JSON.stringify({ summary: 'ok', picks: [] });
      },
    }) as any);

    const quant = new Agent('Quant Analyst', 'openrouter/free', 'openrouter', 'test-key');
    quant.id = 'a1';
    await quant.run('Analyze slate S0-A', { addEvent: () => {} } as any, { bypassCache: true });

    expect(capturedMaxTokens.length).toBeGreaterThan(0);
    expect(capturedMaxTokens[0]).toBeGreaterThanOrEqual(4096);
  });

  it('S0-C: Quant (a1, openrouter/free) skips Market primary model (nvidia/nemotron-3.5-lightning-30b-a3b) on failover after EMPTY_COMPLETION', async () => {
    process.env.SWARM_QUANT_OPENROUTER_REASONING = 'true';

    const attemptedTargets: Array<{ provider: string; model: string }> = [];
    vi.spyOn(ProviderRegistry, 'get').mockImplementation((provider: string) => ({
      call: async (req: any) => {
        const model = String(req?.modelName || '');
        attemptedTargets.push({ provider, model });
        if (provider === 'openrouter') {
          const err: any = new Error('EMPTY_COMPLETION (finish_reason=length)');
          err.status = 502;
          throw err;
        }
        return JSON.stringify({ summary: 'ok', picks: [] });
      },
    }) as any);

    const quant = new Agent(
      'Quant Analyst',
      'openrouter/free',
      'openrouter',
      'test-key',
      undefined,
      [
        { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nv-key' },
        { provider: 'groq', modelName: 'qwen/qwen3.8-27b', apiKey: 'groq-key' },
      ]
    );
    quant.id = 'a1';
    quant.preserveFallbackOrder = true;
    (quant as any).peerPrimaryModels = ['nvidia/nemotron-3.5-lightning-30b-a3b'];

    await quant.run('Analyze slate S0-C', { addEvent: () => {} } as any, { noRetry: true, bypassCache: true });

    expect(attemptedTargets.length).toBeGreaterThanOrEqual(2);
    expect(attemptedTargets[0]).toEqual({ provider: 'openrouter', model: 'openrouter/free' });
    expect(attemptedTargets[1]?.model.toLowerCase()).not.toBe('nvidia/nemotron-3.5-lightning-30b-a3b');
    expect(attemptedTargets[1]).toEqual({ provider: 'groq', model: 'qwen/qwen3.8-27b' });
  });

  it('Flag-off: Quant on openrouter/free uses the seat cap instead of the provider max or an invented 1800 maxTokens cap', async () => {
    delete process.env.SWARM_QUANT_OPENROUTER_REASONING;

    const capturedMaxTokens: number[] = [];
    vi.spyOn(ProviderRegistry, 'get').mockImplementation((_provider: string) => ({
      call: async (req: any) => {
        capturedMaxTokens.push(req?.config?.maxTokens ?? 0);
        return JSON.stringify({ summary: 'ok', picks: [] });
      },
    }) as any);

    const quant = new Agent('Quant Analyst', 'openrouter/free', 'openrouter', 'test-key');
    quant.id = 'a1';
    await quant.run('Analyze slate flag-off', { addEvent: () => {} } as any, { bypassCache: true });

    expect(capturedMaxTokens.length).toBeGreaterThan(0);
    expect(capturedMaxTokens[0]).toBe(16_384);
    expect(capturedMaxTokens[0]).toBeGreaterThan(DEFAULT_SEAT_MAX_OUTPUT_TOKENS);
    expect(capturedMaxTokens[0]).toBeGreaterThan(1800);
  });
});
