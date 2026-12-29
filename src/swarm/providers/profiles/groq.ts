import type { GroqRequestPolicy, ProviderProfile } from './types.ts';

export const groqProfile: ProviderProfile<GroqRequestPolicy> = {
  id: 'groq',
  capabilities: {
    contextSize: 131_072,
    maxInputTokens: 2350,
    // The 8,000-char page cap is about 2,200 input tokens for seats and critics;
    // 2,350 keeps the 64-game full board inside the fixed 10-page policy and critic paging valid.
    criticInputTokens: 2350,
    seatInputTokens: 2350,
    maxPromptChars: 8_000,
    maxToolResultChars: 2_000,
    maxToolCalls: 6,
    tools: true,
    adHocTools: false,
    jsonSchema: true,
    supportsStrictJsonSchema: true,
    // Published free tier: 10 RPM / 100 RPD / 8,000 TPM / 200,000 TPD per model.
    tokensPerMinute: 8_000,
    // Our tested safety floor, below the published 8,000 TPM.
    effectiveTpm: 7_000,
    tokensPerDay: 200_000,
    concurrency: 1,
    // Free-tier quotas are per model; do not also cap them provider-wide.
    quotaScope: 'model',
    minSpacingMs: 0,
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
  },
  unknownModel: {
    // Unknown Groq models get the published free-tier per-model quota.
    capabilities: {
      requestsPerMinute: 10,
      requestsPerDay: 100,
      tokensPerMinute: 8_000,
      tokensPerDay: 200_000,
      effectiveTpm: 7_000,
    },
    outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
  },
  modelOverrides: {
    // Free-tier limits are scoped per model; each model has its own bucket.
    'openai/gpt-oss-120b': {
      requestsPerMinute: 10,
      requestsPerDay: 100,
      tokensPerMinute: 8_000,
      tokensPerDay: 200_000,
      effectiveTpm: 7_000,
    },
    'openai/gpt-oss-20b': {
      requestsPerMinute: 10,
      requestsPerDay: 100,
      tokensPerMinute: 8_000,
      tokensPerDay: 200_000,
      effectiveTpm: 7_000,
    },
    'qwen/qwen3.8-27b': {
      requestsPerMinute: 10,
      requestsPerDay: 100,
      tokensPerMinute: 8_000,
      tokensPerDay: 200_000,
      effectiveTpm: 7_000,
    },
    'llama-3.3-70b-versatile': { tokensPerMinute: 12_000, effectiveTpm: 12_000 },
  },
  modelOutputProfiles: [
    { match: /gpt-oss-120b/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 } },
    { match: /gpt-oss-20b/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 } },
    { match: /qwen3\.8-27b/, outputProfile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024 } },
  ],
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 20_000,
  },
  streaming: { firstChunkTimeoutMs: 20_000, chunkIdleTimeoutMs: 15_000 },
  // retry429MaxWaitMs, retry429JitterMinMs, retry429JitterMaxMs, and streamTimeoutNoRetry are unused today; do not wire behavior to them.
  retry: {
    maxAttempts: 2,
    timeoutRetry: false,
    formatDowngrade: true,
    retry429: false,
    retry429MaxWaitMs: 8_000,
    retry429JitterMinMs: 200,
    retry429JitterMaxMs: 800,
    transientRetry: true,
    transientBackoffMs: 1_000,
    transientBackoffKind: 'fixed',
    streamTimeoutNoRetry: true,
  },
  fallback: {},
  dailyReset: {
    name: 'utc_midnight',
    timeZone: 'UTC',
    description: 'midnight UTC',
  },
  seatOutput: {
    seatCapTokens: 12_000,
    timeDerivedWireCaps: [],
    raisedOutputCapFamilies: [],
    raiseWhenReasoningReserve: true,
    analystJsonVisibleAnswer: true,
    defaultThinkingRate: 350,
    thinkingRateSeeds: [
      { match: /super-vl|nemotron-3\.5-super/, tokensPerSecond: 64 },
      { match: /lightning/, tokensPerSecond: 135 },
    ],
    // Groq per-call output ceiling: min(4,608, 7,000 - T_prompt).
    outputCapTokens: 4_608,
    // Below this many viable output tokens a Groq call is skipped.
    minViableOutputTokens: 1_624,
  },
  rolePatches: {},
  roleModelPatches: [],
};
