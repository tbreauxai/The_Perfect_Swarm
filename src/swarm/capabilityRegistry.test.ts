import { describe, it, expect } from 'vitest';
import * as capabilityRegistry from './capabilityRegistry.ts';
import * as modelCapabilitiesShim from './modelCapabilities.ts';
import * as seatOutputBudgetShim from './seatOutputBudget.ts';
import {
  DEFAULT_PROVIDER_CALL_TIMEOUT_MS,
  DEFAULT_REQUEST_POLICY,
  GEMINI_REQUEST_POLICY,
  GROQ_REQUEST_POLICY,
  NVIDIA_REQUEST_POLICY,
  OFFLINE_CALL_DEADLINE_MS,
  OFFLINE_SEAT_DEADLINE_MS,
  PROVIDER_CALL_DEADLINES,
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
  getProviderRequestPolicy,
  getSeatOutputCap,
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
        cloudflare: { concurrency: 2, minSpacingMs: 0, requestsPerMinute: 30, requestsPerDay: 10000, maxInputTokens: 6000 },
      });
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
        maxOutputTokens: 800,
        maxPromptChars: 5_600,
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
        chatMaxOutputTokens: 2_000,
        chatTpmBudget: 7_000,
        minOutputTokens: 800,
        maxCompletionTokens: 1_500,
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
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
        maxOutputTokens: 1_500,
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
      expect(getModelCapabilities('groq', 'qwen/qwen3.8-27b').maxCompletionTokens).toBe(1_500);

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
        maxCompletionTokens: 1_500,
      });
      const unknown = getModelCapabilities('Simulated', 'Mock/Model');
      expect(unknown).toMatchObject({
        provider: 'simulated',
        model: 'mock/model',
        contextSize: 128_000,
        maxOutputTokens: 1_500,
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
      expect(getModelOutputProfile('gemini', 'gemini-4-helium')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('gemini', 'gemini-4-hydrogen')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('gemini', 'gemini-3.6-flash')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('gemini', 'gemini-3.5-flash-lite')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('gemini', 'gemini-3.1-pro')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('gemini', 'gemini-2.5-pro')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });

      expect(getModelOutputProfile('groq', 'openai/gpt-oss-120b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 });
      expect(getModelOutputProfile('groq', 'openai/gpt-oss-20b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 2_000 });
      expect(getModelOutputProfile('groq', 'qwen/qwen3.8-27b')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 });
      expect(getModelOutputProfile('groq', 'llama-3.3-70b-versatile')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 2_000 });

      expect(getModelOutputProfile('cloudflare', '@cf/openai/gpt-oss-120b')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('cloudflare', '@cf/openai/gpt-oss-20b')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('cloudflare', '@cf/meta/llama-4')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });

      expect(getModelOutputProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toEqual({ realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('nvidia', 'nvidia/llama-3.1-nemotron-ultra-253b')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 });
      expect(getModelOutputProfile('nvidia', 'nvidia/nemotron-3.5-lightning')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('nvidia', 'deepseek-r1')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('nvidia', 'meta/llama-3')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });

      expect(getModelOutputProfile('openrouter', 'nemotron-3.5')).toEqual({ realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('openrouter', 'meta/llama-3')).toEqual({ realMaxOutputTokens: 32_768, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('cohere', 'command-a')).toEqual({ realMaxOutputTokens: 8_192, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile('unknown', 'model')).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });
      expect(getModelOutputProfile()).toEqual({ realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 });
    });

    it('pins seat deadlines, runtime budgets, and output caps', () => {
      expect(SEAT_RUNTIME_BUDGETS).toEqual({
        analyst: { seatClass: 'analyst', answerTokens: 1_536, marginTokens: 512, callDeadlineMs: 45_000, seatDeadlineMs: 150_000 },
        critic: { seatClass: 'critic', answerTokens: 3_584, marginTokens: 512, callDeadlineMs: 150_000, seatDeadlineMs: 330_000 },
        manager: { seatClass: 'manager', answerTokens: 3_584, marginTokens: 512, callDeadlineMs: 75_000, seatDeadlineMs: 150_000 },
        grader: { seatClass: 'grader', answerTokens: 60, marginTokens: 128, callDeadlineMs: 90_000, seatDeadlineMs: 210_000 },
        prompt_generator: { seatClass: 'prompt_generator', answerTokens: 300, marginTokens: 256, callDeadlineMs: 30_000, seatDeadlineMs: 90_000 },
        default: { seatClass: 'default', answerTokens: 1_500, marginTokens: 512, callDeadlineMs: 30_000, seatDeadlineMs: 90_000 },
      });
      expect(getSeatRuntimeBudget('critic', 'critic')).toEqual(SEAT_RUNTIME_BUDGETS.critic);
      expect(classifySeatOutputClass('', '')).toBe('default');
      expect(classifySeatOutputClass('analyst', 'a1')).toBe('analyst');
      expect(classifySeatOutputClass('risk verifier', 'x')).toBe('critic');
      expect(classifySeatOutputClass('godview compiler', 'x')).toBe('manager');
      expect(classifySeatOutputClass('judge', 'm')).toBe('manager');
      expect(classifySeatOutputClass('grading', 'x')).toBe('grader');
      expect(classifySeatOutputClass('prompt generator', 'x')).toBe('prompt_generator');

      expect(getSeatOutputCap('gemini', 'gemini-4-helium', 'analyst', 'a1')).toEqual({
        seatClass: 'analyst',
        thinkingTokens: 6_144,
        answerTokens: 1_536,
        marginTokens: 512,
        cap: 8_192,
        realMaxOutputTokens: 65_536,
        practicalMaxOutputTokens: 16_384,
      });
      expect(getSeatOutputCap('groq', 'openai/gpt-oss-120b', 'analyst', 'a1').cap).toBe(1_500);
      expect(getSeatOutputCap('groq', 'openai/gpt-oss-120b', 'critic', 'critic').cap).toBe(1_500);
      expect(getSeatOutputCap('cloudflare', '@cf/openai/gpt-oss-120b', 'manager', 'manager')).toMatchObject({
        thinkingTokens: 6_144,
        cap: 10_240,
        practicalMaxOutputTokens: 16_384,
      });

      expect(boundExplicitOutputCap(undefined, undefined, 100_000)).toBe(8_192);
      expect(boundExplicitOutputCap('gemini', 'gemini-4-helium', 100_000)).toBe(16_384);
      expect(boundExplicitOutputCap('groq', 'openai/gpt-oss-120b', 5_000)).toBe(1_500);
      expect(boundExplicitOutputCap('cohere', 'command-a', 0)).toBe(8_192);
    });
  });

  describe('request policies, deadlines, and daily resets', () => {
    it('pins provider request policies and adapter defaults', () => {
      expect(DEFAULT_REQUEST_POLICY).toEqual({ defaultTimeoutMs: 30_000, defaultMaxOutputTokens: 8_192, toolLoopCallDeadlineMs: 30_000 });
      expect(GEMINI_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        defaultMaxOutputTokens: 8_192,
        toolLoopCallDeadlineMs: 20_000,
        proposerTimeoutCapMs: 45_000,
        probeMinOutputTokens: 256,
        gemini3Or4MinOutputTokens: 4_096,
      });
      expect(GROQ_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        defaultMaxOutputTokens: 8_192,
        toolLoopCallDeadlineMs: 20_000,
        legacyTokenClamp: 6_000,
        legacyDefaultOutputTokens: 1_024,
        legacyManagerOutputTokens: 2_048,
        legacyMinOutputTokens: 256,
      });
      expect(NVIDIA_REQUEST_POLICY).toEqual({
        defaultTimeoutMs: 30_000,
        defaultMaxOutputTokens: 8_192,
        toolLoopCallDeadlineMs: 30_000,
        quantTimeoutMs: 45_000,
        ultraTimeoutMs: 75_000,
        ultraMinTimeoutMs: 60_000,
        ultraMaxTimeoutMs: 90_000,
        criticMaxTimeoutMs: 150_000,
        superFallbackTimeoutMs: 45_000,
        defaultNonSlowTimeoutMs: 25_000,
        nonReasoningDefaultOutputTokens: 2_048,
        superFallbackMaxOutputTokens: 8_192,
      });
      expect(getProviderRequestPolicy('gemini')).toBe(GEMINI_REQUEST_POLICY);
      expect(getProviderRequestPolicy('groq')).toBe(GROQ_REQUEST_POLICY);
      expect(getProviderRequestPolicy('nvidia')).toBe(NVIDIA_REQUEST_POLICY);
      expect(getProviderRequestPolicy('cohere')).toBe(DEFAULT_REQUEST_POLICY);
      expect(getProviderRequestPolicy('unknown')).toBe(DEFAULT_REQUEST_POLICY);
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

  describe('compatibility shims', () => {
    it('re-exports the old import paths from the registry and drops removed exports', () => {
      expect(modelCapabilitiesShim.getModelCapabilities).toBe(getModelCapabilities);
      expect(modelCapabilitiesShim.buildProviderLimits).toBe(buildProviderLimits);
      expect(seatOutputBudgetShim.getSeatOutputCap).toBe(getSeatOutputCap);
      expect(seatOutputBudgetShim.getModelOutputProfile).toBe(getModelOutputProfile);
      expect(seatOutputBudgetShim.SEAT_RUNTIME_BUDGETS).toBe(SEAT_RUNTIME_BUDGETS);

      expect('getSeatTimeoutBudget' in capabilityRegistry).toBe(false);
      expect('getSeatTimeoutBudget' in modelCapabilitiesShim).toBe(false);
      expect('getSeatTimeoutBudget' in seatOutputBudgetShim).toBe(false);
    });
  });
});
