import { ANALYST_WINDOW_MS, DEFAULT_RUN_DEADLINE_MS } from './server/runLimits.ts';
import { describe, it, expect } from 'vitest';
import * as capabilityRegistry from './capabilityRegistry.ts';
import {
  DEFAULT_PROVIDER_CALL_TIMEOUT_MS,
  DEFAULT_REQUEST_POLICY,
  GEMINI_REQUEST_POLICY,
  GROQ_REQUEST_POLICY,
  NVIDIA_REQUEST_POLICY,
  OFFLINE_CALL_DEADLINE_MS,
  OFFLINE_SEAT_DEADLINE_MS,
  PROVIDER_CALL_DEADLINES,
  GEMINI_PROPOSER_CALL_DEADLINE_MS,
  GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS,
  GEMINI_SEAT_MAX_OUTPUT_TOKENS,
  NVIDIA_SEAT_MAX_OUTPUT_TOKENS,
  DEFAULT_SEAT_MAX_OUTPUT_TOKENS,
  MARKET_NVIDIA_CALL_DEADLINE_MS,
  NVIDIA_REASONING_SEAT_TIMEOUT_MS,
  MARKET_NVIDIA_SEAT_DEADLINE_MS,
  QUANT_NVIDIA_CALL_DEADLINE_MS,
  QUANT_NVIDIA_SEAT_DEADLINE_MS,
  RUN_AGGREGATION_RESERVE_MS,
  RUN_CRITIC_STAGE_RESERVE_MS,
  SEAT_RUNTIME_BUDGETS,
  boundExplicitOutputCap,
  buildProviderLimits,
  classifySeatOutputClass,
  getGroqModelTpmLimits,
  getModelCapabilities,
  getModelOutputProfile,
  getModelTokensPerMinute,
  getProviderCallDeadlineMs,
  getProviderDailyResetBoundary,
  getProviderDailyResetName,
  getProviderMaxOutputTokens,
  getProviderRequestPolicy,
  getProposerOutputTokenFloor,
  getSeatOutputTokenCap,
  isGeminiProposerSeat,
  getSeatRuntimeBudget,
  hasKnownCapabilityProfile,
  nextProviderDailyReset,
  providerDayStart,
} from './capabilityRegistry.ts';

describe('Capability registry parity (cut 1)', () => {
  describe('provider and model capability profiles', () => {
    it('pins provider defaults and limiter order', () => {
      expect(Object.keys(buildProviderLimits())).toEqual([
        'groq',
        'gemini',
        'cohere',
        'openrouter',
        'nvidia',
        'cloudflare',
      ]);
      expect(buildProviderLimits()).toEqual({
        groq: { concurrency: 1, minSpacingMs: 0, tokensPerMinute: 7000, requestsPerMinute: 30, requestsPerDay: 1000, maxInputTokens: 1500 },
        gemini: { concurrency: 2, minSpacingMs: 0, requestsPerMinute: 10, requestsPerDay: 250, maxInputTokens: 8000 },
        cohere: { concurrency: 1, minSpacingMs: 3000, requestsPerMinute: 20, requestsPerDay: 1000, maxInputTokens: 8000 },
        openrouter: { concurrency: 1, minSpacingMs: 0, requestsPerMinute: 20, requestsPerDay: 50, maxInputTokens: 6000 },
        nvidia: { concurrency: 2, minSpacingMs: 0, requestsPerMinute: 40, requestsPerDay: 1000, maxInputTokens: 8000 },
        cloudflare: { concurrency: 2, minSpacingMs: 0, requestsPerMinute: 300, maxInputTokens: 6000 },
      });
    });

    it('models Cloudflare quota in Neurons, not a 10,000 request/day cap', () => {
      const cloudflare = getModelCapabilities('cloudflare', '@cf/openai/gpt-oss-120b');
      expect(cloudflare.requestsPerDay).toBeUndefined();
      expect(cloudflare.requestsPerMinute).toBe(300);
      expect(buildProviderLimits().cloudflare?.requestsPerDay).toBeUndefined();
    });

    it('keeps groq and gemini seat profile defaults', () => {
      const groq = getModelCapabilities('groq', 'openai/gpt-oss-120b');
      expect(groq).toMatchObject({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        contextSize: 131_072,
        contextTokens: 131_072,
        maxInputTokens: 1_500,
        criticInputTokens: 7_000,
        seatInputTokens: 7_000,
        maxPromptChars: 5_600,
        criticPromptChars: 6_400,
        maxToolResultChars: 2_000,
        maxToolCalls: 6,
        tokensPerMinute: 7_000,
        requestsPerMinute: 30,
        requestsPerDay: 100,
        concurrency: 1,
        managed: true,
        managerContextTokens: 6_000,
        managerPromptChars: 18_000,
        managerInputTokens: 5_800,
        chatPromptChars: 18_000,
        morningPromptChars: 6_000,
        chatTpmBudget: 7_000,
        managerMaxTotalTokens: 5_800,
        seatTimeoutBaseMs: 18_000,
        seatTimeoutPerPageMs: 6_000,
        frontrunnerToolCallLimit: 6,
        prefetchToolsOnToolError: true,
        injuryPrefetchCap: 8,
      });
      expect((groq as any).publishedTokensPerMinute).toBe(8_000);
      expect(Object.isFrozen(groq)).toBe(true);

      const gemini = getModelCapabilities('gemini', 'gemini-4-helium');
      expect(gemini).toMatchObject({
        provider: 'gemini',
        model: 'gemini-4-helium',
        contextSize: 1_048_576,
        contextTokens: 1_048_576,
        maxPromptChars: 28_000,
        maxToolResultChars: 16_000,
        maxToolCalls: 20,
        jsonSchema: false,
        supportsTools: true,
        supportsJsonSchema: false,
        supportsStrictJsonSchema: false,
        requestsPerMinute: 10,
        requestsPerDay: 250,
        concurrency: 2,
        managed: true,
        managerContextTokens: 32_000,
        seatTimeoutBaseMs: 25_000,
        seatTimeoutPerPageMs: 6_000,
      });
    });

    it('applies model overrides after provider defaults and keeps the nvidia override inert', () => {
      expect(getModelCapabilities('groq', 'openai/gpt-oss-20b')).toMatchObject({
        requestsPerDay: 100,
        tokensPerMinute: 7_000,
      });
      expect((getModelCapabilities('groq', 'openai/gpt-oss-20b') as any).publishedTokensPerMinute).toBe(8_000);
      expect(getModelCapabilities('groq', 'llama-3.3-70b-versatile').tokensPerMinute).toBe(12_000);
      expect('maxCompletionTokens' in getModelCapabilities('groq', 'qwen/qwen3.8-27b')).toBe(false);

      expect(getModelCapabilities('openrouter', 'nvidia/nemotron-3.5-lightning:free')).toMatchObject({
        provider: 'openrouter',
        model: 'nvidia/nemotron-3.5-lightning:free',
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      });

      // Old lookup matched normalized model ids, so this provider-prefixed key stayed inert.
      expect(getModelCapabilities('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b').contextSize).toBe(131_072);
      expect(getModelCapabilities('nvidia', 'nemotron-3.5-super-vl-120b-a12b').contextSize).toBe(131_072);
    });

    it('normalizes provider and model names and falls back for unknown providers', () => {
      expect(getModelCapabilities(' Groq ', 'Groq/OpenAI/GPT-OSS-120B')).toMatchObject({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
      });
      const unknown = getModelCapabilities('Simulated', 'Mock/Model');
      expect(unknown).toMatchObject({
        provider: 'simulated',
        model: 'mock/model',
        contextSize: 128_000,
        maxPromptChars: 28_000,
        tools: true,
        jsonSchema: true,
        concurrency: Number.POSITIVE_INFINITY,
        managed: false,
        seatTimeoutBaseMs: 25_000,
        seatTimeoutPerPageMs: 6_000,
      });
      expect(getModelCapabilities()).toMatchObject({ provider: 'default', model: '', managed: false });
    });

    it('derives limiter maps and known-profile checks', () => {
      expect(getGroqModelTpmLimits()).toEqual({
        'openai/gpt-oss-120b': 8_000,
        'openai/gpt-oss-20b': 8_000,
        'llama-3.3-70b-versatile': 12_000,
      });
      expect(getModelTokensPerMinute('groq', 'llama-3.3-70b-versatile')).toBe(12_000);
      expect(getModelTokensPerMinute('groq', 'openai/gpt-oss-120b')).toBe(7_000);
      expect(getModelTokensPerMinute('gemini', 'gemini-4-helium')).toBeUndefined();

      expect(hasKnownCapabilityProfile('groq')).toBe(true);
      expect(hasKnownCapabilityProfile('groq', 'llama-3.3-70b-versatile')).toBe(true);
      expect(hasKnownCapabilityProfile('groq', 'unknown-model')).toBe(false);
      expect(hasKnownCapabilityProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(false);
      expect(hasKnownCapabilityProfile('simulated', 'mock')).toBe(false);
      expect(hasKnownCapabilityProfile('unknown')).toBe(false);
    });
  });

  describe('output profiles and seat caps', () => {
    it('resolves ordered provider/model output profiles', () => {
      expect(getModelOutputProfile('gemini', 'gemini-4-helium')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('gemini', 'gemini-4-hydrogen')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('gemini', 'gemini-3.6-flash')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('gemini', 'gemini-3.5-flash-lite')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048 });
      expect(getModelOutputProfile('gemini', 'gemini-3.1-pro')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('gemini', 'gemini-2.5-pro')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 });

      expect(getModelOutputProfile('groq', 'openai/gpt-oss-120b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 });
      expect(getModelOutputProfile('groq', 'openai/gpt-oss-20b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 });
      expect(getModelOutputProfile('groq', 'qwen/qwen3.8-27b')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024 });
      expect(getModelOutputProfile('groq', 'llama-3.3-70b-versatile')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 });

      expect(getModelOutputProfile('cloudflare', '@cf/openai/gpt-oss-120b')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('cloudflare', '@cf/openai/gpt-oss-20b')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('cloudflare', '@cf/meta/llama-4')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 });

      expect(getModelOutputProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toEqual({ realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('nvidia', 'nvidia/llama-3.1-nemotron-ultra-253b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('nvidia', 'nvidia/nemotron-3.5-lightning')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('nvidia', 'deepseek-r1')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('nvidia', 'meta/llama-3')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 });

      expect(getModelOutputProfile('openrouter', 'nemotron-3.5')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 });
      expect(getModelOutputProfile('openrouter', 'nvidia/nemotron-3.5-super-vl-120b-a12b:free')).toEqual({ realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144 });
      expect(getModelOutputProfile('openrouter', 'meta/llama-3')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 0 });
      expect(getModelOutputProfile('cohere', 'command-a')).toEqual({ realMaxOutputTokens: 8_192, reasoningReserveTokens: 0 });
      expect(getModelOutputProfile('cohere', 'command-a-plus-05-2026')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 });
      expect(getModelOutputProfile('unknown', 'model')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 });
      expect(getModelOutputProfile()).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 });
    });

    it('pins seat deadlines, runtime budgets, and output caps', () => {
      expect(SEAT_RUNTIME_BUDGETS).toEqual({
        analyst: { seatClass: 'analyst', callDeadlineMs: 45_000, seatDeadlineMs: 150_000 },
        critic: { seatClass: 'critic', callDeadlineMs: 150_000, seatDeadlineMs: 330_000 },
        manager: { seatClass: 'manager', callDeadlineMs: 75_000, seatDeadlineMs: 150_000 },
        grader: { seatClass: 'grader', callDeadlineMs: 90_000, seatDeadlineMs: 210_000 },
        prompt_generator: { seatClass: 'prompt_generator', callDeadlineMs: 30_000, seatDeadlineMs: 90_000 },
        default: { seatClass: 'default', callDeadlineMs: 30_000, seatDeadlineMs: 90_000 },
      });
      expect(getSeatRuntimeBudget('critic', 'critic')).toEqual(SEAT_RUNTIME_BUDGETS.critic);
      expect(classifySeatOutputClass('', '')).toBe('default');
      expect(classifySeatOutputClass('analyst', 'a1')).toBe('analyst');
      expect(classifySeatOutputClass('risk verifier', 'x')).toBe('critic');
      expect(classifySeatOutputClass('godview compiler', 'x')).toBe('manager');
      expect(classifySeatOutputClass('judge', 'm')).toBe('manager');
      expect(classifySeatOutputClass('grading', 'x')).toBe('grader');
      expect(classifySeatOutputClass('prompt generator', 'x')).toBe('prompt_generator');

      expect(getProviderMaxOutputTokens('gemini', 'gemini-4-helium')).toBe(65_536);
      expect(getProviderMaxOutputTokens('groq', 'openai/gpt-oss-120b')).toBe(65_536);
      expect(getProviderMaxOutputTokens('groq', 'qwen/qwen3.8-27b')).toBe(16_384);
      expect(getProviderMaxOutputTokens('cloudflare', '@cf/openai/gpt-oss-120b')).toBe(32_768);
      expect(getProviderMaxOutputTokens('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(131_072);
      expect(getProviderMaxOutputTokens('cohere', 'command-a-03-2025')).toBe(8_192);
      expect('getSeatOutputCap' in capabilityRegistry).toBe(false);

      expect(boundExplicitOutputCap(undefined, undefined, 100_000)).toBe(16_384);
      expect(boundExplicitOutputCap('gemini', 'gemini-4-helium', 100_000)).toBe(65_536);
      expect(boundExplicitOutputCap('groq', 'openai/gpt-oss-120b', 5_000)).toBe(5_000);
      expect(boundExplicitOutputCap('cohere', 'command-a', 0)).toBe(8_192);
    });
  });

  describe('request policies, deadlines, and daily resets', () => {
    it('pins provider request policies and adapter defaults', () => {
      expect(DEFAULT_REQUEST_POLICY).toEqual({ defaultTimeoutMs: 30_000, toolLoopCallDeadlineMs: 30_000 });
      expect(GEMINI_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        toolLoopCallDeadlineMs: 20_000,
        proposerTimeoutCapMs: 120_000,
        probeMinOutputTokens: 256,
      });
      expect(GROQ_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        toolLoopCallDeadlineMs: 20_000,
      });
      expect(NVIDIA_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        toolLoopCallDeadlineMs: 30_000,
        quantTimeoutMs: 240_000,
        marketTimeoutMs: 240_000,
        ultraTimeoutMs: 75_000,
        ultraMinTimeoutMs: 60_000,
        ultraMaxTimeoutMs: 90_000,
        criticMaxTimeoutMs: 150_000,
        superFallbackTimeoutMs: 45_000,
        defaultNonSlowTimeoutMs: 25_000,
      });
      expect(getProviderRequestPolicy('gemini')).toBe(GEMINI_REQUEST_POLICY);
      expect(getProviderRequestPolicy('groq')).toBe(GROQ_REQUEST_POLICY);
      expect(getProviderRequestPolicy('nvidia')).toBe(NVIDIA_REQUEST_POLICY);
      expect(getProviderRequestPolicy('cohere')).toBe(DEFAULT_REQUEST_POLICY);
      expect(getProviderRequestPolicy('unknown')).toBe(DEFAULT_REQUEST_POLICY);
    });

    it('raises the NVIDIA reasoning-seat timeout, call deadline, and seat deadline to fit one full attempt', () => {
      expect(NVIDIA_REASONING_SEAT_TIMEOUT_MS).toBe(240_000);
      expect(NVIDIA_REQUEST_POLICY.quantTimeoutMs).toBeGreaterThanOrEqual(240_000);
      expect(NVIDIA_REQUEST_POLICY.marketTimeoutMs).toBeGreaterThanOrEqual(240_000);
      expect(QUANT_NVIDIA_CALL_DEADLINE_MS).toBe(NVIDIA_REQUEST_POLICY.quantTimeoutMs + 2_000);
      expect(MARKET_NVIDIA_CALL_DEADLINE_MS).toBe(NVIDIA_REQUEST_POLICY.marketTimeoutMs + 2_000);
      expect(QUANT_NVIDIA_SEAT_DEADLINE_MS).toBeGreaterThanOrEqual(QUANT_NVIDIA_CALL_DEADLINE_MS);
      expect(MARKET_NVIDIA_SEAT_DEADLINE_MS).toBeGreaterThanOrEqual(MARKET_NVIDIA_CALL_DEADLINE_MS);
      const reserves = RUN_CRITIC_STAGE_RESERVE_MS + RUN_AGGREGATION_RESERVE_MS;
      expect(ANALYST_WINDOW_MS).toBe(DEFAULT_RUN_DEADLINE_MS - reserves);
      expect(ANALYST_WINDOW_MS).toBeGreaterThanOrEqual(MARKET_NVIDIA_SEAT_DEADLINE_MS);
      expect(MARKET_NVIDIA_SEAT_DEADLINE_MS + reserves).toBeLessThanOrEqual(DEFAULT_RUN_DEADLINE_MS);
    });

    it('gives Gemini 3.8 Flash proposer seats a 120s call deadline, 12k output floor, and single-attempt timeout', () => {
      expect(GEMINI_PROPOSER_CALL_DEADLINE_MS).toBe(122_000);
      expect(GEMINI_REQUEST_POLICY.proposerTimeoutCapMs).toBeGreaterThanOrEqual(120_000);
      expect(isGeminiProposerSeat('gemini', 'a1', 'Quant Proposer')).toBe(true);
      expect(isGeminiProposerSeat('gemini', 'critic', 'Risk Critic')).toBe(false);
      expect(GEMINI_SEAT_MAX_OUTPUT_TOKENS).toBe(12_000);
      expect(NVIDIA_SEAT_MAX_OUTPUT_TOKENS).toBe(16_000);
      expect(DEFAULT_SEAT_MAX_OUTPUT_TOKENS).toBe(12_000);
      expect(GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS).toBe(GEMINI_SEAT_MAX_OUTPUT_TOKENS);
      expect(getSeatOutputTokenCap('gemini', 'gemini-3.8-flash', 'a1', 'Quant Proposer')).toBe(GEMINI_SEAT_MAX_OUTPUT_TOKENS);
      expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'a2', 'Market Proposer')).toBe(NVIDIA_SEAT_MAX_OUTPUT_TOKENS);
      expect(getProposerOutputTokenFloor('gemini', 'gemini-3.8-flash', 'a1', 'Quant Proposer')).toBe(GEMINI_SEAT_MAX_OUTPUT_TOKENS);
      expect(getProposerOutputTokenFloor('gemini', 'gemini-3.5-flash-lite', 'a1', 'Quant Proposer')).toBe(0);
      expect(getProposerOutputTokenFloor('gemini', 'gemini-3.8-flash', 'critic', 'Risk Critic')).toBe(0);
    });

    it('pins the NVIDIA seat cap at 16000 while the Gemini and default seat caps stay 12000', () => {
    expect(NVIDIA_SEAT_MAX_OUTPUT_TOKENS).toBe(16_000);
    expect(GEMINI_SEAT_MAX_OUTPUT_TOKENS).toBe(12_000);
    expect(DEFAULT_SEAT_MAX_OUTPUT_TOKENS).toBe(12_000);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'a2', 'Market Proposer')).toBe(16_000);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'a1', 'Quant Proposer')).toBe(16_000);
    expect(getSeatOutputTokenCap('gemini', 'gemini-3.8-flash', 'a1', 'Quant Proposer')).toBe(12_000);
    expect(getSeatOutputTokenCap('groq', 'openai/gpt-oss-20b', 'a2', 'Market Proposer')).toBe(12_000);
    expect(getSeatOutputTokenCap('openrouter', 'nvidia/nemotron-3.5-lightning:free', 'a2', 'Market Proposer')).toBe(12_000);
    // #481 fit re-check: 12k thinking tokens measured 122-177s (0.01017-0.01475 s/token).
    // Critic 10k = 101.7-147.5s <= 150s deadline; manager 5k = 50.8-73.8s <= 75s deadline.
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'critic', 'Risk Critic')).toBe(10_000);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'manager', 'Manager Node')).toBe(5_000);
    const nvidiaSecondsPerToken = [122 / 12_000, 177 / 12_000] as const;
    expect(10_000 * nvidiaSecondsPerToken[1]).toBeLessThanOrEqual(150);
    expect(5_000 * nvidiaSecondsPerToken[1]).toBeLessThanOrEqual(75);
  });

  it('pins global, provider-call, offline, and run-reserve deadlines', () => {
      expect(DEFAULT_PROVIDER_CALL_TIMEOUT_MS).toBe(25_000);
      expect(PROVIDER_CALL_DEADLINES).toEqual({ groq: 20_000, gemini: 20_000, nvidia: 30_000, others: 30_000 });
      expect(getProviderCallDeadlineMs('groq')).toBe(20_000);
      expect(getProviderCallDeadlineMs('gemini')).toBe(20_000);
      expect(getProviderCallDeadlineMs('nvidia')).toBe(30_000);
      expect(getProviderCallDeadlineMs('cloudflare')).toBe(30_000);
      expect(getProviderCallDeadlineMs('unknown')).toBe(30_000);
      expect(OFFLINE_CALL_DEADLINE_MS).toBe(90_000);
      expect(OFFLINE_SEAT_DEADLINE_MS).toBe(210_000);
      expect(RUN_CRITIC_STAGE_RESERVE_MS).toBe(60_000);
      expect(RUN_AGGREGATION_RESERVE_MS).toBe(60_000);
    });

    it('keeps PROVIDER_CALL_DEADLINES mutable for timeout tests', () => {
      const original = PROVIDER_CALL_DEADLINES.groq;
      if (original === undefined) throw new Error('expected a groq call deadline');
      PROVIDER_CALL_DEADLINES.groq = 50;
      try {
        expect(getProviderCallDeadlineMs('groq')).toBe(50);
      } finally {
        PROVIDER_CALL_DEADLINES.groq = original;
      }
      expect(getProviderCallDeadlineMs('groq')).toBe(20_000);
    });

    it('keeps provider daily reset boundaries and quota day math', () => {
      expect(getProviderDailyResetBoundary('gemini')).toEqual({
        name: 'gemini_pacific_midnight',
        timeZone: 'America/Los_Angeles',
        description: 'midnight America/Los_Angeles',
      });
      expect(getProviderDailyResetBoundary('groq')).toEqual({
        name: 'groq_utc_midnight',
        timeZone: 'UTC',
        description: 'midnight UTC',
      });
      expect(getProviderDailyResetName('cloudflare')).toBe('cloudflare_utc_midnight');
      expect(getProviderDailyResetName('unknown')).toBe('unknown_utc_midnight');
      expect(getProviderDailyResetName()).toBe('default_utc_midnight');

      const probe = Date.UTC(2026, 0, 1, 0, 0, 0);
      expect(providerDayStart('groq', probe)).toBe(Date.UTC(2026, 0, 1, 0, 0, 0));
      expect(nextProviderDailyReset('groq', probe)).toBe(Date.UTC(2026, 0, 2, 0, 0, 0));
      expect(providerDayStart('gemini', probe)).toBe(Date.UTC(2025, 11, 31, 8, 0, 0));
      expect(nextProviderDailyReset('gemini', probe)).toBe(Date.UTC(2026, 0, 1, 8, 0, 0));
    });
  });

  describe('removed cut 1 exports', () => {
    it('drops surface-specific timeout budget exports from the registry', () => {
      expect('getSeatTimeoutBudget' in capabilityRegistry).toBe(false);
      expect('SeatTimeoutBudget' in capabilityRegistry).toBe(false);
      expect('getSeatOutputCap' in capabilityRegistry).toBe(false);
      expect('SeatOutputCap' in capabilityRegistry).toBe(false);
    });
  });
});
