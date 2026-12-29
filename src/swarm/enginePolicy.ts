/**
 * Shared engine edge/chalk policy.
 * Keep the single-pick shadow gate and the seat-scoped parlay leg validation
 * on the same price-cap predicate so they cannot drift apart.
 */

export const ML_FAV_MAX_PRICE = -220;
export const ML_FAV_CAP_WAIVER_EDGE = 5;
/** Alias for callers that spell the waiver constant without the R. */
export const ML_FAV_CAP_WAIVE_EDGE = ML_FAV_CAP_WAIVER_EDGE;

/**
 * Moneyline favorite chalk cap: a favorite priced worse (more negative) than
 * -220 is allowed only when its own EV edge is above 5%.
 */
export function isMlFavoritePriceAllowed(
  americanOdds: unknown,
  edgePct: unknown
): boolean {
  const odds = Number(americanOdds);
  if (!Number.isFinite(odds) || odds >= ML_FAV_MAX_PRICE) return true;
  const edge =
    typeof edgePct === 'number'
      ? edgePct
      : edgePct === undefined || edgePct === null || edgePct === ''
        ? NaN
        : Number(edgePct);
  return Number.isFinite(edge) && edge > ML_FAV_CAP_WAIVER_EDGE;
}
