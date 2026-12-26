/**
 * Per-seat wire output budget for thinking models.
 *
 * Caller maxTokens is the visible-answer budget. The wire cap adds the hidden
 * thinking reserve for the configured thinking level plus a small JSON safety
 * margin, then bounds the result by the model real/practical maximum.
 */

import {
  classifySeatOutputClass,
  getModelOutputProfile,
  getSeatOutputTokenCap,
  type SeatOutputClass,
} from './capabilityRegistry.ts';

/** Visible-answer room for analyst proposer seats when the caller does not pass a cap. */
export const DEFAULT_VISIBLE_ANSWER_TOKENS = 800;

/** Visible-answer room for JSON-emitting manager/critic/utility seats (largest observed manager output: 837 tokens). */
export const JSON_SEAT_VISIBLE_ANSWER_TOKENS = 4096;

/** Medium-thinking default when no seat config names a level. */
export const DEFAULT_THINKING_LEVEL = 'medium';

/** Per-seat-class visible answer defaults; analyst proposers keep 800 so a2 high is 22,816. */
const SEAT_CLASS_VISIBLE_ANSWER_TOKENS: Record<SeatOutputClass, number> = {
  analyst: DEFAULT_VISIBLE_ANSWER_TOKENS,
  critic: JSON_SEAT_VISIBLE_ANSWER_TOKENS,
  manager: JSON_SEAT_VISIBLE_ANSWER_TOKENS,
  grader: JSON_SEAT_VISIBLE_ANSWER_TOKENS,
  prompt_generator: JSON_SEAT_VISIBLE_ANSWER_TOKENS,
  default: DEFAULT_VISIBLE_ANSWER_TOKENS,
};

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** Per-level multiplier on the model base reasoning reserve. */
export const THINKING_RESERVE_MULTIPLIERS: Record<ThinkingLevel, number> = {
  minimal: 0.5,
  low: 1.0,
  medium: 2.0,
  high: 3.5,
  xhigh: 5.0,
};

/** Extra safety margin so a complete JSON object can finish. */
export const SEAT_OUTPUT_MARGIN_TOKENS: Record<SeatOutputClass, number> = {
  analyst: 512,
  critic: 512,
  manager: 512,
  grader: 128,
  prompt_generator: 256,
  default: 512,
};

export interface SeatOutputCap {
  seatClass: SeatOutputClass;
  thinkingLevel: ThinkingLevel;
  thinkingTokens: number;
  answerTokens: number;
  marginTokens: number;
  cap: number;
  realMaxOutputTokens: number;
  practicalMaxOutputTokens: number;
}

export interface SeatOutputCapOptions {
  visibleAnswerCap?: number;
  thinkingLevel?: ThinkingLevel | string;
  reasoningDisabled?: boolean;
}

export function isOutputProbeRole(role?: string): boolean {
  const r = String(role || '').trim().toLowerCase();
  return r === 'billing-preflight' || r === 'catalog-probe';
}

export function normalizeThinkingLevel(value?: unknown): ThinkingLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const norm = value.trim().toLowerCase();
  if (norm === 'minimal' || norm === 'low' || norm === 'medium' || norm === 'high' || norm === 'xhigh') {
    return norm;
  }
  return undefined;
}

function readConfiguredThinkingLevel(input?: unknown): ThinkingLevel | undefined {
  if (typeof input === 'string') return normalizeThinkingLevel(input);
  const cfg = (input && typeof input === 'object' ? input : {}) as Record<string, any>;
  const raw =
    cfg.thinkingLevel ??
    cfg.thinking_level ??
    cfg.thinkingConfig?.thinkingLevel ??
    cfg.thinkingConfig?.thinking_level ??
    cfg.reasoning_effort ??
    cfg.reasoningEffort ??
    cfg.reasoning?.effort;
  return normalizeThinkingLevel(raw);
}

/** Resolves the configured thinking level from a level string or call config. */
export function resolveThinkingLevel(input?: unknown): ThinkingLevel {
  return readConfiguredThinkingLevel(input) ?? DEFAULT_THINKING_LEVEL;
}

export interface SeatThinkingContext {
  provider?: string;
  model?: string;
  seat?: string;
  role?: string;
}

/**
 * Per-seat default thinking level. a2 Market Proposer on NVIDIA super-vl needs
 * high thinking (21,504 reserve, 22,816 wire cap at 800 visible); a1 Quant
 * Proposer on the NVIDIA lightning fallback also needs high thinking
 * (14,336 reserve on its 4,096 base, 15,648 wire cap at 800 visible). All other
 * unconfigured seats stay at medium. An explicit configured level always wins.
 */
export function resolveSeatThinkingLevel(input?: unknown, context: SeatThinkingContext = {}): ThinkingLevel {
  const explicit = readConfiguredThinkingLevel(input);
  if (explicit) return explicit;
  const provider = String(context.provider || '').trim().toLowerCase();
  const model = String(context.model || '').trim().toLowerCase().replace(/^(?:nvidia|openrouter)\//, '');
  const seat = String(context.seat || '').trim().toLowerCase();
  const role = String(context.role || '').trim().toLowerCase();
  const isQuantSeat = /\ba1\b/.test(seat) || /\bquant\b/.test(seat) || /\bquant\b/.test(role);
  if ((provider === 'nvidia' || provider === 'openrouter') && /lightning/.test(model) && isQuantSeat) {
    return 'high';
  }
  if (provider === 'nvidia' && /super-vl|nemotron-3\.5-super/.test(model)) {
    if (/\ba2\b/.test(seat) || /\bmarket\b/.test(seat) || /\bmarket\b/.test(role)) {
      return 'high';
    }
  }
  return DEFAULT_THINKING_LEVEL;
}

function isRaisedOutputCapFamily(provider: string, model: string): boolean {
  const p = provider.trim().toLowerCase();
  const m = model.trim().toLowerCase();
  if (p === 'gemini') {
    return /^gemini-(?:3\.(?:6|8)|4)(?:[-.]|$)/.test(m);
  }
  if (p === 'nvidia') {
    return /super-vl|nemotron[^/]*super|ultra|550b|lightning/.test(m);
  }
  if (p === 'openrouter') {
    return getModelOutputProfile('openrouter', m).reasoningReserveTokens > 0;
  }
  if (p === 'cloudflare' || p === 'groq') {
    return getModelOutputProfile(p, m).reasoningReserveTokens > 0;
  }
  return false;
}

/** Practical per-call ceiling; raised to real model capacity for the 1M families. */
export function getPracticalMaxOutputTokens(
  provider?: string,
  model?: string,
  role?: string,
  id?: string
): number {
  const profile = getModelOutputProfile(provider, model);
  const rawProvider = String(provider || '').trim().toLowerCase();
  let normModel = String(model || '').trim().toLowerCase();
  if (rawProvider && normModel.startsWith(`${rawProvider}/`)) {
    normModel = normModel.slice(rawProvider.length + 1);
  }
  if (isRaisedOutputCapFamily(rawProvider, normModel)) {
    return profile.realMaxOutputTokens;
  }
  const seatCap = getSeatOutputTokenCap(provider, model, role, id);
  return Math.max(1, Math.min(profile.realMaxOutputTokens, seatCap));
}

/** Reads the caller visible-answer cap without using the Stage 1 wire cap. */
export function resolveVisibleAnswerCap(config?: Record<string, any>): number | undefined {
  const cfg = config || {};
  const marked = Number(cfg.__visibleAnswerCap);
  if (Number.isFinite(marked) && marked > 0) return Math.floor(marked);
  if (cfg.__seatOutputCapApplied === true) return undefined;
  const raw = Number(cfg.maxTokensCap ?? cfg.maxTokens);
  if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  return undefined;
}

export function getSeatOutputCap(
  provider?: string,
  model?: string,
  role?: string,
  id?: string,
  options: SeatOutputCapOptions = {}
): SeatOutputCap {
  const rawProvider = String(provider || '').trim().toLowerCase();
  let normModel = String(model || '').trim().toLowerCase();
  if (rawProvider && normModel.startsWith(`${rawProvider}/`)) {
    normModel = normModel.slice(rawProvider.length + 1);
  }
  const seatClass = classifySeatOutputClass(role, id);
  const profile = getModelOutputProfile(provider, model);
  const practicalMaxOutputTokens = getPracticalMaxOutputTokens(provider, model, role, id);
  const thinkingLevel =
    normalizeThinkingLevel(options.thinkingLevel) ??
    resolveSeatThinkingLevel(undefined, { provider: rawProvider, model: normModel, seat: id, role });
  const multiplier = THINKING_RESERVE_MULTIPLIERS[thinkingLevel];
  const baseReserve = options.reasoningDisabled ? 0 : profile.reasoningReserveTokens;
  const thinkingTokens = Math.ceil(baseReserve * multiplier);
  const marginTokens = baseReserve > 0 ? (SEAT_OUTPUT_MARGIN_TOKENS[seatClass] ?? 512) : 0;
  const rawVisible = Number(options.visibleAnswerCap);
  const jsonFallbackVisible =
    seatClass === 'analyst' && (rawProvider === 'groq' || rawProvider === 'openrouter');
  const answerTokens =
    Number.isFinite(rawVisible) && rawVisible > 0
      ? Math.floor(rawVisible)
      : (jsonFallbackVisible
          ? JSON_SEAT_VISIBLE_ANSWER_TOKENS
          : (SEAT_CLASS_VISIBLE_ANSWER_TOKENS[seatClass] ?? DEFAULT_VISIBLE_ANSWER_TOKENS));
  const bounded = Math.min(
    profile.realMaxOutputTokens,
    practicalMaxOutputTokens,
    thinkingTokens + answerTokens + marginTokens
  );
  return {
    seatClass,
    thinkingLevel,
    thinkingTokens,
    answerTokens,
    marginTokens,
    cap: Math.max(1, Math.floor(bounded)),
    realMaxOutputTokens: profile.realMaxOutputTokens,
    practicalMaxOutputTokens,
  };
}

const observedThinkingRates = new Map<string, number>();
const DEFAULT_OBSERVED_THINKING_TOKENS_PER_SECOND = 64;

function thinkingRateKey(provider?: string, model?: string): string {
  return `${String(provider || '').trim().toLowerCase()}::${String(model || '').trim().toLowerCase()}`;
}

/** Records a measured thinking-token rate from a real streamed attempt. */
export function recordObservedThinkingRate(
  provider: string | undefined,
  model: string | undefined,
  thinkingTokens: number,
  elapsedMs: number
): void {
  if (!Number.isFinite(thinkingTokens) || thinkingTokens <= 0) return;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const rate = thinkingTokens / (elapsedMs / 1000);
  if (!Number.isFinite(rate) || rate <= 0) return;
  observedThinkingRates.set(thinkingRateKey(provider, model), rate);
}

/** Real observed thinking rate when available; measured seat default otherwise. */
export function getObservedThinkingTokensPerSecond(provider?: string, model?: string): number {
  const exact = observedThinkingRates.get(thinkingRateKey(provider, model));
  if (exact && Number.isFinite(exact) && exact > 0) return exact;
  return DEFAULT_OBSERVED_THINKING_TOKENS_PER_SECOND;
}
