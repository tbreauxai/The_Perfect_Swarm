import type { CloudflareRequestPolicy, ProviderProfile } from './types.ts';

export const cloudflareProfile: ProviderProfile<CloudflareRequestPolicy> = {
  id: 'cloudflare',
  capabilities: {
    contextSize: 131_072,
    maxInputTokens: 6_000,
    seatInputTokens: 6_000,
    maxPromptChars: 22_000,
    maxToolResultChars: 12_000,
    maxToolCalls: 20,
    tools: true,
    adHocTools: true,
    jsonSchema: true,
    supportsStrictJsonSchema: true,
    // Workers AI free quota is 10,000 Neurons/day (unit-based), not 10,000 requests.
    // There is no per-day request cap; exhausted Neurons arrive as HTTP 429 code
    // 3036/4006 and are recorded as daily_cap_reached until the UTC reset.
    requestsPerMinute: 300,
    concurrency: 2,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 12_000,
    managerPromptChars: 32_000,
    managerInputTokens: 6_000,
    seatTimeoutBaseMs: 18_000,
    seatTimeoutPerPageMs: 6_000,
  },
  unknownModel: {
    capabilities: {},
    outputProfile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 },
  },
  modelOverrides: {
    // Model normalization strips the `@cf/` prefix, so keys are normalized IDs.
    'qwen/qwen3.8-27b': { contextSize: 262_144 },
    'openai/gpt-oss-120b': { contextSize: 128_000 },
    'openai/gpt-oss-20b': { contextSize: 128_000 },
    'meta/llama-3.3-70b-instruct-fp8-fast': { contextSize: 24_000 },
  },
  modelOutputProfiles: [
    // Cloudflare gpt-oss hides reasoning inside completion tokens.
    { match: /gpt-oss-120b/, outputProfile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144 } },
    { match: /gpt-oss/, outputProfile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096 } },
    // Cloudflare Qwen 3.8 27B is a reasoning model; keep medium thinking room.
    { match: /qwen3\.8-27b/, outputProfile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 4_096 } },
  ],
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 30_000,
  },
  streaming: { firstChunkTimeoutMs: 30_000, chunkIdleTimeoutMs: 15_000 },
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
    analystJsonVisibleAnswer: false,
    defaultThinkingRate: 64,
    thinkingRateSeeds: [],
  },
  rolePatches: {},
  roleModelPatches: [],
};
