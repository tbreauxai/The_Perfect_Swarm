/**
 * AFTERNOON_SEAT_SCOPE: each seat sees only what its job needs, and the manager
 * makes every final call. Default off; when off the existing afternoon path runs.
 */

import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { formatDossierGapLine, getDossierEntryGaps } from './unifiedDossier.ts';
import { fitLessonSectionToBudget, type LessonFitStats } from '../promptFitPolicy.ts';
import { computeCodeEdgeMetrics } from './scorecard.ts';
import {
    ML_FAV_CAP_WAIVER_EDGE,
    ML_FAV_MAX_PRICE,
    isMlFavoritePriceAllowed
} from '../enginePolicy.ts';

export const AFTERNOON_SEAT_SCOPE_FLAG = 'AFTERNOON_SEAT_SCOPE';

export function isAfternoonSeatScopeEnabled(
    env: Record<string, string | undefined> | undefined = typeof process !== 'undefined' ? process.env : undefined
): boolean {
    const raw = String(env?.[AFTERNOON_SEAT_SCOPE_FLAG] ?? '').trim().toLowerCase();
    return raw === '1' || raw === 'true';
}

/** Effective seat-scope gate: request intent plus resolved scorecard mode. */
export function isAfternoonSeatScopeActive(
    params: { afternoonSeatScope?: boolean } | undefined,
    scorecardMode: boolean
): boolean {
    return Boolean(params?.afternoonSeatScope) && scorecardMode;
}

export type RiskSeverity = 'low' | 'medium' | 'high';

export interface LegDossier {
    keyNumbers?: string;
    injuries?: string;
    ratings?: string;
    form?: string;
    weather?: string;
    lineMove?: string;
    pFinal?: string;
    edgeHurdle?: string;
    dataGaps?: string;
}

export interface ProposedLeg {
    legId: string;
    row: string;
    eventId?: string;
    game?: string;
    market?: string;
    selection?: string;
    price?: string | number;
    analystSeat: string;
    analystRole?: string;
    reason: string;
    round?: number;
    dossier?: LegDossier;
    /** Proposer-estimated win probability (0..1). */
    winProbability?: number;
    /** Code-computed edge percent (win probability minus fair implied probability). */
    codeEdge?: number;
    /** Code-computed expected value percent. */
    codeEv?: number;
    /** Code-computed Kelly fraction. */
    codeKelly?: number;
}

export interface ScopedCoreFit {
    tier: 'full' | 'compact' | 'tight' | 'minimal';
    originalChars: number;
    fittedChars: number;
    cappedFields: string[];
}

export interface LegRisk {
    risk: string;
    severity: RiskSeverity;
    whyLegMayFail: string;
}

export interface CriticLegRisks {
    legId: string;
    row: string;
    severity: RiskSeverity;
    risks: LegRisk[];
}

export interface CriticRisksOutput {
    seat: string;
    legs: CriticLegRisks[];
}

export interface ManagerLegDecision {
    legId: string;
    row: string;
    decision: 'accept' | 'decline';
    reason: string;
    /** Required when a high-risk leg is accepted. */
    riskAcceptanceReason?: string;
    severity?: RiskSeverity;
}

export interface ManagerBriefDecline {
    legId: string;
    row: string;
    reason: string;
    acceptableAlternative: string;
}

export interface ManagerDecision {
    seat: string;
    targetLegs: number;
    decisions: ManagerLegDecision[];
    acceptedLegIds: string[];
    declined: ManagerBriefDecline[];
    parlay: {
        legIds: string[];
        reason: string;
        riskAcceptanceReason?: string;
    };
    needsSecondRound: boolean;
    managerBrief: string;
}

export interface PriceRecheckResult {
    accepted: ManagerLegDecision[];
    rechecked: Array<{ legId: string; row: string; acceptedPrice: string; latestPrice: string; kept: boolean }>;
    dropped: Array<{ legId: string; row: string; acceptedPrice: string; latestPrice: string; reason: string }>;
}

export const SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION = `You are the Risk Critic. Review only the proposed legs supplied below. Do not review any other game or row.
You do not pass or fail a leg. You do not approve or veto a leg or a parlay. You do not issue a verdict or status.
For each proposed leg, answer with risks only: what can go wrong, how serious it is (low, medium, or high), and why the leg may not succeed.
Each leg includes a compact game key-numbers block for its event. Use it. Never call the game unknown or say data is missing when the block supplies it; treat only the fields listed under Data gaps as missing.
Map your output leg by leg to the supplied leg ids and rows. Return one JSON object and nothing else:
{"seat":"critic","legs":[{"legId":"L1","row":"R12","severity":"low|medium|high","risks":[{"risk":"what can go wrong","severity":"low|medium|high","whyLegMayFail":"why it may not succeed"}]}]}
Rules: use only supplied leg ids and rows; no pass, fail, veto, approve, or verdict fields; JSON only.`;

export const SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION = `You are the Manager (GodView Compiler). You make the final call on every proposed leg and on the parlay.
You receive only both analysts' proposed legs with their stated reasons, a compact game key-numbers block for each leg's event, the Risk Critic's per-leg risks, the requested parlay scope, and the parlay constraints. You do not receive the full board.
Each leg includes the compact game key-numbers block. Use it. Do not decline a leg for missing data that the block supplies; only true Data gaps are missing.
Accept or decline every proposed leg. When you keep a leg the critic rates high risk, you must state why you accept the risk in riskAcceptanceReason. If you cannot fill the requested scope, set needsSecondRound true and, for each declined leg, give your reason and what would make a leg acceptable there (a different market, a safer spread or total, another start time, a game you trust more).
Never accept a leg with negative EV to reach the requested leg count. A moneyline favorite priced worse than -220 must be declined unless its own EV edge is above 5%. If fewer legs qualify, return the shorter valid ticket (a double or a single wager, never a 1-leg parlay), or wageringPass with no picks when nothing qualifies. The reason "needed to fill the 3-leg scope" is never an accepted riskAcceptanceReason.
Return one JSON object and nothing else:
{"seat":"manager","targetLegs":3,"decisions":[{"legId":"L1","row":"R12","decision":"accept|decline","reason":"...","riskAcceptanceReason":"required for accepted high-risk legs"}],"parlay":{"legIds":["L1"],"reason":"...","riskAcceptanceReason":"required if any kept leg is high risk"},"needsSecondRound":false,"managerBrief":"..."}
Rules: cite only supplied leg ids and rows; JSON only.`;

function clampText(value: unknown, max: number): string {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function severity(value: unknown): RiskSeverity {
    const v = String(value ?? '').trim().toLowerCase();
    return v === 'high' || v === 'critical' || v === 'severe'
        ? 'high'
        : v === 'medium' || v === 'moderate'
          ? 'medium'
          : 'low';
}

export function parseJsonObjectFromText(text: unknown): Record<string, any> | null {
    if (text && typeof text === 'object' && !Array.isArray(text)) return text as Record<string, any>;
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
    const candidate = fenced || raw;
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function renderDossier(dossier: LegDossier | undefined): string[] {
    if (!dossier) return ['- Key numbers: not provided', '- Data gaps: no dossier entry for this event'];
    const lines: string[] = [];
    const add = (label: string, value: string | undefined, max: number) => {
        const text = clampText(value, max);
        if (text) lines.push(`- ${label}: ${text}`);
    };
    const keyNumbers = clampText(dossier.keyNumbers, 200);
    if (/^Market:\s*/i.test(keyNumbers)) add('Market', keyNumbers.replace(/^Market:\s*/i, ''), 200);
    else add('Key numbers', keyNumbers, 200);
    add('Form', dossier.form, 180);
    add('Injuries', dossier.injuries, 180);
    add('Ratings', dossier.ratings, 140);
    add('Line move', dossier.lineMove, 180);
    add('Weather', dossier.weather, 130);
    add('pFinal', dossier.pFinal, 100);
    add('Edge hurdle', dossier.edgeHurdle, 100);
    add('Data gaps', dossier.dataGaps || 'none reported', 150);
    if (lines.length === 0) return ['- Key numbers: not provided', '- Data gaps: no dossier entry for this event'];
    return lines;
}

function describeScopedOversizedPart(prompt: string): { part: string; chars: number } {
    const markers: Array<{ part: string; re: RegExp }> = [
        { part: 'proposed legs', re: /PROPOSED LEGS - REVIEW ONLY THESE LEGS|PROPOSED LEGS AND CRITIC RISKS/i },
        { part: 'key-numbers block', re: /Game key numbers:|Key numbers:|(?:^|\n)- Market:/i },
        { part: 'critic risks', re: /Critic risks:/i },
        { part: 'manager brief', re: /Manager brief from the prior round:/i }
    ];
    const found: Array<{ part: string; start: number }> = [];
    for (const marker of markers) {
        const match = prompt.match(marker.re);
        if (match && typeof match.index === 'number') found.push({ part: marker.part, start: match.index });
    }
    if (found.length === 0) return { part: 'proposed legs', chars: prompt.length };
    found.sort((a, b) => a.start - b.start);
    let largest = { part: found[0]!.part, chars: 0 };
    for (let i = 0; i < found.length; i++) {
        const start = found[i]!.start;
        const end = i + 1 < found.length ? found[i + 1]!.start : prompt.length;
        const chars = Math.max(0, end - start);
        if (chars > largest.chars) largest = { part: found[i]!.part, chars };
    }
    return largest.chars > 0 ? largest : { part: found[0]!.part, chars: prompt.length };
}

interface ScopedPromptLessonResult {
    prompt: string;
    fit: LessonFitStats | null;
}

function appendFittedScopedLessons(basePrompt: string, input: {
    lessons?: string;
    maxPromptChars?: number;
    systemInstructionChars?: number;
    seat: 'critic' | 'manager';
}): ScopedPromptLessonResult {
    const raw = String(input.lessons || '').trim();
    const systemChars = input.systemInstructionChars || 0;
    const finiteCap = typeof input.maxPromptChars === 'number' && input.maxPromptChars > 0
        ? input.maxPromptChars
        : Number.POSITIVE_INFINITY;
    if (Number.isFinite(finiteCap) && systemChars + basePrompt.length > finiteCap) {
        const oversized = describeScopedOversizedPart(basePrompt);
        throw new Error(
            `Scoped ${input.seat} prompt exceeds provider char budget (${finiteCap}) even with zero lessons; oversized part: ${oversized.part} (${oversized.chars} chars).`
        );
    }
    if (!raw) return { prompt: basePrompt, fit: null };
    const available = Number.isFinite(finiteCap)
        ? Math.max(0, finiteCap - systemChars - basePrompt.length)
        : Number.MAX_SAFE_INTEGER;
    const fit = fitLessonSectionToBudget(raw, available);
    const stats: LessonFitStats = {
        totalLessons: fit.totalLessons,
        keptLessons: fit.keptLessons,
        droppedLessons: fit.droppedLessons,
        droppedLessonIds: fit.droppedLessonIds,
        originalChars: fit.originalChars,
        sentChars: fit.sentChars,
        trimmed: fit.trimmed
    };
    return { prompt: `${basePrompt}${fit.section}`, fit: stats };
}

type CriticPromptTier = ScopedCoreFit['tier'];

function normalizeProbabilityValue(value: unknown): number | undefined {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return undefined;
        const percent = trimmed.endsWith('%');
        const n = Number(trimmed.replace(/%$/, ''));
        if (!Number.isFinite(n)) return undefined;
        const prob = percent || n > 1 ? n / 100 : n;
        return prob >= 0 && prob <= 1 ? prob : undefined;
    }
    const n = Number(value);
    if (!Number.isFinite(n)) return undefined;
    const prob = n > 1 && n <= 100 ? n / 100 : n;
    return prob >= 0 && prob <= 1 ? prob : undefined;
}

function numericMetric(...values: unknown[]): number | undefined {
    for (const value of values) {
        if (value === undefined || value === null || value === '') continue;
        const n = Number(value);
        if (Number.isFinite(n)) return n;
    }
    return undefined;
}

function parsePriceOdds(value: unknown): { americanOdds?: number; decimalOdds?: number } {
    if (value === undefined || value === null || value === '') return {};
    const raw = String(value).trim();
    const n = Number(raw);
    if (!Number.isFinite(n)) return {};
    if (Math.abs(n) >= 100) return { americanOdds: n };
    if (n > 1 && n < 20) return { decimalOdds: n };
    return {};
}

function resolveLegCodeMetrics(leg: ProposedLeg): {
    winProbability?: number;
    codeEdge?: number;
    codeEv?: number;
    codeKelly?: number;
} {
    const winProbability = normalizeProbabilityValue(leg.winProbability);
    let codeEdge = numericMetric(leg.codeEdge);
    let codeEv = numericMetric(leg.codeEv);
    let codeKelly = numericMetric(leg.codeKelly);
    if (winProbability !== undefined && (codeEdge === undefined || codeEv === undefined || codeKelly === undefined)) {
        const odds = parsePriceOdds(leg.price);
        const computed = computeCodeEdgeMetrics({
            winProbability,
            ...(odds.americanOdds !== undefined ? { americanOdds: odds.americanOdds } : {}),
            ...(odds.decimalOdds !== undefined ? { decimalOdds: odds.decimalOdds } : {})
        });
        if (computed) {
            if (codeEdge === undefined) codeEdge = computed.edgePct;
            if (codeEv === undefined) codeEv = computed.evPct;
            if (codeKelly === undefined) codeKelly = computed.kellyFraction;
        }
    }
    return { winProbability, codeEdge, codeEv, codeKelly };
}

function inferMarketLabel(selection: string | undefined, market: string | undefined): string {
    const explicit = String(market || '').trim();
    if (explicit) return explicit;
    const text = String(selection || '');
    if (/\b(?:over|under)\b/i.test(text) || /\b[ou]\s*\d+(?:\.\d+)?/i.test(text)) return 'total';
    if (/\b(?:ml|moneyline)\b/i.test(text)) return 'moneyline';
    if (/[+-]\d+(?:\.\d+)?/.test(text)) return 'spread';
    return 'not provided';
}

const PADDING_SCOPE_REASON_RE = /\b(?:needed|used|added|required|selected)\s+to\s+(?:fill|reach|complete)\b[^.]*\b(?:scope|legs?|parlay)\b|\bto\s+(?:fill|reach|complete)\s+(?:the\s+)?(?:\d+[- ]?leg\s+)?(?:scope|leg\s+count)\b/i;

/** A reason that tries to justify a leg only by filling the requested scope. */
export function isPaddingScopeReason(value: unknown): boolean {
    const text = clampText(value, 400);
    return Boolean(text) && PADDING_SCOPE_REASON_RE.test(text);
}

/**
 * Parlay leg validation: a negative-EV leg never fills scope, and a moneyline
 * favorite worse than -220 must clear the shared chalk waiver (>5% EV edge).
 */
export function evaluateParlayLegEligibility(leg: ProposedLeg): { eligible: true } | { eligible: false; reason: string } {
    const metrics = resolveLegCodeMetrics(leg);
    const ev = metrics.codeEv;
    if (ev !== undefined && ev < 0) {
        return { eligible: false, reason: `negative EV ${ev.toFixed(1)}% cannot fill scope` };
    }
    const market = inferMarketLabel(leg.selection, leg.market).trim().toLowerCase();
    const isMoneyline = market === 'moneyline' || market === 'ml' || market === 'h2h';
    if (isMoneyline) {
        const price = parsePriceOdds(leg.price).americanOdds ?? parsePriceValue(leg.price);
        if (price !== null && price < 0 && !isMlFavoritePriceAllowed(price, ev)) {
            return {
                eligible: false,
                reason: `chalk price ${price} is worse than ${ML_FAV_MAX_PRICE} without EV edge above ${ML_FAV_CAP_WAIVER_EDGE}%`
            };
        }
    }
    return { eligible: true };
}

function renderCriticMetricsLine(leg: ProposedLeg): string {
    const m = resolveLegCodeMetrics(leg);
    const win = m.winProbability !== undefined ? `${(m.winProbability * 100).toFixed(1)}%` : 'n/a';
    const edge = m.codeEdge !== undefined ? `${m.codeEdge.toFixed(1)}%` : 'n/a';
    const ev = m.codeEv !== undefined ? `${m.codeEv.toFixed(1)}%` : 'n/a';
    const kelly = m.codeKelly !== undefined ? m.codeKelly.toFixed(3) : 'n/a';
    return `Win probability: ${win} | Code edge: ${edge} | EV: ${ev} | Kelly: ${kelly}`;
}

const CRITIC_TIER_CAPS: Record<Exclude<CriticPromptTier, 'full'>, {
    game: number; selection: number; key: number; lineMove: number; reason: number; gaps: number;
    role: boolean; dataGaps: boolean;
}> = {
    compact: { game: 120, selection: 140, key: 160, lineMove: 100, reason: 120, gaps: 80, role: true, dataGaps: true },
    tight: { game: 90, selection: 100, key: 120, lineMove: 80, reason: 50, gaps: 60, role: false, dataGaps: false },
    minimal: { game: 70, selection: 80, key: 100, lineMove: 60, reason: 0, gaps: 0, role: false, dataGaps: false }
};

interface CriticTierCaps {
    game: number; selection: number; key: number; lineMove: number; reason: number; gaps: number;
    role: boolean; dataGaps: boolean;
}

function renderCriticPromptWithCaps(legs: ProposedLeg[], round: number, caps: CriticTierCaps): string {
    const lines: string[] = [
        'PROPOSED LEGS - REVIEW ONLY THESE LEGS',
        `Round: ${round} | Proposed legs: ${legs.length}`,
        ''
    ];
    for (const leg of legs) {
        const selection = clampText(leg.selection || leg.market || leg.row, caps.selection);
        const market = inferMarketLabel(selection, leg.market);
        const price = clampText(leg.price ?? 'not provided', 40);
        const keyNumbers = clampText(leg.dossier?.keyNumbers || 'not provided', caps.key);
        const lineMove = clampText(leg.dossier?.lineMove || 'not provided', caps.lineMove);
        lines.push(
            `LEG ${leg.legId} | Row ${leg.row}`,
            `Game: ${clampText(leg.game || 'unknown game', caps.game)}${leg.eventId ? ` | event_id=${leg.eventId}` : ''}`,
            `Market: ${market} | Selection: ${selection} | Price: ${price}`,
            renderCriticMetricsLine(leg),
            `Key numbers: ${keyNumbers}`,
            `Line move: ${lineMove}`
        );
        const dataGaps = clampText(leg.dossier?.dataGaps || '', caps.gaps);
        if (caps.dataGaps && dataGaps && !/^none reported$/i.test(dataGaps)) {
            lines.push(`Data gaps: ${dataGaps}`);
        }
        if (caps.role) {
            lines.push(`Proposed by: ${clampText(leg.analystSeat, 40)}${leg.analystRole ? ` (${clampText(leg.analystRole, 60)})` : ''}`);
        }
        if (caps.reason > 0) {
            lines.push(`Reason: ${clampText(leg.reason || 'not provided', caps.reason)}`);
        }
        lines.push('');
    }
    lines.push('Return risks only. Use supplied key numbers and line move; never claim data is missing when present.');
    return lines.join('\n');
}

function renderCriticPromptTier(legs: ProposedLeg[], round: number, tier: CriticPromptTier): string {
    if (tier === 'full') {
        const lines: string[] = [
            'PROPOSED LEGS - REVIEW ONLY THESE LEGS',
            `Round: ${round} | Proposed legs: ${legs.length}`,
            ''
        ];
        for (const leg of legs) {
            lines.push(
                `LEG ${leg.legId} | Row ${leg.row}`,
                `Game: ${clampText(leg.game || 'unknown game', 180)}${leg.eventId ? ` | event_id=${leg.eventId}` : ''}`,
                `Selection: ${clampText(leg.selection || leg.market || leg.row, 220)}`,
                `Price: ${clampText(leg.price ?? 'not provided', 60)}`,
                `Proposed by: ${clampText(leg.analystSeat, 60)}${leg.analystRole ? ` (${clampText(leg.analystRole, 80)})` : ''}`,
                `Analyst stated reason: ${clampText(leg.reason || 'not provided', 420)}`,
                'Game dossier:',
                ...renderDossier(leg.dossier),
                ''
            );
        }
        lines.push('Return risks only. Do not pass, fail, approve, or veto any leg. Use the supplied game key numbers; never claim data is missing when it is present.');
        return lines.join('\n');
    }
    const caps = CRITIC_TIER_CAPS[tier];
    return renderCriticPromptWithCaps(legs, round, caps);
}

/** Critic prompt: only the proposed legs, each with dossier, price, and the analyst's stated reason. */
export function buildCriticPrompt(input: {
    legs: ProposedLeg[];
    round?: number;
    lessons?: string;
    maxPromptChars?: number;
    systemInstructionChars?: number;
    onCoreFit?: (fit: ScopedCoreFit) => void;
    onLessonFit?: (fit: LessonFitStats | null) => void;
}): string {
    const round = input.round ?? 1;
    const systemChars = input.systemInstructionChars || 0;
    const finiteCap = typeof input.maxPromptChars === 'number' && input.maxPromptChars > 0
        ? input.maxPromptChars
        : Number.POSITIVE_INFINITY;
    const fullBase = renderCriticPromptTier(input.legs, round, 'full');
    let basePrompt = fullBase;
    let coreFit: ScopedCoreFit = {
        tier: 'full',
        originalChars: fullBase.length,
        fittedChars: fullBase.length,
        cappedFields: []
    };
    if (Number.isFinite(finiteCap) && systemChars + fullBase.length > finiteCap) {
        const tiers: Array<Exclude<CriticPromptTier, 'full'>> = ['compact', 'tight', 'minimal'];
        for (const tier of tiers) {
            const candidate = renderCriticPromptTier(input.legs, round, tier);
            basePrompt = candidate;
            coreFit = {
                tier,
                originalChars: fullBase.length,
                fittedChars: candidate.length,
                cappedFields: ['game', 'selection', 'keyNumbers', 'lineMove', ...(tier !== 'minimal' ? ['reason'] : []), ...(tier === 'compact' ? ['dataGaps'] : [])]
            };
            if (systemChars + candidate.length <= finiteCap) break;
        }
        // Many-leg boards (for example 14 proposed legs) can still exceed the smallest
        // fixed tier. Scale every per-leg field down together until the prompt fits.
        if (systemChars + basePrompt.length > finiteCap) {
            for (let step = 20; step >= 0; step--) {
                const scale = step / 20;
                const caps: CriticTierCaps = {
                    game: Math.max(16, Math.floor(70 * scale)),
                    selection: Math.max(12, Math.floor(80 * scale)),
                    key: Math.max(20, Math.floor(100 * scale)),
                    lineMove: Math.max(12, Math.floor(60 * scale)),
                    reason: 0,
                    gaps: 0,
                    role: false,
                    dataGaps: false
                };
                const candidate = renderCriticPromptWithCaps(input.legs, round, caps);
                if (systemChars + candidate.length <= finiteCap) {
                    basePrompt = candidate;
                    coreFit = {
                        tier: 'minimal',
                        originalChars: fullBase.length,
                        fittedChars: candidate.length,
                        cappedFields: ['game', 'selection', 'keyNumbers', 'lineMove']
                    };
                    break;
                }
            }
        }
    }
    input.onCoreFit?.(coreFit);
    const fitted = appendFittedScopedLessons(basePrompt, {
        lessons: input.lessons,
        maxPromptChars: input.maxPromptChars,
        systemInstructionChars: input.systemInstructionChars,
        seat: 'critic'
    });
    input.onLessonFit?.(fitted.fit);
    return fitted.prompt;
}

interface ManagerPromptInput {
    legs: ProposedLeg[];
    critic: CriticRisksOutput | null;
    targetLegs: number;
    constraints: string[];
    acceptedLegs?: ProposedLeg[];
    managerBrief?: string;
    round?: number;
}

/** Many-leg manager prompt fallback: scales every per-leg field down together until it fits. */
function renderManagerPromptCompact(input: ManagerPromptInput, bodyBudget: number): string {
    const accepted = input.acceptedLegs || [];
    const acceptedIds = new Set(accepted.map((l) => l.legId));
    const criticByLeg = new Map((input.critic?.legs || []).map((l) => [l.legId, l]));
    const header = [
        'PROPOSED LEGS AND CRITIC RISKS - FINAL CALL',
        `Requested parlay scope: ${input.targetLegs} leg(s)`,
        `Constraints: ${input.constraints.length > 0 ? input.constraints.map((c) => clampText(c, 180)).join(' | ') : 'none stated'}`,
        `Round: ${input.round ?? 1}`,
        ''
    ];
    const footer = 'Decide every leg and the parlay. Use the supplied game key numbers; decline only for true Data gaps. If you keep a high-risk leg, state why you accept the risk. Never accept negative EV to fill scope; a moneyline worse than -220 needs EV edge above 5%. If fewer legs qualify, return a shorter ticket or wageringPass, never a padded or 1-leg parlay.';
    let fallback = '';
    for (let step = 20; step >= 0; step--) {
        const scale = step / 20;
        const gameCap = Math.max(18, Math.floor(110 * scale));
        const selectionCap = Math.max(14, Math.floor(150 * scale));
        const reasonCap = Math.max(12, Math.floor(180 * scale));
        const riskCap = Math.max(16, Math.floor(120 * scale));
        const whyCap = Math.max(16, Math.floor(140 * scale));
        const keyCap = Math.max(12, Math.floor(140 * scale));
        const riskCount = scale >= 0.5 ? 3 : 1;
        const lines: string[] = [...header];
        for (const leg of input.legs) {
            const critic = criticByLeg.get(leg.legId);
            const riskItems = (critic?.risks || []).slice(0, riskCount);
            const riskText = critic
                ? `${critic.severity.toUpperCase()} risk` + (riskItems.length > 0
                    ? `: ${riskItems.map((r) => `[${r.severity}] ${clampText(r.risk, riskCap)} (why: ${clampText(r.whyLegMayFail, whyCap)})`).join('; ')}`
                    : ': no specific risks listed')
                : 'no critic risks supplied';
            lines.push(
                `${acceptedIds.has(leg.legId) ? 'ACCEPTED (DONE) ' : ''}LEG ${leg.legId} | Row ${leg.row}`,
                `Game: ${clampText(leg.game || 'unknown game', gameCap)}${leg.eventId ? ` | event_id=${leg.eventId}` : ''}`,
                `Selection: ${clampText(leg.selection || leg.market || leg.row, selectionCap)} | Price: ${clampText(leg.price ?? 'not provided', 30)}`,
                `Critic: ${riskText}`,
                `Reason: ${clampText(leg.reason || 'not provided', reasonCap)}`,
                `Key numbers: ${clampText(leg.dossier?.keyNumbers || 'not provided', keyCap)}`,
                ''
            );
        }
        if (input.managerBrief) {
            lines.push('Manager brief from the prior round:', clampText(input.managerBrief, Math.max(24, Math.floor(300 * scale))), '');
        }
        lines.push(footer);
        const candidate = lines.join('\n');
        fallback = candidate;
        if (candidate.length <= bodyBudget) return candidate;
    }
    return fallback;
}

/** Manager prompt: proposed legs with reasons + critic risks + scope + constraints. Never the full board. */
export function buildManagerPrompt(input: {
    legs: ProposedLeg[];
    critic: CriticRisksOutput | null;
    targetLegs: number;
    constraints: string[];
    acceptedLegs?: ProposedLeg[];
    managerBrief?: string;
    round?: number;
    lessons?: string;
    maxPromptChars?: number;
    systemInstructionChars?: number;
}): string {
    const accepted = input.acceptedLegs || [];
    const acceptedIds = new Set(accepted.map((l) => l.legId));
    const criticByLeg = new Map((input.critic?.legs || []).map((l) => [l.legId, l]));
    const lines: string[] = [
        'PROPOSED LEGS AND CRITIC RISKS - FINAL CALL',
        `Requested parlay scope: ${input.targetLegs} leg(s)`,
        `Constraints: ${input.constraints.length > 0 ? input.constraints.map((c) => clampText(c, 180)).join(' | ') : 'none stated'}`,
        `Round: ${input.round ?? 1}`,
        ''
    ];
    for (const leg of input.legs) {
        const critic = criticByLeg.get(leg.legId);
        const criticText = critic
            ? `${critic.severity.toUpperCase()} risk` + (critic.risks.length > 0
                ? `: ${critic.risks.map((r) => `[${r.severity}] ${clampText(r.risk, 180)} (why: ${clampText(r.whyLegMayFail, 200)})`).join('; ')}`
                : ': no specific risks listed')
            : 'no critic risks supplied';
        lines.push(
            `${acceptedIds.has(leg.legId) ? 'ACCEPTED (DONE) ' : ''}LEG ${leg.legId} | Row ${leg.row}`,
            `Game: ${clampText(leg.game || 'unknown game', 180)}${leg.eventId ? ` | event_id=${leg.eventId}` : ''}`,
            `Selection: ${clampText(leg.selection || leg.market || leg.row, 220)}`,
            `Price: ${clampText(leg.price ?? 'not provided', 60)}`,
            renderCriticMetricsLine(leg),
            `Proposed by: ${clampText(leg.analystSeat, 60)}${leg.analystRole ? ` (${clampText(leg.analystRole, 80)})` : ''}`,
            `Analyst stated reason: ${clampText(leg.reason || 'not provided', 420)}`,
            'Game key numbers:',
            ...renderDossier(leg.dossier),
            `Critic risks: ${criticText}`,
            ''
        );
    }
    if (input.managerBrief) {
        lines.push('Manager brief from the prior round:', clampText(input.managerBrief, 1400), '');
    }
    lines.push('Decide every leg and the parlay. Use the supplied game key numbers; decline only for true Data gaps. If you keep a high-risk leg, state why you accept the risk. Never accept negative EV to fill scope; a moneyline worse than -220 needs EV edge above 5%. If fewer legs qualify, return a shorter ticket or wageringPass, never a padded or 1-leg parlay.');
    let basePrompt = lines.join('\n');
    const systemChars = input.systemInstructionChars || 0;
    const finiteCap = typeof input.maxPromptChars === 'number' && input.maxPromptChars > 0
        ? input.maxPromptChars
        : Number.POSITIVE_INFINITY;
    if (Number.isFinite(finiteCap) && systemChars + basePrompt.length > finiteCap) {
        basePrompt = renderManagerPromptCompact(input, Math.max(0, finiteCap - systemChars));
    }
    return appendFittedScopedLessons(basePrompt, {
        lessons: input.lessons,
        maxPromptChars: input.maxPromptChars,
        systemInstructionChars: input.systemInstructionChars,
        seat: 'manager'
    }).prompt;
}

/** Parse critic output into risks only. Veto/pass/fail fields are ignored and never returned. */
export function parseCriticRisks(
    textOrObject: unknown,
    suppliedLegs: ProposedLeg[],
    seat = 'critic'
): CriticRisksOutput {
    const parsed = parseJsonObjectFromText(textOrObject);
    if (!parsed) throw new Error('Critic output was not a valid JSON object.');
    const byId = new Map(suppliedLegs.map((l) => [l.legId, l]));
    const byRow = new Map(suppliedLegs.map((l) => [l.row.toUpperCase(), l]));
    const rawLegs: any[] = Array.isArray(parsed.legs)
        ? parsed.legs
        : Array.isArray(parsed.risks)
          ? parsed.risks
          : Array.isArray(parsed.row_risks)
            ? parsed.row_risks
            : [];
    const out: CriticLegRisks[] = [];
    for (const raw of rawLegs) {
        if (!raw || typeof raw !== 'object') continue;
        const legId = clampText(raw.legId ?? raw.leg_id ?? raw.id ?? '', 40);
        const row = clampText(raw.row ?? '', 20).toUpperCase();
        const matched = (legId && byId.get(legId)) || (row && byRow.get(row));
        if (!matched) continue; // never accept risks for legs that were not proposed
        const rawRisks = Array.isArray(raw.risks) ? raw.risks : [];
        const risks: LegRisk[] = [];
        for (const r of rawRisks) {
            if (typeof r === 'string') {
                const risk = clampText(r, 240);
                if (risk) risks.push({ risk, severity: severity(raw.severity), whyLegMayFail: risk });
                continue;
            }
            if (!r || typeof r !== 'object') continue;
            // Risks only: pass/fail/veto fields are intentionally ignored.
            const risk = clampText(r.risk ?? r.what_can_go_wrong ?? r.whatCanGoWrong ?? r.note ?? r.key_risk, 240);
            const why = clampText(r.whyLegMayFail ?? r.why ?? r.reason ?? r.why_it_may_fail, 280);
            if (!risk && !why) continue;
            risks.push({
                risk: risk || why,
                severity: severity(r.severity),
                whyLegMayFail: why || risk
            });
        }
        const topSeverity = risks.reduce<RiskSeverity>(
            (acc, r) => (r.severity === 'high' ? 'high' : r.severity === 'medium' && acc !== 'high' ? 'medium' : acc),
            severity(raw.severity)
        );
        out.push({ legId: matched.legId, row: matched.row, severity: topSeverity, risks });
    }
    // Every supplied leg gets a mapped entry, even when the critic found no risk.
    for (const leg of suppliedLegs) {
        if (!out.some((l) => l.legId === leg.legId)) {
            out.push({ legId: leg.legId, row: leg.row, severity: 'low', risks: [] });
        }
    }
    return { seat: clampText(parsed.seat || seat, 60) || seat, legs: out };
}

export function buildSecondRoundBrief(decision: ManagerDecision): string {
    const lines: string[] = [];
    lines.push(`Accepted legs (marked DONE): ${decision.acceptedLegIds.length > 0 ? decision.acceptedLegIds.join(', ') : 'none'}`);
    for (const d of decision.declined) {
        lines.push(`Declined ${d.legId} (${d.row}): ${clampText(d.reason, 260)} | Acceptable there: ${clampText(d.acceptableAlternative, 280)}`);
    }
    if (decision.managerBrief.trim()) lines.push(`Manager brief: ${clampText(decision.managerBrief, 900)}`);
    return lines.join('\n');
}

export function buildGapFillPrompt(input: {
    fullBoardText: string;
    acceptedLegs: ProposedLeg[];
    decision: ManagerDecision;
    targetLegs: number;
    constraints: string[];
}): string {
    const acceptedIds = new Set(input.acceptedLegs.map((l) => l.legId));
    const need = Math.max(0, input.targetLegs - input.acceptedLegs.length);
    const lines: string[] = [
        'SECOND ANALYSIS ROUND - GAP FILLERS ONLY',
        `Need ${need} more leg(s) to reach ${input.targetLegs}-leg parlay scope.`,
        `Constraints: ${input.constraints.length > 0 ? input.constraints.join(' | ') : 'none stated'}`,
        '',
        'Accepted legs - DONE, do not propose again:',
        ...(input.acceptedLegs.length > 0
            ? input.acceptedLegs.map((l) => `- ${l.legId} ${l.row}: ${clampText(l.selection || l.row, 160)}${acceptedIds.has(l.legId) ? ' [DONE]' : ''}`)
            : ['- none']),
        '',
        'Manager brief:',
        buildSecondRoundBrief(input.decision),
        '',
        'Propose only legs that fill the gap. You may use other markets on games already on the board. Return your normal analyst scorecard JSON.',
        '',
        'FULL BOARD:',
        input.fullBoardText
    ];
    return lines.join('\n');
}

/**
 * Parse manager decision. Rows/legs not supplied are ignored. An accepted high-risk
 * leg without riskAcceptanceReason is invalid and becomes a decline (never kept without a reason).
 */
export function parseManagerDecision(
    textOrObject: unknown,
    input: { legs: ProposedLeg[]; critic: CriticRisksOutput | null; targetLegs: number; seat?: string }
): ManagerDecision {
    const parsed = parseJsonObjectFromText(textOrObject);
    if (!parsed) throw new Error('Manager output was not a valid JSON object.');
    const byId = new Map(input.legs.map((l) => [l.legId, l]));
    const byRow = new Map(input.legs.map((l) => [l.row.toUpperCase(), l]));
    const criticByLeg = new Map((input.critic?.legs || []).map((l) => [l.legId, l]));
    const decisions: ManagerLegDecision[] = [];
    const seen = new Set<string>();
    const rawDecisions = Array.isArray(parsed.decisions) ? parsed.decisions : [];
    for (const raw of rawDecisions) {
        if (!raw || typeof raw !== 'object') continue;
        const legIdRaw = clampText(raw.legId ?? raw.leg_id ?? raw.id ?? '', 40);
        const rowRaw = clampText(raw.row ?? '', 20).toUpperCase();
        const leg = (legIdRaw && byId.get(legIdRaw)) || (rowRaw && byRow.get(rowRaw));
        if (!leg || seen.has(leg.legId)) continue; // no judgment on a leg that was not proposed
        seen.add(leg.legId);
        const critic = criticByLeg.get(leg.legId);
        const sev = critic?.severity || severity(raw.severity);
        const decisionRaw = String(raw.decision ?? raw.action ?? '').trim().toLowerCase();
        let decision: 'accept' | 'decline' = decisionRaw === 'accept' || decisionRaw === 'accepted' || decisionRaw === 'keep'
            ? 'accept'
            : 'decline';
        let reason: string | undefined = clampText(raw.reason ?? raw.rationale, 320);
        let riskAcceptanceReason: string | undefined = clampText(raw.riskAcceptanceReason ?? raw.risk_acceptance_reason ?? raw.acceptanceReason, 320);
        if (decision === 'accept' && riskAcceptanceReason && isPaddingScopeReason(riskAcceptanceReason)) {
            decision = 'decline';
            reason = `Dropped: padding acceptance reason is not valid (${riskAcceptanceReason})`;
            riskAcceptanceReason = undefined;
        }
        if (decision === 'accept') {
            const eligibility = evaluateParlayLegEligibility(leg);
            if ('reason' in eligibility) {
                decision = 'decline';
                reason = `Dropped: ${eligibility.reason}`;
                riskAcceptanceReason = undefined;
            }
        }
        if (decision === 'accept' && sev === 'high' && !riskAcceptanceReason) {
            decision = 'decline';
            reason = `Declined: high-risk leg accepted without a stated reason (${reason || 'no reason supplied'})`;
            riskAcceptanceReason = undefined;
        }
        if (decision === 'accept' && !riskAcceptanceReason) riskAcceptanceReason = undefined;
        decisions.push({
            legId: leg.legId,
            row: leg.row,
            decision,
            reason: reason || (decision === 'accept' ? 'Accepted by manager.' : 'Declined by manager.'),
            ...(riskAcceptanceReason ? { riskAcceptanceReason } : {}),
            severity: sev
        });
    }
    // Make sure every supplied leg has an explicit manager decision.
    for (const leg of input.legs) {
        if (seen.has(leg.legId)) continue;
        const critic = criticByLeg.get(leg.legId);
        decisions.push({
            legId: leg.legId,
            row: leg.row,
            decision: 'decline',
            reason: 'Manager gave no decision; declined by default.',
            severity: critic?.severity || 'low'
        });
    }
    const accepted = decisions.filter((d) => d.decision === 'accept');
    const declined = decisions.filter((d) => d.decision === 'decline');
    const rawParlay = parsed.parlay && typeof parsed.parlay === 'object' ? parsed.parlay : {};
    const rawParlayIds: string[] = Array.isArray(rawParlay.legIds)
        ? rawParlay.legIds.map((x: unknown) => clampText(x, 40))
        : Array.isArray(rawParlay.legs)
          ? rawParlay.legs.map((x: unknown) => (typeof x === 'string' ? clampText(x, 40) : clampText((x as any)?.legId ?? '', 40)))
          : [];
    const acceptedIds = accepted.map((d) => d.legId);
    const parlayIds = rawParlayIds.filter((id) => acceptedIds.includes(id));
    const parlayLegIds = parlayIds.length > 0 ? parlayIds : acceptedIds.slice(0, input.targetLegs);
    const parlayHighRisk = accepted.some((d) => d.legId && parlayLegIds.includes(d.legId) && d.severity === 'high');
    let parlayReason = clampText(rawParlay.reason ?? parsed.reason, 400);
    let parlayRiskReason: string | undefined = clampText(rawParlay.riskAcceptanceReason ?? rawParlay.risk_acceptance_reason, 400);
    if (parlayRiskReason && isPaddingScopeReason(parlayRiskReason)) parlayRiskReason = undefined;
    if (parlayHighRisk && !parlayRiskReason) {
        const legReasons = accepted
            .filter((d) => parlayLegIds.includes(d.legId) && d.severity === 'high' && d.riskAcceptanceReason)
            .map((d) => `${d.legId}: ${d.riskAcceptanceReason}`);
        parlayRiskReason = clampText(legReasons.join('; '), 400) || undefined;
    }
    if (parlayHighRisk && !parlayRiskReason) {
        // No accepted high-risk leg may stay in the parlay without a reason. Drop those legs.
        const safeIds = parlayLegIds.filter((id) => accepted.find((d) => d.legId === id)?.severity !== 'high');
        for (const d of accepted) {
            if (d.severity === 'high' && parlayLegIds.includes(d.legId)) {
                d.decision = 'decline';
                d.reason = `Dropped: high-risk parlay leg had no stated risk acceptance (${d.reason})`;
            }
        }
        parlayLegIds.splice(0, parlayLegIds.length, ...safeIds);
    }
    const acceptedFinal = decisions.filter((d) => d.decision === 'accept');
    const declinedFinal = decisions.filter((d) => d.decision === 'decline');
    const briefDeclines: ManagerBriefDecline[] = declinedFinal.map((d) => {
        const rawMatch = Array.isArray(parsed.managerBriefDeclines)
            ? parsed.managerBriefDeclines.find((x: any) => x && (x.legId === d.legId || x.row === d.row))
            : undefined;
        const alt = clampText(
            rawMatch?.acceptableAlternative ?? rawMatch?.acceptable_alternative ?? rawMatch?.whatWouldMakeAcceptable,
            300
        );
        return {
            legId: d.legId,
            row: d.row,
            reason: d.reason,
            acceptableAlternative: alt || 'A different market, a safer spread or total, another start time, or a game the manager trusts more.'
        };
    });
    const rawBrief = typeof parsed.managerBrief === 'string'
        ? parsed.managerBrief
        : typeof parsed.manager_brief === 'string'
          ? parsed.manager_brief
          : '';
    const fallbackBrief = buildSecondRoundBrief({
        seat: clampText(parsed.seat || input.seat || 'manager', 60) || 'manager',
        targetLegs: input.targetLegs,
        decisions,
        acceptedLegIds: acceptedFinal.map((d) => d.legId),
        declined: briefDeclines,
        parlay: { legIds: parlayLegIds, reason: parlayReason || 'Manager selected accepted legs.' },
        needsSecondRound: false,
        managerBrief: ''
    });
    const managerBrief = rawBrief.trim() ? rawBrief : fallbackBrief;
    const needsSecondRound = Boolean(
        parsed.needsSecondRound === true ||
        parsed.needs_second_round === true ||
        (acceptedFinal.length < input.targetLegs && declinedFinal.length > 0)
    );
    return {
        seat: clampText(parsed.seat || input.seat || 'manager', 60) || 'manager',
        targetLegs: input.targetLegs,
        decisions,
        acceptedLegIds: acceptedFinal.map((d) => d.legId),
        declined: briefDeclines,
        parlay: {
            legIds: parlayLegIds,
            reason: parlayReason || (parlayLegIds.length > 0 ? 'Manager selected accepted legs.' : 'No parlay locked.'),
            ...(parlayRiskReason ? { riskAcceptanceReason: parlayRiskReason } : {})
        },
        needsSecondRound,
        managerBrief
    };
}

export function parsePriceValue(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const text = String(value ?? '').trim();
    if (!text) return null;
    const m = text.match(/([+-]\d{3,5})\s*\)?\s*$/);
    if (m) return Number(m[1]);
    const num = Number(text.replace(/[^+\-\d.]/g, ''));
    return Number.isFinite(num) ? num : null;
}

export function extractPriceFromLine(line: string): string | undefined {
    const text = String(line || '');
    const matches = [...text.matchAll(/([+-]\d{3,5})/g)].map((m) => m[1]);
    return matches.length > 0 ? matches[matches.length - 1] : undefined;
}

export function priceMovedPastAccepted(acceptedPrice: unknown, latestPrice: unknown): boolean {
    const a = parsePriceValue(acceptedPrice);
    const b = parsePriceValue(latestPrice);
    if (a === null || b === null) return true; // no current snapshot = cannot lock a stale price
    return Math.abs(a - b) >= 1;
}

/**
 * Re-check every accepted leg against the latest snapshot before lock.
 * A moved leg gets one quick look; if it is not cleared, it drops. A stale price is never locked.
 */
export async function recheckAcceptedLegPrices(input: {
    accepted: ManagerLegDecision[];
    legsById: Map<string, ProposedLeg>;
    latestPriceForRow: (row: string, leg: ProposedLeg) => string | number | undefined | Promise<string | number | undefined>;
    quickLook?: (input: {
        leg: ManagerLegDecision;
        proposed: ProposedLeg;
        acceptedPrice: string;
        latestPrice: string;
    }) => boolean | { accept: boolean; reason?: string } | Promise<boolean | { accept: boolean; reason?: string }>;
}): Promise<PriceRecheckResult> {
    const acceptedOut: ManagerLegDecision[] = [];
    const rechecked: PriceRecheckResult['rechecked'] = [];
    const dropped: PriceRecheckResult['dropped'] = [];
    for (const leg of input.accepted) {
        const proposed = input.legsById.get(leg.legId);
        const acceptedPrice = String(proposed?.price ?? 'not provided');
        const latestRaw = await input.latestPriceForRow(leg.row, proposed || ({} as ProposedLeg));
        const latestPrice = latestRaw === undefined || latestRaw === null || latestRaw === ''
            ? 'missing'
            : String(latestRaw);
        if (!priceMovedPastAccepted(acceptedPrice, latestPrice)) {
            rechecked.push({ legId: leg.legId, row: leg.row, acceptedPrice, latestPrice, kept: true });
            acceptedOut.push(leg);
            continue;
        }
        let cleared = false;
        if (input.quickLook && proposed) {
            const look = await input.quickLook({ leg, proposed, acceptedPrice, latestPrice });
            cleared = typeof look === 'boolean' ? look : Boolean(look?.accept);
        }
        rechecked.push({ legId: leg.legId, row: leg.row, acceptedPrice, latestPrice, kept: cleared });
        if (cleared) {
            acceptedOut.push(leg);
        } else {
            dropped.push({
                legId: leg.legId,
                row: leg.row,
                acceptedPrice,
                latestPrice,
                reason: latestPrice === 'missing'
                    ? 'No current price snapshot; stale price not locked.'
                    : `Price moved from ${acceptedPrice} to ${latestPrice} past what the manager accepted; quick look did not clear it.`
            });
        }
    }
    return { accepted: acceptedOut, rechecked, dropped };
}

export interface SeatScopeMetrics {
    criticPromptCharsBefore: number;
    criticPromptCharsAfter: number;
    managerPromptCharsBefore: number;
    managerPromptCharsAfter: number;
    callsWithoutSecondRound: number;
    callsWithSecondRound: number;
    secondRoundUsed: boolean;
    callLog: string[];
    criticLessons?: LessonFitStats;
    managerLessons?: LessonFitStats;
    criticCoreFit?: ScopedCoreFit;
}

export interface SeatScopeSynthesisResult {
    finalAnalysis: any;
    decision: ManagerDecision;
    criticRisks: CriticRisksOutput | null;
    priceRecheck: PriceRecheckResult;
    metrics: SeatScopeMetrics;
}

export interface SeatScopeRunSeat {
    (input: { seat: 'critic' | 'manager'; systemInstruction: string; prompt: string; round: number }): Promise<string | Record<string, any>>;
}

/**
 * Seat-scoped afternoon critic + manager flow. Round-1 analyst reports are
 * supplied by the caller (analysts already get the full board). The critic gets
 * only proposed legs; the manager gets proposals + risks + scope + constraints.
 * One extra analyst round is allowed only when the manager cannot fill scope.
 */
export async function runSeatScopedSynthesis(input: {
    targetLegs: number;
    constraints: string[];
    round1Legs: ProposedLeg[];
    criticAgentId?: string;
    managerAgentId?: string;
    runSeat: SeatScopeRunSeat;
    runAnalystRound2?: (prompt: string) => Promise<ProposedLeg[]>;
    fullBoardText?: string;
    latestPriceForRow?: (row: string, leg: ProposedLeg) => string | number | undefined | Promise<string | number | undefined>;
    quickLook?: (input: any) => boolean | { accept: boolean; reason?: string } | Promise<boolean | { accept: boolean; reason?: string }>;
    /** Sizes of the old full-board prompts, for before/after reporting. */
    baselineCriticPromptChars?: number;
    baselineManagerPromptChars?: number;
    /** Lesson text carried by scoped prompts; trimmed by rank to fit provider caps. */
    historicalContext?: string;
    criticPromptMaxChars?: number;
    managerPromptMaxChars?: number;
}): Promise<SeatScopeSynthesisResult> {
    const callLog: string[] = [];
    let criticPromptCharsAfter = 0;
    let managerPromptCharsAfter = 0;
    let criticLessonsMetric: LessonFitStats | undefined;
    let managerLessonsMetric: LessonFitStats | undefined;
    let criticCoreFitMetric: ScopedCoreFit | undefined;
    const callSeat: SeatScopeRunSeat = async (args) => {
        callLog.push(`${args.seat}:${args.round}`);
        return input.runSeat(args);
    };

    const criticPrompt1 = buildCriticPrompt({
        legs: input.round1Legs,
        round: 1,
        lessons: input.historicalContext,
        maxPromptChars: input.criticPromptMaxChars,
        systemInstructionChars: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length,
        onCoreFit: (fit) => { if (!criticCoreFitMetric || fit.tier !== 'full') criticCoreFitMetric = fit; },
        onLessonFit: (fit) => { if (fit) criticLessonsMetric = fit; }
    });
    criticPromptCharsAfter = Math.max(criticPromptCharsAfter, criticPrompt1.length);
    const criticRaw1 = await callSeat({
        seat: 'critic',
        systemInstruction: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION,
        prompt: criticPrompt1,
        round: 1
    });
    const criticRisks1 = parseCriticRisks(criticRaw1, input.round1Legs, input.criticAgentId || 'critic');

    const managerBasePrompt1 = buildManagerPrompt({
        legs: input.round1Legs,
        critic: criticRisks1,
        targetLegs: input.targetLegs,
        constraints: input.constraints,
        round: 1,
        maxPromptChars: input.managerPromptMaxChars,
        systemInstructionChars: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length
    });
    const managerBuilt1 = appendFittedScopedLessons(managerBasePrompt1, {
        lessons: input.historicalContext,
        maxPromptChars: input.managerPromptMaxChars,
        systemInstructionChars: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length,
        seat: 'manager'
    });
    const managerPrompt1 = managerBuilt1.prompt;
    if (managerBuilt1.fit) managerLessonsMetric = managerBuilt1.fit;
    managerPromptCharsAfter = Math.max(managerPromptCharsAfter, managerPrompt1.length);
    const managerRaw1 = await callSeat({
        seat: 'manager',
        systemInstruction: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION,
        prompt: managerPrompt1,
        round: 1
    });
    let decision = parseManagerDecision(managerRaw1, {
        legs: input.round1Legs,
        critic: criticRisks1,
        targetLegs: input.targetLegs,
        seat: input.managerAgentId
    });

    let allLegs = [...input.round1Legs];
    let criticRisks = criticRisks1;
    let secondRoundUsed = false;

    const filled = (d: ManagerDecision, legs: ProposedLeg[]) => {
        const ids = new Set(legs.map((l) => l.legId));
        return d.acceptedLegIds.filter((id) => ids.has(id)).length >= input.targetLegs;
    };

    if (!filled(decision, allLegs) && decision.needsSecondRound && input.runAnalystRound2) {
        // Cap: exactly one extra round.
        secondRoundUsed = true;
        const acceptedLegs = allLegs.filter((l) => decision.acceptedLegIds.includes(l.legId));
        const gapPrompt = buildGapFillPrompt({
            fullBoardText: input.fullBoardText || '',
            acceptedLegs,
            decision,
            targetLegs: input.targetLegs,
            constraints: input.constraints
        });
        callLog.push('analysts:round2');
        const gapLegsRaw = await input.runAnalystRound2(gapPrompt);
        const existingRows = new Set(allLegs.map((l) => l.row.toUpperCase()));
        const gapLegs = (gapLegsRaw || [])
            .filter((l) => l && l.row && !existingRows.has(String(l.row).toUpperCase()))
            .map((l, idx) => ({ ...l, legId: `R2-L${idx + 1}`, round: 2 }));
        if (gapLegs.length > 0) {
            const criticPrompt2 = buildCriticPrompt({
                legs: gapLegs,
                round: 2,
                lessons: input.historicalContext,
                maxPromptChars: input.criticPromptMaxChars,
                systemInstructionChars: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length,
                onCoreFit: (fit) => { if (!criticCoreFitMetric || fit.tier !== 'full') criticCoreFitMetric = fit; },
                onLessonFit: (fit) => { if (fit) criticLessonsMetric = fit; }
            });
            criticPromptCharsAfter = Math.max(criticPromptCharsAfter, criticPrompt2.length);
            const criticRaw2 = await callSeat({
                seat: 'critic',
                systemInstruction: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION,
                prompt: criticPrompt2,
                round: 2
            });
            const gapRisks = parseCriticRisks(criticRaw2, gapLegs, input.criticAgentId || 'critic');
            criticRisks = {
                seat: criticRisks1.seat,
                legs: [...criticRisks1.legs, ...gapRisks.legs]
            };
            allLegs = [...allLegs, ...gapLegs];
            const managerBasePrompt2 = buildManagerPrompt({
                legs: [...acceptedLegs, ...gapLegs],
                critic: criticRisks,
                targetLegs: input.targetLegs,
                constraints: input.constraints,
                acceptedLegs,
                managerBrief: decision.managerBrief,
                round: 2,
                maxPromptChars: input.managerPromptMaxChars,
                systemInstructionChars: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length
            });
            const managerBuilt2 = appendFittedScopedLessons(managerBasePrompt2, {
                lessons: input.historicalContext,
                maxPromptChars: input.managerPromptMaxChars,
                systemInstructionChars: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length,
                seat: 'manager'
            });
            const managerPrompt2 = managerBuilt2.prompt;
            if (managerBuilt2.fit) managerLessonsMetric = managerBuilt2.fit;
            managerPromptCharsAfter = Math.max(managerPromptCharsAfter, managerPrompt2.length);
            const managerRaw2 = await callSeat({
                seat: 'manager',
                systemInstruction: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION,
                prompt: managerPrompt2,
                round: 2
            });
            decision = parseManagerDecision(managerRaw2, {
                legs: allLegs,
                critic: criticRisks,
                targetLegs: input.targetLegs,
                seat: input.managerAgentId
            });
        }
    }

    // After one extra round, the manager takes the best available or the parlay stays short.
    const legsById = new Map(allLegs.map((l) => [l.legId, l]));
    const acceptedDecisions = decision.decisions.filter((d) => d.decision === 'accept' && legsById.has(d.legId));
    const latestPriceForRow = input.latestPriceForRow || ((_row: string, leg: ProposedLeg) => leg.price);
    const priceRecheck = await recheckAcceptedLegPrices({
        accepted: acceptedDecisions,
        legsById,
        latestPriceForRow,
        ...(input.quickLook ? { quickLook: input.quickLook } : {})
    });
    const keptIds = new Set(priceRecheck.accepted.map((d) => d.legId));
    const parlayIds = decision.parlay.legIds.filter((id) => keptIds.has(id));
    const finalParlayIds = parlayIds.length > 0 ? parlayIds : priceRecheck.accepted.slice(0, input.targetLegs).map((d) => d.legId);
    const picks = priceRecheck.accepted
        .filter((d) => finalParlayIds.includes(d.legId))
        .map((d) => {
            const leg = legsById.get(d.legId)!;
            return {
                row: d.row,
                leg_id: d.legId,
                event_id: leg.eventId,
                selection: leg.selection || leg.market || d.row,
                price: leg.price,
                reason: d.reason,
                ...(d.riskAcceptanceReason ? { risk_acceptance_reason: d.riskAcceptanceReason } : {}),
                risk_severity: d.severity
            };
        });
    const lockedLegIds = picks.map((p) => p.leg_id);
    const ticketType = picks.length === 0 ? 'none' : picks.length === 1 ? 'single' : picks.length === 2 ? 'double' : 'parlay';
    const uiTitle = picks.length === 0
        ? 'No play'
        : picks.length === 1
          ? 'Single Wager'
          : picks.length === 2
            ? 'Double'
            : `${picks.length}-Leg Parlay`;
    const droppedRows = [...decision.declined, ...priceRecheck.dropped.map((x) => ({
        legId: x.legId,
        row: x.row,
        reason: x.reason,
        acceptableAlternative: ''
    }))];
    const reviewedLegs = criticRisks?.legs?.length ?? allLegs.length;
    const verificationDetail = picks.length > 0
        ? `Seat-scoped verification passed: Risk Critic reviewed ${reviewedLegs} proposed leg(s); Manager accepted ${picks.length}/${input.targetLegs} leg(s) (${picks.map((p) => p.row).join(', ')}); price recheck passed.`
        : `Seat-scoped verification passed as NO PLAY: Risk Critic reviewed ${reviewedLegs} proposed leg(s); Manager accepted 0/${input.targetLegs} leg(s).`;
    const finalAnalysis: any = {
        ui_title: uiTitle,
        ticketType,
        picks,
        legs: picks,
        parlay: {
            legIds: lockedLegIds,
            rows: picks.map((p) => p.row),
            reason: decision.parlay.reason,
            legCount: picks.length,
            ticketType,
            isParlay: picks.length >= 2
        },
        reason: decision.parlay.reason,
        managerDecision: decision,
        criticRisks,
        priceRecheck,
        seatScope: {
            targetLegs: input.targetLegs,
            acceptedLegIds: lockedLegIds,
            declined: droppedRows,
            shortfall: Math.max(0, input.targetLegs - lockedLegIds.length),
            secondRoundUsed,
            managerBrief: secondRoundUsed ? decision.managerBrief : undefined,
            constraints: input.constraints
        },
        wageringPass: picks.length === 0,
        criticApproved: picks.length > 0,
        verified: true,
        verification: {
            success: true,
            attempts: 1,
            method: 'seat_scoped_critic_manager',
            detail: verificationDetail
        }
    };
    const metrics: SeatScopeMetrics = {
        criticPromptCharsBefore: input.baselineCriticPromptChars ?? 0,
        criticPromptCharsAfter,
        managerPromptCharsBefore: input.baselineManagerPromptChars ?? 0,
        managerPromptCharsAfter,
        callsWithoutSecondRound: 4,
        callsWithSecondRound: 8,
        secondRoundUsed,
        callLog,
        ...(criticLessonsMetric ? { criticLessons: criticLessonsMetric } : {}),
        ...(managerLessonsMetric ? { managerLessons: managerLessonsMetric } : {}),
        ...(criticCoreFitMetric ? { criticCoreFit: criticCoreFitMetric } : {})
    };
    return { finalAnalysis, decision, criticRisks, priceRecheck, metrics };
}

function extractSideFormAndMargin(fundamentals: string): string | undefined {
    const text = String(fundamentals || '').trim();
    if (!text || /^Unavailable$/i.test(text)) return undefined;
    const parts: string[] = [];
    for (const side of ['Home', 'Away'] as const) {
        const sideMatch = text.match(new RegExp(`${side}\\s*(?:\\(([^)]+)\\))?\\s*:([\\s\\S]*?)(?=\\b(?:Home|Away)\\s*(?:\\([^)]+\\))?\\s*:|$)`, 'i'));
        if (!sideMatch) continue;
        const label = (sideMatch[1] || side).trim();
        const body = sideMatch[2] || '';
        const wl = body.match(/(?:W-L\s*)?(\d+-\d+)/)?.[1];
        const net = body.match(/(?:Net\s*Margin|Net|Diff)\s*:?\s*([+-]?\d+(?:\.\d+)?)/i)?.[1];
        const l5 = body.match(/\bL5:\s*(\d+-\d+)/i)?.[1];
        const bits = [wl, net !== undefined ? `net ${net}` : '', l5 ? `L5 ${l5}` : ''].filter(Boolean);
        if (bits.length > 0) parts.push(`${label}: ${bits.join(' ')}`);
    }
    return parts.length > 0 ? parts.join(' | ') : clampText(text, 200);
}

function extractHealthAndOuts(injuries: string): string | undefined {
    const text = String(injuries || '').trim();
    if (!text || /^Unavailable$/i.test(text)) return undefined;
    const health = text.match(/Health\s*Balance:\s*([^|\n]+)/i)?.[1]?.trim();
    const summary = text.match(/Summary:\s*([^|\n]+)/i)?.[1]?.trim();
    if (!health && !summary && /injury[^|\n]*(?:unavailable|unknown|not available)|no injury (?:data|rows)/i.test(text)) {
        return clampText(text, 180);
    }
    const outCounts = [...text.matchAll(/(\d+)\s+OUT\b/gi)]
        .map((m) => Number(m[1]))
        .filter((n) => Number.isFinite(n));
    const outText = outCounts.length > 0
        ? `OUT count ${outCounts.join(' vs ')}`
        : `${(text.match(/\bOUT\b/gi) || []).length} OUT listed`;
    const parts = [
        health ? `Health Balance: ${health}` : '',
        outText,
        summary ? `Summary: ${summary}` : ''
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(' | ') : clampText(text, 180);
}

function marketSegments(market: string): string[] {
    const cleaned = String(market || '')
        .replace(/\[MARKET MOVEMENT:[^\]]*\]/gi, ' ')
        .replace(/\[[^\]]*\]/g, ' ');
    return cleaned
        .split(/[|\n]/)
        .map((s) => s.replace(/[[\]]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(Boolean);
}

function fitMarketLine(line: string, max = 190): string {
    if (line.length <= max) return line;
    const deltaMatch = line.match(/ \(move [^)]+\)$/);
    const suffix = deltaMatch?.[0] || '';
    const core = suffix ? line.slice(0, -suffix.length) : line;
    const pair = core.match(/^(Market: open )(.*?)( -> current )(.*)$/);
    if (pair) {
        const available = Math.max(24, max - pair[1]!.length - pair[3]!.length - suffix.length);
        const openBudget = Math.max(12, Math.floor(available * 0.45));
        const currentBudget = Math.max(12, available - openBudget);
        return `${pair[1]}${clampText(pair[2], openBudget)}${pair[3]}${clampText(pair[4], currentBudget)}${suffix}`;
    }
    return clampText(line, max);
}

function extractMarketKeyNumbers(market: string, rows?: string): string | undefined {
    const segs = marketSegments(market);
    let open = '';
    let current = '';
    let delta = '';
    let divergence = '';
    const otherLabelled: string[] = [];
    for (const seg of segs) {
        const pair = seg.match(/^(?:(?:Spread|Total|Line|ML|Moneyline)\s*:\s*)?Open(?:\s*:\s*|\s+)(.+?)\s*->\s*(?:Current|Latest)(?:\s*:\s*|\s+)(.+)$/i);
        if (pair) {
            if (!open) open = pair[1]!.trim();
            if (!current) current = pair[2]!.trim();
            continue;
        }
        const labelled = seg.match(/^(Open|Current|Latest|Delta|Divergence|Spread|Total|Line|ML|Moneyline)(?:\s*:\s*|\s+)(.+)$/i);
        if (!labelled) continue;
        const label = labelled[1]!.trim().toLowerCase();
        const value = labelled[2]!.trim();
        if (label === 'open') {
            if (!open) open = value;
        } else if (label === 'current' || label === 'latest') {
            if (!current) current = value;
        } else if (label === 'delta') {
            if (!delta) delta = value;
        } else if (label === 'divergence') {
            if (!divergence) divergence = value;
        } else {
            otherLabelled.push(`${labelled[1]!.trim()}: ${value}`);
        }
    }
    const meaningfulDivergence = divergence && !/^(?:none|n\/a|na|unknown|unavailable|-)$/i.test(divergence)
        ? divergence
        : '';
    if (open || current) {
        let line = `Market: open ${open || '-'} -> current ${current || '-'}`;
        if (delta) line += ` (move ${delta})`;
        if (meaningfulDivergence) {
            const withDivergence = `${line} | Divergence: ${meaningfulDivergence}`;
            if (withDivergence.length <= 190) line = withDivergence;
        }
        return fitMarketLine(line);
    }
    const fallbackParts = [...otherLabelled];
    if (delta) fallbackParts.push(`Delta: ${delta}`);
    if (meaningfulDivergence) fallbackParts.push(`Divergence: ${meaningfulDivergence}`);
    if (fallbackParts.length > 0) return clampText(`Market: ${fallbackParts.join(' | ')}`, 190);
    const rowText = String(rows || '').trim();
    if (rowText) return clampText(rowText, 190);
    const text = marketSegments(market).join(' | ');
    return text && !/^Unavailable$/i.test(text) ? clampText(`Market: ${text}`, 190) : undefined;
}

function extractMarketLineMove(market: string): string | undefined {
    const text = String(market || '').trim();
    if (!text || /^Unavailable$/i.test(text)) return undefined;
    const segs = marketSegments(text).filter((s) => /steam|divergence|line move|against|toward|moved/i.test(s));
    return segs.length > 0 ? clampText(segs.join(' | '), 190) : clampText(text, 160);
}

function mergeLegDossier(primary: LegDossier | undefined, fallback: LegDossier | undefined): LegDossier | undefined {
    if (!primary) return fallback;
    if (!fallback) return primary;
    const out: LegDossier = { ...fallback };
    for (const key of Object.keys(primary) as Array<keyof LegDossier>) {
        const value = primary[key];
        if (value !== undefined && value !== null && String(value).trim() !== '' && !/^not provided$/i.test(String(value).trim())) {
            (out as any)[key] = value;
        }
    }
    if (primary.dataGaps) out.dataGaps = primary.dataGaps;
    return out;
}

/** Compact per-event key numbers for seat-scope prompts from the Hop-1 unified dossier entry. */
export function buildLegDossierFromUnifiedEntry(entry: UnifiedGameDossierEntry | null | undefined): LegDossier {
    if (!entry) return { dataGaps: 'no dossier entry for this event' };
    const gapParts: string[] = [];
    const gapLine = formatDossierGapLine(
      getDossierEntryGaps(entry),
      entry.gapNotes,
      entry.fundamentalsUnavailableReason
    );
    if (gapLine) gapParts.push(gapLine);
    if (entry.injuryStatus && entry.injuryStatus !== 'available') {
        gapParts.push(clampText(entry.injuryStatusReason || 'injury data unknown', 100));
    }
    const dataGaps = gapParts.join('; ') || 'none reported';
    const market = String(entry.market || '');
    const pFinal = (entry as any).pFinal ?? (entry as any).p_final;
    const edgeHurdle = (entry as any).edgeHurdle ?? (entry as any).edge_hurdle;
    return {
        keyNumbers: extractMarketKeyNumbers(market, entry.rows),
        injuries: extractHealthAndOuts(String(entry.injuries || '')),
        form: extractSideFormAndMargin(String(entry.fundamentals || '')),
        weather: entry.weather && !/^Unavailable$/i.test(entry.weather) ? clampText(entry.weather, 130) : undefined,
        lineMove: extractMarketLineMove(market),
        ...(pFinal !== undefined && pFinal !== null ? { pFinal: clampText(pFinal, 100) } : {}),
        ...(edgeHurdle !== undefined && edgeHurdle !== null ? { edgeHurdle: clampText(edgeHurdle, 100) } : {}),
        dataGaps
    };
}

/** Row -> event/game map and per-event dossiers from the unified dossier (Hop-1 output). */
export function buildSeatScopeEventContext(entries: UnifiedGameDossierEntry[] | null | undefined): {
    gameByRow: Record<string, { eventId?: string; game?: string; line?: string }>;
    dossierByEvent: Record<string, LegDossier>;
} {
    const gameByRow: Record<string, { eventId?: string; game?: string; line?: string }> = {};
    const dossierByEvent: Record<string, LegDossier> = {};
    for (const entry of entries || []) {
        if (!entry || !entry.eventId) continue;
        dossierByEvent[entry.eventId] = buildLegDossierFromUnifiedEntry(entry);
        for (const m of String(entry.rows || '').matchAll(/\b(R\d+)\s*:\s*([^|]*)/gi)) {
            const row = String(m[1] || '').toUpperCase();
            if (!row || gameByRow[row]) continue;
            gameByRow[row] = { eventId: entry.eventId, game: entry.matchup, line: `${row}:${String(m[2] || '').trim()}` };
        }
    }
    return { gameByRow, dossierByEvent };
}

/** Build per-game dossier from request data for one proposed leg. Only that game's lines are included. */
export function buildLegDossierFromData(data: string, input: { eventId?: string; game?: string; row?: string }): LegDossier {
    const lines = String(data || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const eventLine = input.eventId
        ? lines.find((l) => l.includes(String(input.eventId)))
        : undefined;
    const teamTokens = [input.game || '', eventLine || '']
        .join(' ')
        .split(/[\s@|]+/)
        .map((t) => t.replace(/[^A-Za-z0-9]/g, ''))
        .filter((t) => t.length >= 3);
    const uniqueTeamTokens = Array.from(new Set(teamTokens.map((t) => t.toUpperCase())));
    const related = lines.filter((l) => {
        if (eventLine && l === eventLine) return true;
        const upper = l.toUpperCase();
        if (input.eventId && upper.includes(String(input.eventId).toUpperCase())) return true;
        return uniqueTeamTokens.some((t) => upper.includes(t));
    });
    const pick = (pattern: RegExp, maxChars = 240) => {
        const hits = related.filter((l) => pattern.test(l));
        return hits.length > 0 ? hits.join(' ; ').slice(0, maxChars) : undefined;
    };
    const keyBits = [eventLine || '', input.row ? lines.find((l) => new RegExp(`^\\s*${input.row}\\s*[:|]`, 'i').test(l)) || '' : '']
        .filter(Boolean)
        .join(' || ')
        .replace(/\s*rows=.*$/i, '');
    return {
        keyNumbers: keyBits ? keyBits.slice(0, 320) : undefined,
        injuries: pick(/\b(OUT|QUESTIONABLE|DOUBTFUL|INJUR|SCRATCH|HEALTH BALANCE)\b/i),
        ratings: pick(/\b(rating|rank|power|net rating|elo)\b/i),
        form: pick(/\b(L10|L5|form|record|streak|last \d+)\b/i),
        weather: pick(/\b(weather|wind|temp|precip|dome|rain|snow)\b/i),
        lineMove: pick(/\b(steam|divergence|line move|moved|open|close|line_move)\b/i),
        pFinal: pick(/\b(?:pFinal|p_final|final probability)\b/i, 120),
        edgeHurdle: pick(/\b(?:edge hurdle|edgeHurdle|edge_hurdle)\b/i, 120)
    };
}

function derivePickMetricsFields(pk: any, price: string | number | undefined, line: string): Pick<ProposedLeg, 'winProbability' | 'codeEdge' | 'codeEv' | 'codeKelly'> {
    const winProbability = normalizeProbabilityValue(pk?.win_probability ?? pk?.winProbability ?? pk?.true_win_probability ?? pk?.trueWinProbability);
    let codeEdge = numericMetric(pk?.codeEdge, pk?.code_edge, pk?.edge);
    let codeEv = numericMetric(pk?.codeEv, pk?.code_ev, pk?.ev);
    let codeKelly = numericMetric(pk?.codeKelly, pk?.code_kelly, pk?.kelly);
    if (winProbability !== undefined && (codeEdge === undefined || codeEv === undefined || codeKelly === undefined)) {
        const odds = parsePriceOdds(price ?? pk?.americanOdds ?? pk?.american_odds ?? pk?.decimalOdds ?? pk?.decimal_odds ?? extractPriceFromLine(line));
        const computed = computeCodeEdgeMetrics({
            winProbability,
            ...(odds.americanOdds !== undefined ? { americanOdds: odds.americanOdds } : {}),
            ...(odds.decimalOdds !== undefined ? { decimalOdds: odds.decimalOdds } : {})
        });
        if (computed) {
            if (codeEdge === undefined) codeEdge = computed.edgePct;
            if (codeEv === undefined) codeEv = computed.evPct;
            if (codeKelly === undefined) codeKelly = computed.kellyFraction;
        }
    }
    return {
        ...(winProbability !== undefined ? { winProbability } : {}),
        ...(codeEdge !== undefined ? { codeEdge } : {}),
        ...(codeEv !== undefined ? { codeEv } : {}),
        ...(codeKelly !== undefined ? { codeKelly } : {})
    };
}

/** Extract proposed legs from scorecards/cited rows without needing the full board. */
export function collectProposedLegs(input: {
    scorecards: any[];
    citedRows: Array<{ row: string; line: string }>;
    data: string;
    gameByRow?: Record<string, { eventId?: string; game?: string; line?: string }>;
    dossierByEvent?: Record<string, LegDossier> | Map<string, LegDossier>;
}): ProposedLeg[] {
    const dossierFor = (eventId: string | undefined, game: string | undefined, row: string): LegDossier => {
        const fromData = buildLegDossierFromData(input.data, { eventId, game, row });
        const fromEvent = eventId
            ? (input.dossierByEvent instanceof Map ? input.dossierByEvent.get(eventId) : input.dossierByEvent?.[eventId])
            : undefined;
        return mergeLegDossier(fromEvent, fromData) || fromData;
    };
    const citedByRow = new Map(input.citedRows.map((r) => [String(r.row).toUpperCase(), r.line]));
    const legs: ProposedLeg[] = [];
    const seen = new Set<string>();
    for (const sc of input.scorecards) {
        if (!sc || sc.unstructured) continue;
        const seat = String(sc.seat || 'analyst');
        const role = String(sc.role || '');
        const picks = Array.isArray(sc.picks) ? sc.picks : [];
        for (const pk of picks) {
            const row = String(pk?.row || '').trim().toUpperCase();
            if (!row || seen.has(`${seat}:${row}`)) continue;
            seen.add(`${seat}:${row}`);
            const line = String(pk?.line || citedByRow.get(row) || '');
            const gameInfo = input.gameByRow?.[row] || {};
            const reason = String(pk?.reason ?? pk?.note ?? sc.key_risk ?? sc.summary ?? '').trim();
            const eventId = String(pk?.event_id ?? pk?.eventId ?? gameInfo.eventId ?? extractEventIdFromLine(line, input.data) ?? '').trim() || undefined;
            const price = pk?.price ?? extractPriceFromLine(line);
            const dossier = dossierFor(eventId, gameInfo.game, row);
            const selection = String(pk?.selection || line || row).trim();
            legs.push({
                legId: `L${legs.length + 1}`,
                row,
                eventId,
                game: gameInfo.game || extractGameFromLine(line),
                market: String(pk?.market || '').trim() || inferMarketLabel(selection, undefined),
                selection,
                price,
                analystSeat: seat,
                analystRole: role || undefined,
                reason: reason || 'No reason stated by analyst.',
                round: 1,
                dossier,
                ...derivePickMetricsFields(pk, price, line)
            });
        }
        // Parlay rows also represent proposed legs, even when not repeated in picks.
        const parlayRows: string[] = Array.isArray(sc.parlay?.rows) ? sc.parlay.rows.map((r: any) => String(r).toUpperCase()) : [];
        for (const row of parlayRows) {
            if (!row || seen.has(`${seat}:${row}`)) continue;
            seen.add(`${seat}:${row}`);
            const line = citedByRow.get(row) || '';
            const gameInfo = input.gameByRow?.[row] || {};
            const eventId = gameInfo.eventId || extractEventIdFromLine(line, input.data);
            legs.push({
                legId: `L${legs.length + 1}`,
                row,
                eventId,
                game: gameInfo.game || extractGameFromLine(line),
                selection: line || row,
                price: extractPriceFromLine(line),
                analystSeat: seat,
                analystRole: role || undefined,
                reason: String(sc.key_risk || 'Proposed parlay leg.').trim(),
                round: 1,
                dossier: dossierFor(eventId, gameInfo.game, row)
            });
        }
    }
    return legs;
}

function extractEventIdFromLine(line: string, data: string): string | undefined {
    if (!line) return undefined;
    const lines = String(data || '').split(/\r?\n/);
    const eventLine = lines.find((l) => /event_id\s*=/i.test(l) && l.includes(line.trim().slice(0, 24)));
    return eventLine?.match(/event_id\s*=\s*([^|]+)/i)?.[1]?.trim();
}

function extractGameFromLine(line: string): string | undefined {
    const m = String(line || '').match(/\|\s*([^|]+@[^|]+)\s*\|/);
    return m?.[1]?.trim();
}

/**
 * AFTERNOON_MORNING_BASE price re-check: read the live board lines first, then fall back
 * to the request data (same source as the default path when no live board is retained).
 */
export function priceFromLiveLines(
    input: { liveBoardData?: string; data?: string },
    row: string
): string | undefined {
    const live = String(input.liveBoardData || '').trim();
    if (live) {
        const livePrice = priceFromSnapshotData(live, row);
        if (livePrice !== undefined) return livePrice;
    }
    return priceFromSnapshotData(input.data || '', row);
}

/** Price of a row in the latest request snapshot. */
export function priceFromSnapshotData(data: string, row: string): string | undefined {
    const lines = String(data || '').split(/\r?\n/);
    const rowPrefix = new RegExp(`^\\s*${row}\\s*[:|]`, 'i');
    const rowLine = lines.find((l) => rowPrefix.test(l));
    if (rowLine) return extractPriceFromLine(rowLine);
    const eventLine = lines.find((l) => new RegExp(`\\b${row}\\s*:`).test(l));
    if (eventLine) {
        const part = eventLine.split(',').find((p) => new RegExp(`\\b${row}\\s*:`).test(p.trim()));
        if (part) return extractPriceFromLine(part);
    }
    return undefined;
}
