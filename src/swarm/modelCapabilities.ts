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
  /** Effective per-call input-token cap used by the critic/limiter guards. */
  maxInputTokens: number;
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
};

const GROQ_DEFAULTS: CapabilityOverrides = {
  contextSize: 131_072,
  contextTokens: 131_072,
  maxInputTokens: 1_500,
  // Live analyst paging uses the Groq TPM window (7000) as the per-page guard,
  // while critic guards keep the stricter 1500-token seat cap.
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
    concurrency: 2,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 32_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
  },
  mistral: {
    contextSize: 128_000,
    contextTokens: 128_000,
    maxInputTokens: 2_000,
    seatInputTokens: 2_000,
    maxOutputTokens: 1_000,
    maxPromptChars: 7_200,
    maxToolResultChars: 2_800,
    maxToolCalls: 6,
    tools: true,
    jsonSchema: true,
    supportsTools: true,
    supportsJsonSchema: true,
    supportsStrictJsonSchema: true,
    concurrency: 1,
    minSpacingMs: 30_000,
    managed: true,
    managerContextTokens: 8_000,
    managerPromptChars: 32_000,
    managerInputTokens: 2_000,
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
    concurrency: 1,
    minSpacingMs: 3_000,
    managed: true,
    managerContextTokens: 16_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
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
    concurrency: 1,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 16_000,
    managerPromptChars: 32_000,
    managerInputTokens: 6_000,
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
    concurrency: 2,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 16_000,
    managerPromptChars: 32_000,
    managerInputTokens: 8_000,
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
    concurrency: 2,
    minSpacingMs: 0,
    managed: true,
    managerContextTokens: 12_000,
    managerPromptChars: 32_000,
    managerInputTokens: 6_000,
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
  } as CapabilityOverrides,
  'groq::openai/gpt-oss-20b': {
    publishedTokensPerMinute: 8_000,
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

/** Provider defaults as managed limiter configs (existing PROVIDER_LIMITS shape). */
export function buildProviderLimits(): Record<string, ProviderLimitsShape> {
  const out: Record<string, ProviderLimitsShape> = {};
  for (const provider of Object.keys(PROVIDER_DEFAULTS)) {
    const caps = getModelCapabilities(provider);
    out[provider] = {
      concurrency: caps.concurrency,
      minSpacingMs: caps.minSpacingMs,
      ...(caps.tokensPerMinute !== undefined ? { tokensPerMinute: caps.tokensPerMinute } : {}),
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
