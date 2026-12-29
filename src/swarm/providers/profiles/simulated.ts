import type { ProviderProfile } from './types.ts';

/**
 * Explicit test-only profile for the simulated provider.
 * It mirrors the old built-in fallback values so tests can use a known
 * provider without adding a shared production default.
 */
export const simulatedProfile: ProviderProfile = {
  id: 'simulated',
  testOnly: true,
  capabilities: {
    contextSize: 128_000,
    maxInputTokens: 8_000,
    seatInputTokens: 8_000,
    maxPromptChars: 28_000,
    maxToolResultChars: 16_000,
    maxToolCalls: 20,
    tools: true,
    adHocTools: true,
    jsonSchema: true,
    supportsStrictJsonSchema: true,
    concurrency: Number.POSITIVE_INFINITY,
    minSpacingMs: 0,
    managed: false,
    managerContextTokens: 8_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
    seatTimeoutBaseMs: 25_000,
    seatTimeoutPerPageMs: 6_000,
  },
  unknownModel: {
    capabilities: {},
    outputProfile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 },
  },
  modelOverrides: {},
  modelOutputProfiles: [],
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 30_000,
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
    raiseWhenReasoningReserve: false,
    analystJsonVisibleAnswer: false,
    defaultThinkingRate: 64,
    thinkingRateSeeds: [],
  },
  rolePatches: {},
  roleModelPatches: [],
};
