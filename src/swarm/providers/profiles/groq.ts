import type { GroqRequestPolicy, ProviderProfile } from './types.ts';

export const groqProfile: ProviderProfile<GroqRequestPolicy> = {
  id: 'groq',
  capabilities: {
    contextSize: 131_072,
    maxInputTokens: 1_500,
    // Live analyst paging uses the Groq TPM window (7,000) as the per-page guard.
    // Real critic prompts total about 1,800-2,500 tokens, so the critic guard uses
    // that same window instead of the old 1,500-token cap.
    criticInputTokens: 7_000,
    seatInputTokens: 7_000,
    maxPromptChars: 5_600,
    maxToolResultChars: 2_000,
    maxToolCalls: 6,
    tools: true,
    adHocTools: false,
    jsonSchema: true,
    supportsStrictJsonSchema: true,
    tokensPerMinute: 7_000,
    requestsPerMinute: 30,
    requestsPerDay: 1_000,
    concurrency: 1,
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
    capabilities: {},
    outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
  },
  modelOverrides: {
    'openai/gpt-oss-120b': {
      // Published free-tier limit is 8K TPM; the limiter keeps a 7K floor.
      // Observed key cap is 100 RPD; keep the pre-call model counter below the 429.
      requestsPerDay: 100,
    },
    'openai/gpt-oss-20b': { requestsPerDay: 100 },
    'llama-3.3-70b-versatile': { tokensPerMinute: 12_000 },
  },
  modelOutputProfiles: [
    { match: /gpt-oss-120b/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 } },
    { match: /gpt-oss-20b/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 } },
    { match: /qwen3\.8-27b/, outputProfile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024 } },
  ],
  publishedModelTokensPerMinute: {
    'openai/gpt-oss-120b': 8_000,
    'openai/gpt-oss-20b': 8_000,
    'llama-3.3-70b-versatile': 12_000,
  },
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 20_000,
  },
  streaming: { firstChunkTimeoutMs: 20_000, chunkIdleTimeoutMs: 15_000 },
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
