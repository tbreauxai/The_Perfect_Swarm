/**
 * Domain guards for Analyst, Manager and Critic responses plus verdict parsing.
 *
 * Split out of parser/responseGuards.ts (which now re-exports both modules); behaviour is unchanged.
 */

import {
    AnalystResponseSchema,
    ManagerResponseSchema,
    normalizeTrend,
    normalizeInsightType,
    type AnalystResponse,
    type ManagerResponse
} from '../schemas.ts';
import type { VerificationResult } from '../types.ts';
import { parseJsonSafe, parseJsonSafeWithStatus } from './parseJsonSafe.ts';
import {
    extractFirstSentenceSafe,
    normalizeScorecardsArray,
    sanitizeCompilerProposalOddsAndSummary,
    sanitizeMoneylinePriceMoves,
    splitSentencesSafe,
    stripApproximateOdds
} from './normalizationGuards.ts';

/**
 * Domain guard for AnalystResponseSchema: guaranteed zero crashes on worker agent outputs.
 */
export function guardAnalystResponse(input: unknown, role: string = 'Analyst'): AnalystResponse & { analysis?: string; picks?: any[]; scorecards?: any[]; pass?: boolean; criticApproved?: boolean; wageringPass?: boolean; verdict?: string; flags?: string[] } {
    const { data: raw, repaired: parseRepaired, reasoningTraces } = parseJsonSafeWithStatus<any>(input, {});
    let wasRepaired = parseRepaired || raw?._repaired === true;
    let seatEmittedPricing = false;
    const stripSeatText = (value: string): string => {
        const cleaned = stripApproximateOdds(value);
        if (cleaned !== value.trim()) {
            seatEmittedPricing = true;
        }
        return cleaned;
    };
    const isCriticRole = /critic|\brisk\b/i.test(role || '');

    if (isCriticRole) {
        const metadata: Record<string, any> = {};
        if (reasoningTraces && reasoningTraces.length > 0) {
            metadata.reasoningTraces = reasoningTraces;
        }
        const resolvedCriticApproved =
            typeof raw?.criticApproved === 'boolean'
                ? raw.criticApproved
                : (typeof raw?.pass === 'boolean'
                    ? raw.pass
                    : (Array.isArray(raw?.scorecards) && raw.scorecards.length > 0 && typeof raw.scorecards[0]?.verdict === 'string'
                        ? verdictText(raw.scorecards[0].verdict)
                        : (typeof raw?.verdict === 'string' ? verdictText(raw.verdict) : null)));
        if (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof resolvedCriticApproved === 'boolean') {
            const rawVerdict = typeof raw.verdict === 'string' && raw.verdict.trim()
                ? raw.verdict.trim()
                : (typeof raw.analysis === 'string' && raw.analysis.trim()
                    ? raw.analysis.trim()
                    : (typeof raw.summary === 'string' && raw.summary.trim()
                        ? raw.summary.trim()
                        : (typeof raw.feedback === 'string' && raw.feedback.trim()
                            ? raw.feedback.trim()
                            : (resolvedCriticApproved ? 'approve' : 'veto'))));
            const verdictStr = stripSeatText(rawVerdict);
            const feedbackStr = typeof raw.feedback === 'string' && raw.feedback.trim()
                ? stripSeatText(raw.feedback.trim())
                : undefined;
            const flagsList = Array.isArray(raw.flags)
                ? raw.flags.map((f: any) => stripSeatText(String(f))).filter((s: string) => s.length > 0)
                : [];
            if (seatEmittedPricing && !flagsList.includes('seat_emitted_pricing')) {
                flagsList.push('seat_emitted_pricing');
            }
            return {
                insights: verdictStr ? [verdictStr] : [],
                anomalies: flagsList,
                summary: verdictStr,
                pass: resolvedCriticApproved,
                criticApproved: resolvedCriticApproved,
                ...(typeof raw.wageringPass === 'boolean' ? { wageringPass: raw.wageringPass } : {}),
                ...(Array.isArray(raw.scorecards) ? { scorecards: raw.scorecards } : {}),
                verdict: verdictStr,
                ...(feedbackStr ? { feedback: feedbackStr } : {}),
                flags: flagsList,
                ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
                ...(wasRepaired ? { _repaired: true } : {})
            };
        }
        return {
            insights: [],
            anomalies: ['Critic contract violation: missing pass/criticApproved boolean'],
            summary: 'Critic contract violation: missing pass/criticApproved boolean.',
            pass: false,
            criticApproved: false,
            verdict: 'contract_violation',
            flags: ['missing_pass_field'],
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            _repaired: true,
            _placeholder: true
        };
    }

    const isPickLike = (item: any): boolean => Boolean(
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (
            typeof item.pick === 'string' ||
            typeof item.side === 'string' ||
            typeof item.selection === 'string' ||
            typeof item.team === 'string' ||
            typeof item.game === 'string' ||
            typeof item.match === 'string' ||
            typeof item.event_id === 'string' ||
            typeof item.eventId === 'string' ||
            typeof item.row === 'string'
        )
    );
    const sanitizePick = (item: any) => {
        if (item && typeof item === 'object' && (item.odds !== undefined || item.stake !== undefined)) {
            seatEmittedPricing = true;
        }
        const { odds: _odds, stake: _stake, ...rest } = item;
        if (typeof rest.pick === 'string') rest.pick = stripSeatText(rest.pick);
        if (typeof rest.side === 'string') rest.side = stripSeatText(rest.side);
        if (typeof rest.selection === 'string') rest.selection = stripSeatText(rest.selection);
        if (typeof rest.edge === 'string') rest.edge = stripSeatText(rest.edge);
        if (typeof rest.reason === 'string') rest.reason = stripSeatText(rest.reason);
        return rest;
    };

    const formatPickInsight = (p: any): string => {
        const label = p.pick || p.side || p.selection || p.team || p.row || '';
        const game = p.game || p.match || p.event_id || p.eventId || (p.row && label !== p.row ? p.row : '');
        const reasonSuffix = typeof p.reason === 'string' && p.reason.trim() && !String(label).includes(p.reason.trim())
            ? ` — ${p.reason.trim()}`
            : '';
        const rawLabel = game && label ? `${game}: ${label}${reasonSuffix}` : `${String(label || game || JSON.stringify(p))}${reasonSuffix}`;
        return stripSeatText(rawLabel);
    };

    if (Array.isArray(raw) && raw.length > 0 && raw.some(isPickLike)) {
        const sanitizedPicks = raw.filter(isPickLike).map(sanitizePick);
        const pickLabels = sanitizedPicks.map(formatPickInsight).filter(Boolean);
        const analysisText = stripSeatText(pickLabels.join('; '));
        const metadata: Record<string, any> = {};
        if (reasoningTraces && reasoningTraces.length > 0) {
            metadata.reasoningTraces = reasoningTraces;
        }
        return {
            insights: pickLabels,
            anomalies: [],
            summary: `${role} picks: ${analysisText}`,
            analysis: analysisText,
            picks: sanitizedPicks,
            scorecards: [],
            ...(seatEmittedPricing ? { flags: ['seat_emitted_pricing'] } : {}),
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
            _repaired: true
        };
    }

    // Handle minified key compaction aliases if present (ins, ano, sum)
    if (raw && typeof raw === 'object') {
        if (raw.ins !== undefined && raw.insights === undefined) {
            raw.insights = raw.ins;
            wasRepaired = true;
        }
        if (raw.ano !== undefined && raw.anomalies === undefined) {
            raw.anomalies = raw.ano;
            wasRepaired = true;
        }
        if (raw.sum !== undefined && raw.summary === undefined) {
            raw.summary = raw.sum;
            wasRepaired = true;
        }
    }

    let insights: string[] = [];
    if (Array.isArray(raw.insights)) {
        insights = raw.insights.map((s: any) => stripSeatText(String(s))).filter((s: string) => s.length > 0);
    } else if (typeof raw.insights === 'string' && raw.insights.trim().length > 0) {
        const cleaned = stripSeatText(raw.insights.trim());
        if (cleaned) insights = [cleaned];
        wasRepaired = true;
    } else if (Array.isArray(raw.findings)) {
        insights = raw.findings.map((s: any) => stripSeatText(String(s))).filter((s: string) => s.length > 0);
        wasRepaired = true;
    }

    const coerceStringPick = (rawStr: string): Record<string, any> | null => {
        const cleaned = stripSeatText(rawStr).trim();
        if (!cleaned) return null;
        const eventMatch = cleaned.match(/\b([a-z][a-z0-9_-]*-\d+)\b/i);
        const rowMatch = cleaned.match(/\b(R\d+)\b/);
        let pickLabel = cleaned;
        if (eventMatch) {
            const escapedId = eventMatch[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            pickLabel = pickLabel.replace(new RegExp(`^\\s*${escapedId}\\s*[:|\\-–—]?\\s*`, 'i'), '').trim();
        }
        if (!pickLabel) pickLabel = cleaned;
        return sanitizePick({
            ...(eventMatch ? { event_id: eventMatch[1] } : {}),
            ...(rowMatch ? { row: rowMatch[1] } : {}),
            side: pickLabel,
            pick: pickLabel
        });
    };

    let sanitizedObjectPicks = Array.isArray(raw?.picks)
        ? raw.picks
              .map((p: any) => {
                  if (p && typeof p === 'object' && !Array.isArray(p)) return sanitizePick(p);
                  if (typeof p === 'string') {
                      const coerced = coerceStringPick(p);
                      if (coerced) wasRepaired = true;
                      return coerced;
                  }
                  return null;
              })
              .filter((p: any): p is Record<string, any> => p !== null)
        : undefined;

    const rawAnalysisCandidate = [
        raw?.analysis,
        raw?.reason,
        raw?.rationale,
        raw?.conclusion,
        raw?.response,
        raw?.explanation,
        raw?.notes
    ].find((v) => typeof v === 'string' && v.trim().length > 0);

    const rawAnalysis = typeof rawAnalysisCandidate === 'string'
        ? stripSeatText(rawAnalysisCandidate.trim())
        : '';
    const rawScorecards = Array.isArray(raw?.scorecards)
        ? raw.scorecards
        : undefined;

    let isPlaceholder = raw?._placeholder === true;
    if (insights.length === 0 && (!sanitizedObjectPicks || sanitizedObjectPicks.length === 0) && isPickLike(raw)) {
        sanitizedObjectPicks = [sanitizePick(raw)];
    }
    if (insights.length === 0 && sanitizedObjectPicks && sanitizedObjectPicks.length > 0) {
        insights = sanitizedObjectPicks.map(formatPickInsight).filter(Boolean);
        if (rawAnalysis && !insights.includes(rawAnalysis)) {
            insights.unshift(rawAnalysis);
        }
        wasRepaired = true;
    }
    if (insights.length === 0 && rawAnalysis) {
        insights = [rawAnalysis];
        wasRepaired = true;
    }
    if (insights.length === 0) {
        const rawSummaryFallback = typeof raw?.summary === 'string' && raw.summary.trim()
            ? stripSeatText(raw.summary.trim())
            : '';
        const isEmptyParsedObject = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0;
        const isLiteralEmptyJson = typeof input === 'string' && /^\s*(?:\{\s*\}|\[\s*\])\s*$/.test(input);
        const plainTextFallback = !rawSummaryFallback && typeof input === 'string' && (
            !/^\s*[\[{]/.test(input) || (isEmptyParsedObject && !isLiteralEmptyJson)
        )
            ? stripSeatText(input.trim().slice(0, 300))
            : '';
        if (plainTextFallback) {
            insights = [`[${role}] prose: ${plainTextFallback}`];
        } else {
            const fallbackText = rawSummaryFallback || 'unparsed output';
            insights = [`[${role}] ${fallbackText}`];
        }
        wasRepaired = true;
        isPlaceholder = true;
    }
    if (insights.some(i => /fabricated insights for|placeholder insight/i.test(i))) {
        isPlaceholder = true;
    }

    let anomalies: string[] = [];
    if (Array.isArray(raw.anomalies)) {
        anomalies = raw.anomalies.map((s: any) => stripSeatText(String(s))).filter((s: string) => s.length > 0);
    } else if (typeof raw.anomalies === 'string' && raw.anomalies.trim().length > 0 && !/^none$/i.test(raw.anomalies.trim())) {
        const cleaned = stripSeatText(raw.anomalies.trim());
        if (cleaned) anomalies = [cleaned];
        wasRepaired = true;
    }

    let summary = '';
    if (typeof raw.summary === 'string' && raw.summary.trim().length > 0) {
        summary = stripSeatText(raw.summary.trim());
    } else if (rawAnalysis) {
        summary = rawAnalysis;
        wasRepaired = true;
    } else {
        summary = `${role} analytical assessment completed (${insights.length} insight${insights.length === 1 ? '' : 's'}).`;
        wasRepaired = true;
    }
    if (/fabricated insights for/i.test(summary)) {
        isPlaceholder = true;
    }

    const primaryHypothesis = typeof raw?.primaryHypothesis === 'string' && raw.primaryHypothesis.trim().length > 0
        ? raw.primaryHypothesis.trim()
        : undefined;
    const counterHypothesis = typeof raw?.counterHypothesis === 'string' && raw.counterHypothesis.trim().length > 0
        ? raw.counterHypothesis.trim()
        : undefined;

    let sanitizedRecommendation = raw?.recommendation;
    if (sanitizedRecommendation && typeof sanitizedRecommendation === 'object' && !Array.isArray(sanitizedRecommendation)) {
        if (sanitizedRecommendation.odds !== undefined || sanitizedRecommendation.stake !== undefined) {
            seatEmittedPricing = true;
        }
        const { odds: _recOdds, stake: _recStake, ...recRest } = sanitizedRecommendation;
        sanitizedRecommendation = recRest;
    }

    const existingFlags = Array.isArray(raw?.flags) ? raw.flags.map((f: any) => String(f)).filter(Boolean) : [];
    const flags = seatEmittedPricing
        ? Array.from(new Set([...existingFlags, 'seat_emitted_pricing']))
        : existingFlags;

    const metadata: Record<string, any> = {
        ...(raw?.metadata && typeof raw.metadata === 'object' ? raw.metadata : {})
    };
    if (reasoningTraces && reasoningTraces.length > 0 && !metadata.reasoningTraces) {
        metadata.reasoningTraces = reasoningTraces;
    }

    return {
        insights,
        anomalies,
        summary,
        ...(rawAnalysis ? { analysis: rawAnalysis } : {}),
        ...(rawScorecards !== undefined ? { scorecards: rawScorecards } : {}),
        ...(primaryHypothesis ? { primaryHypothesis } : {}),
        ...(counterHypothesis ? { counterHypothesis } : {}),
        ...(raw?.verdict !== undefined ? { verdict: raw.verdict } : {}),
        ...(sanitizedRecommendation !== undefined ? { recommendation: sanitizedRecommendation } : {}),
        ...(sanitizedObjectPicks !== undefined ? { picks: sanitizedObjectPicks } : {}),
        ...(flags.length > 0 ? { flags } : {}),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...(wasRepaired ? { _repaired: true } : {}),
        ...(isPlaceholder ? { _placeholder: true } : {})
    };
}

/**
 * Checks if an analyst report is purely requesting more data without actionable insights.
 */
export function isDataRequest(report: any): boolean {
    if (!report || typeof report !== 'object') return false;
    const textToScan = [
        typeof report.summary === 'string' ? report.summary : '',
        Array.isArray(report.insights) ? report.insights.join(' ') : '',
        typeof report.unstructured === 'string' ? report.unstructured : '',
        typeof report.text === 'string' ? report.text : ''
    ].join(' ');

    const isRequestPattern = /data gathering|need (more )?data|requesting .*context|insufficient/i.test(textToScan);
    if (!isRequestPattern) return false;

    // Check if it contains tool-sourced numbers
    const hasToolNumbers = /[-+]?\d+(\.\d+)?%|[-+]\d{3,}|\b\d+\.\d+\b/.test(textToScan);
    return !hasToolNumbers;
}
