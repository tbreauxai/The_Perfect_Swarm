/**
 * One model capability profile per provider/model.
 *
 * Seat code never hard-codes provider limits. It asks this layer for the
 * profile of the model that sits in the seat and lets the fit layer decide how
 * the seat content reaches that model (as-is, paged, or trimmed).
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

type CapabilityOverrides = Partial<ModelCapabilities>;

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

const PROVIDER_DEFAULTS: Record<string, CapabilityOverrides> = {
  groq: GROQ_DEFAULTS,
  gemini: {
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
  },
  cohere: {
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
  },
  openrouter: {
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
  },
  nvidia: {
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
  },
  cloudflare: {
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
  },
};

/**
 * Model-level overrides keyed by `provider::model`. Provider defaults apply to
 * every model that is not listed here.
 */
const MODEL_OVERRIDES: Record<string, CapabilityOverrides> = {
  'groq::openai/gpt-oss-120b': {
    maxCompletionTokens: 1_500,
    // Published free-tier limit is 8K TPM; the limiter keeps a 7K floor.
    publishedTokensPerMinute: 8_000,
    // Observed key cap is 100 RPD; keep the pre-call model counter below the 429.
    requestsPerDay: 100,
  } as CapabilityOverrides,
  'groq::openai/gpt-oss-20b': {
    publishedTokensPerMinute: 8_000,
    requestsPerDay: 100,
  } as CapabilityOverrides,
  'groq::llama-3.3-70b-versatile': {
    tokensPerMinute: 12_000,
    publishedTokensPerMinute: 12_000,
  } as CapabilityOverrides,
  'groq::qwen/qwen3.8-27b': {
    maxCompletionTokens: 1_500,
  } as CapabilityOverrides,
  'nvidia::nvidia/nemotron-3.5-super-vl-120b-a12b': {
    contextSize: 1_000_000,
    contextTokens: 1_000_000,
  },
  'openrouter::nvidia/nemotron-3.5-lightning:free': {
    contextSize: 1_000_000,
    contextTokens: 1_000_000,
  },
  'gemini::gemini-3.5-flash-lite': {
    contextSize: 1_000_000,
    contextTokens: 1_000_000,
  },
  'gemini::gemini-3.8-flash': {
    contextSize: 1_000_000,
    contextTokens: 1_000_000,
  },
  'gemini::gemini-3.1-flash-lite': {
    contextSize: 1_000_000,
    contextTokens: 1_000_000,
  },
};

/** Extra metadata kept on profiles for limiter compatibility. */
interface InternalOverrides extends CapabilityOverrides {
  publishedTokensPerMinute?: number;
}

const INTERNAL_MODEL_OVERRIDES = MODEL_OVERRIDES as Record<string, InternalOverrides>;

export interface ProviderDailyResetBoundary {
  /** Named boundary, e.g. gemini_pacific_midnight. */
  name: string;
  timeZone: string;
  description: string;
}

/** Real daily reset boundaries per provider (not one shared UTC midnight). */
const PROVIDER_DAILY_RESET_BOUNDARIES: Record<string, { name: string; timeZone: string; description: string }> = {
  // Google AI Studio free-tier RPD resets at midnight Pacific Time.
  gemini: { name: 'pacific_midnight', timeZone: 'America/Los_Angeles', description: 'midnight America/Los_Angeles' },
  groq: { name: 'utc_midnight', timeZone: 'UTC', description: 'midnight UTC' },
  openrouter: { name: 'utc_midnight', timeZone: 'UTC', description: 'midnight UTC' },
  cloudflare: { name: 'utc_midnight', timeZone: 'UTC', description: 'midnight UTC' },
  nvidia: { name: 'utc_midnight', timeZone: 'UTC', description: 'midnight UTC' },
  cohere: { name: 'utc_midnight', timeZone: 'UTC', description: 'midnight UTC' },
};

export function getProviderDailyResetBoundary(provider?: string): ProviderDailyResetBoundary {
  const p = String(provider || '').trim().toLowerCase() || 'default';
  const def = PROVIDER_DAILY_RESET_BOUNDARIES[p] || PROVIDER_DAILY_RESET_BOUNDARIES.groq!;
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
  const base = PROVIDER_DEFAULTS[provider];
  const overrideKey = model ? `${provider}::${model}` : '';
  const override = overrideKey ? INTERNAL_MODEL_OVERRIDES[overrideKey] : undefined;
  const merged: ModelCapabilities = {
    ...DEFAULT_CAPABILITIES,
    ...(base || {}),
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

export interface SeatTimeoutBudget {
  baseMs: number;
  perPageMs: number;
  pageCount: number;
  /** Page-aware provider call timeout: max(base, perPage × pageCount). */
  timeoutMs: number;
}

/** Page-aware seat call timeout budget from the provider/model capability profile. */
export function getSeatTimeoutBudget(provider?: string, model?: string, pageCount?: number): SeatTimeoutBudget {
  const caps = getModelCapabilities(provider, model);
  const rawPages = Number(pageCount);
  const pages = Number.isFinite(rawPages) && rawPages >= 1 ? Math.ceil(rawPages) : 1;
  const baseMs = caps.seatTimeoutBaseMs;
  const perPageMs = caps.seatTimeoutPerPageMs;
  return {
    baseMs,
    perPageMs,
    pageCount: pages,
    timeoutMs: Math.max(baseMs, perPageMs * pages),
  };
}

/** Provider defaults as managed limiter configs (existing PROVIDER_LIMITS shape). */
export function buildProviderLimits(): Record<string, ProviderLimitsShape> {
  const out: Record<string, ProviderLimitsShape> = {};
  for (const provider of Object.keys(PROVIDER_DEFAULTS)) {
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
  for (const [key, override] of Object.entries(INTERNAL_MODEL_OVERRIDES)) {
    if (!key.startsWith('groq::') || typeof override.publishedTokensPerMinute !== 'number') continue;
    out[key.slice('groq::'.length)] = override.publishedTokensPerMinute;
  }
  return out;
}

export function getModelTokensPerMinute(provider?: string, model?: string): number | undefined {
  return getModelCapabilities(provider, model).tokensPerMinute;
}

/** True when the provider/model has a real capability profile (not a test/simulated mock). */
export function hasKnownCapabilityProfile(provider?: string, model?: string): boolean {
  const p = normalizeCapabilityProvider(provider);
  if (!p || !PROVIDER_DEFAULTS[p]) return false;
  if (!model) return true;
  return Boolean(INTERNAL_MODEL_OVERRIDES[`${p}::${normalizeCapabilityModel(p, model)}`]);
}
