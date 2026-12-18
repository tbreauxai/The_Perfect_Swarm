import { normalizeDomain } from '../tags.ts';
import { normalizeMarketFamily } from '../conflictKey.ts';
import type { ConsolidationOptions } from '../types.ts';

export const MEMORY_CONSOLIDATION_V2_ENV = 'MEMORY_CONSOLIDATION_V2';
export const NEAR_DUPLICATE_TOKEN_SIMILARITY = 0.9;

export type ConsolidationDecisionAction = 'prune' | 'merge' | 'supersede' | 'conflict';

export interface ConsolidationDecision {
    action: ConsolidationDecisionAction;
    id: string;
    relatedIds?: string[];
    reason: string;
}

export interface ConsolidationPlanPoint {
    id: string;
    payload: Record<string, any>;
    denseVector?: number[];
}

export interface ConsolidationPlan {
    inspected: number;
    pruneIds: string[];
    payloadUpdates: Map<string, Record<string, any>>;
    decisions: ConsolidationDecision[];
    mergedIds: string[];
    supersededIds: string[];
    conflictIds: string[];
}

const STOP_WORDS = new Set([
    'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'when', 'whenever',
    'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'in', 'on',
    'at', 'for', 'from', 'with', 'by', 'as', 'that', 'this', 'these', 'those',
    'it', 'its', 'do', 'does', 'did', 'into', 'than', 'so'
]);

const USAGE_NUMERIC_KEYS = [
    'timesUsed', 'times_used', 'usageCount', 'usage_count', 'useCount', 'use_count',
    'usedCount', 'used_count', 'appliedCount', 'applied_count',
    'timesRetrieved', 'times_retrieved', 'frequency', 'wins', 'winCount', 'win_count',
    'losses', 'lossCount', 'loss_count', 'gradedCount', 'graded_count'
];

const USAGE_TIMESTAMP_KEYS = [
    'lastUsed', 'last_used', 'lastUsedAt', 'last_used_at', 'lastRetrievedAt', 'last_retrieved_at'
];

const EVIDENCE_REFERENCE_KEYS = [
    'evidenceRefs', 'evidence_refs', 'evidenceReferences', 'evidence_references',
    'evidenceIds', 'evidence_ids', 'evidence',
    'sources', 'sourceRefs', 'source_refs', 'sourceIds', 'source_ids',
    'sourceWorkflowIds', 'source_workflow_ids', 'sourceLessonIds', 'source_lesson_ids',
    'references', 'refs', 'workflowIds', 'workflow_ids', 'eventIds', 'event_ids',
    'lessonIds', 'lesson_ids'
];

const RECOMMENDATION_KEYS = [
    'recommendation', 'recommendedAction', 'recommended_action', 'recommendedSide',
    'recommended_side', 'action', 'stance', 'lean', 'direction', 'pickSide',
    'pick_side', 'side', 'selection', 'pick', 'ruleRecommendation',
    'rule_recommendation', 'recommendationText', 'recommendation_text'
];

const TRIGGER_KEYS = [
    'trigger', 'triggerCondition', 'trigger_condition', 'triggeringCondition',
    'triggering_condition', 'condition', 'ruleTrigger', 'rule_trigger',
    'ruleCondition', 'rule_condition', 'when', 'triggerText', 'trigger_text'
];

const RULE_TEXT_KEYS = [
    'rule', 'ruleText', 'rule_text', 'lessonRule', 'lesson_rule', 'content', 'reason',
    'lesson', 'feedback'
];

export function isMemoryConsolidationV2Enabled(
    env?: Record<string, string | undefined>
): boolean {
    const source = env ?? (typeof process !== 'undefined' ? process.env : {} as Record<string, string | undefined>);
    const raw = source?.[MEMORY_CONSOLIDATION_V2_ENV];
    if (typeof raw !== 'string') return false;
    const value = raw.trim().toLowerCase();
    return value === '1' || value === 'true';
}

function firstString(payload: Record<string, any>, keys: string[]): string {
    for (const key of keys) {
        const value = payload?.[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return '';
}

function finiteNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return undefined;
}

export function normalizeCanonicalText(value: unknown): string {
    return String(value ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

/**
 * Legacy duplicate key uses the full normalized content, not a 50-character
 * prefix, so distinct memories that share an opening remain separate.
 */
export function buildLegacyContentDedupKey(appId: unknown, content: unknown): string {
    const normalizedContent = String(content ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    return `${String(appId ?? '').trim()}:${normalizedContent}`;
}

function normalizeScalar(value: unknown): string {
    return normalizeCanonicalText(value).replace(/\s+/g, '_');
}

function collectList(payload: Record<string, any>, keys: string[]): string[] {
    const out: string[] = [];
    for (const key of keys) {
        const value = payload?.[key];
        if (Array.isArray(value)) {
            for (const item of value) {
                const text = normalizeCanonicalText(item);
                if (text) out.push(text);
            }
        } else if (typeof value === 'string' || typeof value === 'number') {
            const text = normalizeCanonicalText(value);
            if (text) out.push(text);
        }
    }
    return Array.from(new Set(out)).sort();
}

export function extractRuleText(payload: Record<string, any>): string {
    return firstString(payload, RULE_TEXT_KEYS);
}

export function extractRuleTrigger(payload: Record<string, any>): string {
    const explicit = firstString(payload, TRIGGER_KEYS);
    if (explicit) return normalizeCanonicalText(explicit);
    for (const key of RULE_TEXT_KEYS) {
        const value = payload?.[key];
        if (typeof value !== 'string' || !value.trim()) continue;
        const leading = value.match(/^\s*(?:when|if|whenever)\s+([^,.;:!?]+?)(?:\s*[,;:!?—-]|\s+then\b|$)/i);
        if (leading?.[1]) return normalizeCanonicalText(leading[1]);
    }
    return '';
}

function extractRuleRecommendationText(payload: Record<string, any>): string {
    const explicit = firstString(payload, RECOMMENDATION_KEYS);
    if (explicit) return explicit;
    for (const key of RULE_TEXT_KEYS) {
        const text = payload?.[key];
        if (typeof text !== 'string' || !text.trim()) continue;
        const leading = text.match(/^\s*(?:when|if|whenever)\s+[^,.;:!?]+?(?:\s*[,;:!?—-]|\s+then\b)(.*)$/i);
        if (leading?.[1]) return leading[1].trim();
        return text.trim();
    }
    return '';
}

interface StructuredScope {
    app: string;
    category: string;
    domain: string;
    sport: string;
    team: string;
    market: string;
    player: string;
}

function extractStructuredScope(payload: Record<string, any>, fallbackAppId?: string): StructuredScope {
    const rawApp = firstString(payload, ['originApp', 'origin_app', 'appId', 'app_id']) || fallbackAppId || '';
    const rawDomain = firstString(payload, ['domain', 'domainKey', 'domain_key']);
    const rawSport = firstString(payload, ['sport', 'sportKey', 'sport_key']);
    const rawMarket = firstString(payload, ['market', 'marketType', 'market_type', 'marketFamily', 'market_family', 'statType', 'stat_type', 'propType', 'prop_type']);
    const rawCategory = firstString(payload, ['category', 'lessonCategory', 'lesson_category', 'ruleCategory', 'rule_category', 'ruleType', 'rule_type']);
    const rawPlayer = firstString(payload, ['playerName', 'player_name', 'player', 'propPlayer', 'prop_player']);
    const teams = collectList(payload, ['team', 'teamName', 'team_name', 'teamId', 'team_id', 'teams', 'teamIds', 'team_ids', 'entity', 'entityId', 'entity_id', 'entityIds', 'entity_ids']);

    return {
        app: normalizeScalar(rawApp),
        category: normalizeScalar(rawCategory),
        domain: rawDomain ? normalizeScalar(normalizeDomain(rawDomain)) : '',
        sport: rawSport ? normalizeScalar(normalizeDomain(rawSport)) : '',
        team: teams.join('+'),
        market: rawMarket ? normalizeScalar(normalizeMarketFamily(rawMarket)) : '',
        player: normalizeScalar(rawPlayer)
    };
}

/**
 * Stable consolidation key from structured lesson fields. Content wording beyond
 * the normalized rule text does not take part, so the same lesson cannot split
 * or collide on a raw 50-character prefix.
 */
export function buildCanonicalLessonKey(
    payload: Record<string, any>,
    fallbackAppId?: string
): string {
    const rule = normalizeCanonicalText(extractRuleText(payload));
    if (!rule) return '';
    const scope = extractStructuredScope(payload, fallbackAppId);
    const trigger = extractRuleTrigger(payload);
    return [
        `app=${scope.app || 'shared'}`,
        `rule=${rule}`,
        trigger ? `trigger=${trigger}` : '',
        scope.category ? `category=${scope.category}` : '',
        scope.domain ? `domain=${scope.domain}` : '',
        scope.sport ? `sport=${scope.sport}` : '',
        scope.team ? `team=${scope.team}` : '',
        scope.market ? `market=${scope.market}` : '',
        scope.player ? `player=${scope.player}` : ''
    ].filter(Boolean).join('|');
}

function scopeConflict(payloadA: Record<string, any>, payloadB: Record<string, any>): boolean {
    const a = extractStructuredScope(payloadA);
    const b = extractStructuredScope(payloadB);
    if (a.app && b.app && a.app !== b.app) return true;
    if (a.category && b.category && a.category !== b.category) return true;
    if (a.domain && b.domain && a.domain !== b.domain) return true;
    if (a.sport && b.sport && a.sport !== b.sport) return true;
    if (a.team && b.team && a.team !== b.team) return true;
    if (a.market && b.market && a.market !== b.market) return true;
    if (a.player && b.player && a.player !== b.player) return true;
    return false;
}

function tokenSet(text: string): Set<string> {
    const all = normalizeCanonicalText(text).split(' ').filter(Boolean);
    const meaningful = all.filter((token) => !STOP_WORDS.has(token));
    return new Set(meaningful.length > 0 ? meaningful : all);
}

export function tokenSetSimilarity(textA: string, textB: string): number {
    const a = tokenSet(textA);
    const b = tokenSet(textB);
    if (a.size === 0 || b.size === 0) return 0;
    let intersection = 0;
    for (const token of a) {
        if (b.has(token)) intersection++;
    }
    const union = a.size + b.size - intersection;
    return union === 0 ? 0 : intersection / union;
}

export function isNearDuplicatePlanPoint(
    a: ConsolidationPlanPoint,
    b: ConsolidationPlanPoint
): boolean {
    if (scopeConflict(a.payload, b.payload)) return false;
    const ruleA = extractRuleText(a.payload);
    const ruleB = extractRuleText(b.payload);
    if (!ruleA || !ruleB) return false;
    return tokenSetSimilarity(ruleA, ruleB) >= NEAR_DUPLICATE_TOKEN_SIMILARITY;
}

const RECOMMENDATION_AXES: Array<{ axis: string; values: Array<[string, RegExp]> }> = [
    { axis: 'total', values: [['over', /\bover\b/i], ['under', /\bunder\b/i]] },
    { axis: 'venue', values: [['home', /\bhome\b/i], ['away', /\baway\b/i]] },
    { axis: 'role', values: [['favorite', /\bfavou?rite\b/i], ['underdog', /\bunderdog\b/i]] },
    { axis: 'amount', values: [['more', /\bmore\b/i], ['less', /\bless\b/i]] },
    { axis: 'level', values: [['high', /\bhigh(?:er)?\b/i], ['low', /\blower\b/i]] },
    { axis: 'affirm', values: [['yes', /\byes\b/i], ['no', /\bno\b/i]] },
    { axis: 'trade', values: [['buy', /\bbuy\b/i], ['sell', /\bsell\b/i]] },
    { axis: 'direction', values: [['long', /\blong\b/i], ['short', /\bshort\b/i]] },
    {
        axis: 'action',
        values: [
            ['take', /\b(?:take|bet|back|play|favor|favour|trust)\b/i],
            ['avoid', /\b(?:pass|avoid|fade|decline|skip|reject)\b/i]
        ]
    }
];

export function extractRecommendationAxes(payload: Record<string, any>): Record<string, string> {
    const rawText = extractRuleRecommendationText(payload);
    const text = rawText.replace(/_/g, ' ');
    if (!text) return {};
    const result: Record<string, string> = {};
    for (const { axis, values } of RECOMMENDATION_AXES) {
        for (const [label, pattern] of values) {
            if (pattern.test(text)) {
                result[axis] = label;
                break;
            }
        }
    }
    return result;
}

export function detectRuleContradiction(
    payloadA: Record<string, any>,
    payloadB: Record<string, any>
): boolean {
    const triggerA = extractRuleTrigger(payloadA);
    const triggerB = extractRuleTrigger(payloadB);
    if (!triggerA || triggerA !== triggerB) return false;
    if (scopeConflict(payloadA, payloadB)) return false;
    const recA = extractRecommendationAxes(payloadA);
    const recB = extractRecommendationAxes(payloadB);
    for (const axis of Object.keys(recA)) {
        if (recB[axis] && recA[axis] !== recB[axis]) return true;
    }
    return false;
}

function readNestedOrTopNumber(payload: Record<string, any>, keys: string[]): number | undefined {
    for (const key of keys) {
        const top = finiteNumber(payload?.[key]);
        if (top !== undefined) return top;
    }
    for (const containerKey of [
        'usage', 'usageStats', 'usage_stats', 'usageCounts', 'usage_counts',
        'evidence', 'gradedEvidence', 'graded_evidence', 'outcomeStats', 'outcome_stats'
    ]) {
        const nested = payload?.[containerKey];
        if (nested && typeof nested === 'object') {
            for (const key of keys) {
                const value = finiteNumber((nested as Record<string, any>)[key]);
                if (value !== undefined) return value;
            }
        }
    }
    return undefined;
}

export interface GradedEvidenceScore {
    hasEvidence: boolean;
    score: number;
    outcomeScore?: number;
    clv?: number;
    brierScore?: number;
    winRate?: number;
    timesUsed?: number;
}

export function evaluateGradedEvidence(payload: Record<string, any>): GradedEvidenceScore {
    const rawOutcome = firstString(payload, ['outcome', 'rawOutcome', 'raw_outcome']).toLowerCase();
    let outcomeScore: number | undefined;
    if (rawOutcome === 'win' || rawOutcome === 'won' || rawOutcome === 'cash' || rawOutcome === 'cashed') outcomeScore = 1;
    else if (rawOutcome === 'push' || rawOutcome === 'void') outcomeScore = 0.5;
    else if (rawOutcome === 'loss' || rawOutcome === 'lost' || rawOutcome === 'miss' || rawOutcome === 'missed') outcomeScore = 0;

    const clv = readNestedOrTopNumber(payload, ['clv', 'closingLineValue', 'closing_line_value', 'closingLineValueAtPick']);
    const brierScore = readNestedOrTopNumber(payload, ['brierScore', 'brier_score', 'brier']);
    const wins = readNestedOrTopNumber(payload, ['wins', 'winCount', 'win_count', 'timesWon', 'times_won']);
    const losses = readNestedOrTopNumber(payload, ['losses', 'lossCount', 'loss_count', 'timesLost', 'times_lost']);
    const timesUsed = readNestedOrTopNumber(payload, [
        'timesUsed', 'times_used', 'usageCount', 'usage_count', 'useCount', 'use_count',
        'timesRetrieved', 'times_retrieved', 'frequency'
    ]);

    let winRate: number | undefined;
    if (wins !== undefined || losses !== undefined) {
        const total = Math.max(0, wins ?? 0) + Math.max(0, losses ?? 0);
        if (total > 0) winRate = Math.max(0, wins ?? 0) / total;
    }
    if (winRate === undefined && typeof payload?.winRate === 'number' && Number.isFinite(payload.winRate)) {
        winRate = Math.max(0, Math.min(1, payload.winRate));
    }

    const hasGradedSignal =
        outcomeScore !== undefined ||
        clv !== undefined ||
        brierScore !== undefined ||
        winRate !== undefined ||
        wins !== undefined ||
        losses !== undefined ||
        Boolean(firstString(payload, ['gradedAt', 'graded_at'])) ||
        payload?.feedbackProcessed === true;

    let score = 0;
    if (outcomeScore !== undefined) score += outcomeScore * 3;
    if (winRate !== undefined) score += winRate * 3;
    if (clv !== undefined) score += Math.max(-5, Math.min(5, clv)) * 0.5;
    if (brierScore !== undefined) score += (1 - Math.max(0, Math.min(1, brierScore))) * 2;
    if (timesUsed !== undefined) score += Math.min(100, Math.max(0, timesUsed)) * 0.001;

    return {
        hasEvidence: hasGradedSignal,
        score,
        ...(outcomeScore !== undefined ? { outcomeScore } : {}),
        ...(clv !== undefined ? { clv } : {}),
        ...(brierScore !== undefined ? { brierScore } : {}),
        ...(winRate !== undefined ? { winRate } : {}),
        ...(timesUsed !== undefined ? { timesUsed } : {})
    };
}

export function compareGradedEvidence(
    payloadA: Record<string, any>,
    payloadB: Record<string, any>
): number {
    const a = evaluateGradedEvidence(payloadA);
    const b = evaluateGradedEvidence(payloadB);
    if (!a.hasEvidence && !b.hasEvidence) return 0;
    if (a.hasEvidence && !b.hasEvidence) return 1;
    if (!a.hasEvidence && b.hasEvidence) return -1;
    if (Math.abs(a.score - b.score) > 1e-9) return a.score > b.score ? 1 : -1;
    return 0;
}

function timestampMs(payload: Record<string, any>): number {
    let best = 0;
    for (const key of ['timestamp', 'lastSeen', 'last_seen', 'gradedAt', 'graded_at', 'date', 'createdAt', 'created_at']) {
        const value = payload?.[key];
        if (typeof value === 'number' && Number.isFinite(value)) {
            const ms = value < 1e12 ? value * 1000 : value;
            if (ms > best) best = ms;
        } else if (typeof value === 'string' && value.trim()) {
            const parsed = Date.parse(value.trim());
            if (Number.isFinite(parsed) && parsed > best) best = parsed;
            else if (/^\d+$/.test(value.trim())) {
                const numeric = Number(value.trim());
                const ms = numeric < 1e12 ? numeric * 1000 : numeric;
                if (ms > best) best = ms;
            }
        }
    }
    return best;
}

function recordQuality(payload: Record<string, any>): number {
    const rating = finiteNumber(payload?.qualityRating ?? payload?.rating);
    return rating ?? 0;
}

function compareDuplicateRecords(a: ConsolidationPlanPoint, b: ConsolidationPlanPoint): number {
    const qualityA = recordQuality(a.payload);
    const qualityB = recordQuality(b.payload);
    if (Math.abs(qualityA - qualityB) > 1e-9) return qualityA > qualityB ? 1 : -1;

    const timeA = timestampMs(a.payload);
    const timeB = timestampMs(b.payload);
    if (timeA !== timeB) return timeA > timeB ? 1 : -1;

    const usageA = USAGE_NUMERIC_KEYS.reduce((sum, key) => sum + (finiteNumber(a.payload[key]) ?? 0), 0);
    const usageB = USAGE_NUMERIC_KEYS.reduce((sum, key) => sum + (finiteNumber(b.payload[key]) ?? 0), 0);
    if (usageA !== usageB) return usageA > usageB ? 1 : -1;

    return a.id.localeCompare(b.id);
}

function isInactivePayload(payload: Record<string, any>): boolean {
    const status = String(payload?.status ?? payload?.lifecycleStatus ?? '').trim().toLowerCase();
    return status === 'superseded' || status === 'dormant' || payload?.active === false;
}

export function isInactiveConsolidatedMemory(payload: Record<string, any>): boolean {
    return isInactivePayload(payload);
}

function stableValueKey(value: unknown): string {
    if (typeof value === 'string') return `s:${value}`;
    if (value === null || typeof value !== 'object') return `j:${JSON.stringify(value)}`;
    try {
        return `j:${JSON.stringify(value)}`;
    } catch {
        return `s:${String(value)}`;
    }
}

function mergeEvidenceValues(winnerValue: unknown, loserValues: unknown[]): unknown {
    const values = [winnerValue, ...loserValues];
    const allArrays = values.some((v) => Array.isArray(v));
    const allScalarsString = values.every((v) => typeof v === 'string');
    if (!allArrays && allScalarsString) {
        const unique = Array.from(new Set(values.filter((v): v is string => typeof v === 'string' && v.trim() !== '')));
        return unique.length <= 1 ? (unique[0] ?? '') : unique;
    }
    if (values.every((v) => v === undefined || v === null || typeof v === 'string')) {
        const keys = values.filter((v): v is string => typeof v === 'string' && v.trim() !== '');
        if (keys.length > 0 && keys.every((v) => !Number.isNaN(Date.parse(v)))) {
            const max = keys.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
            return max;
        }
    }
    const out: unknown[] = [];
    const seen = new Set<string>();
    for (const raw of values) {
        const items = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw]);
        for (const item of items) {
            const key = stableValueKey(item);
            if (!seen.has(key)) {
                seen.add(key);
                out.push(item);
            }
        }
    }
    return out;
}

function mergeDuplicatePayload(
    winner: ConsolidationPlanPoint,
    losers: ConsolidationPlanPoint[]
): Record<string, any> {
    const all = [winner, ...losers];
    const patch: Record<string, any> = {};

    for (const key of USAGE_NUMERIC_KEYS) {
        const values = all.map((p) => finiteNumber(p.payload?.[key])).filter((v): v is number => v !== undefined);
        if (values.length > 0) {
            patch[key] = values.reduce((sum, v) => sum + v, 0);
        }
    }

    for (const key of EVIDENCE_REFERENCE_KEYS) {
        const present = all.map((p) => p.payload?.[key]).filter((v) => v !== undefined && v !== null);
        if (present.length > 0) {
            const merged = mergeEvidenceValues(winner.payload?.[key], losers.map((p) => p.payload?.[key]).filter((v) => v !== undefined && v !== null));
            if (merged !== undefined && merged !== null && merged !== '') patch[key] = merged;
        }
    }

    for (const key of USAGE_TIMESTAMP_KEYS) {
        const stamps = all
            .map((p) => p.payload?.[key])
            .filter((v): v is string => typeof v === 'string' && v.trim() !== '' && Number.isFinite(Date.parse(v)));
        if (stamps.length > 0) {
            patch[key] = stamps.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
        }
    }

    const maxQuality = Math.max(...all.map((p) => recordQuality(p.payload)));
    if (Number.isFinite(maxQuality) && maxQuality > 0) patch.qualityRating = maxQuality;

    const maxLastSeen = all
        .map((p) => p.payload?.lastSeen ?? p.payload?.last_seen)
        .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
        .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    if (maxLastSeen) patch.lastSeen = maxLastSeen;

    const mergedFrom = new Set<string>();
    for (const p of all) {
        const existing = p.payload?.mergedFromIds ?? p.payload?.merged_from_ids;
        if (Array.isArray(existing)) {
            for (const id of existing) {
                if (typeof id === 'string' && id.trim()) mergedFrom.add(id.trim());
            }
        }
    }
    for (const loser of losers) mergedFrom.add(loser.id);
    if (mergedFrom.size > 0) patch.mergedFromIds = Array.from(mergedFrom).sort();

    return patch;
}

function applyUpdate(map: Map<string, Record<string, any>>, id: string, patch: Record<string, any>): void {
    const existing = map.get(id);
    map.set(id, { ...(existing || {}), ...patch });
}

export function planMemoryConsolidationV2(
    points: ConsolidationPlanPoint[],
    options?: ConsolidationOptions
): ConsolidationPlan {
    const minRating = options?.minRating ?? 0.40;
    const pruneLowQuality = options?.pruneLowQuality ?? false;
    const maxAgeDays = options?.maxAgeDays;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();

    const sorted = [...points].sort((a, b) => a.id.localeCompare(b.id));
    const inspected = sorted.length;
    const decisions: ConsolidationDecision[] = [];
    const pruneIds: string[] = [];
    const payloadUpdates = new Map<string, Record<string, any>>();
    const mergedIds: string[] = [];
    const supersededIds: string[] = [];
    const conflictIds: string[] = [];

    const candidates: ConsolidationPlanPoint[] = [];
    for (const point of sorted) {
        const payload = (point.payload || {}) as Record<string, any>;
        let shouldPrune = false;
        let reason = '';

        if (
            pruneLowQuality &&
            (payload.qualityRating ?? 0) < minRating &&
            !payload.verified &&
            payload.memoryType !== 'fact' &&
            payload.memory_type !== 'fact'
        ) {
            shouldPrune = true;
            reason = `low_quality_below_${minRating}`;
        }

        if (!shouldPrune && maxAgeDays !== undefined && payload.timestamp) {
            const ageDays = (now - new Date(payload.timestamp).getTime()) / (1000 * 60 * 60 * 24);
            if (ageDays > maxAgeDays && !payload.verified && payload.memoryType !== 'fact' && payload.memory_type !== 'fact') {
                shouldPrune = true;
                reason = `age_days_exceeds_${maxAgeDays}_unverified`;
            }
        }

        if (shouldPrune) {
            pruneIds.push(point.id);
            decisions.push({ action: 'prune', id: point.id, reason });
        } else {
            candidates.push(point);
        }
    }

    const removedIds = new Set<string>(pruneIds);

    // 1. Exact duplicate groups by the shared canonical structured key.
    const exactGroups = new Map<string, ConsolidationPlanPoint[]>();
    for (const point of candidates) {
        if (isInactivePayload(point.payload)) continue;
        const key = buildCanonicalLessonKey(point.payload, options?.appId);
        if (!key) continue;
        const group = exactGroups.get(key) || [];
        group.push(point);
        exactGroups.set(key, group);
    }

    for (const [canonicalKey, group] of Array.from(exactGroups.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        if (group.length < 2) continue;
        const ordered = [...group].sort((a, b) => a.id.localeCompare(b.id));
        const winner = [...ordered].sort((a, b) => compareDuplicateRecords(b, a))[0]!;
        const losers = ordered.filter((p) => p.id !== winner.id);
        if (losers.length === 0) continue;

        const patch = mergeDuplicatePayload(winner, losers);
        applyUpdate(payloadUpdates, winner.id, patch);
        decisions.push({
            action: 'merge',
            id: winner.id,
            relatedIds: losers.map((p) => p.id),
            reason: `exact_duplicate_canonical_key:${canonicalKey}`
        });
        for (const loser of losers) {
            removedIds.add(loser.id);
            pruneIds.push(loser.id);
            mergedIds.push(loser.id);
            decisions.push({
                action: 'prune',
                id: loser.id,
                relatedIds: [winner.id],
                reason: `merged_exact_duplicate_into:${winner.id}`
            });
        }
    }

    // 2. Semantic near-duplicate groups (token-set Jaccard or embedding cosine).
    const nearDuplicateCandidates = sorted.filter(
        (p) => !removedIds.has(p.id) && !isInactivePayload(p.payload)
    );
    const parent = new Map<string, string>();
    for (const p of nearDuplicateCandidates) parent.set(p.id, p.id);
    const find = (id: string): string => {
        let root = id;
        while (parent.get(root) !== root) root = parent.get(root)!;
        let cur = id;
        while (parent.get(cur) !== root) {
            const next = parent.get(cur)!;
            parent.set(cur, root);
            cur = next;
        }
        return root;
    };
    const union = (a: string, b: string) => {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(rb, ra);
    };

    for (let i = 0; i < nearDuplicateCandidates.length; i++) {
        const a = nearDuplicateCandidates[i]!;
        for (let j = i + 1; j < nearDuplicateCandidates.length; j++) {
            const b = nearDuplicateCandidates[j]!;
            if (buildCanonicalLessonKey(a.payload, options?.appId) === buildCanonicalLessonKey(b.payload, options?.appId)) continue;
            if (detectRuleContradiction(a.payload, b.payload)) continue;
            if (isNearDuplicatePlanPoint(a, b)) union(a.id, b.id);
        }
    }

    const nearGroups = new Map<string, ConsolidationPlanPoint[]>();
    for (const p of nearDuplicateCandidates) {
        const root = find(p.id);
        const group = nearGroups.get(root) || [];
        group.push(p);
        nearGroups.set(root, group);
    }
    for (const group of Array.from(nearGroups.values()).sort((a, b) => a[0]!.id.localeCompare(b[0]!.id))) {
        if (group.length < 2) continue;
        const ordered = [...group].sort((a, b) => a.id.localeCompare(b.id));
        const winner = [...ordered].sort((a, b) => compareDuplicateRecords(b, a))[0]!;
        const losers = ordered.filter((p) => p.id !== winner.id);
        if (losers.length === 0) continue;

        const patch = mergeDuplicatePayload(winner, losers);
        applyUpdate(payloadUpdates, winner.id, patch);
        decisions.push({
            action: 'merge',
            id: winner.id,
            relatedIds: losers.map((p) => p.id),
            reason: 'semantic_near_duplicate'
        });
        for (const loser of losers) {
            removedIds.add(loser.id);
            pruneIds.push(loser.id);
            mergedIds.push(loser.id);
            decisions.push({
                action: 'prune',
                id: loser.id,
                relatedIds: [winner.id],
                reason: `merged_semantic_near_duplicate_into:${winner.id}`
            });
        }
    }

    // 3. Contradictory active rules that share a trigger and make opposite recommendations.
    const active = sorted.filter((p) => !removedIds.has(p.id) && !isInactivePayload(p.payload));
    const triggerGroups = new Map<string, ConsolidationPlanPoint[]>();
    for (const p of active) {
        const trigger = extractRuleTrigger(p.payload);
        if (!trigger) continue;
        const scope = extractStructuredScope(p.payload);
        const groupKey = `${scope.app || 'shared'}|${trigger}`;
        if (Object.keys(extractRecommendationAxes(p.payload)).length === 0) continue;
        const group = triggerGroups.get(groupKey) || [];
        group.push(p);
        triggerGroups.set(groupKey, group);
    }

    const conflictPairsByRule = new Map<string, Set<string>>();
    const conflictTriggerByRule = new Map<string, string>();
    const supersededSet = new Set<string>();

    for (const [groupKey, group] of Array.from(triggerGroups.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        if (group.length < 2) continue;
        const ordered = [...group].sort((a, b) => a.id.localeCompare(b.id));
        for (let i = 0; i < ordered.length; i++) {
            const a = ordered[i]!;
            if (supersededSet.has(a.id)) continue;
            for (let j = i + 1; j < ordered.length; j++) {
                const b = ordered[j]!;
                if (supersededSet.has(b.id)) continue;
                if (!detectRuleContradiction(a.payload, b.payload)) continue;
                const cmp = compareGradedEvidence(a.payload, b.payload);
                if (cmp !== 0) {
                    const winner = cmp > 0 ? a : b;
                    const loser = cmp > 0 ? b : a;
                    supersededSet.add(loser.id);
                    supersededIds.push(loser.id);
                    applyUpdate(payloadUpdates, loser.id, {
                        status: 'superseded',
                        active: false,
                        supersededBy: winner.id,
                        supersededAt: nowIso,
                        supersededReason: 'contradictory_rule_better_graded_evidence'
                    });
                    decisions.push({
                        action: 'supersede',
                        id: loser.id,
                        relatedIds: [winner.id],
                        reason: `contradictory_rule_better_graded_evidence:${winner.id}`
                    });
                } else {
                    const trigger = extractRuleTrigger(a.payload);
                    for (const [self, other] of [[a, b], [b, a]] as const) {
                        const partners = conflictPairsByRule.get(self.id) || new Set<string>();
                        partners.add(other.id);
                        conflictPairsByRule.set(self.id, partners);
                        conflictTriggerByRule.set(self.id, trigger);
                    }
                }
            }
        }
    }

    for (const [id, partners] of Array.from(conflictPairsByRule.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        if (supersededSet.has(id)) continue;
        const partnerList = Array.from(partners).filter((pid) => !supersededSet.has(pid)).sort();
        if (partnerList.length === 0) continue;
        conflictIds.push(id);
        const trigger = conflictTriggerByRule.get(id) || '';
        const existing = payloadUpdates.get(id)?.conflictWith ?? (active.find((p) => p.id === id)?.payload?.conflictWith);
        const existingList = Array.isArray(existing) ? existing.filter((v): v is string => typeof v === 'string') : [];
        const conflictWith = Array.from(new Set([...existingList, ...partnerList])).sort();
        applyUpdate(payloadUpdates, id, {
            conflictWith,
            conflictNote: `Conflicting active rules share the trigger "${trigger}" and make opposite recommendations: ${conflictWith.join(', ')}. Graded evidence does not resolve the conflict.`,
            conflictDetectedAt: nowIso
        });
        decisions.push({
            action: 'conflict',
            id,
            relatedIds: conflictWith,
            reason: `contradictory_rule_no_graded_evidence:trigger=${trigger}`
        });
    }

    return {
        inspected,
        pruneIds,
        payloadUpdates,
        decisions,
        mergedIds,
        supersededIds,
        conflictIds
    };
}

export function logConsolidationDecisions(decisions: ConsolidationDecision[]): void {
    for (const decision of decisions) {
        const related = decision.relatedIds && decision.relatedIds.length > 0
            ? ` relatedIds=${decision.relatedIds.join(',')}`
            : '';
        console.log(`[MemoryConsolidation] action=${decision.action} id=${decision.id}${related} reason=${decision.reason}`);
    }
}
