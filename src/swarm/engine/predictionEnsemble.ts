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

export interface SeatCalibrationWeight {
    seatRole: string;
    provider: string;
    rawProbability?: number;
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
function extractSeatProbabilityAndEdge(reports: any[]): { prob?: number; edge?: number; citations: number } {
    let prob: number | undefined;
    let edge: number | undefined;
    let citations = 0;

    for (const r of reports || []) {
        if (!r) continue;
        citations += countVerifiedCitations(r);

        if (typeof r === 'object') {
            if (r.scorecard && typeof r.scorecard === 'object') {
                if (typeof r.scorecard.edge === 'number') edge = r.scorecard.edge;
            }
            const side = pickSide(r);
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
                let p = clampProb((r as any)[key]);
                if (!homePerspective && (side === 'away' || side === 'under')) p = 1 - p;
                prob = p;
                break;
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

    return { prob, edge, citations };
}

/**
 * Computes Brier-weighted Bayesian / extremized log-odds probability pooling across all specialist seats.
 */
export function computeCalibratedEnsemble(
    allAnalystReports: any[][],
    analysts: Agent[],
    appId?: string
): CalibratedEnsembleDigest {
    const activeCount = Math.min(allAnalystReports.length, analysts.length);
    const rawSeats: Array<{
        seatRole: string;
        provider: string;
        prob?: number;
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
        const { prob, edge, citations } = extractSeatProbabilityAndEdge(allAnalystReports[i] || []);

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
            edge,
            citations,
            brierSkillScore,
            rawWeight
        });
    }

    const totalRawWeight = rawSeats.reduce((s, x) => s + x.rawWeight, 0) || 1;
    const seatWeights: SeatCalibrationWeight[] = rawSeats.map(s => ({
        seatRole: s.seatRole,
        provider: s.provider,
        rawProbability: s.prob !== undefined ? Number(s.prob.toFixed(4)) : undefined,
        rawEdge: s.edge !== undefined ? Number(s.edge.toFixed(2)) : undefined,
        verifiedCitationsCount: s.citations,
        brierSkillScore: s.brierSkillScore,
        normalizedWeight: Number((s.rawWeight / totalRawWeight).toFixed(4))
    }));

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
            seatWeights
        };
    }

    const probWeightSum = seatsWithProb.reduce((s, x) => s + x.normalizedWeight, 0) || 1;
    let weightedLogOdds = 0;
    let rawMean = 0;
    let weightedEdge = 0;
    let edgeWeightSum = 0;

    for (const s of seatsWithProb) {
        const w = s.normalizedWeight / probWeightSum;
        const p = s.rawProbability;
        weightedLogOdds += w * logit(p);
        rawMean += p / seatsWithProb.length;
    }

    for (const s of seatWeights) {
        if (s.rawEdge !== undefined) {
            weightedEdge += s.rawEdge * s.normalizedWeight;
            edgeWeightSum += s.normalizedWeight;
        }
    }

    // Extremizing factor k > 1 when multiple independent providers agree on the same side of 0.5
    const sameSideCount = seatsWithProb.filter(s =>
        (s.rawProbability >= 0.5 && weightedLogOdds >= 0) ||
        (s.rawProbability < 0.5 && weightedLogOdds < 0)
    ).length;
    const agreementRatio = sameSideCount / seatsWithProb.length;
    const extremizingFactorK = seatsWithProb.length > 1 && agreementRatio >= 0.75
        ? Number((1.0 + Math.min(0.28, (independentProvidersCount - 1) * 0.09 + (agreementRatio - 0.5) * 0.25)).toFixed(3))
        : 1.0;

    const pooledProbability = Number(invLogit(extremizingFactorK * weightedLogOdds).toFixed(4));
    const rawMeanProbability = Number(rawMean.toFixed(4));

    // Compute empirical weighted dispersion for 95% credible band
    let varSum = 0;
    for (const s of seatsWithProb) {
        const w = s.normalizedWeight / probWeightSum;
        const diff = s.rawProbability - pooledProbability;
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
        seatWeights
    };
}

export interface PerRowSeatVote {
    seat: string;
    prob: number;
    weight: number;
}

export interface PerRowEnsembleEstimate {
    key: string;
    eventId: string | null;
    rowId: string | null;
    ensembleProb: number;
    ci95: [number, number];
    seatVotes: PerRowSeatVote[];
    proposingSeats: string[];
    alignedPillars: 0 | 1 | 2 | 3 | 4;
    seatAgreement: number;
    sampleSize: number;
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

export const ensembleSignalKey = (
    eventId: string | null | undefined,
    rowId: string | null | undefined
): string => `${eventId?.trim() || '*'}::${rowId?.trim().toUpperCase() || '*'}`;

function seatPicks(report: any): any[] {
    if (!report || typeof report !== 'object') return [];
    const out: any[] = [];
    if (Array.isArray(report.picks)) out.push(...report.picks);
    if (report.scorecard?.pick) out.push(report.scorecard.pick);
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
        'trueProbability',
        'trueProb',
        'winProbability',
        'win_prob_home',
        'winProbHome',
        'ensembleProb',
        'probability',
        'fairProbability',
        'fairProb'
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
    appId?: string
): PerRowEnsembleDigest {
    const fallback = computeCalibratedEnsemble(allAnalystReports, analysts, appId);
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
                const extracted = pickProbability(pk);
                if (extracted === undefined) continue;
                const parentEvent = r?.eventId ?? r?.event_id ?? null;
                const parentRow = r?.row ?? r?.rowId ?? r?.row_id ?? null;
                const eventIdRaw = pk?.eventId ?? pk?.event_id ?? parentEvent;
                const eventId = typeof eventIdRaw === 'string' && eventIdRaw.trim() ? eventIdRaw.trim() : null;
                const rowId = rowIdOf(pk) ?? rowIdOf({ row: parentRow });
                const key = ensembleSignalKey(eventId, rowId);
                if (seen.has(key)) continue;
                seen.add(key);
                const pillarsRaw = Number(pk?.alignedPillars);
                const alignedPillars = (
                    Number.isFinite(pillarsRaw) ? Math.max(0, Math.min(4, Math.floor(pillarsRaw))) : 0
                ) as 0 | 1 | 2 | 3 | 4;
                const side = pickSide(pk);
                let prob = extracted.prob;
                if (extracted.homePerspective && side === 'away') prob = 1 - prob;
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
            if (v.homePerspective && !v.side && canonicalSide === 'away') p = 1 - p;
            if (canonicalSide && v.side && v.side !== canonicalSide) p = 1 - p;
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
        const seatVotes: PerRowSeatVote[] = alignedVotes.map((v) => ({
            seat: v.seat,
            prob: Number(v.prob.toFixed(4)),
            weight: Number((v.weight / totalWeight).toFixed(4))
        }));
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
            sampleSize: group.votes.length
        };
    }

    return { rows, fallback, totalRows: Object.keys(rows).length };
}
