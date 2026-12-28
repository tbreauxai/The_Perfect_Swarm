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
    expect(nvidia.superFallbackTimeoutMs).toBe(45_000);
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
    // Provider base -> model entry.
    expect(getModelCapabilities('groq').requestsPerDay).toBe(1_000);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').requestsPerDay).toBe(100);
    expect(getModelCapabilities('groq', 'openai/gpt-oss-120b').tokensPerMinute).toBe(7_000);
    expect(getModelCapabilities('groq', 'llama-3.3-70b-versatile').tokensPerMinute).toBe(12_000);
    expect(getModelOutputProfile('gemini', 'gemini-3.8-flash')).toEqual({
      realMaxOutputTokens: 65_536,
      reasoningReserveTokens: 4_096,
    });

    // Provider base -> role patch (Gemini proposer retry off).
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash').retry.timeoutRetry).toBe(true);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'a1', role: 'Quant Proposer' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'a2', role: 'Market Proposer' }).retry.timeoutRetry).toBe(false);
    expect(resolveSeatProfile('gemini', 'gemini-3.8-flash', { seat: 'critic', role: 'Risk Critic' }).retry.timeoutRetry).toBe(true);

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
});
