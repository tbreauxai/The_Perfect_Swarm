/**
 * Final-pick stake normalization for The_Perfect_Swarm.
 *
 * Pick seats and the Manager return judgment records ({ row, side, confidence, reason, ... })
 * and the pick contract does not require a stake. Downstream parlays still need a positive
 * stake on every surviving pick. This module preserves a model-provided stake when present
 * (with a sanity cap) and otherwise derives a deterministic confidence-scaled stake, so a
 * valid pick or parlay leg never reaches the parlay builder with a missing or zero stake.
 *
 * Portable core: no Node-only APIs.
 */

export interface FinalPickStakeOptions {
  /** Sanity cap on an explicit or derived stake. Default 1000. */
  maxStake?: number;
  /** Stake used for a valid pick with no stake and no usable confidence. Default 1. */
  defaultStake?: number;
  /** Confidence where derived sizing starts scaling above the floor. Default 0.5. */
  minConfidence?: number;
  /** Confidence where derived sizing reaches maxDerivedStake. Default 0.85. */
  maxConfidence?: number;
  /** Smallest derived stake in units. Default 1. */
  minDerivedStake?: number;
  /** Largest derived stake in units. Default 3. */
  maxDerivedStake?: number;
}

const DEFAULTS: Required<FinalPickStakeOptions> = {
  maxStake: 1000,
  defaultStake: 1,
  minConfidence: 0.5,
  maxConfidence: 0.85,
  minDerivedStake: 1,
  maxDerivedStake: 3
};

const STAKE_KEYS = ['stake', 'recommendedStake', 'statedStake', 'stakeUnits', 'units'] as const;

function roundStake(value: number): number {
  return Math.round(value * 100) / 100;
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveOptions(options?: FinalPickStakeOptions): Required<FinalPickStakeOptions> {
  const merged = { ...DEFAULTS, ...(options || {}) };
  return {
    maxStake: Number.isFinite(merged.maxStake) && merged.maxStake > 0 ? merged.maxStake : DEFAULTS.maxStake,
    defaultStake: Number.isFinite(merged.defaultStake) && merged.defaultStake > 0 ? merged.defaultStake : DEFAULTS.defaultStake,
    minConfidence: Number.isFinite(merged.minConfidence) ? merged.minConfidence : DEFAULTS.minConfidence,
    maxConfidence: Number.isFinite(merged.maxConfidence) ? merged.maxConfidence : DEFAULTS.maxConfidence,
    minDerivedStake: Number.isFinite(merged.minDerivedStake) && merged.minDerivedStake > 0 ? merged.minDerivedStake : DEFAULTS.minDerivedStake,
    maxDerivedStake: Number.isFinite(merged.maxDerivedStake) && merged.maxDerivedStake > 0 ? merged.maxDerivedStake : DEFAULTS.maxDerivedStake
  };
}

/**
 * Reads a positive numeric stake from a number or a string such as "2u", "1.5 units" or "$25".
 * Zero, negative and non-numeric values return null so the caller can fall back to sizing.
 */
export function parseStakeValue(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/\d+(?:\.\d+)?/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Normalizes confidence from a 0..1 fraction or a 0..100 percentage to a 0..1 fraction.
 * Returns null for missing, non-positive, or out-of-range values.
 */
export function normalizePickConfidence(raw: unknown): number | null {
  const value = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() ? Number(raw.trim().replace(/%$/, '')) : Number.NaN);
  if (!Number.isFinite(value) || value <= 0) return null;
  const scaled = value > 1 ? value / 100 : value;
  if (scaled <= 0 || scaled > 1) return null;
  return scaled;
}

/**
 * Deterministic confidence-scaled stake in units: 1u at 50% confidence, 3u at 85%+.
 */
export function deriveStakeFromConfidence(
  confidence: number | null,
  options?: FinalPickStakeOptions
): number {
  const cfg = resolveOptions(options);
  const cap = Math.max(cfg.minDerivedStake, Math.min(cfg.maxDerivedStake, cfg.maxStake));
  if (confidence === null) {
    return roundStake(Math.min(cfg.defaultStake, cfg.maxStake));
  }
  const span = Math.max(0.0001, cfg.maxConfidence - cfg.minConfidence);
  const t = Math.min(1, Math.max(0, (confidence - cfg.minConfidence) / span));
  return roundStake(Math.min(cfg.maxStake, cfg.minDerivedStake + t * (cap - cfg.minDerivedStake)));
}

function readExplicitStake(pick: Record<string, any>): number | null {
  for (const key of STAKE_KEYS) {
    const parsed = parseStakeValue(pick[key]);
    if (parsed !== null) return parsed;
  }
  return null;
}

function hasRowReference(value: unknown): boolean {
  if (typeof value === 'string') return /^R\d+$/i.test(value.trim());
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/** True for a surviving wager pick (not a pass/veto placeholder). */
export function isStakeEligiblePick(pick: Record<string, any>): boolean {
  if (
    pick.decision === 'pass' ||
    pick.action === 'pass' ||
    pick.wageringPass === true ||
    pick.pass === true ||
    pick.vetoed === true ||
    pick.rejected === true
  ) {
    return false;
  }
  const verdictStatus = String(pick.verdict || pick.status || '').trim().toLowerCase();
  if (verdictStatus === 'pass' || verdictStatus === 'veto' || verdictStatus === 'vetoed' || verdictStatus === 'rejected') {
    return false;
  }
  if (Array.isArray(pick.legs) && pick.legs.length > 0) return true;
  const label = pick.side ?? pick.pick ?? pick.pickName ?? pick.selection ?? pick.team;
  if (typeof label === 'string' && label.trim().length > 0) return true;
  return (
    hasRowReference(pick.row) ||
    hasRowReference(pick.rowId) ||
    hasRowReference(pick.id)
  );
}

/**
 * Ensures one pick has a positive numeric stake.
 * - Nested `legs[]` are normalized too, so every parlay leg carries its own stake.
 * - Existing `stake` / `recommendedStake` / `statedStake` / `units` values are kept (capped).
 * - Missing, zero or invalid stakes are derived from `confidence` (0..1 or 0..100).
 * - Both `stake` and `recommendedStake` are written for downstream compatibility.
 */
export function normalizePickStake<T>(
  pick: T,
  options?: FinalPickStakeOptions
): T {
  if (!isRecord(pick)) return pick;
  const target = pick as Record<string, any>;
  const cfg = resolveOptions(options);

  if (Array.isArray(target.legs)) {
    for (const leg of target.legs) {
      normalizePickStake(leg, options);
    }
  }

  if (!isStakeEligiblePick(target)) return pick;

  const explicit = readExplicitStake(target);
  const confidence = normalizePickConfidence(
    target.confidence ?? target.winProbability ?? target.estimatedWinProbability
  );
  let stake = explicit !== null
    ? Math.min(explicit, cfg.maxStake)
    : deriveStakeFromConfidence(confidence, options);
  if (!Number.isFinite(stake) || stake <= 0) {
    stake = deriveStakeFromConfidence(confidence, options);
  }
  if (!Number.isFinite(stake) || stake <= 0) {
    stake = Math.min(cfg.defaultStake, cfg.maxStake);
  }
  stake = roundStake(stake);
  target.stake = stake;
  target.recommendedStake = stake;
  return pick;
}

/**
 * Ensures every surviving final pick (and each parlay leg) has a positive stake.
 * No-op for pass results and empty pick lists. Mutates and returns the analysis object.
 */
export function normalizeFinalPickStakes<T>(
  finalAnalysis: T,
  options?: FinalPickStakeOptions
): T {
  if (!isRecord(finalAnalysis)) return finalAnalysis;
  const rep = finalAnalysis as Record<string, any>;
  if (rep.wageringPass === true) return finalAnalysis;
  if (!Array.isArray(rep.picks) || rep.picks.length === 0) return finalAnalysis;
  for (const pick of rep.picks) {
    normalizePickStake(pick, options);
  }
  return finalAnalysis;
}
