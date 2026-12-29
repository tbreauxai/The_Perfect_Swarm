/**
 * Pure port of the DuelOdds engine edge policy used by the shadow pick path.
 * Source of truth: DuelOdds src/math/bucketPolicy.ts and src/utils/aiPickKey.ts.
 * Keep these formulas in step with the engine rather than restating thresholds
 * in prompt text.
 */

export type OddsBucket = 'favorite' | 'underdog';

export function toOddsBucket(americanOdds: number | null | undefined): OddsBucket {
  const n = Number(americanOdds);
  if (Number.isFinite(n) && n < 0 && n !== -100) return 'favorite';
  return 'underdog';
}

export function normalizeBucketMarket(
  market: unknown
): 'moneyline' | 'spread' | 'total' | 'parlay' | 'prop' {
  const s = String(market ?? '').toLowerCase().trim();
  if (s === 'parlay') return 'parlay';
  if (s === 'prop' || s.startsWith('prop:') || s.startsWith('prop_') || s.startsWith('player_')) {
    return 'prop';
  }
  if (s === 'total' || s === 'totals' || s === 'tot' || s === 'ou' || s === 'o/u') return 'total';
  if (s === 'spread' || s === 'spreads' || s === 'spr') return 'spread';
  return 'moneyline';
}

export function baseMinEdgeForMarket(market: unknown, americanOdds?: number | null): number {
  const m = normalizeBucketMarket(market);
  if (m === 'spread' || m === 'total') return 1.5;
  if (m === 'moneyline') {
    return toOddsBucket(americanOdds) === 'favorite' ? 2.5 : 3.5;
  }
  return 3.5;
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

export const DYNAMIC_EDGE_HURDLE_MAX_ADD_PCT = 3.5;
export const DYNAMIC_EDGE_HURDLE_ENVELOPE_START_PCT = 1.5;
export const DYNAMIC_EDGE_HURDLE_ENVELOPE_SLOPE = 0.5;
export const DYNAMIC_EDGE_HURDLE_ENVELOPE_MAX_ADD_PCT = 2.0;

export interface DynamicEdgeHurdleInput {
  baseMinEdgePct?: number | null;
  market?: unknown;
  americanOdds?: number | null;
  devigEnvelopeWidth?: number | null;
  lineupStatus?: string | null;
  goalieStatus?: string | null;
  hoursToStart?: number | null;
}

export interface DynamicEdgeHurdleResult {
  hurdlePct: number;
  baseHurdlePct: number;
  envelopeAddPct: number;
  lineupAddPct: number;
  timeAddPct: number;
  rawAddPct: number;
  cappedAddPct: number;
  bandMaxAddPct: number;
  reasons: string[];
  summary: string;
}

export function computeDynamicEdgeHurdle(
  input: DynamicEdgeHurdleInput = {}
): DynamicEdgeHurdleResult {
  const baseRaw = Number(input.baseMinEdgePct);
  const baseHurdlePct =
    Number.isFinite(baseRaw) && baseRaw > 0
      ? r2(baseRaw)
      : baseMinEdgeForMarket(input.market, input.americanOdds);

  const widthRaw = Number(input.devigEnvelopeWidth);
  const widthPct =
    Number.isFinite(widthRaw) && widthRaw > 0
      ? widthRaw > 1
        ? widthRaw
        : widthRaw * 100
      : 0;
  const envelopeAddPct = r2(
    Math.min(
      DYNAMIC_EDGE_HURDLE_ENVELOPE_MAX_ADD_PCT,
      Math.max(
        0,
        (widthPct - DYNAMIC_EDGE_HURDLE_ENVELOPE_START_PCT) *
          DYNAMIC_EDGE_HURDLE_ENVELOPE_SLOPE
      )
    )
  );

  const lineup = String(input.lineupStatus ?? '').toLowerCase().trim();
  const goalie = String(input.goalieStatus ?? '').toLowerCase().trim();
  const lineupOnlyAddPct =
    lineup === 'unconfirmed' ? 0.75 : lineup === 'projected' ? 0.5 : 0;
  const goalieAddPct =
    goalie === 'backup_projected'
      ? 1.0
      : goalie === 'goalie_unconfirmed'
        ? 0.75
        : 0;
  const lineupAddPct = r2(Math.max(lineupOnlyAddPct, goalieAddPct));

  const hours = Number(input.hoursToStart);
  const timeAddPct =
    !Number.isFinite(hours) || hours <= 0
      ? 0
      : hours >= 24
        ? 0.75
        : hours >= 12
          ? 0.5
          : hours >= 3
            ? 0.25
            : 0;

  const rawAddPct = r2(envelopeAddPct + lineupAddPct + timeAddPct);
  const cappedAddPct = r2(
    Math.min(DYNAMIC_EDGE_HURDLE_MAX_ADD_PCT, Math.max(0, rawAddPct))
  );
  const hurdlePct = r2(baseHurdlePct + cappedAddPct);

  const reasons: string[] = [];
  if (envelopeAddPct > 0) reasons.push('wide_devig_envelope');
  if (goalie === 'backup_projected') reasons.push('backup_goalie');
  else if (goalie === 'goalie_unconfirmed') reasons.push('goalie_unconfirmed');
  if (lineupOnlyAddPct > 0) reasons.push(`lineup_${lineup}`);
  if (timeAddPct > 0) reasons.push('far_from_start');
  if (rawAddPct > DYNAMIC_EDGE_HURDLE_MAX_ADD_PCT) reasons.push('hurdle_capped');

  const parts = [`base ${baseHurdlePct.toFixed(2)}`];
  if (envelopeAddPct > 0) parts.push(`envelope +${envelopeAddPct.toFixed(2)}`);
  if (lineupAddPct > 0) parts.push(`lineup/goalie +${lineupAddPct.toFixed(2)}`);
  if (timeAddPct > 0) parts.push(`time +${timeAddPct.toFixed(2)}`);
  const summary = `Dynamic edge hurdle ${hurdlePct.toFixed(2)}% (${parts.join(
    ', '
  )}; max +${DYNAMIC_EDGE_HURDLE_MAX_ADD_PCT.toFixed(2)})`;

  return {
    hurdlePct,
    baseHurdlePct,
    envelopeAddPct,
    lineupAddPct,
    timeAddPct,
    rawAddPct,
    cappedAddPct,
    bandMaxAddPct: DYNAMIC_EDGE_HURDLE_MAX_ADD_PCT,
    reasons,
    summary,
  };
}

export const SUSPECT_EDGE_PCT = 25;
export const SPREAD_TOTAL_MIN_EDGE = 1.5;
export const SPREAD_TOTAL_MAX_JUICE = -125;
import {
  ML_FAV_MAX_PRICE,
  ML_FAV_CAP_WAIVER_EDGE,
  isMlFavoritePriceAllowed,
} from '../../src/swarm/enginePolicy.ts';
export {
  ML_FAV_MAX_PRICE,
  ML_FAV_CAP_WAIVER_EDGE,
  ML_FAV_CAP_WAIVE_EDGE,
  isMlFavoritePriceAllowed,
} from '../../src/swarm/enginePolicy.ts';

export const ML_FAV_MIN_EDGE = 2.5;
export const ML_DOG_MIN_EDGE = 3.5;
export const ML_DOG_MAX_PRICE = 350;

export type EdgeGateReason =
  | 'edge_below_min'
  | 'juice_too_high'
  | 'price_too_short'
  | 'price_too_long';

export function edgeGate(
  market: unknown,
  americanOdds: unknown,
  edgePct: unknown,
  minEdgeOverridePct?: number
): { pass: true } | { pass: false; reason: EdgeGateReason } {
  const edge = typeof edgePct === 'number' ? edgePct : NaN;
  const odds = Number(americanOdds);
  if (!Number.isFinite(edge) || edge <= 0) return { pass: false, reason: 'edge_below_min' };
  const hasOverride =
    typeof minEdgeOverridePct === 'number' &&
    Number.isFinite(minEdgeOverridePct) &&
    minEdgeOverridePct > 0;
  const m = String(market ?? '').toLowerCase();
  const isMoneyline = m === 'moneyline' || m === 'h2h' || m === 'ml';
  if (!isMoneyline) {
    const minEdge = hasOverride
      ? Math.max(SPREAD_TOTAL_MIN_EDGE, minEdgeOverridePct!)
      : SPREAD_TOTAL_MIN_EDGE;
    if (edge < minEdge) return { pass: false, reason: 'edge_below_min' };
    if (Number.isFinite(odds) && odds < SPREAD_TOTAL_MAX_JUICE) {
      return { pass: false, reason: 'juice_too_high' };
    }
    return { pass: true };
  }
  if (!Number.isFinite(odds) || odds === 0) return { pass: false, reason: 'edge_below_min' };
  const isFavorite = odds < 0 && odds !== -100;
  if (isFavorite) {
    const minEdge = hasOverride
      ? Math.max(ML_FAV_MIN_EDGE, minEdgeOverridePct!)
      : ML_FAV_MIN_EDGE;
    if (edge < minEdge) return { pass: false, reason: 'edge_below_min' };
    if (!isMlFavoritePriceAllowed(odds, edge)) {
      return { pass: false, reason: 'price_too_short' };
    }
    return { pass: true };
  }
  const minEdge = hasOverride
    ? Math.max(ML_DOG_MIN_EDGE, minEdgeOverridePct!)
    : ML_DOG_MIN_EDGE;
  if (edge < minEdge) return { pass: false, reason: 'edge_below_min' };
  if (odds > ML_DOG_MAX_PRICE) return { pass: false, reason: 'price_too_long' };
  return { pass: true };
}
