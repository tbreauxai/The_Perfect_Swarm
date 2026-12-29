import type { NvidiaRequestPolicy, ProviderProfile } from './types.ts';

export const nvidiaProfile: ProviderProfile<NvidiaRequestPolicy> = {
  id: 'nvidia',
  capabilities: {
    contextSize: 131_072,
    maxInputTokens: 8_000,
    seatInputTokens: 8_000,
    maxPromptChars: 28_000,
    maxToolResultChars: 16_000,
    maxToolCalls: 20,
    tools: true,
    adHocTools: true,
    jsonSchema: true,
    supportsStrictJsonSchema: true,
    requestsPerMinute: 40,
    // Internal guard, not a published NVIDIA provider limit.
    requestsPerDay: 1_000,
    concurrency: 2,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 16_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
    seatTimeoutBaseMs: 18_000,
    seatTimeoutPerPageMs: 6_000,
  },
  unknownModel: {
    capabilities: {},
    outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
  },
  modelOverrides: {
    // Model normalization strips the `nvidia/` prefix, so keys are normalized IDs.
    'nemotron-3.5-super-vl-120b-a12b': { contextSize: 1_048_576 },
    'nemotron-3.5-lightning-30b-a3b': { contextSize: 262_144 },
  },
  modelOutputProfiles: [
    { match: /super-vl|nemotron-3\.5-super/, outputProfile: { realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144 } },
    { match: /ultra|550b/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 } },
    { match: /lightning/, outputProfile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096 } },
    { match: /nemotron|deepseek-r1|qwq/, outputProfile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 } },
  ],
  requestPolicy: {
    defaultTimeoutMs: 30_000,
    toolLoopCallDeadlineMs: 20_000,
    quantTimeoutMs: 360_000,
    marketTimeoutMs: 360_000,
    ultraTimeoutMs: 75_000,
    ultraMinTimeoutMs: 60_000,
    ultraMaxTimeoutMs: 90_000,
    criticMaxTimeoutMs: 150_000,
    defaultNonSlowTimeoutMs: 25_000,
    cleanupReserveMs: 2_000,
    seatOverheadMs: 18_000,
    quantLightningFallbackTimeoutMs: 360_000,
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
    seatCapTokens: 16_000,
    proposerOutputFloor: { match: /super-vl|nemotron-3\.5-super/, tokens: 16_000 },
    timeDerivedWireCaps: [{ match: /super-vl|nemotron-3\.5-super/, tokens: 24_576 }],
    raisedOutputCapFamilies: [/super-vl|nemotron[^/]*super|ultra|550b|lightning/],
    raiseWhenReasoningReserve: false,
    analystJsonVisibleAnswer: false,
    defaultThinkingRate: 64,
    thinkingRateSeeds: [
      { match: /super-vl|nemotron-3\.5-super/, tokensPerSecond: 64 },
      { match: /lightning/, tokensPerSecond: 135 },
    ],
  },
  rolePatches: {},
  roleModelPatches: [
    // a1's lightning fallback keeps one attempt with the low-thinking profile default
    // (4,096 base reserve). The a1 seat cap and time-derived floor are the
    // 32,768 Lightning real maximum.
    {
      role: 'quantProposer',
      match: /lightning/i,
      patch: {
        retry: { timeoutRetry: false },
        defaultThinkingLevel: 'low',
        seatOutput: {
          seatCapTokens: 32_768,
          timeDerivedWireCaps: [{ match: /lightning/, tokens: 32_768 }],
        },
      },
    },
    // Other Super analyst fallbacks keep the single attempt.
    {
      role: ['default', 'proposer'],
      match: /super-vl|nemotron-3\.5-super/i,
      patch: { retry: { timeoutRetry: false } },
    },
    // a2 Market Proposer on Super defaults to low thinking. Its 6,144 base
    // reserve is below the 24,576 time-derived wire floor.
    {
      role: 'marketProposer',
      match: /super-vl|nemotron-3\.5-super/i,
      patch: { defaultThinkingLevel: 'low' },
    },
  ],
};
