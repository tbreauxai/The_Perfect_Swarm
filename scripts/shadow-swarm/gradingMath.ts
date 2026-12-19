/**
 * Shadow grading math parity with DuelOdds app math.
 *
 * Mirrors DuelOdds/src/math/odds.ts and DuelOdds/src/math/clv.ts (clvPct) at
 * DuelOdds commit 31a6d9e0a3b0bdc0609d57d7e138e9670652ff99, DEVIG_METHOD = 'shin'.
 * Regression-pinned by scripts/shadow-swarm/clvParity.test.ts. If the DuelOdds
 * formulas or DEVIG_METHOD change, update this file and the parity test together.
 */

const finite = (n: unknown): n is number =>
  typeof n === 'number' && Number.isFinite(n);

/** American odds -> decimal odds. Rejects zero, non-finite values, and |odds| < 100. */
export function americanToDecimal(american: number | null | undefined): number | null {
  if (!finite(american) || american === 0 || Math.abs(american) < 100) return null;
  return american > 0 ? 1 + american / 100 : 1 + 100 / Math.abs(american);
}

/** Vig-inclusive implied probability of an American price. */
export function impliedProbability(american: number | null | undefined): number | null {
  const d = americanToDecimal(american);
  return d === null ? null : 1 / d;
}

/** Decimal odds -> American odds. Rejects non-finite values and decimals <= 1. */
export function decimalToAmerican(decimal: number | null | undefined): number | null {
  if (!finite(decimal) || decimal <= 1) return null;
  if (decimal >= 2) return Math.round((decimal - 1) * 100);
  return -Math.round(100 / (decimal - 1));
}

/**
 * Closed-form two-way Shin (z = insider share). q = vig-inclusive implied probs,
 * B = q1 + q2, D = q1 - q2:
 *   z = (B - 1)(D^2 - B) / (B(D^2 - 1)), clamped to [0, 0.5]
 *   p_i = (sqrt(z^2 + 4(1 - z) * q_i^2 / B) - z) / (2(1 - z))
 * Null when B <= 1 (no vig to remove) or any result is non-finite.
 */
export function shinTwoWay(a: number, b: number): [number, number] | null {
  const B = a + b;
  if (!finite(B) || B <= 1) return null;
  const D = a - b;
  const raw = ((B - 1) * (D * D - B)) / (B * (D * D - 1));
  if (!finite(raw)) return null;
  const z = Math.min(0.5, Math.max(0, raw));
  const p = (q: number) =>
    (Math.sqrt(z * z + (4 * (1 - z) * q * q) / B) - z) / (2 * (1 - z));
  const pa = p(a);
  const pb = p(b);
  const s = pa + pb;
  if (!finite(pa) || !finite(pb) || !finite(s) || s <= 0) return null;
  return [pa / s, pb / s];
}

/**
 * Two-way de-vig with DEVIG_METHOD = 'shin', falling back to proportional when
 * B <= 1 or the Shin guard fails. Same logic as DuelOdds devigTwoWay().
 */
export function devigTwoWay(
  americanA: number,
  americanB: number,
): [number, number] | null {
  const a = impliedProbability(americanA);
  const b = impliedProbability(americanB);
  if (a === null || b === null) return null;
  const B = a + b;
  if (!finite(B) || B <= 0) return null;
  const s = shinTwoWay(a, b);
  if (s && (B <= 1 || (s[0] < a && s[1] < b))) return s;
  return [a / B, b / B];
}

/**
 * CLV in percent: (p_close_devig(pick) * d_placed - 1) * 100, with the Shin
 * two-way close and the placed stake-return unit from DuelOdds clvPct().
 * Null when any price is missing or invalid.
 */
export function clvPct(
  placedAmerican: number | null | undefined,
  closeAmericanPick: number | null | undefined,
  closeAmericanOther: number | null | undefined,
  probDelta = 0,
): number | null {
  if (
    placedAmerican == null ||
    closeAmericanPick == null ||
    closeAmericanOther == null
  )
    return null;
  const d = americanToDecimal(Number(placedAmerican));
  const p = devigTwoWay(Number(closeAmericanPick), Number(closeAmericanOther));
  if (d === null || p === null) return null;
  const adjustedProb = Math.min(0.98, Math.max(0.02, p[0] + probDelta));
  const v = (adjustedProb * d - 1) * 100;
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}
