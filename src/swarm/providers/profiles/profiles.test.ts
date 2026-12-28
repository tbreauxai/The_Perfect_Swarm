import { describe, expect, it } from 'vitest';
import { ProviderRegistry } from '../registry.ts';
import {
  ALL_PROVIDER_PROFILE_IDS,
  HOSTED_PROVIDER_IDS,
  UnknownProviderProfileError,
  buildProviderLimits,
  getModelCapabilities,
  getModelOutputProfile,
  getProviderDailyResetBoundary,
  getProviderProfile,
  getProviderRequestPolicy,
  getSeatOutputTokenCap,
  getModelTokensPerMinute,
  resolveSeatProfile,
} from './registry.ts';
import type { ProviderProfile, ProviderProfileId } from './types.ts';

describe('per-provider profiles', () => {
  it('has an explicit profile for every supported provider', () => {
    const registered = ProviderRegistry.list();
    for (const provider of registered) {
      expect(ALL_PROVIDER_PROFILE_IDS, `missing profile id for ${provider}`).toContain(provider as ProviderProfileId);
      expect(() => getProviderProfile(provider), `missing profile for ${provider}`).not.toThrow();
    }
    for (const provider of ALL_PROVIDER_PROFILE_IDS) {
      expect(() => getProviderProfile(provider)).not.toThrow();
    }
    expect(new Set(ALL_PROVIDER_PROFILE_IDS)).toEqual(
      new Set([...HOSTED_PROVIDER_IDS, 'simulated']),
    );
    expect(Object.keys(buildProviderLimits())).toEqual([...HOSTED_PROVIDER_IDS]);
  });

  it('gives every profile every limit the seat needs', () => {
    for (const provider of ALL_PROVIDER_PROFILE_IDS) {
      const profile: ProviderProfile = getProviderProfile(provider);
      expect(profile.id).toBe(provider);
      if (provider === 'simulated') expect(profile.testOnly).toBe(true);
      else expect(profile.testOnly).toBeUndefined();

      const caps = profile.capabilities;
      for (const value of [
        caps.contextSize,
        caps.maxInputTokens,
        caps.seatInputTokens,
        caps.maxPromptChars,
        caps.maxToolResultChars,
        caps.maxToolCalls,
        caps.managerContextTokens,
        caps.managerPromptChars,
        caps.managerInputTokens,
        caps.seatTimeoutBaseMs,
        caps.seatTimeoutPerPageMs,
      ]) {
        expect(Number.isFinite(value), `${provider} capability number`).toBe(true);
        expect(value, `${provider} capability positive`).toBeGreaterThan(0);
      }
      expect(caps.concurrency, `${provider} concurrency`).toBeGreaterThan(0);

      expect(profile.unknownModel.outputProfile.realMaxOutputTokens, `${provider} unknown model max`).toBeGreaterThan(0);
      expect(profile.unknownModel.outputProfile.reasoningReserveTokens).toBeGreaterThanOrEqual(0);

      expect(profile.requestPolicy.defaultTimeoutMs, `${provider} default timeout`).toBeGreaterThan(0);
      expect(profile.requestPolicy.toolLoopCallDeadlineMs, `${provider} call deadline`).toBeGreaterThan(0);

      expect(profile.streaming.firstChunkTimeoutMs, `${provider} first chunk timeout`).toBeGreaterThan(0);
      expect(profile.streaming.chunkIdleTimeoutMs, `${provider} chunk idle timeout`).toBeGreaterThan(0);

      expect(profile.retry.maxAttempts, `${provider} max attempts`).toBeGreaterThan(0);
      expect(profile.retry.retry429MaxWaitMs).toBeGreaterThan(0);
      expect(profile.retry.retry429JitterMinMs).toBeGreaterThanOrEqual(0);
      expect(profile.retry.retry429JitterMaxMs).toBeGreaterThanOrEqual(profile.retry.retry429JitterMinMs);
      expect(profile.retry.transientBackoffMs).toBeGreaterThan(0);
      expect(['fixed', 'gemini_jitter']).toContain(profile.retry.transientBackoffKind);

      expect(profile.dailyReset.name, `${provider} reset name`).toBeTruthy();
      expect(profile.dailyReset.timeZone, `${provider} reset time zone`).toBeTruthy();
      expect(profile.dailyReset.description, `${provider} reset description`).toBeTruthy();

      expect(profile.seatOutput.seatCapTokens, `${provider} seat cap`).toBeGreaterThan(0);
      expect(profile.seatOutput.defaultThinkingRate, `${provider} thinking rate`).toBeGreaterThan(0);
      for (const seed of profile.seatOutput.thinkingRateSeeds) {
        expect(seed.tokensPerSecond).toBeGreaterThan(0);
        if (seed.match) expect(seed.match).toBeInstanceOf(RegExp);
      }
      for (const rule of profile.modelOutputProfiles) {
        expect(rule.match).toBeInstanceOf(RegExp);
        expect(rule.outputProfile.realMaxOutputTokens).toBeGreaterThan(0);
      }
      for (const patch of profile.roleModelPatches) {
        expect(patch.match).toBeInstanceOf(RegExp);
      }
    }
  });

  it('keeps the provider-specific policy fields explicit', () => {
    const gemini = getProviderRequestPolicy('gemini');
    expect(gemini.proposerTimeoutCapMs).toBe(120_000);
    expect(gemini.proposerCallDeadlineMs).toBe(122_000);
    expect(gemini.probeMinOutputTokens).toBe(256);

    const openrouter = getProviderRequestPolicy('openrouter');
    expect(openrouter.reasoningTimeoutMs).toBe(120_000);

    const nvidia = getProviderRequestPolicy('nvidia');
    expect(nvidia.quantTimeoutMs).toBe(360_000);
    expect(nvidia.marketTimeoutMs).toBe(360_000);
    expect(nvidia.ultraTimeoutMs).toBe(75_000);
    expect(nvidia.ultraMinTimeoutMs).toBe(60_000);
    expect(nvidia.ultraMaxTimeoutMs).toBe(90_000);
    expect(nvidia.criticMaxTimeoutMs).toBe(150_000);
    expect(nvidia.defaultNonSlowTimeoutMs).toBe(25_000);
    expect(nvidia.cleanupReserveMs).toBe(2_000);
    expect(nvidia.seatOverheadMs).toBe(18_000);
    expect(nvidia.quantLightningFallbackTimeoutMs).toBe(360_000);

    const groq = getProviderProfile('groq');
    expect(groq.seatOutput.outputCapTokens).toBe(4_608);
    expect(groq.seatOutput.minViableOutputTokens).toBe(1_624);
  });

  it('throws with no shared default for a missing provider', () => {
    for (const provider of ['', 'unknown-provider', 'openai', 'default', 'mock']) {
      expect(() => getProviderProfile(provider)).toThrow(UnknownProviderProfileError);
      expect(() => getModelCapabilities(provider, 'any-model')).toThrow(UnknownProviderProfileError);
      expect(() => getModelOutputProfile(provider, 'any-model')).toThrow(UnknownProviderProfileError);
      expect(() => getProviderRequestPolicy(provider)).toThrow(UnknownProviderProfileError);
      expect(() => getProviderDailyResetBoundary(provider)).toThrow(UnknownProviderProfileError);
      expect(() => getSeatOutputTokenCap(provider, 'any-model')).toThrow(UnknownProviderProfileError);
    }
  });

  it('uses the explicit unknownModel entry for an unknown model', () => {
    for (const provider of ALL_PROVIDER_PROFILE_IDS) {
      const profile = getProviderProfile(provider);
      const unknownModel = 'model-that-matches-no-entry-xyz';
      expect(getModelOutputProfile(provider, unknownModel)).toEqual(profile.unknownModel.outputProfile);
      const caps = getModelCapabilities(provider, unknownModel);
      expect(caps.maxPromptChars).toBe(profile.capabilities.maxPromptChars);
      expect(caps.maxInputTokens).toBe(profile.capabilities.maxInputTokens);
      expect(caps.seatInputTokens).toBe(profile.capabilities.seatInputTokens);
      expect(caps.managerPromptChars).toBe(profile.capabilities.managerPromptChars);
      expect(caps.maxToolResultChars).toBe(profile.capabilities.maxToolResultChars);
    }
  });

  it('applies precedence: provider base -> model -> role -> role+model', () => {
    // Provider base -> model entry. Groq quotas are per model, not provider-wide.
    expect(getProviderProfile('groq').capabilities.quotaScope).toBe('model');
    expect(getProviderProfile('gemini').capabilities.quotaScope).toBe('model');
    expect(getModelCapabilities('groq').requestsPerDay).toBe(100);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').requestsPerMinute).toBe(10);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').requestsPerDay).toBe(100);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').tokensPerMinute).toBe(8_000);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').tokensPerDay).toBe(200_000);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').effectiveTpm).toBe(7_000);
    expect(getModelTokensPerMinute('groq', 'openai/gpt-oss-120b')).toBe(7_000);
    expect(getModelCapabilities('groq', 'qwen/qwen3.8-27b').requestsPerDay).toBe(100);
    expect(getModelCapabilities('groq', 'llama-3.3-70b-versatile').tokensPerMinute).toBe(12_000);
    expect(getModelCapabilities('gemini', 'gemini-3.5-flash-lite').requestsPerMinute).toBe(15);
    expect(getModelCapabilities('gemini', 'gemini-3.5-flash-lite').requestsPerDay).toBe(500);
    expect(getModelCapabilities('gemini', 'gemini-3.8-flash').requestsPerMinute).toBe(5);
    expect(getModelCapabilities('gemini', 'gemini-3.8-flash').requestsPerDay).toBe(20);
    expect(getModelCapabilities('gemini', 'gemini-4-hydrogen').requestsPerMinute).toBe(5);
    expect(getModelCapabilities('gemini', 'gemini-4-hydrogen').requestsPerDay).toBe(20);
    expect(getModelOutputProfile('gemini', 'gemini-3.8-flash')).toEqual({
      realMaxOutputTokens: 65_536,
      reasoningReserveTokens: 4_096,
    });

    // Provider base -> role patch (Gemini proposer retry off).
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash').retry.timeoutRetry).toBe(true);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'a1', role: 'Quant Proposer' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'a2', role: 'Market Proposer' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'critic', role: 'Risk Critic' }).retry.timeoutRetry).toBe(true);

    // OpenRouter role-specific reasoning timeouts.
    expect(getProviderRequestPolicy('openrouter').reasoningTimeoutMs).toBe(120_000);
    expect(resolveSeatProfile('openrouter', 'openrouter/free', { seat: 'a1', role: 'Quant Proposer' }).requestPolicy.reasoningTimeoutMs).toBe(360_000);
    expect(resolveSeatProfile('openrouter', 'openrouter/free', { seat: 'a2', role: 'Market Proposer' }).requestPolicy.reasoningTimeoutMs).toBe(300_000);
    expect(resolveSeatProfile('openrouter', 'openrouter/free', { seat: 'critic', role: 'Risk Critic' }).requestPolicy.reasoningTimeoutMs).toBe(180_000);
    expect(resolveSeatProfile('openrouter', 'openrouter/free', { seat: 'manager', role: 'Manager Node' }).requestPolicy.reasoningTimeoutMs).toBe(180_000);

    // Provider base -> role patch -> role+model patch (NVIDIA quant + lightning).
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b').retry.timeoutRetry).toBe(true);
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', { seat: 'a1', role: 'Quant Proposer' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', { seat: 'a1', role: 'Quant Proposer' }).defaultThinkingLevel).toBe('high');

    // Role+model patch does not touch other roles.
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', { seat: 'critic', role: 'Risk Critic' }).retry.timeoutRetry).toBe(true);
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', { seat: 'a2', role: 'Market Proposer' }).retry.timeoutRetry).toBe(true);
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', { seat: 'analyst-1', role: 'Analyst' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', { seat: 'a2', role: 'Market Proposer' }).defaultThinkingLevel).toBe('high');
    expect(resolveSeatProfile('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', { seat: 'a1', role: 'Quant Proposer' }).defaultThinkingLevel).toBeUndefined();
  });

  it('keeps today seat output values from the profiles', () => {
    expect(getSeatOutputTokenCap('gemini', 'gemini-3.8-flash')).toBe(12_000);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b')).toBe(16_000);
    expect(getSeatOutputTokenCap('groq', 'openai/gpt-oss-120b')).toBe(12_000);
    expect(getSeatOutputTokenCap('cohere', 'command-a-03-2025')).toBe(12_000);
    expect(getSeatOutputTokenCap('cloudflare', '@cf/openai/gpt-oss-120b')).toBe(12_000);
    expect(getSeatOutputTokenCap('openrouter', 'openrouter/free')).toBe(12_000);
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
  });

  it('keeps the approved corrected values per provider', () => {
    // Gemini.
    expect(getProviderProfile('gemini').streaming.firstChunkTimeoutMs).toBe(120_000);
    expect(getModelCapabilities('gemini').concurrency).toBe(1);
    expect(getModelCapabilities('gemini', 'gemini-3.8-flash').maxPromptChars).toBe(32_000);
    expect(getModelCapabilities('gemini', 'gemini-3.8-flash').maxInputTokens).toBe(8_000);
    expect(getModelCapabilities('gemini', 'gemini-3.5-flash-lite').requestsPerMinute).toBe(15);
    expect(getModelCapabilities('gemini', 'gemini-3.5-flash-lite').requestsPerDay).toBe(500);

    // Groq.
    expect(getProviderProfile('groq').streaming.firstChunkTimeoutMs).toBe(20_000);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').maxPromptChars).toBe(8_000);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').seatInputTokens).toBe(2_350);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-20b').seatInputTokens).toBe(2_350);
    expect(getProviderProfile('groq').seatOutput.outputCapTokens).toBe(4_608);

    // NVIDIA.
    expect(getProviderProfile('nvidia').streaming.firstChunkTimeoutMs).toBe(120_000);
    expect(getModelOutputProfile('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b').realMaxOutputTokens).toBe(32_768);
    expect(getModelCapabilities('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b').contextSize).toBe(262_144);
    expect(getModelCapabilities('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b').contextSize).toBe(1_048_576);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'a1', 'Quant Proposer')).toBe(32_768);
    expect(getSeatOutputTokenCap('nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'a2', 'Market Proposer')).toBe(16_000);
    expect(getProviderProfile('nvidia').capabilities.requestsPerDay).toBe(1_000);

    // OpenRouter.
    expect(getProviderProfile('openrouter').streaming.firstChunkTimeoutMs).toBe(120_000);
    for (const freeModel of [
      'nvidia/nemotron-3.5-lightning:free',
      'nvidia/nemotron-3.5-super-vl:free',
      'nvidia/nemotron-3-ultra-550b-a55b:free',
    ]) {
      expect(getModelCapabilities('openrouter', freeModel).contextSize).toBe(1_000_000);
      expect(getModelCapabilities('openrouter', freeModel).maxPromptChars).toBe(28_000);
      expect(getModelCapabilities('openrouter', freeModel).maxInputTokens).toBe(7_000);
    }
    expect(getModelCapabilities('openrouter', 'some-unknown/free').maxPromptChars).toBe(22_000);
    expect(getModelCapabilities('openrouter', 'some-unknown/free').maxInputTokens).toBe(6_000);

    // Cohere.
    expect(getProviderProfile('cohere').streaming.firstChunkTimeoutMs).toBe(30_000);
    expect(getModelCapabilities('cohere', 'command-a-03-2025').requestsPerMonth).toBe(1_000);
    expect(getModelCapabilities('cohere', 'command-a-03-2025').requestsPerDay).toBeUndefined();
    expect(getModelCapabilities('cohere', 'command-a-plus-05-2026').contextSize).toBe(128_000);

    // Cloudflare.
    expect(getProviderProfile('cloudflare').streaming.firstChunkTimeoutMs).toBe(30_000);
    expect(getModelCapabilities('cloudflare', '@cf/qwen/qwen3.8-27b').contextSize).toBe(262_144);
    expect(getModelCapabilities('cloudflare', '@cf/openai/gpt-oss-120b').contextSize).toBe(128_000);
    expect(getModelCapabilities('cloudflare', '@cf/openai/gpt-oss-20b').contextSize).toBe(128_000);
    expect(getModelCapabilities('cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast').contextSize).toBe(24_000);
    expect(getModelCapabilities('cloudflare', 'some-unknown-model').contextSize).toBe(131_072);

    // Chunk-idle stays 15s for every hosted provider.
    for (const provider of HOSTED_PROVIDER_IDS) {
      expect(getProviderProfile(provider).streaming.chunkIdleTimeoutMs).toBe(15_000);
    }
  });
});
