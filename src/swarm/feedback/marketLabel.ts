/**
 * Market-aware learning labels.
 *
 * The raw graded outcome (win/loss/push) is kept as stored. Alongside it,
 * a market label compares that outcome with the price that was available
 * at pick time: closing line value when supplied, else the expected value
 * from the pick-time odds and fair probability.
 */

export type RawOutcome = 'win' | 'loss' | 'push';
export type PriceQuality = 'good' | 'fair' | 'bad';
export type MarketLabel = `${RawOutcome}_${PriceQuality}_price`;

export interface MarketLabelInput {
    outcome?: string | null;
    /** Already-computed closing line value. Positive = beat the closing price. */
    closingLineValue?: number | string | null;
    /** Pick-time price (American or decimal odds, or an odds-bucket string). */
    priceAtPick?: number | string | null;
    bookOdds?: number | string | null;
    /** Fair probability at pick time [0, 1]. */
    fairProb?: number | null;
    /** Fallback fair probability when fairProb is absent. */
    predictedProbability?: number | null;
    /** Existing valid label, used when re-saving a record. */
    marketLabel?: string | null;
}

export interface MarketLabelResult {
    outcome: RawOutcome | null;
    marketLabel: MarketLabel | null;
    priceQuality: PriceQuality | null;
    /** Numeric learning target [0, 1] for the market-aware label. */
    marketTarget: number | null;
}

export const MARKET_LABEL_TARGETS: Record<MarketLabel, number> = {
    win_good_price: 1.0,
    win_fair_price: 0.9,
    win_bad_price: 0.7,
    push_good_price: 0.6,
    push_fair_price: 0.5,
    push_bad_price: 0.4,
    loss_good_price: 0.3,
    loss_fair_price: 0.1,
    loss_bad_price: 0.0
};

const MARKET_LABEL_RE = /^(win|loss|push)_(good|fair|bad)_price$/;

export function normalizeRawOutcome(outcome: unknown): RawOutcome | null {
    const raw = String(outcome ?? '').trim().toLowerCase();
    if (raw === 'win' || raw === 'won') return 'win';
    if (raw === 'loss' || raw === 'lost') return 'loss';
    if (raw === 'push' || raw === 'pushed' || raw === 'void') return 'push';
    return null;
}

export function isMarketLabel(value: unknown): value is MarketLabel {
    return typeof value === 'string' && MARKET_LABEL_RE.test(value);
}

export function marketTargetFromLabel(label: unknown): number | null {
    if (!isMarketLabel(label)) return null;
    return MARKET_LABEL_TARGETS[label];
}

function finiteNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
}

function oddsToDecimal(value: unknown): number | null {
    let numeric: number;
    if (typeof value === 'number') {
        numeric = value;
    } else if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
        numeric = Number(trimmed);
        // A signed spread such as +3.5 or -4.5 is a line, not an odds price.
        if (/^[+-]/.test(trimmed) && Math.abs(numeric) < 100) return null;
    } else {
        return null;
    }
    if (!Number.isFinite(numeric)) return null;
    if (numeric >= 100) return 1 + numeric / 100;
    if (numeric <= -100) return 1 + 100 / Math.abs(numeric);
    if (numeric > 1 && numeric < 100) return numeric;
    return null;
}

function derivePriceQuality(input: MarketLabelInput): PriceQuality | null {
    const clv = finiteNumber(input.closingLineValue);
    if (clv !== null) {
        if (clv > 0) return 'good';
        if (clv < 0) return 'bad';
        return 'fair';
    }

    const fair = finiteNumber(input.fairProb ?? input.predictedProbability);
    const decimalOdds = oddsToDecimal(input.bookOdds ?? input.priceAtPick);
    if (fair !== null && fair > 0 && fair < 1 && decimalOdds !== null) {
        const edge = fair * decimalOdds - 1;
        if (edge > 0.001) return 'good';
        if (edge < -0.001) return 'bad';
        return 'fair';
    }

    return null;
}

export function deriveMarketLabel(input: MarketLabelInput): MarketLabelResult {
    const outcome = normalizeRawOutcome(input?.outcome);
    if (!outcome) {
        return { outcome: null, marketLabel: null, priceQuality: null, marketTarget: null };
    }

    if (isMarketLabel(input.marketLabel)) {
        const label = input.marketLabel;
        const quality = label.split('_')[1] as PriceQuality;
        return {
            outcome,
            marketLabel: label,
            priceQuality: quality,
            marketTarget: MARKET_LABEL_TARGETS[label]
        };
    }

    const priceQuality = derivePriceQuality(input);
    if (!priceQuality) {
        return { outcome, marketLabel: null, priceQuality: null, marketTarget: null };
    }

    const marketLabel: MarketLabel = `${outcome}_${priceQuality}_price`;
    return {
        outcome,
        marketLabel,
        priceQuality,
        marketTarget: MARKET_LABEL_TARGETS[marketLabel]
    };
}

/** Safe reader for stored payloads; legacy rows without a label return null. */
export function readMarketLabel(payload: unknown): MarketLabel | null {
    if (!payload || typeof payload !== 'object') return null;
    const raw = (payload as any).marketLabel ?? (payload as any).market_label;
    return isMarketLabel(raw) ? raw : null;
}
