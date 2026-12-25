/**
 * Single capability and timeout registry for providers, models, seats, and adapters.
 *
 * Every provider row owns its capability defaults, model overrides, output
 * profiles, request timeout/output policy, and daily reset boundary. Callers
 * resolve profiles here instead of keeping local copies of these tables.
 *
 * Cut 1 keeps provider-metadata lists (default models, env keys, roster/routes,
 * catalog/live order) in their existing modules.
 */

export interface ModelCapabilities {
  provider: string;
  model: string;
  /** Raw model context window in tokens. */
  contextSize: number;
  /** Alias for contextSize. */
  contextTokens: number;
  /** Effective per-call input-token cap used for analyst sizing/limiter guards. */
  maxInputTokens: number;
  /** Effective per-call input-token cap used by critic prompt guards (real critic prompt sizes). */
  criticInputTokens?: number;
  /** Effective per-call input-token cap used when fitting analyst page prompts. */
  seatInputTokens: number;
  /** Effective per-call output-token cap. */
  maxOutputTokens: number;
  /** Effective per-call total prompt character cap (system + prompt + schemas). */
  maxPromptChars: number;
  maxToolResultChars: number;
  maxToolCalls: number;
  /** True when the model accepts tool definitions. */
  tools: boolean;
  /** True when fast-path ad-hoc tools are sent to the model. */
  adHocTools: boolean;
  /** True when the model accepts a JSON schema response format. */
  jsonSchema: boolean;
  supportsTools: boolean;
  supportsJsonSchema: boolean;
  supportsStrictJsonSchema: boolean;
  /** Provider limiter: requests/tokens per minute (when managed). */
  tokensPerMinute?: number;
  /** Pre-call request cap per minute (provider and model counters). */
  requestsPerMinute?: number;
  /** Pre-call request cap per provider day (reset boundary is provider-specific). */
  requestsPerDay?: number;
  concurrency: number;
  minSpacingMs: number;
  /** True for real providers that have limiter/TPM tracking. */
  managed: boolean;
  /** Manager prompt ceilings derived from the provider/model guardrails. */
  managerContextTokens: number;
  managerPromptChars: number;
  managerInputTokens: number;
  /** Adapter chat-mode caps (used by providers with a strict adapter prompt cap). */
  chatPromptChars?: number;
  morningPromptChars?: number;
  chatMaxOutputTokens?: number;
  chatTpmBudget?: number;
  minOutputTokens?: number;
  maxCompletionTokens?: number;
  /** Manager total system+prompt token cap when the model has a tight TPM floor. */
  managerMaxTotalTokens?: number;
  /** Base provider call timeout for a one-page seat call (single page, unchanged). */
  seatTimeoutBaseMs: number;
  /** Extra timeout budget per seat page: call budget = max(base, perPage × pages). */
  seatTimeoutPerPageMs: number;
  /** Tool-call ceiling for frontrunner analyst seats when it differs from maxToolCalls. */
  frontrunnerToolCallLimit?: number;
  /** Prefer one prefetched no-tools call when the model rejects native tool calls. */
  prefetchToolsOnToolError?: boolean;
  /** Max games for shared injury prefetch when the model has a tight TPM cap. */
  injuryPrefetchCap?: number;
}

export interface ProviderLimitsShape {
  concurrency: number;
  minSpacingMs: number;
  tokensPerMinute?: number;
  requestsPerMinute?: number;
  requestsPerDay?: number;
  maxInputTokens?: number;
}

export type SeatOutputClass =
  | 'analyst'
  | 'critic'
  | 'manager'
  | 'grader'
  | 'prompt_generator'
  | 'default';

export interface SeatRuntimeBudget {
  seatClass: SeatOutputClass;
  /** Visible answer tokens expected from this seat's job. */
  answerTokens: number;
  /** Extra safety margin so a complete JSON object finishes. */
  marginTokens: number;
  /** Per provider-target call deadline for this seat. */
  callDeadlineMs: number;
  /** Total deadline for the whole seat across targets/pages. */
  seatDeadlineMs: number;
}

export const ANALYST_CALL_DEADLINE_MS = 45_000;
export const ANALYST_SEAT_DEADLINE_MS = 150_000;
export const CRITIC_CALL_DEADLINE_MS = 150_000;
export const CRITIC_SEAT_DEADLINE_MS = 330_000;
export const MANAGER_CALL_DEADLINE_MS = 75_000;
export const MANAGER_SEAT_DEADLINE_MS = 150_000;

export const SEAT_RUNTIME_BUDGETS: Record<SeatOutputClass, SeatRuntimeBudget> = {
  // Analysts write one small JSON object with a few picks.
  analyst: {
    seatClass: 'analyst',
    answerTokens: 1_536,
    marginTokens: 512,
    callDeadlineMs: ANALYST_CALL_DEADLINE_MS,
    seatDeadlineMs: ANALYST_SEAT_DEADLINE_MS,
  },
  // The critic writes long reasons and row-level risk notes.
  critic: {
    seatClass: 'critic',
    answerTokens: 3_584,
    marginTokens: 512,
    callDeadlineMs: CRITIC_CALL_DEADLINE_MS,
    seatDeadlineMs: CRITIC_SEAT_DEADLINE_MS,
  },
  // The manager writes the parley and page picks.
  manager: {
    seatClass: 'manager',
    answerTokens: 3_584,
    marginTokens: 512,
    callDeadlineMs: MANAGER_CALL_DEADLINE_MS,
    seatDeadlineMs: MANAGER_SEAT_DEADLINE_MS,
  },
  grader: {
    seatClass: 'grader',
    answerTokens: 60,
    marginTokens: 128,
    callDeadlineMs: 90_000,
    seatDeadlineMs: 210_000,
  },
  prompt_generator: {
    seatClass: 'prompt_generator',
    answerTokens: 300,
    marginTokens: 256,
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
  default: {
    seatClass: 'default',
    answerTokens: 1_500,
    marginTokens: 512,
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
};

export interface ModelOutputProfile {
  /** Real model maximum output tokens. */
  realMaxOutputTokens: number;
  /** Hidden-thinking tokens reserved per call for this provider/model. */
  reasoningReserveTokens: number;
  /** Practical per-call maximum when the provider has a tighter working limit. */
  practicalMaxOutputTokens: number;
}

const DEFAULT_MODEL_OUTPUT_PROFILE: ModelOutputProfile = {
  realMaxOutputTokens: 16_384,
  reasoningReserveTokens: 0,
  practicalMaxOutputTokens: 8_192,
};

interface OutputProfileRule {
  test: RegExp;
  profile: ModelOutputProfile;
}

export interface BaseProviderRequestPolicy {
  defaultTimeoutMs: number;
  defaultMaxOutputTokens: number;
  toolLoopCallDeadlineMs: number;
}

export interface GeminiProviderRequestPolicy extends BaseProviderRequestPolicy {
  proposerTimeoutCapMs: number;
  probeMinOutputTokens: number;
  gemini3Or4MinOutputTokens: number;
}

export interface GroqProviderRequestPolicy extends BaseProviderRequestPolicy {
  legacyTokenClamp: number;
  legacyDefaultOutputTokens: number;
  legacyManagerOutputTokens: number;
  legacyMinOutputTokens: number;
}

export interface NvidiaProviderRequestPolicy extends BaseProviderRequestPolicy {
  quantTimeoutMs: number;
  ultraTimeoutMs: number;
  ultraMinTimeoutMs: number;
  ultraMaxTimeoutMs: number;
  criticMaxTimeoutMs: number;
  superFallbackTimeoutMs: number;
  defaultNonSlowTimeoutMs: number;
  nonReasoningDefaultOutputTokens: number;
  superFallbackMaxOutputTokens: number;
}

export type ProviderRequestPolicy =
  | BaseProviderRequestPolicy
  | GeminiProviderRequestPolicy
  | GroqProviderRequestPolicy
  | NvidiaProviderRequestPolicy;

export const DEFAULT_REQUEST_POLICY: BaseProviderRequestPolicy = Object.freeze({
  defaultTimeoutMs: 30_000,
  defaultMaxOutputTokens: 8_192,
  toolLoopCallDeadlineMs: 30_000,
});

export const GEMINI_REQUEST_POLICY: GeminiProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
  toolLoopCallDeadlineMs: 20_000,
  proposerTimeoutCapMs: 45_000,
  probeMinOutputTokens: 256,
  gemini3Or4MinOutputTokens: 4_096,
});

export const GROQ_REQUEST_POLICY: GroqProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
  toolLoopCallDeadlineMs: 20_000,
  legacyTokenClamp: 6_000,
  legacyDefaultOutputTokens: 1_024,
  legacyManagerOutputTokens: 2_048,
  legacyMinOutputTokens: 256,
});

export const NVIDIA_REQUEST_POLICY: NvidiaProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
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

/** Global provider call timeout used by the limiter. */
export const DEFAULT_PROVIDER_CALL_TIMEOUT_MS = 25_000;

/** Seat-loop offline deadlines and end-of-run reserves (ms). */
export const OFFLINE_CALL_DEADLINE_MS = 90_000;
export const OFFLINE_SEAT_DEADLINE_MS = 210_000;
export const RUN_CRITIC_STAGE_RESERVE_MS = 60_000;
export const RUN_AGGREGATION_RESERVE_MS = 60_000;

export interface ProviderDailyResetBoundary {
  /** Named boundary, e.g. gemini_pacific_midnight. */
  name: string;
  timeZone: string;
  description: string;
}

const UTC_DAILY_RESET = {
  name: 'utc_midnight',
  timeZone: 'UTC',
  description: 'midnight UTC',
} as const;

const PACIFIC_DAILY_RESET = {
  // Google AI Studio free-tier RPD resets at midnight Pacific Time.
  name: 'pacific_midnight',
  timeZone: 'America/Los_Angeles',
  description: 'midnight America/Los_Angeles',
} as const;

type CapabilityOverrides = Partial<ModelCapabilities>;

interface InternalModelOverride extends CapabilityOverrides {
  publishedTokensPerMinute?: number;
}

interface ProviderCapabilityRegistration {
  capabilities: CapabilityOverrides;
  overrides?: Record<string, InternalModelOverride>;
  outputProfiles?: ReadonlyArray<OutputProfileRule>;
  requestPolicy: ProviderRequestPolicy;
  dailyReset: { name: string; timeZone: string; description: string };
}

const DEFAULT_CAPABILITIES: ModelCapabilities = {
  provider: 'default',
  model: '',
  contextSize: 128_000,
  contextTokens: 128_000,
  maxInputTokens: 8_000,
  seatInputTokens: 8_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 28_000,
  maxToolResultChars: 16_000,
  maxToolCalls: 20,
  tools: true,
  adHocTools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
  supportsStrictJsonSchema: true,
  concurrency: Number.POSITIVE_INFINITY,
  minSpacingMs: 0,
  managed: false,
  managerContextTokens: 8_000,
  managerPromptChars: 32_000,
  managerInputTokens: 8_000,
  seatTimeoutBaseMs: 25_000,
  seatTimeoutPerPageMs: 6_000,
};

const GROQ_DEFAULTS: CapabilityOverrides = {
  contextSize: 131_072,
  contextTokens: 131_072,
  maxInputTokens: 1_500,
  // Live analyst paging uses the Groq TPM window (7000) as the per-page guard.
  // Real critic prompts total ~1800-2500 tokens, so the critic guard uses that same
  // window instead of the old 1500-token cap that rejected real critic prompts.
  criticInputTokens: 7_000,
  seatInputTokens: 7_000,
  maxOutputTokens: 800,
  maxPromptChars: 5_600,
  maxToolResultChars: 2_000,
  maxToolCalls: 6,
  tools: true,
  adHocTools: false,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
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
  chatMaxOutputTokens: 2_000,
  chatTpmBudget: 7_000,
  minOutputTokens: 800,
  managerMaxTotalTokens: 5_800,
  seatTimeoutBaseMs: 18_000,
  seatTimeoutPerPageMs: 6_000,
  frontrunnerToolCallLimit: 6,
  prefetchToolsOnToolError: true,
  injuryPrefetchCap: 8,
};

const GEMINI_DEFAULTS: CapabilityOverrides = {
  contextSize: 1_000_000,
  contextTokens: 1_000_000,
  maxInputTokens: 8_000,
  seatInputTokens: 8_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 28_000,
  maxToolResultChars: 16_000,
  maxToolCalls: 20,
  tools: true,
  // The Gemini adapter strips strict JSON schema and uses JSON mime mode.
  jsonSchema: false,
  supportsTools: true,
  supportsJsonSchema: false,
  supportsStrictJsonSchema: false,
  requestsPerMinute: 10,
  requestsPerDay: 250,
  concurrency: 2,
  minSpacingMs: 0,
  managed: true,
  managerContextTokens: 32_000,
  managerPromptChars: 32_000,
  managerInputTokens: 8_000,
  seatTimeoutBaseMs: 25_000,
  seatTimeoutPerPageMs: 6_000,
};

const COHERE_DEFAULTS: CapabilityOverrides = {
  contextSize: 256_000,
  contextTokens: 256_000,
  maxInputTokens: 8_000,
  seatInputTokens: 8_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 28_000,
  maxToolResultChars: 16_000,
  maxToolCalls: 20,
  tools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
  supportsStrictJsonSchema: false,
  requestsPerMinute: 20,
  requestsPerDay: 1_000,
  concurrency: 1,
  minSpacingMs: 3_000,
  managed: true,
  managerContextTokens: 16_000,
  managerPromptChars: 32_000,
  managerInputTokens: 8_000,
  seatTimeoutBaseMs: 25_000,
  seatTimeoutPerPageMs: 6_000,
};

const OPENROUTER_DEFAULTS: CapabilityOverrides = {
  contextSize: 200_000,
  contextTokens: 200_000,
  maxInputTokens: 6_000,
  seatInputTokens: 6_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 22_000,
  maxToolResultChars: 12_000,
  maxToolCalls: 20,
  tools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
  supportsStrictJsonSchema: true,
  requestsPerMinute: 20,
  requestsPerDay: 50,
  concurrency: 1,
  minSpacingMs: 0,
  managed: true,
  managerContextTokens: 16_000,
  managerPromptChars: 32_000,
  managerInputTokens: 6_000,
  seatTimeoutBaseMs: 18_000,
  seatTimeoutPerPageMs: 6_000,
};

const NVIDIA_DEFAULTS: CapabilityOverrides = {
  contextSize: 131_072,
  contextTokens: 131_072,
  maxInputTokens: 8_000,
  seatInputTokens: 8_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 28_000,
  maxToolResultChars: 16_000,
  maxToolCalls: 20,
  tools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
  supportsStrictJsonSchema: true,
  requestsPerMinute: 40,
  requestsPerDay: 1_000,
  concurrency: 2,
  minSpacingMs: 0,
  managed: true,
  managerContextTokens: 16_000,
  managerPromptChars: 32_000,
  managerInputTokens: 8_000,
  seatTimeoutBaseMs: 18_000,
  seatTimeoutPerPageMs: 6_000,
};

const CLOUDFLARE_DEFAULTS: CapabilityOverrides = {
  contextSize: 131_072,
  contextTokens: 131_072,
  maxInputTokens: 6_000,
  seatInputTokens: 6_000,
  maxOutputTokens: 1_500,
  maxPromptChars: 22_000,
  maxToolResultChars: 12_000,
  maxToolCalls: 20,
  tools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
  supportsStrictJsonSchema: true,
  requestsPerMinute: 30,
  requestsPerDay: 10_000,
  concurrency: 2,
  minSpacingMs: 0,
  managed: true,
  managerContextTokens: 12_000,
  managerPromptChars: 32_000,
  managerInputTokens: 6_000,
  seatTimeoutBaseMs: 18_000,
  seatTimeoutPerPageMs: 6_000,
};

/**
 * Provider rows: capability defaults, model overrides, ordered output profiles,
 * request policy, and daily reset boundary.
 *
 * Registration order is also the limiter provider order.
 */
const PROVIDER_CAPABILITY_REGISTRATIONS: Record<string, ProviderCapabilityRegistration> = {
  groq: {
    capabilities: GROQ_DEFAULTS,
    overrides: {
      'openai/gpt-oss-120b': {
        maxCompletionTokens: 1_500,
        // Published free-tier limit is 8K TPM; the limiter keeps a 7K floor.
        publishedTokensPerMinute: 8_000,
        // Observed key cap is 100 RPD; keep the pre-call model counter below the 429.
        requestsPerDay: 100,
      },
      'openai/gpt-oss-20b': {
        publishedTokensPerMinute: 8_000,
        requestsPerDay: 100,
      },
      'llama-3.3-70b-versatile': {
        tokensPerMinute: 12_000,
        publishedTokensPerMinute: 12_000,
      },
      'qwen/qwen3.8-27b': {
        maxCompletionTokens: 1_500,
      },
    },
    outputProfiles: [
      // Groq gpt-oss is TPM-bound; the existing chat/scorecard practical cap stays 1,500.
      {
        test: /gpt-oss-120b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 },
      },
      {
        test: /gpt-oss-20b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 2_000 },
      },
      {
        test: /qwen3\.8-27b/,
        profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 2_000 },
      },
    ],
    requestPolicy: GROQ_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  gemini: {
    capabilities: GEMINI_DEFAULTS,
    overrides: {
      'gemini-3.5-flash-lite': {
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      },
      'gemini-3.8-flash': {
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      },
      'gemini-3.1-flash-lite': {
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      },
    },
    outputProfiles: [
      // Gemini 4 always thinks; hidden thinking counts against maxOutputTokens.
      {
        test: /gemini-4-helium/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /gemini-4-hydrogen/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /gemini-3\.[68]-flash/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /gemini-3\.[15]-flash-lite/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048, practicalMaxOutputTokens: 8_192 },
      },
      {
        test: /gemini-(?:3|4)(?:[-.]|$)/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 },
      },
    ],
    requestPolicy: GEMINI_REQUEST_POLICY,
    dailyReset: PACIFIC_DAILY_RESET,
  },
  cohere: {
    capabilities: COHERE_DEFAULTS,
    outputProfiles: [
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 8_192, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
      },
    ],
    requestPolicy: DEFAULT_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  openrouter: {
    capabilities: OPENROUTER_DEFAULTS,
    overrides: {
      'nvidia/nemotron-3.5-lightning:free': {
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      },
    },
    outputProfiles: [
      {
        test: /nemotron|openrouter\/free|gpt-oss|deepseek|qwq|reason/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
      },
    ],
    requestPolicy: DEFAULT_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  nvidia: {
    capabilities: NVIDIA_DEFAULTS,
    overrides: {
      // Kept as the original provider-prefixed key. Model normalization strips
      // the `nvidia/` prefix, so this override stays inert exactly as before cut 1.
      'nvidia/nemotron-3.5-super-vl-120b-a12b': {
        contextSize: 1_000_000,
        contextTokens: 1_000_000,
      },
    },
    outputProfiles: [
      {
        test: /super-vl|nemotron-3\.5-super/,
        profile: { realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /ultra|550b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /lightning/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
      },
      {
        test: /nemotron|deepseek-r1|qwq/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
      },
    ],
    requestPolicy: NVIDIA_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  cloudflare: {
    capabilities: CLOUDFLARE_DEFAULTS,
    outputProfiles: [
      // Cloudflare gpt-oss hides reasoning inside completion tokens; it needs a larger
      // completion cap than a non-reasoning Llama call on the same provider.
      {
        test: /gpt-oss-120b/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
      },
      {
        test: /gpt-oss/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
      },
    ],
    requestPolicy: DEFAULT_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
};

/**
 * Per-provider tool-loop call deadlines. Kept mutable for existing tests that
 * lower a deadline to force a fast timeout.
 */
export const PROVIDER_CALL_DEADLINES: Record<string, number> = {
  groq: GROQ_REQUEST_POLICY.toolLoopCallDeadlineMs,
  gemini: GEMINI_REQUEST_POLICY.toolLoopCallDeadlineMs,
  nvidia: NVIDIA_REQUEST_POLICY.toolLoopCallDeadlineMs,
  others: DEFAULT_REQUEST_POLICY.toolLoopCallDeadlineMs,
};

export function getProviderCallDeadlineMs(provider: string): number {
  return PROVIDER_CALL_DEADLINES[provider] ?? PROVIDER_CALL_DEADLINES.others ?? DEFAULT_REQUEST_POLICY.toolLoopCallDeadlineMs;
}

export function getProviderRequestPolicy(provider?: string): ProviderRequestPolicy {
  const p = normalizeCapabilityProvider(provider);
  return (p && PROVIDER_CAPABILITY_REGISTRATIONS[p]?.requestPolicy) || DEFAULT_REQUEST_POLICY;
}

export function getProviderDailyResetBoundary(provider?: string): ProviderDailyResetBoundary {
  const p = String(provider || '').trim().toLowerCase() || 'default';
  const registered = p !== 'default' ? PROVIDER_CAPABILITY_REGISTRATIONS[p] : undefined;
  const def = registered?.dailyReset || UTC_DAILY_RESET;
  return {
    name: `${p}_${def.name}`,
    timeZone: def.timeZone,
    description: def.description,
  };
}

export function getProviderDailyResetName(provider?: string): string {
  return getProviderDailyResetBoundary(provider).name;
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const value = (type: string): number => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: value('hour'),
    minute: value('minute'),
    second: value('second'),
  };
}

function zonedMidnightUtc(year: number, month: number, day: number, timeZone: string): number {
  if (timeZone === 'UTC') return Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  const targetWallAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0, 0);
  let guess = targetWallAsUtc;
  for (let i = 0; i < 4; i += 1) {
    const p = zonedParts(guess, timeZone);
    const actualWallAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetWallAsUtc - actualWallAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** Start (local midnight) of the provider's current quota day. */
export function providerDayStart(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  if (timeZone === 'UTC') {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
  }
  const p = zonedParts(nowMs, timeZone);
  return zonedMidnightUtc(p.year, p.month, p.day, timeZone);
}

/** Next provider-specific daily reset instant in epoch ms. */
export function nextProviderDailyReset(provider: string, nowMs: number): number {
  const { timeZone } = getProviderDailyResetBoundary(provider);
  if (timeZone === 'UTC') {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
  }
  const p = zonedParts(nowMs, timeZone);
  const next = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
  return zonedMidnightUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), timeZone);
}

export function normalizeCapabilityProvider(provider?: string): string {
  return String(provider || '').trim().toLowerCase();
}

export function normalizeCapabilityModel(provider?: string, model?: string): string {
  const p = normalizeCapabilityProvider(provider);
  let m = String(model || '').trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) m = m.slice(p.length + 1);
  return m;
}

function buildProfile(provider: string, model: string): ModelCapabilities {
  const base = PROVIDER_CAPABILITY_REGISTRATIONS[provider];
  const override = base?.overrides && model ? base.overrides[model] : undefined;
  const merged: ModelCapabilities = {
    ...DEFAULT_CAPABILITIES,
    ...(base?.capabilities || {}),
    ...(override || {}),
    provider: provider || 'default',
    model,
  };
  merged.contextTokens = merged.contextSize;
  merged.supportsTools = merged.tools;
  merged.supportsJsonSchema = merged.jsonSchema;
  return Object.freeze(merged);
}

/** Returns the profile for the provider/model pair (provider defaults when model is omitted). */
export function getModelCapabilities(provider?: string, model?: string): ModelCapabilities {
  const p = normalizeCapabilityProvider(provider) || 'default';
  const m = normalizeCapabilityModel(provider, model);
  return buildProfile(p, m);
}

/** Provider defaults as managed limiter configs (existing PROVIDER_LIMITS shape). */
export function buildProviderLimits(): Record<string, ProviderLimitsShape> {
  const out: Record<string, ProviderLimitsShape> = {};
  for (const provider of Object.keys(PROVIDER_CAPABILITY_REGISTRATIONS)) {
    const caps = getModelCapabilities(provider);
    out[provider] = {
      concurrency: caps.concurrency,
      minSpacingMs: caps.minSpacingMs,
      ...(caps.tokensPerMinute !== undefined ? { tokensPerMinute: caps.tokensPerMinute } : {}),
      ...(caps.requestsPerMinute !== undefined ? { requestsPerMinute: caps.requestsPerMinute } : {}),
      ...(caps.requestsPerDay !== undefined ? { requestsPerDay: caps.requestsPerDay } : {}),
      maxInputTokens: caps.maxInputTokens,
    };
  }
  return out;
}

/** Legacy Groq published model TPM map, derived from the model profiles. */
export function getGroqModelTpmLimits(): Record<string, number> {
  const out: Record<string, number> = {};
  const overrides = PROVIDER_CAPABILITY_REGISTRATIONS.groq?.overrides || {};
  for (const [key, override] of Object.entries(overrides)) {
    if (typeof override.publishedTokensPerMinute !== 'number') continue;
    out[key] = override.publishedTokensPerMinute;
  }
  return out;
}

export function getModelTokensPerMinute(provider?: string, model?: string): number | undefined {
  return getModelCapabilities(provider, model).tokensPerMinute;
}

/** True when the provider/model has a real capability profile (not a test/simulated mock). */
export function hasKnownCapabilityProfile(provider?: string, model?: string): boolean {
  const p = normalizeCapabilityProvider(provider);
  const registration = p ? PROVIDER_CAPABILITY_REGISTRATIONS[p] : undefined;
  if (!registration) return false;
  if (!model) return true;
  return Boolean(registration.overrides?.[normalizeCapabilityModel(p, model)]);
}

export function classifySeatOutputClass(role?: string, id?: string): SeatOutputClass {
  const r = String(role || '').trim().toLowerCase();
  const seat = String(id || '').trim().toLowerCase();
  if (r.includes('grader') || r.includes('grading')) return 'grader';
  if (r.includes('prompt generator')) return 'prompt_generator';
  if (
    seat === 'manager' ||
    seat.includes('manager') ||
    r.includes('manager') ||
    r.includes('compiler') ||
    r.includes('godview') ||
    r.includes('judge')
  ) {
    return 'manager';
  }
  if (
    seat === 'critic' ||
    seat.includes('critic') ||
    r.includes('critic') ||
    r.includes('risk') ||
    r.includes('verifier') ||
    r.includes('verification')
  ) {
    return 'critic';
  }
  if (
    seat === 'a1' ||
    seat === 'a2' ||
    r.includes('analyst') ||
    r.includes('proposer') ||
    r.includes('quant') ||
    r.includes('market')
  ) {
    return 'analyst';
  }
  return 'default';
}

export function getModelOutputProfile(provider?: string, model?: string): ModelOutputProfile {
  const p = normalizeCapabilityProvider(provider);
  const m = normalizeCapabilityModel(provider, model);
  const match = p ? PROVIDER_CAPABILITY_REGISTRATIONS[p]?.outputProfiles?.find((entry) => entry.test.test(m)) : undefined;
  return match ? { ...match.profile } : { ...DEFAULT_MODEL_OUTPUT_PROFILE };
}

export interface SeatOutputCap {
  seatClass: SeatOutputClass;
  thinkingTokens: number;
  answerTokens: number;
  marginTokens: number;
  cap: number;
  realMaxOutputTokens: number;
  practicalMaxOutputTokens: number;
}

export function getSeatRuntimeBudget(role?: string, id?: string): SeatRuntimeBudget {
  return { ...SEAT_RUNTIME_BUDGETS[classifySeatOutputClass(role, id)] };
}

export function getSeatOutputCap(provider?: string, model?: string, role?: string, id?: string): SeatOutputCap {
  const seatClass = classifySeatOutputClass(role, id);
  const seat = SEAT_RUNTIME_BUDGETS[seatClass];
  const modelProfile = getModelOutputProfile(provider, model);
  const raw = modelProfile.reasoningReserveTokens + seat.answerTokens + seat.marginTokens;
  const boundedByReal = Math.min(raw, modelProfile.realMaxOutputTokens);
  const bounded = Math.min(boundedByReal, modelProfile.practicalMaxOutputTokens);
  return {
    seatClass,
    thinkingTokens: modelProfile.reasoningReserveTokens,
    answerTokens: seat.answerTokens,
    marginTokens: seat.marginTokens,
    cap: Math.max(1, Math.floor(bounded)),
    realMaxOutputTokens: modelProfile.realMaxOutputTokens,
    practicalMaxOutputTokens: modelProfile.practicalMaxOutputTokens,
  };
}

/** Bounds an explicit caller cap by the same real model maximum. */
export function boundExplicitOutputCap(provider: string | undefined, model: string | undefined, requested: number): number {
  const profile = getModelOutputProfile(provider, model);
  const finite = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : profile.practicalMaxOutputTokens;
  return Math.max(1, Math.min(finite, profile.realMaxOutputTokens, profile.practicalMaxOutputTokens));
}

/**
 * Adds the model's hidden-reasoning reserve on top of the caller's visible answer
 * budget. A reasoning model can otherwise spend every completion token on hidden
 * thinking and return finish_reason=length with zero visible content.
 * Non-reasoning models keep the requested cap unchanged.
 */
export function applyReasoningOutputReserve(
  provider: string | undefined,
  model: string | undefined,
  requestedMaxTokens: number,
  options: { reasoningDisabled?: boolean } = {}
): number {
  const finite = Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0 ? Math.floor(requestedMaxTokens) : 0;
  if (finite <= 0) return requestedMaxTokens;
  const profile = getModelOutputProfile(provider, model);
  if (options.reasoningDisabled || profile.reasoningReserveTokens <= 0) return finite;
  const withReserve = finite + profile.reasoningReserveTokens;
  return Math.max(1, Math.min(withReserve, profile.realMaxOutputTokens, profile.practicalMaxOutputTokens));
}
