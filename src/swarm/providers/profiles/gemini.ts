import type { GeminiRequestPolicy, ProviderProfile } from './types.ts';

export const geminiProfile: ProviderProfile<GeminiRequestPolicy> = {
  id: 'gemini',
  capabilities: {
    contextSize: 1_048_576,
    maxInputTokens: 8_000,
    seatInputTokens: 8_000,
    maxPromptChars: 32_000,
    maxToolResultChars: 16_000,
    maxToolCalls: 20,
    tools: true,
    adHocTools: true,
    // The Gemini adapter strips strict JSON schema and uses JSON mime mode.
    jsonSchema: false,
    supportsStrictJsonSchema: false,
    concurrency: 1,
    // Free-tier quotas are per model; do not also cap them provider-wide.
    quotaScope: 'model',
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 32_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
    seatTimeoutBaseMs: 25_000,
    seatTimeoutPerPageMs: 6_000,
  },
  unknownModel: {
    // Unknown Gemini models get the conservative Flash / 4 quota.
    capabilities: { requestsPerMinute: 5, requestsPerDay: 20 },
    outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
  },
  modelOverrides: {
    // Free-tier quotas are per project, per model.
    'gemini-3.5-flash-lite': { contextSize: 1_048_576, requestsPerMinute: 15, requestsPerDay: 500 },
    'gemini-3.1-flash-lite': { contextSize: 1_048_576, requestsPerMinute: 15, requestsPerDay: 500 },
    'gemini-3.8-flash': { contextSize: 1_048_576, requestsPerMinute: 5, requestsPerDay: 20 },
    'gemini-3.6-flash': { contextSize: 1_048_576, requestsPerMinute: 5, requestsPerDay: 20 },
    'gemini-4-hydrogen': { contextSize: 1_048_576, requestsPerMinute: 5, requestsPerDay: 20 },
    'gemini-4-helium': { contextSize: 1_048_576, requestsPerMinute: 5, requestsPerDay: 20 },
  },
  modelOutputProfiles: [
    // Gemini 4 always thinks; hidden thinking counts against output tokens.
    { match: /gemini-4-helium/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 } },
    { match: /gemini-4-hydrogen/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 } },
    { match: /gemini-3\.[68]-flash/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 } },
    { match: /gemini-3\.[15]-flash-lite/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048 } },
    { match: /gemini-(?:3|4)(?:[-.]|$)/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 } },
  ],
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 20_000,
    proposerTimeoutCapMs: 120_000,
    proposerCallDeadlineMs: 122_000,
    probeMinOutputTokens: 256,
  },
  streaming: { firstChunkTimeoutMs: 120_000, chunkIdleTimeoutMs: 15_000 },
  // retry429MaxWaitMs, retry429JitterMinMs, retry429JitterMaxMs, and streamTimeoutNoRetry are unused today; do not wire behavior to them.
  retry: {
    maxAttempts: 2,
    timeoutRetry: true,
    formatDowngrade: true,
    retry429: false,
    retry429MaxWaitMs: 8_000,
    retry429JitterMinMs: 200,
    retry429JitterMaxMs: 800,
    transientRetry: true,
    transientBackoffMs: 1_000,
    transientBackoffKind: 'gemini_jitter',
    streamTimeoutNoRetry: true,
  },
  fallback: {},
  dailyReset: {
    // Google AI Studio free-tier RPD resets at midnight Pacific Time.
    name: 'pacific_midnight',
    timeZone: 'America/Los_Angeles',
    description: 'midnight America/Los_Angeles',
  },
  seatOutput: {
    seatCapTokens: 12_000,
    proposerOutputFloor: { match: /gemini-3\.8-flash/, tokens: 12_000 },
    timeDerivedWireCaps: [{ match: /gemini-3\.8-flash/, tokens: 16_384 }],
    raisedOutputCapFamilies: [/^gemini-(?:3\.(?:6|8)|4)(?:[-.]|$)/],
    raiseWhenReasoningReserve: false,
    analystJsonVisibleAnswer: false,
    defaultThinkingRate: 64,
    thinkingRateSeeds: [
      { match: /gemini-3\.8-flash/, tokensPerSecond: 105 },
      { match: /flash-lite/, tokensPerSecond: 175 },
    ],
  },
  rolePatches: {
    // Proposer seats try Gemini once, then fail over.
    quantProposer: { retry: { timeoutRetry: false } },
    marketProposer: { retry: { timeoutRetry: false } },
  },
  roleModelPatches: [],
};
