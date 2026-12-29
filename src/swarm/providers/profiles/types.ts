/**
 * Types for hardcoded per-provider profiles.
 *
 * Every value a provider needs to run is written in its own profile file.
 * There is no shared default profile: an unknown provider throws, and an
 * unknown model uses the provider's explicit `unknownModel` entry.
 *
 * Paging size is covered by the capability fields `maxPromptChars`,
 * `maxInputTokens`, `seatInputTokens`, `criticInputTokens`,
 * `managerPromptChars`, `managerInputTokens`, and `managerMaxTotalTokens`.
 * Prompt trimming uses the same fields (`chatPromptChars`,
 * `morningPromptChars`, `chatTpmBudget`, `managerMaxTotalTokens`). Page count
 * and fallback order are seat-chain rules in `seatChainPolicy.ts`.
 */

export type ProviderProfileId =
  | 'gemini'
  | 'groq'
  | 'nvidia'
  | 'openrouter'
  | 'cohere'
  | 'cloudflare'
  | 'simulated';

export type ProfileRoleKey =
  | 'quantProposer'
  | 'marketProposer'
  | 'proposer'
  | 'critic'
  | 'manager'
  | 'default';

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface ModelOutputProfile {
  /** Real model maximum output tokens enforced by the provider. */
  realMaxOutputTokens: number;
  /** Hidden-thinking reserve used only when a caller cap still binds. */
  reasoningReserveTokens: number;
}

export interface ProviderCapabilities {
  /** Raw model context window in tokens. */
  contextSize: number;
  /** Effective per-call input-token cap used for analyst sizing/limiter guards. */
  maxInputTokens: number;
  /** Effective per-call input-token cap used by critic prompt guards. */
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
  supportsStrictJsonSchema: boolean;
  /** Published provider/model tokens per minute. */
  tokensPerMinute?: number;
  /** Our tested TPM safety floor; the limiter uses this when present. */
  effectiveTpm?: number;
  /** Published provider/model tokens per day. */
  tokensPerDay?: number;
  /** Pre-call request cap per minute. */
  requestsPerMinute?: number;
  /** Pre-call request cap per provider day. */
  requestsPerDay?: number;
  /** Pre-call request cap per provider month (used where the quota is monthly). */
  requestsPerMonth?: number;
  /** Quota counter scope; providers with per-model quotas set 'model'. */
  quotaScope?: 'provider' | 'model';
  concurrency: number;
  minSpacingMs: number;
  /** True for real providers that have limiter/TPM tracking. */
  managed: boolean;
  managerContextTokens: number;
  managerPromptChars: number;
  managerInputTokens: number;
  /** Adapter chat-mode prompt caps. */
  chatPromptChars?: number;
  morningPromptChars?: number;
  chatTpmBudget?: number;
  /** Manager total system+prompt token cap when the model has a tight TPM floor. */
  managerMaxTotalTokens?: number;
  /** Base provider call timeout for a one-page seat call. */
  seatTimeoutBaseMs: number;
  /** Extra timeout budget per seat page: max(base, perPage × pages). */
  seatTimeoutPerPageMs: number;
  frontrunnerToolCallLimit?: number;
  prefetchToolsOnToolError?: boolean;
  injuryPrefetchCap?: number;
}

export interface ModelCapabilities extends ProviderCapabilities {
  provider: string;
  model: string;
  /** Alias for contextSize. */
  contextTokens: number;
  /** Alias for tools. */
  supportsTools: boolean;
  /** Alias for jsonSchema. */
  supportsJsonSchema: boolean;
}

export interface BaseRequestPolicy {
  defaultTimeoutMs: number;
  toolLoopCallDeadlineMs: number;
}

export interface GeminiRequestPolicy extends BaseRequestPolicy {
  proposerTimeoutCapMs: number;
  proposerCallDeadlineMs: number;
  probeMinOutputTokens: number;
}

export type GroqRequestPolicy = BaseRequestPolicy;

export interface OpenRouterRequestPolicy extends BaseRequestPolicy {
  reasoningTimeoutMs: number;
}

export interface NvidiaRequestPolicy extends BaseRequestPolicy {
  quantTimeoutMs: number;
  marketTimeoutMs: number;
  ultraTimeoutMs: number;
  ultraMinTimeoutMs: number;
  ultraMaxTimeoutMs: number;
  criticMaxTimeoutMs: number;
  defaultNonSlowTimeoutMs: number;
  cleanupReserveMs: number;
  seatOverheadMs: number;
  quantLightningFallbackTimeoutMs: number;
}

export type CohereRequestPolicy = BaseRequestPolicy;
export type CloudflareRequestPolicy = BaseRequestPolicy;

/**
 * Merged request policy shape used after model and role patches are applied.
 * Each provider file spells out every field its adapter reads.
 */
export interface ProviderRequestPolicy extends BaseRequestPolicy {
  proposerTimeoutCapMs?: number;
  proposerCallDeadlineMs?: number;
  probeMinOutputTokens?: number;
  quantTimeoutMs?: number;
  marketTimeoutMs?: number;
  ultraTimeoutMs?: number;
  ultraMinTimeoutMs?: number;
  ultraMaxTimeoutMs?: number;
  criticMaxTimeoutMs?: number;
  defaultNonSlowTimeoutMs?: number;
  cleanupReserveMs?: number;
  seatOverheadMs?: number;
  quantLightningFallbackTimeoutMs?: number;
  reasoningTimeoutMs?: number;
}

export interface ProviderStreamingPolicy {
  firstChunkTimeoutMs: number;
  chunkIdleTimeoutMs: number;
}

export interface ProviderRetryPolicy {
  maxAttempts: number;
  timeoutRetry: boolean;
  formatDowngrade: boolean;
  retry429: boolean;
  retry429MaxWaitMs: number;
  retry429JitterMinMs: number;
  retry429JitterMaxMs: number;
  transientRetry: boolean;
  transientBackoffMs: number;
  transientBackoffKind: 'fixed' | 'gemini_jitter';
  streamTimeoutNoRetry: boolean;
}

export interface ProviderFallbackPolicy {
  aliasFallbackModel?: string;
}

export interface ProviderDailyResetDef {
  name: string;
  timeZone: string;
  description: string;
}

export interface ProposerOutputFloor {
  match: RegExp;
  tokens: number;
}

export interface TimeDerivedWireCap {
  match: RegExp;
  tokens: number;
}

export interface ThinkingRateSeed {
  match?: RegExp;
  tokensPerSecond: number;
}

export interface ProviderSeatOutputPolicy {
  /** Default and probe output cap (max_tokens). Raised families use realMaxOutputTokens and timeDerivedWireCaps instead. */
  seatCapTokens: number;
  /** Approved floor for a proposer seat with hidden thinking. */
  proposerOutputFloor?: ProposerOutputFloor;
  /** Time-derived wire-cap floors for shared-counter streaming seats. */
  timeDerivedWireCaps: ReadonlyArray<TimeDerivedWireCap>;
  /** Model families that use the real model output maximum. */
  raisedOutputCapFamilies: ReadonlyArray<RegExp>;
  /** Use the real model output maximum when the model has a reasoning reserve. */
  raiseWhenReasoningReserve: boolean;
  /** Analyst seats on this provider use the JSON visible-answer default. */
  analystJsonVisibleAnswer: boolean;
  /** Seed rate before the first real measurement. */
  defaultThinkingRate: number;
  /** Ordered model-specific thinking-rate seeds. */
  thinkingRateSeeds: ReadonlyArray<ThinkingRateSeed>;
  /** Groq chat-mode output ceiling. */
  outputCapTokens?: number;
  /** Groq minimum viable output tokens before skipping. */
  minViableOutputTokens?: number;
}

export interface ProviderProfilePatch {
  capabilities?: Partial<ProviderCapabilities>;
  requestPolicy?: Partial<ProviderRequestPolicy>;
  retry?: Partial<ProviderRetryPolicy>;
  fallback?: Partial<ProviderFallbackPolicy>;
  seatOutput?: Partial<ProviderSeatOutputPolicy>;
  defaultThinkingLevel?: ThinkingLevel;
}

export interface RoleModelPatch {
  role: ProfileRoleKey | readonly ProfileRoleKey[];
  match: RegExp;
  patch: ProviderProfilePatch;
}

export interface ModelOutputRule {
  match: RegExp;
  outputProfile: ModelOutputProfile;
}

export interface UnknownModelProfile {
  capabilities: Partial<ProviderCapabilities>;
  outputProfile: ModelOutputProfile;
}

export interface ProviderProfile<P extends ProviderRequestPolicy = ProviderRequestPolicy> {
  id: ProviderProfileId;
  /** True only for the test-only simulated provider. */
  testOnly?: boolean;
  capabilities: ProviderCapabilities;
  unknownModel: UnknownModelProfile;
  /** Exact normalized model id overrides. */
  modelOverrides: Readonly<Record<string, Partial<ProviderCapabilities>>>;
  /** Ordered model output rules; the first match wins. */
  modelOutputProfiles: ReadonlyArray<ModelOutputRule>;
  requestPolicy: P;
  streaming: ProviderStreamingPolicy;
  retry: ProviderRetryPolicy;
  fallback: ProviderFallbackPolicy;
  dailyReset: ProviderDailyResetDef;
  seatOutput: ProviderSeatOutputPolicy;
  rolePatches: Partial<Record<ProfileRoleKey, ProviderProfilePatch>>;
  roleModelPatches: ReadonlyArray<RoleModelPatch>;
}

export interface ResolvedProviderProfile {
  profile: ProviderProfile;
  provider: string;
  model: string;
  capabilities: ModelCapabilities;
  outputProfile: ModelOutputProfile;
  requestPolicy: ProviderRequestPolicy;
  streaming: ProviderStreamingPolicy;
  retry: ProviderRetryPolicy;
  fallback: ProviderFallbackPolicy;
  seatOutput: ProviderSeatOutputPolicy;
  roleKey: ProfileRoleKey;
  defaultThinkingLevel?: ThinkingLevel;
}

export interface SeatTimeoutBudget {
  baseMs: number;
  perPageMs: number;
  pageCount: number;
  timeoutMs: number;
}
