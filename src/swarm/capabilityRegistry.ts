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
  chatTpmBudget?: number;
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
  /** Per provider-target call deadline for this seat. */
  callDeadlineMs: number;
  /** Total deadline for the whole seat across targets/pages. */
  seatDeadlineMs: number;
}

export const ANALYST_CALL_DEADLINE_MS = 45_000;
/**
 * Measured NVIDIA reasoning-seat need: nemotron-3.5-super-vl-120b-a12b answered the real
 * 15k-char slate prompt in 159.2s (10,145 completion tokens, 8,873 reasoning tokens). The old
 * 100s/150s timeouts could not finish a full board, so both a1 and a2 get 240s.
 */
export const NVIDIA_REASONING_SEAT_TIMEOUT_MS = 240_000;
/** 2s cleanup reserve before the request timeout. */
export const NVIDIA_REASONING_SEAT_CLEANUP_MS = 2_000;
/** NVIDIA a1/a2 per-target call deadline; 2s cleanup reserve leaves a 240s request timeout. */
export const NVIDIA_REASONING_SEAT_CALL_DEADLINE_MS =
  NVIDIA_REASONING_SEAT_TIMEOUT_MS + NVIDIA_REASONING_SEAT_CLEANUP_MS;
/** NVIDIA a1/a2 seat deadline; fits one full 242s attempt. A timeout retry is skipped by the run-budget guard. */
export const NVIDIA_REASONING_SEAT_DEADLINE_MS = 260_000;
export const QUANT_NVIDIA_CALL_DEADLINE_MS = NVIDIA_REASONING_SEAT_CALL_DEADLINE_MS;
export const QUANT_NVIDIA_SEAT_DEADLINE_MS = NVIDIA_REASONING_SEAT_DEADLINE_MS;
export const MARKET_NVIDIA_CALL_DEADLINE_MS = NVIDIA_REASONING_SEAT_CALL_DEADLINE_MS;
export const MARKET_NVIDIA_SEAT_DEADLINE_MS = NVIDIA_REASONING_SEAT_DEADLINE_MS;
/** Per-seat output cap (max_tokens) for NVIDIA reasoning seats with thinking on. */
export const NVIDIA_SEAT_MAX_OUTPUT_TOKENS = 16_000;
/** Per-seat output cap (max_tokens) for Gemini proposer seats with thinking on. */
export const GEMINI_SEAT_MAX_OUTPUT_TOKENS = 12_000;
/** Default per-seat output cap (max_tokens); seat calls never send the provider maximum. */
export const DEFAULT_SEAT_MAX_OUTPUT_TOKENS = 12_000;
/** Existing cap checks alias the NVIDIA seat cap. */
export const NVIDIA_SUPER_VL_PROPOSER_MIN_MAX_TOKENS = NVIDIA_SEAT_MAX_OUTPUT_TOKENS;
/** Floor of output tokens kept free for visible content: a quarter of the NVIDIA seat cap. */
export const NVIDIA_THINKING_CONTENT_FLOOR_TOKENS = Math.floor(NVIDIA_SEAT_MAX_OUTPUT_TOKENS / 4);
/** Fixed small thinking budget for the last bounded retry. */
export const NVIDIA_THINKING_RETRY_FLOOR_TOKENS = 1_024;
/** Minimum timeout a reduced-thinking retry needs to fit inside the seat deadline. */
export const NVIDIA_THINKING_RETRY_MIN_TIMEOUT_MS = 60_000;

/**
 * True when the hosted NVIDIA API documents a numeric `reasoning_budget` for this model.
 * Super-VL documents only `reasoning_effort` (none/low/high); NVIDIA warns that a numeric
 * thinking budget on Super-VL can still end with empty content.
 */
export function supportsNvidiaReasoningBudget(model?: string): boolean {
  const m = String(model || '').toLowerCase();
  if (/super-vl|nemotron-3\.5-super/.test(m)) return false;
  return /nemotron-3(?:\.5)?-(?:ultra|lightning|nano-omni)|nemotron-3-super-120b/.test(m);
}

/**
 * Thinking budget in tokens for one NVIDIA attempt. The full budget leaves a content
 * floor free (a quarter of the cap), so thinking cannot eat the whole output budget.
 * Retry step 0 is the full budget, 1 is half, and 2+ is the fixed small floor.
 */
export function getNvidiaThinkingBudget(maxTokens: number, retryStep: number = 0): number {
  const cap = Number.isFinite(maxTokens) && maxTokens > 0
    ? Math.floor(maxTokens)
    : NVIDIA_SEAT_MAX_OUTPUT_TOKENS;
  const contentFloor = Math.max(1, Math.floor(cap / 4));
  const full = Math.max(0, cap - contentFloor);
  if (retryStep <= 0) return full;
  if (retryStep === 1) return Math.floor(full / 2);
  return Math.min(NVIDIA_THINKING_RETRY_FLOOR_TOKENS, full);
}
/** Existing cap checks alias the Gemini seat cap. */
export const GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS = GEMINI_SEAT_MAX_OUTPUT_TOKENS;
/**
 * Gemini proposer per-target call deadline; 2s cleanup reserve leaves a 120s request timeout.
 * Measured against the Gemini API on 2026-12-25 (gemini-3.8-flash, the a1 model): a 1.2k-char
 * prompt with maxOutputTokens=12000 answered in 45.8s (718 prompt, 277 thought, 107 output tokens);
 * a tiny 8-token prompt with maxOutputTokens=64 returned MAX_TOKENS with empty content after 64.5s.
 * The old 43s client timeout is below what 3.8 Flash needs even for a small prompt.
 */
export const GEMINI_PROPOSER_CALL_DEADLINE_MS = 122_000;
export const ANALYST_SEAT_DEADLINE_MS = 150_000;
export const CRITIC_CALL_DEADLINE_MS = 150_000;
export const CRITIC_SEAT_DEADLINE_MS = 330_000;
export const MANAGER_CALL_DEADLINE_MS = 75_000;
export const MANAGER_SEAT_DEADLINE_MS = 150_000;

export const SEAT_RUNTIME_BUDGETS: Record<SeatOutputClass, SeatRuntimeBudget> = {
  analyst: {
    seatClass: 'analyst',
    callDeadlineMs: ANALYST_CALL_DEADLINE_MS,
    seatDeadlineMs: ANALYST_SEAT_DEADLINE_MS,
  },
  critic: {
    seatClass: 'critic',
    callDeadlineMs: CRITIC_CALL_DEADLINE_MS,
    seatDeadlineMs: CRITIC_SEAT_DEADLINE_MS,
  },
  manager: {
    seatClass: 'manager',
    callDeadlineMs: MANAGER_CALL_DEADLINE_MS,
    seatDeadlineMs: MANAGER_SEAT_DEADLINE_MS,
  },
  grader: {
    seatClass: 'grader',
    callDeadlineMs: 90_000,
    seatDeadlineMs: 210_000,
  },
  prompt_generator: {
    seatClass: 'prompt_generator',
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
  default: {
    seatClass: 'default',
    callDeadlineMs: 30_000,
    seatDeadlineMs: 90_000,
  },
};

export interface ModelOutputProfile {
  /** Real model maximum output tokens enforced by the provider. */
  realMaxOutputTokens: number;
  /** Hidden-thinking reserve used only when a caller cap still binds. */
  reasoningReserveTokens: number;
}

const DEFAULT_MODEL_OUTPUT_PROFILE: ModelOutputProfile = {
  realMaxOutputTokens: 16_384,
  reasoningReserveTokens: 0,
};

interface OutputProfileRule {
  test: RegExp;
  profile: ModelOutputProfile;
}

export interface BaseProviderRequestPolicy {
  defaultTimeoutMs: number;
  toolLoopCallDeadlineMs: number;
}

export interface GeminiProviderRequestPolicy extends BaseProviderRequestPolicy {
  proposerTimeoutCapMs: number;
  probeMinOutputTokens: number;
}

export type GroqProviderRequestPolicy = BaseProviderRequestPolicy;

export interface NvidiaProviderRequestPolicy extends BaseProviderRequestPolicy {
  quantTimeoutMs: number;
  marketTimeoutMs: number;
  ultraTimeoutMs: number;
  ultraMinTimeoutMs: number;
  ultraMaxTimeoutMs: number;
  criticMaxTimeoutMs: number;
  superFallbackTimeoutMs: number;
  defaultNonSlowTimeoutMs: number;
}

export type ProviderRequestPolicy =
  | BaseProviderRequestPolicy
  | GeminiProviderRequestPolicy
  | GroqProviderRequestPolicy
  | NvidiaProviderRequestPolicy;

export const DEFAULT_REQUEST_POLICY: BaseProviderRequestPolicy = Object.freeze({
  defaultTimeoutMs: 30_000,
  toolLoopCallDeadlineMs: 30_000,
});

export const GEMINI_REQUEST_POLICY: GeminiProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
  toolLoopCallDeadlineMs: 20_000,
  proposerTimeoutCapMs: 120_000,
  probeMinOutputTokens: 256,
});

export const GROQ_REQUEST_POLICY: GroqProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
  toolLoopCallDeadlineMs: 20_000,
});

export const NVIDIA_REQUEST_POLICY: NvidiaProviderRequestPolicy = Object.freeze({
  ...DEFAULT_REQUEST_POLICY,
  quantTimeoutMs: NVIDIA_REASONING_SEAT_TIMEOUT_MS,
  marketTimeoutMs: NVIDIA_REASONING_SEAT_TIMEOUT_MS,
  ultraTimeoutMs: 75_000,
  ultraMinTimeoutMs: 60_000,
  ultraMaxTimeoutMs: 90_000,
  criticMaxTimeoutMs: 150_000,
  superFallbackTimeoutMs: 45_000,
  defaultNonSlowTimeoutMs: 25_000,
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
  chatTpmBudget: 7_000,
  managerMaxTotalTokens: 5_800,
  seatTimeoutBaseMs: 18_000,
  seatTimeoutPerPageMs: 6_000,
  frontrunnerToolCallLimit: 6,
  prefetchToolsOnToolError: true,
  injuryPrefetchCap: 8,
};

const GEMINI_DEFAULTS: CapabilityOverrides = {
  contextSize: 1_048_576,
  contextTokens: 1_048_576,
  maxInputTokens: 8_000,
  seatInputTokens: 8_000,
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
  maxPromptChars: 22_000,
  maxToolResultChars: 12_000,
  maxToolCalls: 20,
  tools: true,
  jsonSchema: true,
  supportsTools: true,
  supportsJsonSchema: true,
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
    },
    outputProfiles: [
      {
        test: /gpt-oss-120b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 },
      },
      {
        test: /gpt-oss-20b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024 },
      },
      {
        test: /qwen3\.8-27b/,
        profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
      },
    ],
    requestPolicy: GROQ_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  gemini: {
    capabilities: GEMINI_DEFAULTS,
    overrides: {
      'gemini-3.5-flash-lite': {
        contextSize: 1_048_576,
        contextTokens: 1_048_576,
      },
      'gemini-3.8-flash': {
        contextSize: 1_048_576,
        contextTokens: 1_048_576,
      },
      'gemini-3.1-flash-lite': {
        contextSize: 1_048_576,
        contextTokens: 1_048_576,
      },
    },
    outputProfiles: [
      // Gemini 4 always thinks; hidden thinking counts against output tokens.
      {
        test: /gemini-4-helium/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 },
      },
      {
        test: /gemini-4-hydrogen/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 },
      },
      {
        test: /gemini-3\.[68]-flash/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 },
      },
      {
        test: /gemini-3\.[15]-flash-lite/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048 },
      },
      {
        test: /gemini-(?:3|4)(?:[-.]|$)/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
      },
    ],
    requestPolicy: GEMINI_REQUEST_POLICY,
    dailyReset: PACIFIC_DAILY_RESET,
  },
  cohere: {
    capabilities: COHERE_DEFAULTS,
    outputProfiles: [
      {
        test: /command-a-plus/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
      },
      {
        test: /command-a-reasoning/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 8_192, reasoningReserveTokens: 0 },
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
        test: /super-vl|nemotron-3\.5-super/,
        profile: { realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144 },
      },
      {
        test: /nemotron|openrouter\/free|gpt-oss|deepseek|qwq|reason/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 0 },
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
        profile: { realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144 },
      },
      {
        test: /ultra|550b/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144 },
      },
      {
        test: /lightning/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 },
      },
      {
        test: /nemotron|deepseek-r1|qwq/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0 },
      },
    ],
    requestPolicy: NVIDIA_REQUEST_POLICY,
    dailyReset: UTC_DAILY_RESET,
  },
  cloudflare: {
    capabilities: CLOUDFLARE_DEFAULTS,
    outputProfiles: [
      // Cloudflare gpt-oss hides reasoning inside completion tokens.
      {
        test: /gpt-oss-120b/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144 },
      },
      {
        test: /gpt-oss/,
        profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096 },
      },
      {
        test: /.*/,
        profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 0 },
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

/** True when the seat is quant a1 and the provider called on this attempt is NVIDIA. */
export function isNvidiaQuantSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = String(provider || '').trim().toLowerCase();
  if (providerKey !== 'nvidia') return false;
  const seatText = String(seat || '');
  const roleText = String(role || '');
  return /\ba1\b/i.test(seatText) || /\bquant\b/i.test(seatText) || /\b(?:quant|a1)\b/i.test(roleText);
}

/** True when the seat is the a2 Market Proposer and the provider called on this attempt is NVIDIA. */
export function isNvidiaMarketProposerSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = String(provider || '').trim().toLowerCase();
  if (providerKey !== 'nvidia') return false;
  const seatText = String(seat || '');
  const roleText = String(role || '');
  return /\ba2\b/i.test(seatText) || /\bmarket\b/i.test(seatText) || /\bmarket\b/i.test(roleText);
}

/** True when an NVIDIA proposer seat (a1 Quant, a2 Market) keeps thinking on with a long call deadline. */
export function isNvidiaLongThinkingProposerSeat(provider: string, seat?: string, role?: string): boolean {
  return isNvidiaQuantSeat(provider, seat, role) || isNvidiaMarketProposerSeat(provider, seat, role);
}

/** True when the seat is a Gemini quant or market proposer seat (a1 / a2). */
export function isGeminiProposerSeat(provider: string, seat?: string, role?: string): boolean {
  const providerKey = String(provider || '').trim().toLowerCase();
  if (providerKey !== 'gemini') return false;
  const seatText = String(seat || '');
  const roleText = String(role || '');
  return /\b(?:a1|a2)\b/i.test(seatText) || /\b(?:quant|market)\b/i.test(seatText) || /\b(?:quant|market)\b/i.test(roleText);
}

/**
 * Caller output token floor for proposer seats with hidden thinking: 12k lets thinking
 * finish and still write JSON. Applies to NVIDIA super-vl and Gemini 3.8 Flash.
 */
export function getProposerOutputTokenFloor(provider: string, model: string | undefined, seat?: string, role?: string): number {
  const providerKey = String(provider || '').trim().toLowerCase();
  const modelText = String(model || '');
  if (providerKey === 'gemini') {
    if (!/gemini-3\.8-flash/i.test(modelText)) return 0;
    return isGeminiProposerSeat(providerKey, seat, role) ? GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS : 0;
  }
  if (providerKey !== 'nvidia') return 0;
  if (!/super-vl|nemotron-3\.5-super/i.test(modelText)) return 0;
  return isNvidiaLongThinkingProposerSeat(providerKey, seat, role) ? NVIDIA_SUPER_VL_PROPOSER_MIN_MAX_TOKENS : 0;
}

/**
 * Output token cap for a seat call. Request builders cap every max_tokens
 * request to this value and never fall back to the provider maximum.
 */
export function getSeatOutputTokenCap(
  provider?: string,
  _model?: string,
  _seat?: string,
  _role?: string
): number {
  const providerKey = String(provider || '').trim().toLowerCase();
  if (providerKey === 'nvidia') return NVIDIA_SEAT_MAX_OUTPUT_TOKENS;
  if (providerKey === 'gemini') return GEMINI_SEAT_MAX_OUTPUT_TOKENS;
  return DEFAULT_SEAT_MAX_OUTPUT_TOKENS;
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

export function getSeatRuntimeBudget(role?: string, id?: string): SeatRuntimeBudget {
  return { ...SEAT_RUNTIME_BUDGETS[classifySeatOutputClass(role, id)] };
}

/** Real provider maximum output tokens for the model (no seat-invented cap). */
export function getProviderMaxOutputTokens(provider?: string, model?: string): number {
  return getModelOutputProfile(provider, model).realMaxOutputTokens;
}

/** Bounds an explicit caller cap only by the real model maximum. */
export function boundExplicitOutputCap(provider: string | undefined, model: string | undefined, requested: number): number {
  const profile = getModelOutputProfile(provider, model);
  const finite = Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : profile.realMaxOutputTokens;
  return Math.max(1, Math.min(finite, profile.realMaxOutputTokens));
}

/**
 * Adds the model's hidden-reasoning reserve only when a caller cap still binds
 * below the provider's real maximum. At the provider max, clamping to the real
 * maximum leaves the budget unchanged. Non-reasoning models keep the cap.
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
  if (options.reasoningDisabled || profile.reasoningReserveTokens <= 0) return Math.min(finite, profile.realMaxOutputTokens);
  const withReserve = finite + profile.reasoningReserveTokens;
  return Math.max(1, Math.min(withReserve, profile.realMaxOutputTokens));
}
