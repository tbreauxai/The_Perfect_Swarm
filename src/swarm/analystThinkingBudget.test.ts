import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Agent } from './agent.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { NvidiaAdapter } from './providers/nvidia.ts';
import { GeminiAdapter } from './providers/gemini.ts';
import { GroqAdapter } from './providers/groq.ts';
import { CloudflareAdapter } from './providers/cloudflare.ts';
import { globalProviderLimiter } from './providers/limiter.ts';
import { globalTokenBudgetManager } from './loadBalancer.ts';
import { resolveSwarmAgents } from './engine/agentResolution.ts';
import { compileSynthesisPrompt } from './engine/synthesisPipeline.ts';
import {
  ANALYST_CALL_DEADLINE_MS,
  ANALYST_SEAT_DEADLINE_MS,
  CRITIC_CALL_DEADLINE_MS,
  CRITIC_SEAT_DEADLINE_MS,
  MANAGER_CALL_DEADLINE_MS,
  MANAGER_SEAT_DEADLINE_MS,
  getSeatRuntimeBudget,
} from './seatRuntime.ts';
import { boundExplicitOutputCap, getProviderMaxOutputTokens } from './providers/profiles/registry.ts';
import { ToolRegistry } from './tools/registry.ts';
import {
  getSeatCallDeadlineMs,
  runSeatWithTools,
  ANALYST_CALL_DEADLINE_MS as LOOP_ANALYST_CALL_DEADLINE_MS,
  CRITIC_CALL_DEADLINE_MS as LOOP_CRITIC_CALL_DEADLINE_MS,
  MANAGER_CALL_DEADLINE_MS as LOOP_MANAGER_CALL_DEADLINE_MS,
} from './engine/seatToolLoop.ts';
import { getSeatTargetParkReason as getSeatModelFailure, isSeatTargetParked as isSeatModelFailed } from './seatChainPolicy.ts';

const lbStub: any = {
  calculateScore: () => 0,
  executeWithTelemetry: (_p: any, fn: () => Promise<any>) => fn(),
};

const jsonOk = (summary: string) => JSON.stringify({ summary, insights: ['edge'], anomalies: [], picks: [] });

describe('Analyst thinking budget and failover fixes', () => {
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

  it('uses each provider real max output and bounds explicit caps only by the real max', () => {
    expect(getProviderMaxOutputTokens('gemini', 'gemini-4-helium')).toBe(65_536);
    expect(getProviderMaxOutputTokens('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(131_072);
    expect(getProviderMaxOutputTokens('cloudflare', '@cf/openai/gpt-oss-120b')).toBe(32_768);
    expect(getProviderMaxOutputTokens('cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast')).toBe(16_384);
    expect(getProviderMaxOutputTokens('groq', 'openai/gpt-oss-120b')).toBe(65_536);
    expect(boundExplicitOutputCap('groq', 'openai/gpt-oss-120b', 5_000)).toBe(5_000);
    expect(boundExplicitOutputCap('gemini', 'gemini-4-helium', 100_000)).toBe(65_536);
  });

  it('gives analyst, critic, and manager seats their own deadlines', () => {
    expect(ANALYST_CALL_DEADLINE_MS).toBe(45000);
    expect(CRITIC_CALL_DEADLINE_MS).toBe(150000);
    expect(MANAGER_CALL_DEADLINE_MS).toBe(75000);
    expect(ANALYST_SEAT_DEADLINE_MS).toBe(150000);
    expect(CRITIC_SEAT_DEADLINE_MS).toBe(330000);
    expect(MANAGER_SEAT_DEADLINE_MS).toBe(150000);
    // The critic stage cap fits two attempts: one timeout, then the next provider answering.
    expect(CRITIC_SEAT_DEADLINE_MS).toBeGreaterThanOrEqual(CRITIC_CALL_DEADLINE_MS * 2);
    expect(getSeatRuntimeBudget('Quant Proposer', 'a1').callDeadlineMs).toBe(ANALYST_CALL_DEADLINE_MS);
    expect(getSeatRuntimeBudget('Risk Critic', 'critic').callDeadlineMs).toBe(CRITIC_CALL_DEADLINE_MS);
    expect(getSeatRuntimeBudget('Risk Critic', 'critic').seatDeadlineMs).toBe(CRITIC_SEAT_DEADLINE_MS);
    expect(getSeatRuntimeBudget('Manager Node', 'manager').callDeadlineMs).toBe(MANAGER_CALL_DEADLINE_MS);

    expect(LOOP_ANALYST_CALL_DEADLINE_MS).toBe(45000);
    expect(LOOP_CRITIC_CALL_DEADLINE_MS).toBe(150000);
    expect(LOOP_MANAGER_CALL_DEADLINE_MS).toBe(75000);
    expect(getSeatCallDeadlineMs('groq', 'a1', 'Quant Proposer')).toBe(45000);
    expect(getSeatCallDeadlineMs('groq', 'a2', 'Market Proposer')).toBe(45000);
    expect(getSeatCallDeadlineMs('groq', 'critic', 'Risk Critic')).toBe(150000);
    expect(getSeatCallDeadlineMs('groq', 'manager', 'Manager Node')).toBe(75000);
  });

  it('moves a MAX_TOKENS reply to the next provider and never retries the same model', async () => {
    const calls: Array<{ provider: string; model: string; maxTokens?: number; timeoutMs?: number }> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        calls.push({ provider: 'gemini', model: opts.modelName, maxTokens: opts.config?.maxTokens, timeoutMs: opts.timeoutMs });
        const err: any = new Error('[PARSE_FAILED:max_tokens] Gemini output truncated at MAX_TOKENS');
        err.parseFailed = true;
        err.reason = 'max_tokens';
        err.finishReason = 'MAX_TOKENS';
        throw err;
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(opts: any) {
        calls.push({ provider: 'groq', model: opts.modelName, maxTokens: opts.config?.maxTokens, timeoutMs: opts.timeoutMs });
        return jsonOk('groq-after-max-tokens');
      },
    } as any);

    const context = new SwarmContext();
    const agent = new Agent(
      'Quant Proposer',
      'gemini-4-helium',
      'gemini',
      'gem-key',
      undefined,
      [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    agent.preserveFallbackOrder = true;

    const result: any = await agent.run('Propose picks', context, {
      responseMimeType: 'application/json',
      bypassCache: true,
    });

    expect(result.summary).toBe('groq-after-max-tokens');
    expect(calls.filter((c) => c.provider === 'gemini')).toHaveLength(1);
    expect(calls.filter((c) => c.provider === 'groq')).toHaveLength(1);
    expect(calls[0]?.maxTokens).toBe(16_384);
    expect(calls[0]?.timeoutMs).toBe(120_000);
    expect(calls[1]?.maxTokens).toBe(16_384);
    expect(context.events.some((e: any) => e.action === 'Seat Model Skipped for Run' && e.output?.reason === 'max_tokens')).toBe(true);
    expect(getSeatModelFailure(context, 'a1', 'gemini', 'gemini-4-helium')).toBe('max_tokens');
  });

  it('skips a model that failed a seat for that seat for the rest of the run, but not for another seat', async () => {
    let geminiCalls = 0;
    let groqCalls = 0;
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        geminiCalls += 1;
        if (opts.agentId === 'a1') {
          const err: any = new Error('[EMPTY_COMPLETION] gemini/gemini-4-helium finish_reason=length');
          err.finishReason = 'length';
          throw err;
        }
        return jsonOk('a2-gemini-ok');
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        groqCalls += 1;
        return jsonOk('a1-groq-ok');
      },
    } as any);

    const context = new SwarmContext();
    const a1 = new Agent(
      'Quant Proposer',
      'gemini-4-helium',
      'gemini',
      'gem-key',
      undefined,
      [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    a1.preserveFallbackOrder = true;

    const first: any = await a1.run('Propose picks', context, { responseMimeType: 'application/json', bypassCache: true });
    expect(first.summary).toBe('a1-groq-ok');
    expect(geminiCalls).toBe(1);
    expect(groqCalls).toBe(1);
    expect(isSeatModelFailed(context, 'a1', 'gemini', 'gemini-4-helium')).toBe(true);

    // Second run of the same seat in the same run skips the failed model.
    const second: any = await a1.run('Propose picks again', context, { responseMimeType: 'application/json', bypassCache: true });
    expect(second.summary).toBe('a1-groq-ok');
    expect(geminiCalls).toBe(1);
    expect(groqCalls).toBe(2);
    expect(context.events.some((e: any) => e.action === 'Provider Skipped' && e.output?.reason === 'seat_model_failed_in_run' && e.output?.seat === 'a1')).toBe(true);

    // Another seat can still use the same provider/model.
    const a2 = new Agent('Market Proposer', 'gemini-4-helium', 'gemini', 'gem-key', undefined, [], lbStub, 'a2');
    const other: any = await a2.run('Propose market picks', context, { responseMimeType: 'application/json', bypassCache: true });
    expect(other.summary).toBe('a2-gemini-ok');
    expect(geminiCalls).toBe(2);
    expect(isSeatModelFailed(context, 'a2', 'gemini', 'gemini-4-helium')).toBe(false);
  });

  it('gives a1 and a2 chains with a second JSON-capable provider after NVIDIA and no Cloudflare', () => {
    vi.stubEnv('GEMINI_API_KEY', 'gem-key');
    vi.stubEnv('GROQ_API_KEY', 'gsk_test');
    vi.stubEnv('NVIDIA_API_KEY', 'nvapi-test');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'cf-token');
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'cf-acct');
    vi.stubEnv('COHERE_API_KEY', 'cohere-key');
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test');
    globalProviderLimiter.reset();

    const resolved = resolveSwarmAgents(
      {
        agents: [
          { id: 'manager', role: 'Manager Node', provider: 'ps-ok-mock', model: 'mock-manager', apiKey: 'k' },
          { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.8-flash' },
          { id: 'a2', role: 'Market Proposer', provider: 'gemini', model: 'gemini-3.8-flash' },
        ],
      } as any,
      undefined
    );
    const a1 = resolved.analysts.find((a) => a.id === 'a1')!;
    const a2 = resolved.analysts.find((a) => a.id === 'a2')!;
    const a1Chain = a1.getFallbacks().map((f) => `${f.provider}:${f.modelName}`);
    const a2Chain = a2.getFallbacks().map((f) => `${f.provider}:${f.modelName}`);

    expect(a1Chain.length).toBeGreaterThan(1);
    expect(a2Chain.length).toBeGreaterThan(1);
    expect(a1Chain).not.toEqual(a2Chain);
    expect(a1Chain[0]).toBe('nvidia:nvidia/nemotron-3.5-lightning-30b-a3b');
    // a2 keeps Groq first; NVIDIA super is a last safety fallback behind lightning.
    expect(a2Chain[0]).toBe('groq:openai/gpt-oss-120b');
    expect(a2Chain.slice(1, 3)).toEqual(['nvidia:nvidia/nemotron-3.5-lightning-30b-a3b', 'openrouter:openrouter/free']);
    expect(a1Chain.slice(1, 3)).toEqual(['groq:openai/gpt-oss-120b', 'openrouter:openrouter/free']);
    for (const chain of [a1Chain, a2Chain]) {
      expect(chain.some((entry) => entry.startsWith('cloudflare:'))).toBe(false);
      expect(chain.some((entry) => entry === 'groq:openai/gpt-oss-120b')).toBe(true);
      expect(chain.some((entry) => entry === 'openrouter:openrouter/free')).toBe(true);
      const lightningIdx = chain.indexOf('nvidia:nvidia/nemotron-3.5-lightning-30b-a3b');
      const superIdx = chain.indexOf('nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b');
      expect(lightningIdx).toBeGreaterThanOrEqual(0);
      if (superIdx >= 0) expect(superIdx).toBeGreaterThan(lightningIdx);
      // At least two distinct non-Gemini providers that can return JSON in the fallback sequence.
      const jsonProviders = new Set(
        chain
          .filter((entry) => !entry.startsWith('gemini:'))
          .map((entry) => entry.split(':')[0])
      );
      expect(jsonProviders.size).toBeGreaterThanOrEqual(2);
    }
  });

  it('keeps manager evidence when it fits the paged manager window and reports evidenceDropped=false', () => {
    const board = Array.from({ length: 60 }, (_, i) => {
      const eventId = `nba-4019${String(10000 + i)}`;
      const options = Array.from({ length: 10 }, (_, j) =>
        `R${i * 10 + j + 1} Away Team ${i} +${j + 1}.5 (-110)`
      ).join(', ');
      return `event_id=${eventId} | sport=basketball_nba | Away Team ${i} @ Home Team ${i} | commence=2026-12-23T23:00:00Z | options: ${options}`;
    }).join('\n');
    const evidence = Array.from({ length: 8 }, (_, i) =>
      `EVENT nba-4019${String(10000 + i)} Away Team ${i} @ Home Team ${i}\nINJ: Home Team ${i}: Player ${i} OUT\nMKT: spread -${i + 1}.5 | evidence marker ${i}`
    ).join('\n\n');
    const mkAgent = (role: string, provider: string, modelName: string): any => ({
      role,
      provider,
      modelName,
      setSystemInstruction: vi.fn(),
      run: vi.fn(async () => '{}'),
    });
    const context = new SwarmContext();
    const manager = mkAgent('Manager Node', 'nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b');

    const res = compileSynthesisPrompt({
      task: 'Evaluate slate',
      rawInput: board,
      analysts: [
        mkAgent('Quant Proposer', 'gemini', 'gemini-4-helium'),
        mkAgent('Market Proposer', 'gemini', 'gemini-4-helium'),
      ],
      managerAgent: manager,
      allAnalystReports: [
        [{ summary: 'Quant pass', insights: ['No edge'], anomalies: [], coveredEventIds: ['nba-401910000'], picks: [] }],
        [{ summary: 'Market pass', insights: ['Lines efficient'], anomalies: [], coveredEventIds: ['nba-401910000'], picks: [] }],
      ],
      clusterDigests: {},
      historicalContext: '',
      context,
      params: { task: 'Evaluate slate', callerAppId: 'duelodds' } as any,
      bypassCache: true,
      verifierEvidence: evidence,
    });

    expect(res.fullBoardPromptPages?.length || 0).toBeGreaterThan(1);
    const telemetry = context.events.find((e: any) => e.action === 'Manager Synthesis Context');
    expect(telemetry?.output?.evidenceDropped).toBe(false);
    expect(telemetry?.output?.evidenceChars).toBeGreaterThan(0);
    const carried = [res.fullBoardSharedFrame || '', ...(res.fullBoardPromptPages || []), res.effectiveDynamicPrompt].join('\n');
    expect(carried).toContain('evidence marker 0');
    expect(carried).not.toContain('[tool evidence omitted: over budget]');
  });

  it('gives a Gemini-primary a1 seat the 362s NVIDIA call deadline and 360s request timeout on its NVIDIA fallback', async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.setSystemTime(0);
      const seen: Array<{ provider: string; timeoutMs?: number }> = [];
      ProviderRegistry.register({
        providerName: 'gemini',
        async call(opts: any) {
          seen.push({ provider: 'gemini', timeoutMs: opts.timeoutMs });
          const err: any = new Error('503 Service Unavailable: high traffic');
          err.status = 503;
          throw err;
        }
      } as any);
      ProviderRegistry.register({
        providerName: 'nvidia',
        async call(opts: any) {
          seen.push({ provider: 'nvidia', timeoutMs: opts.timeoutMs });
          await new Promise((resolve) => setTimeout(resolve, 98_000));
          return jsonOk('nvidia-fallback-after-98s');
        }
      } as any);
      const a1 = new Agent(
        'Quant Proposer',
        'gemini-3.5-flash-lite',
        'gemini',
        'gem-key',
        undefined,
        [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'nv-key' }],
        lbStub,
        'a1'
      );
      a1.preserveFallbackOrder = true;
      const pending = runSeatWithTools({
        agent: a1,
        seat: 'a1',
        prompt: 'Propose quant picks',
        registry: new ToolRegistry([]),
        runConfig: { responseMimeType: 'application/json', bypassCache: true }
      });
      await vi.advanceTimersByTimeAsync(99_000);
      const res = await pending;
      expect(JSON.stringify(res.report)).toContain('nvidia-fallback-after-98s');
      expect(getSeatCallDeadlineMs('nvidia', 'a1', 'Quant Proposer')).toBe(362_000);
      expect(seen.find((c) => c.provider === 'gemini')?.timeoutMs).toBe(120_000);
      expect(seen.find((c) => c.provider === 'nvidia')?.timeoutMs).toBe(360_000);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('gives a1 Gemini 3.8 Flash one 120s request attempt with the medium output cap, then fails over', async () => {
    const geminiCalls: Array<{ timeoutMs?: number; maxTokens?: number }> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(opts: any) {
        geminiCalls.push({ timeoutMs: opts.timeoutMs, maxTokens: opts.config?.maxTokens });
        const err: any = new Error('[TIMEOUT] Gemini request timed out after 120000ms.');
        err.reason = 'timeout';
        err.timeoutAbort = true;
        throw err;
      }
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call() {
        return jsonOk('groq-after-gemini-timeout');
      }
    } as any);
    const a1 = new Agent(
      'Quant Proposer',
      'gemini-3.8-flash',
      'gemini',
      'gem-key',
      undefined,
      [{ provider: 'groq', modelName: 'openai/gpt-oss-120b', apiKey: 'groq-key' }],
      lbStub,
      'a1'
    );
    a1.preserveFallbackOrder = true;
    const res = await runSeatWithTools({
      agent: a1,
      seat: 'a1',
      prompt: 'Propose quant picks',
      registry: new ToolRegistry([]),
      runConfig: { responseMimeType: 'application/json', bypassCache: true, maxTokens: 64 }
    });
    expect(JSON.stringify(res.report)).toContain('groq-after-gemini-timeout');
    expect(geminiCalls).toHaveLength(1);
    expect(geminiCalls[0]?.timeoutMs).toBeGreaterThanOrEqual(120_000);
    expect(geminiCalls[0]?.maxTokens).toBe(16_384);
  });

  it('keeps the 362s NVIDIA call deadline and 360s request timeout when a1 primary is NVIDIA', async () => {
    const seen: Array<{ provider: string; timeoutMs?: number }> = [];
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        seen.push({ provider: 'nvidia', timeoutMs: opts.timeoutMs });
        return jsonOk('nvidia-primary-ok');
      }
    } as any);
    const a1 = new Agent(
      'Quant Proposer',
      'nvidia/nemotron-3.5-lightning-30b-a3b',
      'nvidia',
      'nv-key',
      undefined,
      [],
      lbStub,
      'a1'
    );
    a1.preserveFallbackOrder = true;
    const res = await runSeatWithTools({
      agent: a1,
      seat: 'a1',
      prompt: 'Propose quant picks',
      registry: new ToolRegistry([]),
      runConfig: { responseMimeType: 'application/json', bypassCache: true }
    });
    expect(JSON.stringify(res.report)).toContain('nvidia-primary-ok');
    expect(seen[0]?.timeoutMs).toBe(360_000);
  });

  it('gives a2 Market Proposer on its NVIDIA super-vl primary the 362s call deadline, 360s request timeout, and at least 12000 output tokens', async () => {
    const seen: Array<{ provider: string; model?: string; timeoutMs?: number; maxTokens?: number }> = [];
    ProviderRegistry.register({
      providerName: 'nvidia',
      async call(opts: any) {
        seen.push({ provider: 'nvidia', model: opts.modelName, timeoutMs: opts.timeoutMs, maxTokens: opts.config?.maxTokens });
        return jsonOk('a2-nvidia-primary-ok');
      }
    } as any);
    const a2 = new Agent(
      'Market Proposer',
      'nvidia/nemotron-3.5-super-vl-120b-a12b',
      'nvidia',
      'nv-key',
      undefined,
      [],
      lbStub,
      'a2'
    );
    a2.preserveFallbackOrder = true;
    const res = await runSeatWithTools({
      agent: a2,
      seat: 'a2',
      prompt: 'Propose market picks',
      registry: new ToolRegistry([]),
      runConfig: { responseMimeType: 'application/json', bypassCache: true, maxTokens: 3_000 }
    });
    expect(JSON.stringify(res.report)).toContain('a2-nvidia-primary-ok');
    expect(getSeatCallDeadlineMs('nvidia', 'a2', 'Market Proposer')).toBe(362_000);
    expect(seen[0]?.model).toBe('nvidia/nemotron-3.5-super-vl-120b-a12b');
    expect(seen[0]?.timeoutMs).toBe(360_000);
    expect(seen[0]?.maxTokens).toBe(25_016);
  });
});
