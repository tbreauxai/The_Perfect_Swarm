import { describe, it, expect } from 'vitest';
import { isGeminiProjectWideFailure, isFreeTierZeroLimitError } from './limiter.ts';

describe('Gemini zero-limit classification', () => {
  const modelQuota =
    '[RATE_LIMIT_429] Gemini quota/rate limit exceeded: {"error":{"code":429,"message":"You exceeded your current quota","details":[{"quotaMetric":"generativelanguage.googleapis.com/generate_content_free_tier_requests","limit": 0,"model":"gemini-4-hydrogen"}]}}';

  it('keeps a model-scoped zero limit out of the provider-wide circuit', () => {
    expect(isGeminiProjectWideFailure(modelQuota)).toBe(false);
  });

  it('matches free-tier hyphen and underscore', () => {
    expect(isFreeTierZeroLimitError('free-tier requests limit: 0')).toBe(true);
    expect(isFreeTierZeroLimitError('free_tier requests limit: 0')).toBe(true);
  });

  it('keeps a per-model daily quota out of the provider-wide circuit', () => {
    const perModel =
      '[RATE_LIMIT_429] Gemini quota/rate limit exceeded: {"error":{"code":429,"message":"You exceeded your current quota","details":[{"quotaId":"GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}}';
    expect(isGeminiProjectWideFailure(perModel)).toBe(false);
  });

  it('still opens the circuit for an explicit daily project quota', () => {
    expect(
      isGeminiProjectWideFailure(
        '[RATE_LIMIT_429] Gemini project quota exhausted: requests per day limit reached for this project'
      )
    ).toBe(true);
  });
});
