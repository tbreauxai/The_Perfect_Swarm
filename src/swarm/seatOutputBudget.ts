/**
 * Per-seat and per-provider-model output caps and call deadlines.
 *
 * Thinking stays ON for every seat. A cap is:
 *   hidden-thinking reserve for the provider/model
 *   + visible answer budget for the seat job
 *   + safety margin
 * bounded by the model's real maximum output tokens and any tighter provider practical cap.
 */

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

type ModelProfileMatcher = {
  provider: string;
  test: RegExp;
  profile: ModelOutputProfile;
};

const MODEL_OUTPUT_PROFILES: ReadonlyArray<ModelProfileMatcher> = [
  // Gemini 4 always thinks; hidden thinking counts against maxOutputTokens.
  {
    provider: 'gemini',
    test: /gemini-4-helium/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'gemini',
    test: /gemini-4-hydrogen/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'gemini',
    test: /gemini-3\.[68]-flash/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'gemini',
    test: /gemini-3\.[15]-flash-lite/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 2_048, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'gemini',
    test: /gemini-(?:3|4)(?:[-.]|$)/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 16_384 },
  },
  // Cloudflare gpt-oss hides reasoning inside completion tokens; it needs a larger
  // completion cap than a non-reasoning Llama call on the same provider.
  {
    provider: 'cloudflare',
    test: /gpt-oss-120b/,
    profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'cloudflare',
    test: /gpt-oss/,
    profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'cloudflare',
    test: /.*/,
    profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'nvidia',
    test: /super-vl|nemotron-3\.5-super/,
    profile: { realMaxOutputTokens: 131_072, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'nvidia',
    test: /ultra|550b/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 6_144, practicalMaxOutputTokens: 16_384 },
  },
  {
    provider: 'nvidia',
    test: /lightning/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'nvidia',
    test: /nemotron|deepseek-r1|qwq/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'nvidia',
    test: /.*/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
  },
  // Groq gpt-oss is TPM-bound; the existing chat/scorecard practical cap stays 1,500.
  {
    provider: 'groq',
    test: /gpt-oss-120b/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 },
  },
  {
    provider: 'groq',
    test: /gpt-oss-20b/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 2_000 },
  },
  {
    provider: 'groq',
    test: /qwen3\.8-27b/,
    profile: { realMaxOutputTokens: 16_384, reasoningReserveTokens: 1_024, practicalMaxOutputTokens: 1_500 },
  },
  {
    provider: 'groq',
    test: /.*/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 0, practicalMaxOutputTokens: 2_000 },
  },
  {
    provider: 'openrouter',
    test: /nemotron|openrouter\/free|gpt-oss|deepseek|qwq|reason/,
    profile: { realMaxOutputTokens: 65_536, reasoningReserveTokens: 4_096, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'openrouter',
    test: /.*/,
    profile: { realMaxOutputTokens: 32_768, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
  },
  {
    provider: 'cohere',
    test: /.*/,
    profile: { realMaxOutputTokens: 8_192, reasoningReserveTokens: 0, practicalMaxOutputTokens: 8_192 },
  },
];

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
  const p = String(provider || '').trim().toLowerCase();
  let m = String(model || '').trim().toLowerCase();
  if (p && m.startsWith(`${p}/`)) m = m.slice(p.length + 1);
  const match = MODEL_OUTPUT_PROFILES.find((entry) => entry.provider === p && entry.test.test(m));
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
