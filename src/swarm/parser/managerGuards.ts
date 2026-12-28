/**
 * Domain guards for Manager-shaped responses and Critic verdicts.
 *
 * Split out of parser/responseGuards.ts (which now re-exports these modules); behaviour is unchanged.
 */

import {
    ManagerResponseSchema,
    normalizeTrend,
    normalizeInsightType,
    type ManagerResponse
} from '../schemas.ts';
import type { VerificationResult } from '../types.ts';
import { parseJsonSafe, parseJsonSafeWithStatus, parseStrictJsonObject } from './parseJsonSafe.ts';
import {
    extractFirstSentenceSafe,
    normalizeScorecardsArray,
    sanitizeCompilerProposalOddsAndSummary,
    sanitizeMoneylinePriceMoves,
    splitSentencesSafe,
    stripApproximateOdds
} from './normalizationGuards.ts';

/**
 * L44: A manager payload is only usable when it carries actual response content.
 * Valid JSON shells with all-null/empty fields (for example
 * `{ ui_title: null, summary: null, picks: null }`) must be rejected instead of
 * being repaired into a synthetic empty pass.
 */
export function isUsableManagerOutput(input: unknown): boolean {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const raw = input as Record<string, any>;
    const hasText = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
    if (hasText(raw.summary) || hasText(raw.analysis) || hasText(raw.reason) || hasText(raw.verdict)) return true;
    if (Array.isArray(raw.picks)) return true;
    if (Array.isArray(raw.components) && raw.components.length > 0) return true;
    if (Array.isArray(raw.scorecards) && raw.scorecards.length > 0) return true;
    if (Array.isArray(raw.insights) && raw.insights.length > 0) return true;
    if (Array.isArray(raw.recommendations) && raw.recommendations.length > 0) return true;
    if (typeof raw.winProbHome === 'number' && Number.isFinite(raw.winProbHome)) return true;
    if (typeof raw.win_prob_home === 'number' && Number.isFinite(raw.win_prob_home)) return true;
    if (hasText(raw.title) && (hasText(raw.analysis) || hasText(raw.summary))) return true;
    // Generic manager-seat JSON calls (probes, fallback tests, non-synthesis tasks)
    // may use custom fields. They are usable when at least one unknown field carries
    // a real value; a null/empty manager shell still fails the checks above.
    const knownManagerKeys = new Set([
        '_repaired', 'ui_title', 'summary', 'analysis', 'picks', 'wageringPass', 'winProbability',
        'criticApproved', 'pass', 'status', 'reason', 'components', 'scorecards',
        'metadata', 'winProbHome', 'win_prob_home', 'verdict', 'insights',
        'recommendations', 'title'
    ]);
    const hasMeaningfulValue = (value: unknown): boolean => {
        if (value === null || value === undefined) return false;
        if (typeof value === 'string') return value.trim().length > 0;
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0;
        return true;
    };
    return Object.keys(raw).some((key) => !knownManagerKeys.has(key) && hasMeaningfulValue(raw[key]));
}

/**
 * L44: True when raw manager output is malformed JSON or a null/empty shell.
 * Agent.run rejects these before schema repair; synthesis/verification pipelines
 * use this to route to approved-specialist recovery instead of an empty no_play.
 */
/** Wrap a bare Manager JSON array (array input or strict array string) as a manager response. */
export function wrapBareManagerArrayReply(
    input: unknown,
    defaultTitle: string = 'Executive Swarm Synthesis'
): { value: unknown; wrapped: boolean } {
    let candidate = input;
    if (typeof candidate === 'string') {
        let text = candidate.trim();
        const fence = text.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?\s*```$/i);
        if (fence && fence[1]) text = fence[1].trim();
        if (text.startsWith('[') && text.endsWith(']')) {
            try {
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed)) candidate = parsed;
            } catch {
                // Not a complete bare JSON array; keep the original input.
            }
        }
    }
    if (!Array.isArray(candidate)) return { value: input, wrapped: false };
    return {
        value: {
            ui_title: defaultTitle,
            picks: candidate,
            components: [],
            _repaired: true
        },
        wrapped: true
    };
}

export function isMalformedManagerSynthesisOutput(input: unknown): boolean {
    if (typeof input === 'string') {
        const wrapped = wrapBareManagerArrayReply(input);
        if (wrapped.wrapped) return !isUsableManagerOutput(wrapped.value);
        return !parseStrictJsonObject(input).ok;
    }
    if (Array.isArray(input)) {
        return !isUsableManagerOutput(wrapBareManagerArrayReply(input).value);
    }
    if (!input || typeof input !== 'object') return true;
    return !isUsableManagerOutput(input);
}

/** Deterministically builds Manager UI components when the model returns data fields only. */
export function hydrateManagerComponents(raw: any): ManagerResponse['components'] {
    const components: ManagerResponse['components'] = [];
    const picks = Array.isArray(raw?.picks) ? raw.picks : [];
    if (picks.length > 0) {
        const insights = picks.slice(0, 8).map((p: any) => {
            const row = p?.row ? `[${p.row}] ` : '';
            const side = p?.side || p?.pickName || p?.pick || p?.selection || '';
            const reason = p?.reason || (Array.isArray(p?.reasons) ? p.reasons[0] : '') || '';
            return {
                type: 'success' as const,
                message: `${row}${side}${reason ? ` — ${reason}` : ''}`.trim().slice(0, 400) || 'Pick',
            };
        });
        components.push({
            id: 'manager-picks',
            type: 'InsightList',
            props: { title: 'Recommended Picks', insights },
        });
    }
    const summary = typeof raw?.summary === 'string'
        ? raw.summary.trim()
        : (typeof raw?.analysis === 'string' ? raw.analysis.trim() : '');
    if (summary) {
        components.push({
            id: 'manager-summary',
            type: 'InsightList',
            props: {
                title: 'Synthesis',
                insights: [{ type: 'info' as const, message: summary.slice(0, 400) }],
            },
        });
    }
    const scorecards = Array.isArray(raw?.scorecards) ? raw.scorecards : [];
    if (scorecards.length > 0) {
        components.push({
            id: 'manager-scorecards',
            type: 'InsightList',
            props: {
                title: 'Seat Scorecards',
                insights: scorecards.slice(0, 8).map((sc: any) => ({
                    type: 'info' as const,
                    message: `${String(sc?.seat || 'seat')}: ${String(sc?.verdict || 'review')}${sc?.notes ? ` — ${String(sc.notes)}` : ''}`.slice(0, 400),
                })),
            },
        });
    }
    if (components.length === 0) {
        components.push({
            id: 'default-insight-list',
            type: 'InsightList',
            props: {
                title: 'Synthesis Findings',
                insights: [{ type: 'info' as const, message: summary || raw?.ui_title || 'Swarm analysis completed successfully.' }],
            },
        });
    }
    return components;
}

/**
 * Domain guard for ManagerResponseSchema: guaranteed valid Generative UI schema.
 */
export function guardManagerResponse(input: unknown, defaultTitle: string = 'Executive Swarm Synthesis'): ManagerResponse {
    const wrappedArray = wrapBareManagerArrayReply(input, defaultTitle);
    const { data: raw, repaired: parseRepaired, reasoningTraces } = parseJsonSafeWithStatus<any>(wrappedArray.value, {});
    let wasRepaired = parseRepaired || wrappedArray.wrapped || raw?._repaired === true;

    if (reasoningTraces && reasoningTraces.length > 0 && raw && typeof raw === 'object') {
        raw.metadata = {
            ...(raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}),
            reasoningTraces
        };
    }

    // Handle minified key compaction aliases if present (tit, sum, cmp, met, rec, md)
    if (raw && typeof raw === 'object') {
        if (raw.tit !== undefined && raw.ui_title === undefined) {
            raw.ui_title = raw.tit;
            wasRepaired = true;
        }
        if (raw.sum !== undefined && raw.summary === undefined) {
            raw.summary = raw.sum;
            wasRepaired = true;
        }
        if (raw.cmp !== undefined && raw.components === undefined) {
            raw.components = raw.cmp;
            wasRepaired = true;
        }
        if (raw.met !== undefined && raw.metrics === undefined) {
            raw.metrics = raw.met;
            wasRepaired = true;
        }
        if (raw.rec !== undefined && raw.recommendations === undefined) {
            raw.recommendations = raw.rec;
            wasRepaired = true;
        }
        if (raw.md !== undefined && raw.metadata === undefined) {
            raw.metadata = raw.md;
            wasRepaired = true;
        }
    }

    if (raw && typeof raw === 'object' && raw.winProbability === undefined) {
        const alias = [raw.win_probability, raw.parlayWinProbability, raw.parlay_win_probability, raw.probability]
            .find((value) => value !== undefined && value !== null && value !== '');
        if (alias !== undefined) raw.winProbability = alias;
    }

    const normalizedScorecards = Array.isArray(raw?.scorecards)
        ? normalizeScorecardsArray(raw.scorecards)
        : undefined;
    if (normalizedScorecards && raw && typeof raw === 'object') {
        raw.scorecards = normalizedScorecards;
    }

    const resolvedCriticApproved = typeof raw?.criticApproved === 'boolean'
        ? raw.criticApproved
        : (Array.isArray(normalizedScorecards)
            ? (() => {
                const criticCards = normalizedScorecards.filter(
                    (sc: any) => sc && typeof sc === 'object' && /critic|\brisk\b/i.test(String(sc.seat || sc.role || ''))
                );
                if (criticCards.length === 0) return undefined;
                if (criticCards.some((sc: any) => /^(?:veto|vetoed|reject|rejected|fail|failed)$/i.test(String(sc.verdict || '').trim()))) {
                    return false;
                }
                if (criticCards.some((sc: any) => /^(?:approve|approved|pass|passed|accept|partial)$/i.test(String(sc.verdict || '').trim()))) {
                    return true;
                }
                return undefined;
            })()
            : undefined);

    if (raw && typeof raw === 'object' && !Array.isArray(raw) && (raw.components === undefined || raw.components === null || (Array.isArray(raw.components) && raw.components.length === 0))) {
        raw.components = hydrateManagerComponents(raw);
    }
    const parsed = ManagerResponseSchema.safeParse(raw);

    if (parsed.success) {
        const rawAnalysisVal = typeof raw?.analysis === 'string' && raw.analysis.trim().length > 0
            ? sanitizeMoneylinePriceMoves(stripApproximateOdds(raw.analysis.trim(), { allowExactOdds: true }))
            : undefined;
        const explicitSummaryVal = typeof parsed.data.summary === 'string' && parsed.data.summary.trim().length > 0
            ? sanitizeMoneylinePriceMoves(stripApproximateOdds(parsed.data.summary.trim(), { allowExactOdds: true }))
            : undefined;
        const resolvedSummaryVal = explicitSummaryVal || (rawAnalysisVal ? extractFirstSentenceSafe(rawAnalysisVal, 220) : undefined);
        const cleanedData: ManagerResponse = {
            ...parsed.data,
            ...(resolvedSummaryVal ? { summary: resolvedSummaryVal } : {}),
            ...(rawAnalysisVal ? { analysis: rawAnalysisVal } : {}),
            ...(Array.isArray(raw?.picks) ? { picks: raw.picks } : {}),
            ...(Array.isArray(normalizedScorecards) ? { scorecards: normalizedScorecards } : {}),
            ...(typeof raw?.pass === 'boolean' ? { pass: raw.pass } : {}),
            ...(typeof resolvedCriticApproved === 'boolean' ? { criticApproved: resolvedCriticApproved } : {}),
            ...(typeof raw?.wageringPass === 'boolean' ? { wageringPass: raw.wageringPass } : {}),
            components: parsed.data.components.map((comp) => {
                if (comp.type === 'InsightList') {
                    return {
                        ...comp,
                        props: {
                            ...comp.props,
                            insights: comp.props.insights.map((ins) => ({
                                ...ins,
                                message: sanitizeMoneylinePriceMoves(stripApproximateOdds(ins.message, { allowExactOdds: true }))
                            }))
                        }
                    };
                }
                return comp;
            })
        } as ManagerResponse;
        sanitizeCompilerProposalOddsAndSummary(cleanedData);
        if (!wasRepaired) return cleanedData;
        return {
            ...cleanedData,
            _repaired: true
        };
    }

    const isCleanBettingContract = Boolean(
        !parseRepaired &&
        raw &&
        typeof raw === 'object' &&
        !Array.isArray(raw) &&
        typeof raw.analysis === 'string' &&
        raw.analysis.trim().length > 0 &&
        Array.isArray(raw.picks)
    );
    wasRepaired = !isCleanBettingContract;

    // Synthesize valid Manager UI from whatever data is present
    const title = typeof raw.ui_title === 'string' && raw.ui_title.trim().length > 0
        ? raw.ui_title.trim()
        : defaultTitle;

    const rawAnalysis = typeof raw?.analysis === 'string' && raw.analysis.trim().length > 0
        ? stripApproximateOdds(raw.analysis.trim(), { allowExactOdds: true })
        : undefined;

    const rawSummaryExplicit = typeof raw.summary === 'string' && raw.summary.trim().length > 0
        ? stripApproximateOdds(raw.summary.trim(), { allowExactOdds: true })
        : undefined;
    const summary = (() => {
        if (rawSummaryExplicit && rawSummaryExplicit !== rawAnalysis) {
            return rawSummaryExplicit;
        }
        if (rawAnalysis) {
            const sentences = splitSentencesSafe(rawAnalysis);
            if (sentences.length >= 2) {
                return extractFirstSentenceSafe(rawAnalysis, 220);
            }
            return rawAnalysis;
        }
        return rawSummaryExplicit;
    })();

    const components: ManagerResponse['components'] = [];

    // If components array exists and has valid elements, salvage them
    if (Array.isArray(raw.components)) {
        for (let idx = 0; idx < raw.components.length; idx++) {
            const comp = raw.components[idx];
            if (comp && typeof comp === 'object' && comp.type && comp.props) {
                if (comp.type === 'MetricCard' && comp.props.title && comp.props.value) {
                    components.push({
                        id: comp.id || `metric-${idx}`,
                        type: 'MetricCard',
                        props: {
                            title: String(comp.props.title),
                            value: String(comp.props.value),
                            subtitle: comp.props.subtitle ? String(comp.props.subtitle) : undefined,
                            trend: normalizeTrend(comp.props.trend)
                        }
                    });
                } else if (comp.type === 'InsightList' && comp.props.title && Array.isArray(comp.props.insights)) {
                    components.push({
                        id: comp.id || `insights-${idx}`,
                        type: 'InsightList',
                        props: {
                            title: String(comp.props.title),
                            insights: comp.props.insights.map((ins: any) => ({
                                type: normalizeInsightType(ins.type),
                                message: String(ins.message || ins)
                            }))
                        }
                    });
                } else if (comp.type === 'DataTable' && comp.props.title && Array.isArray(comp.props.columns) && Array.isArray(comp.props.rows)) {
                    components.push({
                        id: comp.id || `table-${idx}`,
                        type: 'DataTable',
                        props: {
                            title: String(comp.props.title),
                            columns: comp.props.columns,
                            rows: comp.props.rows
                        }
                    });
                }
            }
        }
    }

    // If no valid components could be salvaged, construct an InsightList component without duplicating full analysis verbatim
    if (components.length === 0) {
        const insightsList = Array.isArray(raw.insights) && raw.insights.length > 0
            ? raw.insights.map((i: any) => ({ type: 'info' as const, message: String(i) }))
            : (() => {
                if (Array.isArray(raw?.picks) && raw.picks.length > 0) {
                    const pickBullets = raw.picks
                        .map((p: any) => {
                            if (!p || typeof p !== 'object') return '';
                            const row = p.row ? `[${p.row}] ` : '';
                            const side = p.side || p.pickName || p.pick || p.selection || '';
                            const reason = p.reason || (Array.isArray(p.reasons) ? p.reasons[0] : '') || '';
                            return `${row}${side}${reason ? ` — ${reason}` : ''}`.trim();
                        })
                        .filter(Boolean);
                    if (pickBullets.length > 0) {
                        return pickBullets.map((msg: string) => ({ type: 'success' as const, message: msg }));
                    }
                }
                if (rawAnalysis) {
                    const sentences = splitSentencesSafe(rawAnalysis);
                    if (sentences.length > 1) {
                        return sentences.slice(1).map((msg) => ({ type: 'info' as const, message: msg }));
                    }
                }
                const fallbackMsg =
                    summary ||
                    rawAnalysis ||
                    (typeof input === 'string'
                        ? String(input).slice(0, 500)
                        : input && Object.keys(input).length > 0
                            ? JSON.stringify(input)
                            : 'Swarm analysis completed successfully.');
                return [{ type: 'info' as const, message: fallbackMsg }];
            })();

        components.push({
            id: 'default-insight-list',
            type: 'InsightList',
            props: {
                title: 'Synthesis Findings',
                insights: insightsList
            }
        });
    }

    const finalMetadata = raw && typeof raw === 'object' && raw.metadata && typeof raw.metadata === 'object' && Object.keys(raw.metadata).length > 0
        ? raw.metadata
        : undefined;

    const result = {
        ui_title: title,
        ...(summary ? { summary } : {}),
        ...(rawAnalysis ? { analysis: rawAnalysis } : (summary ? { analysis: summary } : {})),
        components,
        ...(finalMetadata ? { metadata: finalMetadata } : {}),
        ...(raw && Array.isArray(raw.picks) ? { picks: raw.picks } : {}),
        ...(Array.isArray(normalizedScorecards) ? { scorecards: normalizedScorecards } : {}),
        ...(raw && typeof raw.pass === 'boolean' ? { pass: raw.pass } : {}),
        ...(typeof resolvedCriticApproved === 'boolean' ? { criticApproved: resolvedCriticApproved } : {}),
        ...(raw && typeof raw.wageringPass === 'boolean' ? { wageringPass: raw.wageringPass } : {}),
        ...(raw && raw.winProbability !== undefined ? { winProbability: raw.winProbability } : {}),
        ...(raw && raw.status ? { status: raw.status } : {}),
        ...(raw && raw.reason ? { reason: raw.reason } : {}),
        ...(wasRepaired ? { _repaired: true } : {})
    } as ManagerResponse;
    return sanitizeCompilerProposalOddsAndSummary(result);
}

/**
 * Mask sensitive API keys and tokens from log output before emitting a console warning.
 */
export function redactForLog(value: unknown): string {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    return text
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
        .replace(/\b(?:sk-or-v1-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{20,}|nvapi-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z-_]{20,}|eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){1,})\b/gi, '[REDACTED]')
        .replace(/\b(?:[A-Fa-f0-9]{32,}|[A-Za-z0-9+/=_-]{32,})\b/g, '[REDACTED]');
}

function asString(value: unknown): string {
    if (typeof value === 'string') return value.trim();
    if (value === null || value === undefined) return '';
    return String(value).trim();
}

function toBooleanLike(value: unknown): boolean | null {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true') return true;
        if (normalized === 'false') return false;
    }
    return null;
}

export function verdictText(value: unknown): boolean | null {
    if (typeof value !== 'string') return null;
    const normalized = value.trim().toLowerCase();
    if (normalized === 'pass' || normalized === 'approve' || normalized === 'approved' || normalized === 'accept') return true;
    if (normalized === 'fail' || normalized === 'veto' || normalized === 'vetoed' || normalized === 'reject' || normalized === 'rejected') return false;
    return null;
}

export function readVerdict(obj: unknown): { pass: boolean | null; feedback: string; parseFailed: boolean; reason?: string } {
    if (!obj || typeof obj !== 'object') {
        return { pass: null, feedback: 'Critic output missing pass field.', parseFailed: true, reason: 'not object' };
    }

    const source = obj as any;
    const issuesText = Array.isArray(source.issues) ? source.issues.map((item: unknown) => String(item)).join('; ') : '';
    const feedbackText = asString(source.feedback || source.reason || issuesText || '');

    if (source.verifiable !== undefined) {
        const verifiable = toBooleanLike(source.verifiable);
        if (verifiable === false) {
            return {
                pass: false,
                feedback: issuesText || feedbackText || 'Critic could not verify the proposal.',
                parseFailed: false,
                reason: 'verifiable:false'
            };
        }
        if (verifiable === true) {
            // Verifiable means it could audit, not that it passed.
        }
    }

    const directKeys = ['criticApproved', 'pass', 'passed', 'approved'] as const;
    const hasTopLevelBooleanKey = directKeys.some((k) => k in source);
    if (Array.isArray(source.scorecards) && !hasTopLevelBooleanKey) {
        const blacklistedPass = source.scorecards.some((card: any) => card && typeof card === 'object' && verdictText(card.verdict) === true);
        if (blacklistedPass) {
            return {
                pass: false,
                feedback: feedbackText || issuesText || '',
                parseFailed: true,
                reason: 'scorecards verdict pass'
            };
        }
    }

    for (const key of directKeys) {
        if (key in source) {
            const value = source[key];
            const boolValue = toBooleanLike(value);
            if (boolValue !== null) {
                return {
                    pass: boolValue,
                    feedback: feedbackText || '',
                    parseFailed: false,
                    reason: `direct ${key}`
                };
            }
            return {
                pass: false,
                feedback: feedbackText || `Critic output had an invalid ${key} value.`,
                parseFailed: true,
                reason: `invalid ${key}`
            };
        }
    }

    if ('verdict' in source) {
        const verdictValue = verdictText(source.verdict);
        if (verdictValue !== null) {
            return {
                pass: verdictValue,
                feedback: feedbackText || '',
                parseFailed: false,
                reason: 'verdict'
            };
        }
        return {
            pass: false,
            feedback: feedbackText || 'Critic output had an invalid verdict value.',
            parseFailed: true,
            reason: 'invalid verdict'
        };
    }

    for (const key of ['verification', 'result', 'critic'] as const) {
        if (!(key in source)) continue;
        const nested = source[key];
        if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
            continue;
        }

        const nestedKeys = Object.keys(nested);
        if (nestedKeys.some(child => child === 'pass' || child === 'passed' || child === 'approved' || child === 'verdict')) {
            const nestedResult = readVerdict(nested);
            if (nestedResult.pass !== null) {
                return {
                    pass: nestedResult.pass,
                    feedback: feedbackText || nestedResult.feedback || '',
                    parseFailed: nestedResult.parseFailed,
                    reason: `nested ${key}`
                };
            }
        }

        const nestedDepth = nestedKeys.some(child => nested[child] && typeof nested[child] === 'object');
        if (nestedDepth) {
            return {
                pass: false,
                feedback: feedbackText || 'Critic output nested verdict too deeply.',
                parseFailed: true,
                reason: `nested ${key} depth`
            };
        }
    }

    if (source.verifiable !== undefined && toBooleanLike(source.verifiable) === true) {
        return {
            pass: false,
            feedback: 'Critic output missing pass field.',
            parseFailed: true,
            reason: 'verifiable:true without verdict'
        };
    }

    if (Object.keys(source).length === 0) {
        return {
            pass: false,
            feedback: 'Critic returned an empty object.',
            parseFailed: true,
            reason: 'empty object'
        };
    }

    return {
        pass: false,
        feedback: 'Critic output missing pass field.',
        parseFailed: true,
        reason: 'missing pass field'
    };
}

/**
 * Domain guard for Critic VerificationResult: guaranteed boolean pass/fail and feedback string.
 */
export function guardVerificationResult(input: unknown): VerificationResult {
    if (typeof input === 'object' && input !== null) {
        const verdict = readVerdict(input);
        return {
            pass: verdict.pass === true,
            feedback: verdict.feedback || '',
            ...(verdict.parseFailed ? { parseFailed: true } : {})
        };
    }

    const text = typeof input === 'string' ? input : JSON.stringify(input);
    const trimmed = text.trim();

    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') {
                const verdict = readVerdict(parsed);
                return {
                    pass: verdict.pass === true,
                    feedback: verdict.feedback || '',
                    ...(verdict.parseFailed ? { parseFailed: true } : {})
                };
            }
        } catch {
            // continue
        }
    }

    if (text.includes('{')) {
        const parsed = parseJsonSafe<any>(text, null);
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) {
            const verdict = readVerdict(parsed);
            return {
                pass: verdict.pass === true,
                feedback: verdict.feedback || '',
                ...(verdict.parseFailed ? { parseFailed: true } : {})
            };
        }
    }

    const upper = text.toUpperCase();
    if (upper.includes('VERIFICATION PASSED') || upper.includes('"PASS": TRUE') || upper.includes('PASSED WITH')) {
        return { pass: true, feedback: text.trim() };
    }
    if (upper.includes('VERIFICATION FAILED') || upper.includes('"PASS": FALSE') || upper.includes('CRITIQUE FAILED')) {
        return { pass: false, feedback: text.trim(), parseFailed: false };
    }

    return {
        pass: false,
        feedback: `Ambiguous critic output could not be verified: ${text.slice(0, 150)}`,
        parseFailed: true
    };
}
