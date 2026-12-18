/**
 * @file predictionEnsemble.ts
 * @description Brier-Calibrated Bayesian & Extremized Log-Odds Prediction Ensemble Pooler
 * and Citation/Evidence Verification Scorer.
 * Combines numeric probabilities and edges across specialist seats weighted by historical
 * Brier skill, cross-provider diversity, and verified row/metric citations.
 */

import type { Agent } from '../agent.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import { clampProbability as clampProb, logit, invLogit } from '../math/probabilityMath.ts';
import { matchTeamByLabel } from '../tools/injuryAttribution.ts';

export interface SeatCalibrationWeight {
    seatRole: string;
    provider: string;
    /** Picked-side probability when `side` is known; otherwise legacy home/generic perspective. */
    rawProbability?: number;
    pickedProbability?: number;
    side?: string | null;
    homeProbability?: number;
    awayProbability?: number;
    rawEdge?: number;
    verifiedCitationsCount: number;
    brierSkillScore: number;
    normalizedWeight: number;
}

export interface CalibratedEnsembleDigest {
    pooledProbability: number;
    rawMeanProbability: number;
    extremizingFactorK: number;
    confidenceInterval95: [number, number];
    pooledEdgePercent: number;
    independentProvidersCount: number;
    totalVerifiedCitations: number;
    /** Side that `pooledProbability` refers to when seats picked a side. */
    side?: string | null;
    canonicalSide?: string | null;
    homeProbability?: number;
    awayProbability?: number;
    seatWeights: SeatCalibrationWeight[];
}



/**
 * Counts verified row ID citations (`R1..Rn`) and quantitative grounding matches in a seat's report.
 */
export function countVerifiedCitations(reportObj: any): number {
    const text = typeof reportObj === 'string' ? reportObj : JSON.stringify(reportObj || '');
    const rowMatches = text.match(/\bR\d+\b/g) || [];
    const uniqueRows = new Set(rowMatches).size;
    const toolResultMatches = (text.match(/\[Tool Result:/g) || []).length;
    const rawEvidence = typeof reportObj === 'string'
        ? reportObj
        : (typeof reportObj?.toolEvidence === 'string' ? reportObj.toolEvidence : text);
    const toolHeaderMatches = rawEvidence.match(/^\[[A-Z &/]+: (?:(?:nba|nfl|nhl|ncaaf)-\d+|[a-z0-9_-]+@[a-z0-9_-]+|(?:nba|nfl|nhl|ncaaf)-[a-z0-9_-]+)/gim)
        || text.match(/\[[A-Z &/]+: (?:(?:nba|nfl|nhl|ncaaf)-\d+|(?:nba|nfl|nhl|ncaaf)-[a-z0-9_-]+)/gi)
        || [];
    const itemCount = Array.isArray(reportObj?.toolEvidenceItems)
        ? reportObj.toolEvidenceItems.filter((i: any) => i && typeof i.eventId === 'string' && typeof i.summary === 'string' && i.summary.trim()).length
        : 0;
    const uniqueToolHeaders = Math.max(new Set(toolHeaderMatches).size, itemCount);
    const pctOrZMatches = (text.match(/\b(?:z\s*=\s*[-+]?\d+\.\d+|r\s*=\s*[-+]?\d+\.\d+|CI\s*=\s*\[|\d+(?:\.\d+)?%)/gi) || []).length;
    return uniqueRows + toolResultMatches * 2 + uniqueToolHeaders * 2 + Math.min(4, pctOrZMatches);
}

const normalizeSideDirection = (side: unknown): string | null => {
    if (typeof side !== 'string') return null;
    const lower = side.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!lower) return null;
    if (/\bunder\b/.test(lower)) return 'under';
    if (/\bover\b/.test(lower) && !/\bovertime\b/.test(lower)) return 'over';
    if (/\baway\b/.test(lower)) return 'away';
    if (/\bhome\b/.test(lower)) return 'home';
    return lower;
};

const pickSide = (pk: any): string | null => {
    for (const raw of [pk?.side, pk?.pick, pk?.selection, pk?.team, pk?.recommendedSide, pk?.direction]) {
        const normalized = normalizeSideDirection(raw);
        if (normalized) return normalized;
    }
    return null;
};

/**
 * Extracts a numeric probability estimate and edge from an analyst report or scorecard.
 * Confidence is deliberately excluded: it is not a win probability.
 */
function extractSeatProbabilityAndEdge(reports: any[], rowLookup?: EnsembleRowLookup): {
    /** Picked-side probability when `side` is known; otherwise legacy home/generic perspective. */
    prob?: number;
    side?: string | null;
    homeProbability?: number;
    awayProbability?: number;
    edge?: number;
    citations: number;
} {
    let prob: number | undefined;
    let side: string | null = null;
    let homeProbability: number | undefined;
    let awayProbability: number | undefined;
    let edge: number | undefined;
    let citations = 0;

    for (const r of reports || []) {
        if (!r) continue;
        citations += countVerifiedCitations(r);

        if (typeof r === 'object') {
            if (r.scorecard && typeof r.scorecard === 'object') {
                if (typeof r.scorecard.edge === 'number') edge = r.scorecard.edge;
            }
            const reportSide = pickSide(r);
            const scalarFields: Array<[string, boolean]> = [
                ['winProbHome', true],
                ['win_prob_home', true],
                ['probability', false],
                ['fairProbability', false],
                ['fairProb', false],
                ['trueWinProbability', false],
                ['winProbability', false],
                ['trueProbability', false],
                ['trueProb', false],
                ['ensembleProb', false]
            ];
            for (const [key, homePerspective] of scalarFields) {
                if (typeof (r as any)[key] !== 'number') continue;
                const raw = clampProb((r as any)[key]);
                let picked = raw;
                if (homePerspective) {
                    // Normalize explicit home fields to the picked side so a seat pick and
                    // its probability always point at the same side (even if mislabeled).
                    if (reportSide === 'away' || reportSide === 'under') {
                        picked = raw > 0.5 ? raw : 1 - raw;
                    } else if (reportSide === 'home' || reportSide === 'over') {
                        picked = raw >= 0.5 ? raw : 1 - raw;
                    }
                }
                prob = picked;
                side = reportSide;
                homeProbability = undefined;
                awayProbability = undefined;
                if (reportSide === 'home') {
                    homeProbability = picked;
                    awayProbability = Number((1 - picked).toFixed(4));
                } else if (reportSide === 'away') {
                    awayProbability = picked;
                    homeProbability = Number((1 - picked).toFixed(4));
                } else if (homePerspective) {
                    // Explicit home-perspective field with no pick side: keep the home label.
                    homeProbability = raw;
                    awayProbability = Number((1 - raw).toFixed(4));
                }
                break;
            }
            if (prob === undefined) {
                const pickCandidates: any[] = Array.isArray(r.picks) ? [...r.picks] : [];
                if (r.scorecard && typeof r.scorecard === 'object') {
                    if (r.scorecard.pick) pickCandidates.push(r.scorecard.pick);
                    if (Array.isArray(r.scorecard.picks)) pickCandidates.push(...r.scorecard.picks);
                }
                if (Array.isArray(r.scorecards)) {
                    for (const sc of r.scorecards) {
                        if (sc?.pick) pickCandidates.push(sc.pick);
                        if (Array.isArray(sc?.picks)) pickCandidates.push(...sc.picks);
                    }
                }
                for (const pk of pickCandidates) {
                    const extracted = pickProbability(pk) ?? (r.scorecard ? pickProbability(r.scorecard) : undefined);
                    if (!extracted) continue;
                    const pkSide = pickSide(pk) ?? rowSideFromLookup(rowIdOf(pk), rowLookup) ?? reportSide;
                    let picked = clampProb(extracted.prob);
                    if (extracted.homePerspective) {
                        if (pkSide === 'away' || pkSide === 'under') picked = picked > 0.5 ? picked : 1 - picked;
                        else if (pkSide === 'home' || pkSide === 'over') picked = picked >= 0.5 ? picked : 1 - picked;
                    }
                    prob = picked;
                    side = pkSide;
                    homeProbability = undefined;
                    awayProbability = undefined;
                    if (pkSide === 'home') {
                        homeProbability = picked;
                        awayProbability = Number((1 - picked).toFixed(4));
                    } else if (pkSide === 'away') {
                        awayProbability = picked;
                        homeProbability = Number((1 - picked).toFixed(4));
                    } else if (extracted.homePerspective) {
                        homeProbability = clampProb(extracted.prob);
                        awayProbability = Number((1 - clampProb(extracted.prob)).toFixed(4));
                    }
                    break;
                }
            }
            if (typeof r.edge === 'number' && edge === undefined) edge = r.edge;
            if (Array.isArray(r.picks)) continue;
        }

        const str = typeof r === 'string'
            ? r
            : [r.summary, Array.isArray(r.insights) ? r.insights.join(' ') : '']
                .filter((v) => typeof v === 'string' && v.trim())
                .join(' ');
        if (prob === undefined) {
            const probMatch = str.match(/(?:win[_\s]?prob(?:ability)?|true[_\s]?prob(?:ability)?|fair[_\s]?prob(?:ability)?|probability)[:\s"]*([0-9]+(?:\.[0-9]+)?)\s*(%)?/i);
            if (probMatch && probMatch[1]) {
                const raw = parseFloat(probMatch[1]);
                if (Number.isFinite(raw)) {
                    prob = probMatch[2] === '%' || raw > 1 ? clampProb(raw / 100) : clampProb(raw);
                    side = null;
                    homeProbability = undefined;
                    awayProbability = undefined;
                }
            }
        }
        if (edge === undefined) {
            const edgeMatch = str.match(/(?:edge|ev)[:\s"]*([+-]?[0-9]+(?:\.[0-9]+)?)\s*%/i);
            if (edgeMatch && edgeMatch[1]) {
                const parsedEdge = parseFloat(edgeMatch[1]);
                if (Number.isFinite(parsedEdge)) edge = parsedEdge;
            }
        }
    }

    return { prob, side, homeProbability, awayProbability, edge, citations };
}

/**
 * Computes Brier-weighted Bayesian / extremized log-odds probability pooling across all specialist seats.
 */
export function computeCalibratedEnsemble(
    allAnalystReports: any[][],
    analysts: Agent[],
    appId?: string,
    rowLookup?: EnsembleRowLookup
): CalibratedEnsembleDigest {
    const activeCount = Math.min(allAnalystReports.length, analysts.length);
    const rawSeats: Array<{
        seatRole: string;
        provider: string;
        prob?: number;
        side: string | null;
        homeProbability?: number;
        awayProbability?: number;
        edge?: number;
        citations: number;
        brierSkillScore: number;
        rawWeight: number;
    }> = [];

    const providerCounts = new Map<string, number>();
    for (let i = 0; i < activeCount; i++) {
        const p = (analysts[i]?.provider || 'unknown').toLowerCase();
        providerCounts.set(p, (providerCounts.get(p) || 0) + 1);
    }

    for (let i = 0; i < activeCount; i++) {
        const analyst = analysts[i];
        const role = analyst?.role || `Analyst ${i + 1}`;
        const provider = (analyst?.provider || 'unknown').toLowerCase();
        const { prob, side, homeProbability, awayProbability, edge, citations } =
            extractSeatProbabilityAndEdge(allAnalystReports[i] || [], rowLookup);

        // Historical capability/Brier proxy from globalSpecialistProfiler (0.35..0.98)
        const baseSkill = Math.max(0.35, Math.min(0.98, globalSpecialistProfiler.getCapabilityScore(role, undefined, { appId }) || 0.75));
        // Evidence & cross-provider independence boost
        const citationBoost = Math.min(0.20, citations * 0.03);
        const providerFreq = providerCounts.get(provider) || 1;
        const diversityMultiplier = 1 / Math.sqrt(providerFreq);

        const brierSkillScore = Number(Math.min(0.99, baseSkill + citationBoost * 0.5).toFixed(3));
        const rawWeight = (baseSkill + citationBoost) * diversityMultiplier;

        rawSeats.push({
            seatRole: role,
            provider,
            prob,
            side: side ?? null,
            homeProbability,
            awayProbability,
            edge,
            citations,
            brierSkillScore,
            rawWeight
        });
    }

    const totalRawWeight = rawSeats.reduce((s, x) => s + x.rawWeight, 0) || 1;
    const seatWeights: SeatCalibrationWeight[] = rawSeats.map(s => {
        const calculatedHome = s.homeProbability !== undefined
            ? s.homeProbability
            : s.side === 'home' && s.prob !== undefined
                ? s.prob
                : s.side === 'away' && s.prob !== undefined
                    ? 1 - s.prob
                    : undefined;
        const calculatedAway = s.awayProbability !== undefined
            ? s.awayProbability
            : s.side === 'away' && s.prob !== undefined
                ? s.prob
                : s.side === 'home' && s.prob !== undefined
                    ? 1 - s.prob
                    : undefined;
        return {
            seatRole: s.seatRole,
            provider: s.provider,
            rawProbability: s.prob !== undefined ? Number(s.prob.toFixed(4)) : undefined,
            ...(s.prob !== undefined ? { pickedProbability: Number(s.prob.toFixed(4)) } : {}),
            ...(s.side ? { side: s.side } : {}),
            ...(calculatedHome !== undefined ? { homeProbability: Number(calculatedHome.toFixed(4)) } : {}),
            ...(calculatedAway !== undefined ? { awayProbability: Number(calculatedAway.toFixed(4)) } : {}),
            rawEdge: s.edge !== undefined ? Number(s.edge.toFixed(2)) : undefined,
            verifiedCitationsCount: s.citations,
            brierSkillScore: s.brierSkillScore,
            normalizedWeight: Number((s.rawWeight / totalRawWeight).toFixed(4))
        };
    });

    // Pick the canonical side by weight when seats state a side; otherwise keep legacy orientation.
    const directionWeights = new Map<string, number>();
    for (const s of rawSeats) {
        if (!s.side || s.prob === undefined) continue;
        directionWeights.set(s.side, (directionWeights.get(s.side) || 0) + s.rawWeight);
    }
    let canonicalSide: string | null = null;
    let bestDirectionWeight = -1;
    for (const s of rawSeats) {
        if (!s.side || s.prob === undefined) continue;
        const weight = directionWeights.get(s.side) || 0;
        if (weight > bestDirectionWeight) {
            bestDirectionWeight = weight;
            canonicalSide = s.side;
        }
    }

    const totalVerifiedCitations = seatWeights.reduce((s, x) => s + x.verifiedCitationsCount, 0);
    const independentProvidersCount = providerCounts.size;

    const seatsWithProb = seatWeights.filter(
        (s): s is SeatCalibrationWeight & { rawProbability: number } => s.rawProbability !== undefined
    );
    if (seatsWithProb.length === 0) {
        return {
            pooledProbability: 0.5,
            rawMeanProbability: 0.5,
            extremizingFactorK: 1.0,
            confidenceInterval95: [0.42, 0.58],
            pooledEdgePercent: 0,
            independentProvidersCount,
            totalVerifiedCitations,
            ...(canonicalSide ? { side: canonicalSide, canonicalSide } : {}),
            seatWeights
        };
    }

    const alignedProbability = (s: SeatCalibrationWeight & { rawProbability: number }): number => {
        const p = s.rawProbability;
        if (canonicalSide) {
            if (s.side && s.side !== canonicalSide) return 1 - p;
            if (!s.side && (canonicalSide === 'away' || canonicalSide === 'under')) return 1 - p;
        }
        return p;
    };
    const alignedSeats = seatsWithProb.map(s => ({ seat: s, prob: alignedProbability(s) }));
    const probWeightSum = seatsWithProb.reduce((s, x) => s + x.normalizedWeight, 0) || 1;
    let weightedLogOdds = 0;
    let rawMean = 0;
    let weightedEdge = 0;
    let edgeWeightSum = 0;

    for (const { seat, prob } of alignedSeats) {
        const w = seat.normalizedWeight / probWeightSum;
        weightedLogOdds += w * logit(prob);
        rawMean += prob / seatsWithProb.length;
    }

    for (const s of seatWeights) {
        if (s.rawEdge !== undefined) {
            weightedEdge += s.rawEdge * s.normalizedWeight;
            edgeWeightSum += s.normalizedWeight;
        }
    }

    // Extremizing factor k > 1 when multiple independent providers agree on the same side of 0.5
    const sameSideCount = alignedSeats.filter(({ prob }) =>
        (prob >= 0.5 && weightedLogOdds >= 0) ||
        (prob < 0.5 && weightedLogOdds < 0)
    ).length;
    const agreementRatio = sameSideCount / seatsWithProb.length;
    const extremizingFactorK = seatsWithProb.length > 1 && agreementRatio >= 0.75
        ? Number((1.0 + Math.min(0.28, (independentProvidersCount - 1) * 0.09 + (agreementRatio - 0.5) * 0.25)).toFixed(3))
        : 1.0;

    const pooledProbability = Number(invLogit(extremizingFactorK * weightedLogOdds).toFixed(4));
    const rawMeanProbability = Number(rawMean.toFixed(4));

    // Compute empirical weighted dispersion for 95% credible band
    let varSum = 0;
    for (const { seat, prob } of alignedSeats) {
        const w = seat.normalizedWeight / probWeightSum;
        const diff = prob - pooledProbability;
        varSum += w * diff * diff;
    }
    const stdErr = Math.max(0.025, Math.sqrt(varSum / Math.max(1, seatsWithProb.length)));
    const ciLower = Number(Math.max(0.01, pooledProbability - 1.96 * stdErr).toFixed(4));
    const ciUpper = Number(Math.min(0.99, pooledProbability + 1.96 * stdErr).toFixed(4));

    const pooledEdgePercent = edgeWeightSum > 0
        ? Number((weightedEdge / edgeWeightSum).toFixed(2))
        : 0;

    return {
        pooledProbability,
        rawMeanProbability,
        extremizingFactorK,
        confidenceInterval95: [ciLower, ciUpper],
        pooledEdgePercent,
        independentProvidersCount,
        totalVerifiedCitations,
        ...(canonicalSide ? { side: canonicalSide, canonicalSide } : {}),
        ...(canonicalSide === 'home'
            ? { homeProbability: pooledProbability, awayProbability: Number((1 - pooledProbability).toFixed(4)) }
            : canonicalSide === 'away'
                ? { awayProbability: pooledProbability, homeProbability: Number((1 - pooledProbability).toFixed(4)) }
                : {}),
        seatWeights
    };
}

export interface PerRowSeatVote {
    seat: string;
    /** Probability for the side this seat actually picked (`side`). */
    prob: number;
    weight: number;
    side?: string | null;
    homeProbability?: number;
    awayProbability?: number;
}

export interface PerRowEnsembleEstimate {
    key: string;
    eventId: string | null;
    rowId: string | null;
    /** Probability for `canonicalSide` (`side`) when seats picked a side. */
    ensembleProb: number;
    ci95: [number, number];
    seatVotes: PerRowSeatVote[];
    proposingSeats: string[];
    alignedPillars: 0 | 1 | 2 | 3 | 4;
    seatAgreement: number;
    sampleSize: number;
    side?: string | null;
    canonicalSide?: string | null;
    homeProbability?: number;
    awayProbability?: number;
}

export interface PerRowEnsembleDigest {
    rows: Record<string, PerRowEnsembleEstimate>;
    fallback: CalibratedEnsembleDigest;
    totalRows: number;
}

const openProb = (value: unknown): number | undefined => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 && n < 1 ? n : undefined;
};

const rowIdOf = (pk: any): string | null => {
    const raw = pk?.row ?? pk?.rowId ?? null;
    if (typeof raw === 'string' && /^R\d+$/i.test(raw.trim())) return raw.trim().toUpperCase();
    return null;
};

export interface EnsembleRowLookupEntry {
    eventId?: string;
    text?: string;
    sport?: string;
    away?: string;
    home?: string;
}

export type EnsembleRowLookup = ReadonlyMap<string, EnsembleRowLookupEntry>;

function normalizeLookupText(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

function hasLookupToken(text: string, token: string): boolean {
    const normalized = normalizeLookupText(token);
    if (!normalized) return false;
    const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`).test(text);
}

function teamMatchesRowText(teamName: string | undefined, rowText: string): boolean {
    if (!teamName || !rowText) return false;
    const team = normalizeLookupText(teamName);
    const text = normalizeLookupText(rowText);
    if (!team || !text) return false;
    if (hasLookupToken(text, team)) return true;
    const words = team.split(' ').filter(Boolean);
    const mascot = words[words.length - 1];
    if (words.length > 1 && mascot && hasLookupToken(text, mascot)) return true;
    const initials = words.map((word) => word[0]).filter(Boolean).join('');
    if (initials.length >= 2 && hasLookupToken(text, initials)) return true;
    if (initials.length > 3 && hasLookupToken(text, initials.slice(0, 3))) return true;
    const espn = matchTeamByLabel(teamName);
    if (espn) {
        if (espn.abbr && hasLookupToken(text, espn.abbr)) return true;
        if (espn.nickname && hasLookupToken(text, espn.nickname)) return true;
        if (espn.name && hasLookupToken(text, espn.name)) return true;
    }
    return false;
}

function rowSideFromLookup(
    rowId: string | null | undefined,
    rowLookup?: EnsembleRowLookup
): string | null {
    if (!rowId || !rowLookup) return null;
    const entry = rowLookup.get(String(rowId).trim().toUpperCase());
    if (!entry?.text) return null;
    const raw = String(entry.text).trim();
    if (/\bTOT\s+O(?:VER)?\b/i.test(raw) || /(?:^|\s)O\s+\d+(?:\.\d+)?(?:\s*\(|\s*$)/i.test(raw)) return 'over';
    if (/\bTOT\s+U(?:NDER)?\b/i.test(raw) || /(?:^|\s)U\s+\d+(?:\.\d+)?(?:\s*\(|\s*$)/i.test(raw)) return 'under';
    if (/\b(?:over|under|home|away)\b/i.test(raw)) {
        const normalized = normalizeSideDirection(raw);
        if (normalized && ['over', 'under', 'home', 'away'].includes(normalized)) return normalized;
    }
    const homeMatch = teamMatchesRowText(entry.home, raw);
    const awayMatch = teamMatchesRowText(entry.away, raw);
    if (homeMatch && !awayMatch) return 'home';
    if (awayMatch && !homeMatch) return 'away';
    return null;
}

export const ensembleSignalKey = (
    eventId: string | null | undefined,
    rowId: string | null | undefined
): string => `${eventId?.trim() || '*'}::${rowId?.trim().toUpperCase() || '*'}`;

function seatPicks(report: any): any[] {
    if (!report || typeof report !== 'object') return [];
    const out: any[] = [];
    if (Array.isArray(report.picks)) out.push(...report.picks);
    if (report.scorecard?.pick) out.push(report.scorecard.pick);
    if (Array.isArray(report.scorecard?.picks)) out.push(...report.scorecard.picks);
    if (Array.isArray(report.scorecards)) {
        for (const sc of report.scorecards) {
            if (sc?.pick) out.push(sc.pick);
            if (Array.isArray(sc?.picks)) out.push(...sc.picks);
        }
    }
    if (rowIdOf(report)) out.push(report);
    return out;
}

function pickProbability(pk: any): { prob: number; homePerspective: boolean } | undefined {
    for (const key of [
        'trueWinProbability',
        'true_win_probability',
        'winProbability',
        'win_probability',
        'trueProbability',
        'true_probability',
        'trueProb',
        'true_prob',
        'win_prob_home',
        'winProbHome',
        'ensembleProb',
        'probability',
        'fairProbability',
        'fair_probability',
        'fairProb',
        'fair_prob'
    ]) {
        const p = openProb(pk?.[key]);
        if (p !== undefined) return { prob: p, homePerspective: key === 'winProbHome' || key === 'win_prob_home' };
    }
    return undefined;
}

/**
 * Pools each `(eventId, rowId)` across seats in log-odds space. A pick with only
 * an event id falls back to `eventId::*`; a pick with no ids uses `game::*`.
 * The single-scalar digest remains the fallback for reports without row picks.
 */
export function computePerRowCalibratedEnsemble(
    allAnalystReports: any[][],
    analysts: Agent[],
    appId?: string,
    rowLookup?: EnsembleRowLookup
): PerRowEnsembleDigest {
    const fallback = computeCalibratedEnsemble(allAnalystReports, analysts, appId, rowLookup);
    const activeCount = Math.min(allAnalystReports.length, analysts.length);
    const providerCounts = new Map<string, number>();
    for (let i = 0; i < activeCount; i++) {
        const provider = (analysts[i]?.provider || 'unknown').toLowerCase();
        providerCounts.set(provider, (providerCounts.get(provider) || 0) + 1);
    }

    type Vote = {
        seat: string;
        prob: number;
        weight: number;
        alignedPillars: 0 | 1 | 2 | 3 | 4;
        side: string | null;
        homePerspective: boolean;
    };
    const grouped = new Map<string, { eventId: string | null; rowId: string | null; votes: Vote[] }>();

    for (let i = 0; i < activeCount; i++) {
        const analyst = analysts[i];
        const seat = String(analyst?.role || `Analyst ${i + 1}`);
        const provider = (analyst?.provider || 'unknown').toLowerCase();
        const report = allAnalystReports[i] || [];
        const citations = (report as any[]).reduce((sum, r) => sum + countVerifiedCitations(r), 0);
        const baseSkill = Math.max(0.35, Math.min(0.98, globalSpecialistProfiler.getCapabilityScore(seat, undefined, { appId }) || 0.75));
        const citationBoost = Math.min(0.20, citations * 0.03);
        const diversity = 1 / Math.sqrt(providerCounts.get(provider) || 1);
        const weight = (baseSkill + citationBoost) * diversity;

        const seen = new Set<string>();
        for (const r of report as any[]) {
            for (const pk of seatPicks(r)) {
                const extracted = pickProbability(pk) ?? (r?.scorecard ? pickProbability(r.scorecard) : undefined);
                if (extracted === undefined) continue;
                const parentEvent = r?.eventId ?? r?.event_id ?? null;
                const parentRow = r?.row ?? r?.rowId ?? r?.row_id ?? null;
                const rowId = rowIdOf(pk) ?? rowIdOf({ row: parentRow });
                const rowEntry = rowId && rowLookup ? rowLookup.get(rowId) : undefined;
                const eventIdRaw = pk?.eventId ?? pk?.event_id ?? parentEvent ?? rowEntry?.eventId;
                const eventId = typeof eventIdRaw === 'string' && eventIdRaw.trim() ? eventIdRaw.trim() : null;
                const key = ensembleSignalKey(eventId, rowId);
                if (seen.has(key)) continue;
                seen.add(key);
                const pillarsRaw = Number(pk?.alignedPillars);
                const alignedPillars = (
                    Number.isFinite(pillarsRaw) ? Math.max(0, Math.min(4, Math.floor(pillarsRaw))) : 0
                ) as 0 | 1 | 2 | 3 | 4;
                const side = pickSide(pk) ?? rowSideFromLookup(rowId, rowLookup);
                let prob = extracted.prob;
                if (extracted.homePerspective) {
                    // Attribute the value to the picked side consistently even when the
                    // upstream field is labeled winProbHome.
                    if (side === 'away' || side === 'under') prob = prob > 0.5 ? prob : 1 - prob;
                    else if (side === 'home' || side === 'over') prob = prob >= 0.5 ? prob : 1 - prob;
                }
                const group = grouped.get(key) || { eventId, rowId, votes: [] };
                group.votes.push({ seat, prob, weight, alignedPillars, side, homePerspective: extracted.homePerspective });
                grouped.set(key, group);
            }
        }
    }

    const rows: Record<string, PerRowEnsembleEstimate> = {};
    for (const [key, group] of grouped) {
        const totalWeight = group.votes.reduce((sum, v) => sum + v.weight, 0) || 1;
        const directionWeights = new Map<string, number>();
        for (const v of group.votes) {
            if (!v.side) continue;
            directionWeights.set(v.side, (directionWeights.get(v.side) || 0) + v.weight);
        }
        let canonicalSide: string | null = null;
        let bestDirectionWeight = -1;
        for (const v of group.votes) {
            if (!v.side) continue;
            const w = directionWeights.get(v.side) || 0;
            if (w > bestDirectionWeight) {
                bestDirectionWeight = w;
                canonicalSide = v.side;
            }
        }
        const alignedVotes = group.votes.map((v) => {
            let p = v.prob;
            if (canonicalSide && v.side && v.side !== canonicalSide) p = 1 - p;
            else if (
                canonicalSide &&
                !v.side &&
                v.homePerspective &&
                (canonicalSide === 'away' || canonicalSide === 'under')
            ) {
                p = 1 - p;
            }
            return { ...v, prob: p };
        });
        const weightedZ = alignedVotes.reduce((sum, v) => sum + v.weight * logit(v.prob), 0) / totalWeight;
        const ensembleProb = Number(invLogit(weightedZ).toFixed(4));
        const variance = alignedVotes.reduce(
            (sum, v) => sum + v.weight * (logit(v.prob) - weightedZ) ** 2,
            0
        ) / totalWeight;
        const stdErr = Math.max(0.03, Math.sqrt(variance / Math.max(1, alignedVotes.length - 1)));
        const ci95: [number, number] = [
            Number(Math.max(0.01, invLogit(weightedZ - 1.96 * stdErr)).toFixed(4)),
            Number(Math.min(0.99, invLogit(weightedZ + 1.96 * stdErr)).toFixed(4))
        ];
        const sameSide = alignedVotes.filter((v) => {
            if (canonicalSide && v.side) return v.side === canonicalSide;
            return ensembleProb >= 0.5 ? v.prob >= 0.5 : v.prob < 0.5;
        }).length;
        const seatVotes: PerRowSeatVote[] = group.votes.map((v) => {
            const side = v.side;
            const pickedProbability = Number(v.prob.toFixed(4));
            const sideFields = side === 'home'
                ? {
                    homeProbability: pickedProbability,
                    awayProbability: Number((1 - v.prob).toFixed(4))
                }
                : side === 'away'
                    ? {
                        awayProbability: pickedProbability,
                        homeProbability: Number((1 - v.prob).toFixed(4))
                    }
                    : {};
            return {
                seat: v.seat,
                prob: pickedProbability,
                ...(side ? { side } : {}),
                ...sideFields,
                weight: Number((v.weight / totalWeight).toFixed(4))
            };
        });
        const sideFields = canonicalSide === 'home'
            ? {
                homeProbability: ensembleProb,
                awayProbability: Number((1 - ensembleProb).toFixed(4))
            }
            : canonicalSide === 'away'
                ? {
                    awayProbability: ensembleProb,
                    homeProbability: Number((1 - ensembleProb).toFixed(4))
                }
                : {};
        rows[key] = {
            key,
            eventId: group.eventId,
            rowId: group.rowId,
            ensembleProb,
            ci95,
            seatVotes,
            proposingSeats: [...new Set(group.votes.map((v) => v.seat))],
            alignedPillars: Math.max(...group.votes.map((v) => v.alignedPillars)) as 0 | 1 | 2 | 3 | 4,
            seatAgreement: Number((group.votes.length >= 2 ? sameSide / group.votes.length : 0.5).toFixed(4)),
            sampleSize: group.votes.length,
            ...(canonicalSide ? { side: canonicalSide, canonicalSide } : {}),
            ...sideFields
        };
    }

    return { rows, fallback, totalRows: Object.keys(rows).length };
}
