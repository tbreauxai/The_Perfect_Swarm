import { z } from 'zod';
import type { GoogleGenAI } from '@google/genai';
import { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import type { ProviderCredential, SwarmEngineSettings } from '../types.ts';
import { resolveProvider } from './utils.ts';
import { parseSeatProviderModel, resolveSeatProviderChain, type SeatProviderTarget } from './seatProviderChain.ts';
import { estimateTokens } from '../providers/limiter.ts';
import {
    parseGameHeaders,
    filterPicksByCoverage,
    type GameHeader
} from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { guardManagerResponse } from '../parser.ts';
import { sanitizeRowMismatchedPicks } from '../tools/marketRowBinding.ts';
import { normalizeFinalPickStakes } from '../tools/pickStakes.ts';
import { syncVerdictV1WithFinalAnalysis } from '../tools/criticAudit.ts';
import { applySingleSeatGuards, type SingleSeatGuardReport } from './singleSeatGuards.ts';
import {
    PRODUCER_SEAT_CHAIN,
    SINGLE_SEAT_PRIMARY_MODEL,
    SINGLE_SEAT_MAX_OUTPUT_TOKENS,
    SINGLE_SEAT_TARGET_TIMEOUT_MS,
    SingleSeatResponseSchema,
    buildSingleSeatPrompt,
    formatSingleSeatFundamentals
} from './singleSeat.ts';

/**
 * Test-only two-seat profiles. Both flags are opt-in request/settings values
 * (same test pattern as singleSeatMode). Default multi-seat roster is untouched.
 */
export const TWO_SEAT_PROFILES = ['gemini-pair', 'producer-challenger'] as const;
export type TwoSeatProfileName = (typeof TWO_SEAT_PROFILES)[number];

export const TWO_SEAT_GEMINI_MAIN_MODEL = 'gemini-3.8-flash';
export const TWO_SEAT_GEMINI_BACKUP_MODEL = 'gemini-3.5-flash-lite';
export const TWO_SEAT_GEMINI_ROLE = 'Two-Seat Gemini Pair';
export const TWO_SEAT_GEMINI_ID = 'two-seat-gemini-pair';
export const TWO_SEAT_GEMINI_TARGET_TIMEOUT_MS = 60_000;

export const TWO_SEAT_PRODUCER_MODEL = SINGLE_SEAT_PRIMARY_MODEL;
export const TWO_SEAT_PRODUCER_ROLE = 'Two-Seat Producer Manager';
export const TWO_SEAT_PRODUCER_ID = 'two-seat-producer';
export const TWO_SEAT_PRODUCER_MAX_OUTPUT_TOKENS = SINGLE_SEAT_MAX_OUTPUT_TOKENS;
export const TWO_SEAT_PRODUCER_CHAIN: readonly SeatProviderTarget[] = PRODUCER_SEAT_CHAIN;

export const TWO_SEAT_CHALLENGER_PROVIDER = 'groq' as const;
export const TWO_SEAT_CHALLENGER_MODEL = 'openai/gpt-oss-120b';
export const TWO_SEAT_CHALLENGER_CHAIN: readonly SeatProviderTarget[] = [
    { provider: 'groq', model: TWO_SEAT_CHALLENGER_MODEL },
    { provider: 'cohere', model: 'command-a-03-2025' },
    { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
    { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
    { provider: 'mistral', model: 'mistral-small-latest' }
];
export const TWO_SEAT_CHALLENGER_ROLE = 'Two-Seat Challenger';
export const TWO_SEAT_CHALLENGER_ID = 'two-seat-challenger';
export const TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS = 600;
export const TWO_SEAT_CHALLENGER_TIMEOUT_MS = 18_000;
export const TWO_SEAT_CHALLENGER_PROMPT_CHAR_LIMIT = 17_000;
export const TEST_CHALLENGER_TARGET_ENV = 'SWARM_TEST_CHALLENGER_TARGET';
export const TEST_CHALLENGER_ALLOWED_PROVIDERS = ['gemini', 'openrouter', 'mistral', 'cohere', 'cloudflare', 'nvidia'] as const;

/** Test-only: parse `provider:model` to run one explicit challenger target with no fallback chain. */
export function resolveTestChallengerOverride(
    env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): SeatProviderTarget | null {
    const raw = String(env?.[TEST_CHALLENGER_TARGET_ENV] || '').trim();
    if (!raw) return null;
    const match = raw.match(/^([A-Za-z0-9_-]+):(.+)$/);
    if (!match) return null;
    const provider = String(match[1] || '').trim().toLowerCase();
    const model = String(match[2] || '').trim();
    if (!model) return null;
    if (!(TEST_CHALLENGER_ALLOWED_PROVIDERS as readonly string[]).includes(provider)) return null;
    return { provider, model };
}

export function isTwoSeatProfileMode(
    settings?: SwarmEngineSettings | Record<string, any>,
    params?: { twoSeatProfile?: string } | Record<string, any>
): TwoSeatProfileName | null {
    const raw = (params as any)?.twoSeatProfile ?? (settings as any)?.twoSeatProfile;
    return raw === 'gemini-pair' || raw === 'producer-challenger' ? raw : null;
}

export function getTwoSeatAgentConfig(profile: TwoSeatProfileName): {
    id: string;
    role: string;
    provider: string;
    model: string;
} {
    if (profile === 'gemini-pair') {
        return {
            id: TWO_SEAT_GEMINI_ID,
            role: TWO_SEAT_GEMINI_ROLE,
            provider: 'gemini',
            model: TWO_SEAT_GEMINI_MAIN_MODEL
        };
    }
    return {
        id: TWO_SEAT_PRODUCER_ID,
        role: TWO_SEAT_PRODUCER_ROLE,
        provider: 'nvidia',
        model: TWO_SEAT_PRODUCER_MODEL
    };
}

function missingKeyError(profile: TwoSeatProfileName): Error {
    if (profile === 'gemini-pair') {
        return new Error('two_seat_missing_gemini_key: set GEMINI_API_KEY before running the Gemini-pair profile.');
    }
    return new Error('two_seat_missing_nvidia_key: set NVIDIA_API_KEY before running the producer-challenger profile.');
}

export function resolveTwoSeatGeminiPairAgent(
    settings?: SwarmEngineSettings,
    defaultAi?: GoogleGenAI
): {
    agent: Agent;
    primaryModel: string;
    backupModel: string;
} {
    const gem = resolveProvider('gemini', settings, defaultAi);
    if (!gem.key) throw missingKeyError('gemini-pair');
    const backup = {
        provider: 'gemini' as const,
        modelName: TWO_SEAT_GEMINI_BACKUP_MODEL,
        apiKey: gem.key,
        ...(gem.client ? { aiClient: gem.client } : {})
    };
    const agent = new Agent(
        TWO_SEAT_GEMINI_ROLE,
        TWO_SEAT_GEMINI_MAIN_MODEL,
        'gemini',
        gem.key,
        gem.client,
        [backup],
        undefined,
        TWO_SEAT_GEMINI_ID
    );
    agent.preserveFallbackOrder = true;
    return { agent, primaryModel: TWO_SEAT_GEMINI_MAIN_MODEL, backupModel: TWO_SEAT_GEMINI_BACKUP_MODEL };
}

export function resolveTwoSeatProducerAgent(settings?: SwarmEngineSettings): {
    agent: Agent;
    model: string;
    chain: ProviderCredential[];
} {
    const chain = resolveSeatProviderChain(PRODUCER_SEAT_CHAIN, settings);
    const primary = chain[0];
    if (!primary) throw missingKeyError('producer-challenger');
    const fallbacks = chain.slice(1);
    const agent = new Agent(
        TWO_SEAT_PRODUCER_ROLE,
        primary.modelName || TWO_SEAT_PRODUCER_MODEL,
        primary.provider,
        primary.apiKey,
        primary.aiClient,
        fallbacks,
        undefined,
        TWO_SEAT_PRODUCER_ID
    );
    agent.preserveFallbackOrder = true;
    return { agent, model: primary.modelName || TWO_SEAT_PRODUCER_MODEL, chain };
}

export function resolveTwoSeatPrimarySeat(
    profile: TwoSeatProfileName,
    settings?: SwarmEngineSettings,
    defaultAi?: GoogleGenAI
): {
    agent: Agent;
    primaryModel: string;
    backupModel: string;
    config: { id: string; role: string; provider: string; model: string };
} {
    const config = getTwoSeatAgentConfig(profile);
    if (profile === 'gemini-pair') {
        const resolved = resolveTwoSeatGeminiPairAgent(settings, defaultAi);
        return { ...resolved, config };
    }
    const resolved = resolveTwoSeatProducerAgent(settings);
    return {
        agent: resolved.agent,
        primaryModel: resolved.model,
        backupModel: resolved.model,
        config
    };
}

// ---------------------------------------------------------------------------
// Prompt/output helpers
// ---------------------------------------------------------------------------

const TwoSeatChallengerSchema = z.object({
    flaws: z.array(
        z.object({
            row: z.string(),
            flaw_type: z.string().optional(),
            detail: z.string().optional()
        }).passthrough()
    ).default([])
}).passthrough();

const TwoSeatRevisionSchema = SingleSeatResponseSchema.extend({
    decisions: z.array(
        z.object({
            row: z.string(),
            action: z.string(),
            answer: z.string().optional()
        }).passthrough()
    ).default([])
});

function normalizePicks(rawOutput: any, title: string, data: string, headers: GameHeader[]) {
    const guarded: any = guardManagerResponse(rawOutput, title);
    const rawPicks = Array.isArray(guarded.picks) ? guarded.picks : [];
    const normalizedPicks = rawPicks
        .filter((p: any) => p && typeof p === 'object')
        .map((p: any) => {
            const pick = { ...p };
            pick.row = String(pick.row || pick.rowId || '').trim().toUpperCase();
            if (!pick.reason && Array.isArray(pick.reasons) && pick.reasons.length > 0) {
                pick.reason = pick.reasons.join(' ');
            }
            if (!Array.isArray(pick.reasons) && typeof pick.reason === 'string' && pick.reason.trim()) {
                pick.reasons = [pick.reason.trim()];
            }
            if (!pick.reasonSource) pick.reasonSource = pick.row || 'Unified Matchup Dossier';
            return pick;
        });
    const boardEventIds = headers.map((h) => h.eventId);
    const rowGuarded: any = sanitizeRowMismatchedPicks({ picks: normalizedPicks }, data, headers);
    const rowGuardedPicks = Array.isArray(rowGuarded?.picks) ? rowGuarded.picks : [];
    const finalPicks = filterPicksByCoverage(rowGuardedPicks, boardEventIds, headers);
    const droppedPicks = normalizedPicks.filter((pick: any) => !finalPicks.includes(pick));
    return { guarded, normalizedPicks, finalPicks, droppedPicks };
}

function addGuardEvents(context: SwarmContext, eventRole: string, report: SingleSeatGuardReport, droppedPicks: any[]) {
    if (droppedPicks.length > 0) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Row Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Dropped ${droppedPicks.length} pick(s) that failed row/side/coverage binding.`,
            output: { droppedPicks },
            durationMs: 0
        });
    }
    if (report.missingDataGate.applied) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Missing-Data Gate',
            modelName: 'Local/DeterministicGuard',
            prompt: `Pass gate gated ${report.missingDataGate.gatedEventIds.length} game(s) with 0-0/N/A stats.`,
            output: report.missingDataGate,
            durationMs: 0
        });
    }
    if (report.sideSignalGuard.applied) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Side-Signal Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Side-signal guard dropped ${report.sideSignalGuard.droppedRows.length} pick(s).`,
            output: report.sideSignalGuard,
            durationMs: 0
        });
    }
    if (report.injuryGuard.applied || report.pricedInOutGuard.applied) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Injury Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Injury guard dropped ${report.injuryGuard.droppedRows.length} pick(s); priced-in OUT guard dropped ${report.pricedInOutGuard.droppedRows.length} pick(s).`,
            output: { injuryGuard: report.injuryGuard, pricedInOutGuard: report.pricedInOutGuard },
            durationMs: 0
        });
    }
    if (report.factGuard.applied) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Fact Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Fact guard rewrote ${report.factGuard.rewrites.length} unsupported record claim(s).`,
            output: report.factGuard,
            durationMs: 0
        });
    }
    if (report.consistencyVerifier.applied) {
        context.addEvent({
            agentRole: eventRole,
            action: 'Two-Seat Consistency Verifier',
            modelName: 'Local/DeterministicGuard',
            prompt: `Consistency verifier dropped ${report.consistencyVerifier.droppedRows.length} pick(s) and rewrote ${report.consistencyVerifier.summaryRewrites.length} summary phrase(s).`,
            output: report.consistencyVerifier,
            durationMs: 0
        });
    }
}

function applyGuardsAndFinalize(input: {
    guarded: any;
    picks: any[];
    droppedPicks: any[];
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
    data: string;
    evidenceText: string;
    eventRole: string;
    context: SwarmContext;
    noPickReason?: string;
}): { finalAnalysis: any; guardReport: SingleSeatGuardReport } {
    const { guarded, picks, droppedPicks, headers, entries, data, evidenceText, eventRole, context } = input;
    let finalAnalysis: any = {
        ...guarded,
        picks,
        wageringPass: picks.length === 0,
        pass: picks.length === 0,
        criticApproved: picks.length > 0,
        status: picks.length > 0 ? 'ok' : 'no_play',
        ...(picks.length === 0 && !guarded?.reason
            ? { reason: input.noPickReason || 'No game on the full board offered a strong enough edge.' }
            : {})
    };
    const guardResult = applySingleSeatGuards({
        analysis: finalAnalysis,
        headers,
        entries,
        data,
        evidenceText
    });
    finalAnalysis = guardResult.analysis;
    const report = guardResult.report;
    const postGuardPicks = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
    finalAnalysis.picks = postGuardPicks;
    finalAnalysis.wageringPass = postGuardPicks.length === 0;
    finalAnalysis.pass = postGuardPicks.length === 0;
    finalAnalysis.criticApproved = postGuardPicks.length > 0;
    finalAnalysis.status = postGuardPicks.length > 0 ? 'ok' : 'no_play';
    if (postGuardPicks.length === 0 && report.droppedPicks.length > 0) {
        finalAnalysis.reason = `Deterministic two-seat guards removed all ${report.droppedPicks.length} pick(s): ${report.droppedPicks.map((p) => p.guard).join(', ')}.`;
    } else if (postGuardPicks.length === 0 && !finalAnalysis.reason) {
        finalAnalysis.reason = input.noPickReason || 'No game on the full board offered a strong enough edge.';
    }
    addGuardEvents(context, eventRole, report, droppedPicks);
    return { finalAnalysis, guardReport: report };
}

function summarizeSeatPair(
    context: SwarmContext,
    eventRole: string,
    startIndex: number,
    mainModel: string,
    backupModel: string
) {
    const events = context.events.slice(startIndex).filter((ev) => ev.agentRole === eventRole);
    const failoverEvents = events.filter(
        (ev) => /Provider Failover Triggered|Failed execution|Provider Skipped/i.test(String(ev.action || ''))
    );
    const completed = events.filter((ev) => /^Completed execution/i.test(String(ev.action || '')));
    const mainCompleted = completed.find((ev) => String(ev.modelName || '').includes(mainModel));
    const backupCompleted = completed.find((ev) => String(ev.modelName || '').includes(backupModel));
    const mainFailures = failoverEvents.filter((ev) => String(ev.modelName || '').includes(mainModel));
    const backupFailures = failoverEvents.filter((ev) => String(ev.modelName || '').includes(backupModel));
    const timeouts = (list: typeof failoverEvents) =>
        list.filter((ev) => /timeout|timed out/i.test(`${ev.error || ''} ${(ev as any).failover?.reason || ''}`)).length;
    const sumDuration = (list: typeof events) =>
        list.reduce((acc, ev) => acc + (typeof ev.durationMs === 'number' ? ev.durationMs : 0), 0);
    return {
        main: {
            role: 'main',
            provider: 'gemini',
            model: mainModel,
            status: mainCompleted ? 'ok' : mainFailures.length > 0 ? 'failed' : 'not_used',
            attempts: (mainCompleted ? 1 : 0) + mainFailures.length,
            timeouts: timeouts(mainFailures),
            failed: mainFailures.length > 0 && !mainCompleted,
            failovers: mainFailures.length,
            durationMs: mainCompleted ? mainCompleted.durationMs || 0 : sumDuration(mainFailures)
        },
        backup: {
            role: 'backup',
            provider: 'gemini',
            model: backupModel,
            status: backupCompleted ? 'ok' : backupFailures.length > 0 ? 'failed' : 'not_used',
            attempts: (backupCompleted ? 1 : 0) + backupFailures.length,
            timeouts: timeouts(backupFailures),
            failed: backupFailures.length > 0 && !backupCompleted,
            failovers: backupFailures.length,
            durationMs: backupCompleted ? backupCompleted.durationMs || 0 : sumDuration(backupFailures)
        },
        failovers: events
            .filter((ev) => ev.failover)
            .map((ev) => ev.failover)
    };
}

// ---------------------------------------------------------------------------
// Profile A: two Gemini seats (main premium Flash, backup working Flash)
// ---------------------------------------------------------------------------

export async function executeTwoSeatGeminiPair(input: {
    task: string;
    data: string;
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
    context: SwarmContext;
    settings?: SwarmEngineSettings;
    defaultAi?: GoogleGenAI;
    signal?: AbortSignal;
    bypassCache?: boolean;
}): Promise<{ finalAnalysis: any }> {
    const { task, data, headers, entries, context } = input;
    const resolved = resolveTwoSeatGeminiPairAgent(input.settings, input.defaultAi);
    const built = buildSingleSeatPrompt({ task, headers, entries });
    if (headers.length === 0) throw new Error('two_seat_empty_board: no game headers parsed.');
    if (!built.coverage.fullBoardIncluded) {
        throw new Error(`two_seat_board_truncated: full board not present (${built.coverage.games} games, ${built.coverage.rows} rows).`);
    }
    resolved.agent.setSystemInstruction(built.systemInstruction);
    context.addEvent({
        agentRole: TWO_SEAT_GEMINI_ROLE,
        action: 'Two-Seat Board Coverage',
        modelName: 'Local/TypeScript',
        prompt: `Full board included: ${built.coverage.games} games, ${built.coverage.rows} rows (${built.coverage.boardChars} board chars, ${built.coverage.promptChars} total prompt chars).`,
        output: built.coverage,
        durationMs: 0
    });
    const startIndex = context.events.length;
    const rawOutput = await resolved.agent.run(built.prompt, context, {
        responseMimeType: 'application/json',
        zodSchema: SingleSeatResponseSchema,
        forceTargetChain: [resolved.agent.getPrimaryCredential(), ...resolved.agent.getFallbacks()],
        noRetry: true,
        retryOnTimeout: false,
        maxTokens: SINGLE_SEAT_MAX_OUTPUT_TOKENS,
        timeoutMs: TWO_SEAT_GEMINI_TARGET_TIMEOUT_MS,
        bypassCache: input.bypassCache !== false,
        signal: input.signal
    });
    const normalized = normalizePicks(rawOutput, 'Two-Seat Gemini Pick', data, headers);
    const { finalAnalysis, guardReport } = applyGuardsAndFinalize({
        guarded: normalized.guarded,
        picks: normalized.finalPicks,
        droppedPicks: normalized.droppedPicks,
        headers,
        entries,
        data,
        evidenceText: built.evidenceText,
        eventRole: TWO_SEAT_GEMINI_ROLE,
        context
    });
    const completedEvents = context.events
        .slice(startIndex)
        .filter((ev) => ev.agentRole === TWO_SEAT_GEMINI_ROLE && /^Completed execution/i.test(String(ev.action || '')));
    const lastCompleted = completedEvents[completedEvents.length - 1];
    const actualModel = lastCompleted?.modelName || null;
    const fallbackUsed = Boolean(lastCompleted && String(lastCompleted.action || '').includes('via failover'));
    const seats = summarizeSeatPair(
        context,
        TWO_SEAT_GEMINI_ROLE,
        startIndex,
        resolved.primaryModel,
        resolved.backupModel
    );
    const twoSeat = {
        enabled: true,
        profile: 'gemini-pair',
        role: TWO_SEAT_GEMINI_ROLE,
        primaryModel: resolved.primaryModel,
        backupModel: resolved.backupModel,
        actualModel,
        fallbackUsed,
        seats,
        coverage: built.coverage,
        rowGuard: {
            inputPicks: normalized.normalizedPicks.length,
            keptPicks: normalized.finalPicks.length,
            droppedPicks: normalized.droppedPicks.map((p: any) => ({
                row: p.row,
                eventId: p.eventId,
                side: p.side,
                pick: p.pick
            }))
        },
        guards: guardReport,
        picksAfterGuards: finalAnalysis.picks.length
    };
    finalAnalysis.twoSeat = twoSeat;
    finalAnalysis.metadata = {
        ...(finalAnalysis.metadata && typeof finalAnalysis.metadata === 'object' ? finalAnalysis.metadata : {}),
        twoSeat
    };
    normalizeFinalPickStakes(finalAnalysis);
    syncVerdictV1WithFinalAnalysis(finalAnalysis);
    return { finalAnalysis };
}

// ---------------------------------------------------------------------------
// Profile B: producer (NVIDIA Super) + challenger (Groq gpt-oss-120b, no veto)
// ---------------------------------------------------------------------------

function stripBracketDetails(value: string): string {
    return String(value || '').replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
}

function briefFundamentals(raw: string, includeL5: boolean): string {
    const formatted = formatSingleSeatFundamentals(raw || 'Unavailable');
    if (!formatted || formatted === 'Unavailable') return 'F:none';
    const sides: Record<'H' | 'A', { code?: string; wl?: string; split?: string; net?: string; l5?: string }> = { H: {}, A: {} };
    let current: 'H' | 'A' | null = null;
    for (const seg of formatted.split(/\s*\|\s*/)) {
        let m = seg.match(/^(Home|Away)\s+team\s*\(([^)]+)\)\s*overall\s*W-L\s*(\d+-\d+)/i);
        if (m) {
            current = (m[1] || '').toLowerCase() === 'home' ? 'H' : 'A';
            sides[current].code = m[2];
            sides[current].wl = m[3];
            continue;
        }
        m = seg.match(/^Season\s+\d+-\d+\s*\(\s*(?:Home|Away)\s+split\s+(\d+-\d+)/i);
        if (m && current) {
            sides[current].split = m[1];
            continue;
        }
        m = seg.match(/^Overall\s+Net\s+Margin\s+([+-]?\d+(?:\.\d+)?)/i);
        if (m && current) {
            sides[current].net = m[1];
            continue;
        }
        m = seg.match(/^L5:\s*(\d+-\d+)/i);
        if (m && current) sides[current].l5 = m[1];
    }
    const parts: string[] = [];
    for (const key of ['H', 'A'] as const) {
        const s = sides[key];
        if (!s.code || !s.wl) continue;
        const bits = [s.wl];
        if (s.split) bits.push(`${key === 'H' ? 'home' : 'away'} ${s.split}`);
        if (s.net) bits.push(`net ${s.net}`);
        if (includeL5 && s.l5) bits.push(`L5 ${s.l5}`);
        parts.push(`${key} ${s.code} ${bits.join(', ')}`);
    }
    return `F:${parts.length > 0 ? parts.join('; ') : formatted.slice(0, 160)}`;
}

function briefInjuries(raw: string): string {
    const text = String(raw || '');
    if (!text.trim()) return 'I:none';
    const summary = text.match(/Summary:\s*([^|]+)/i)?.[1]?.trim() || '';
    const balance = text.match(/Health Balance:\s*([^|]+)/i)?.[1]?.trim() || '';
    const sm = summary.match(/^(.+?)\s*\(([^()]*)\)\s*vs\s*(.+?)\s*\(([^()]*)\)/i);
    const shortName = (name: string) => {
        const clean = String(name || '').replace(/\s+/g, ' ').trim();
        const words = clean.split(' ').filter(Boolean);
        return words.length > 1 ? words[words.length - 1] : clean;
    };
    if (sm) {
        const homeName = shortName(sm[1] || '');
        const homeCounts = stripBracketDetails(sm[2] || '');
        const awayName = shortName(sm[3] || '');
        const awayCounts = stripBracketDetails(sm[4] || '');
        const bal = stripBracketDetails(balance || '').replace(/\s*\([^)]*\)\s*$/, '');
        return `I:H ${homeName} ${homeCounts}; A ${awayName} ${awayCounts}; ${bal || 'n/a'}`;
    }
    return `I:${stripBracketDetails(`${summary}${balance ? ` | ${balance}` : ''}`).slice(0, 110) || 'none'}`;
}

interface StoredLineMove {
    beforeText: string;
    afterText: string;
    before: number;
    after: number;
}

/** Parse Open/Current (or Open/Latest) line numbers from the stored market text. Flat or unparseable = null. */
function parseStoredLineMove(raw: string | undefined): StoredLineMove | null {
    const text = String(raw || '');
    if (!text.trim()) return null;
    const arrow = text.match(/\bOpen:?\s*([^|]*?)\s*(?:->|→)\s*(?:(?:Current|Latest):?\s*)?([^|\n]*)/i);
    const split = !arrow
        ? text.match(/\bOpen:?\s*([^|\n]+?)\s*\|\s*(?:Current|Latest):?\s*([^|\n]+)/i)
        : null;
    const beforeSeg = arrow?.[1] || split?.[1] || '';
    const afterSeg = arrow?.[2] || split?.[2] || '';
    if (!beforeSeg || !afterSeg) return null;
    const numberRe = /[-+]?\d+(?:\.\d+)?/;
    const beforeMatch = beforeSeg.match(numberRe);
    const afterMatch = afterSeg.match(numberRe);
    if (!beforeMatch || !afterMatch) return null;
    const beforeText = beforeMatch[0];
    const afterText = afterMatch[0];
    const before = Number(beforeText);
    const after = Number(afterText);
    if (!Number.isFinite(before) || !Number.isFinite(after) || before === after) return null;
    return { beforeText, afterText, before, after };
}

function flawQuotesStoredMove(detail: string, move: StoredLineMove): boolean {
    const nums = (String(detail || '').match(/[-+]?\d+(?:\.\d+)?/g) || [])
        .map(Number)
        .filter(Number.isFinite);
    const quotes = (value: number) => nums.some((n) => n === value || Math.abs(n) === Math.abs(value));
    return quotes(move.before) && quotes(move.after);
}

function escapeRegExp(value: string): string {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isValidChallengerFlaw(
    flaw: { row: string; flaw_type: string; detail: string },
    originalPicks: any[],
    entries: UnifiedGameDossierEntry[]
): boolean {
    if (flaw.flaw_type.toLowerCase() !== 'wrong_side_vs_line_move') return true;
    const pick = originalPicks.find(
        (p: any) => String(p?.row || '').trim().toUpperCase() === flaw.row
    );
    if (!pick) return false;
    const entry =
        entries.find((e) => String(e.eventId) === String(pick.eventId || '')) ||
        entries.find((e) =>
            new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(flaw.row)}(?=:|[^A-Za-z0-9]|$)`, 'i').test(
                String(e.rows || '')
            )
        );
    if (!entry) return false;
    const move = parseStoredLineMove(entry.market);
    if (!move) return false;
    return flawQuotesStoredMove(flaw.detail, move);
}

function briefMarket(raw: string, detailLevel: 0 | 1 | 2 | 3): string {
    const text = String(raw || 'Unavailable');
    if (!text.trim()) return 'M:none';
    if (detailLevel >= 2) return '';
    const stale = /\bSTALE\b/i.test(text) ? 'STALE' : 'fresh';
    const storedMove = parseStoredLineMove(text);
    const hasOpenCurrent = /\bOpen:?\s/i.test(text) || /\b(?:Current|Latest):?\s/i.test(text);
    const lineState = storedMove
        ? `; line ${storedMove.beforeText}->${storedMove.afterText}`
        : (hasOpenCurrent ? '; line flat' : '; line n/a');
    const steamRaw = text.match(/(?:Side\s+)?Steam:\s*([^|]+)/i)?.[1]?.trim() || '';
    let steam = '';
    const dir = steamRaw.match(/\b(TOWARD|AGAINST)\s+(home|away|Over|Under)\b/i);
    const nums = steamRaw.match(/([+-]?\d+(?:\.\d+)?)\s*->\s*([+-]?\d+(?:\.\d+)?)(?:\s*,\s*([\d.]+)\s*pts)?/i);
    if (dir) steam = `${String(dir[1] || '').toUpperCase()} ${String(dir[2] || '')}`;
    else if (/\bneutral\b/i.test(steamRaw)) steam = 'neutral';
    if (nums) steam += ` (${nums[1]}->${nums[2]}${nums[3] ? `,${nums[3]}pts` : ''})`;
    if (!steam) {
        const flat = /\bflat\b|neutral/i.test(text);
        steam = flat ? 'neutral' : 'move';
    }
    if (detailLevel === 1) {
        return `M:${stale}; ${steam}${lineState}`;
    }
    const divergence = text.match(/Divergence:\s*([^|]+)/i)?.[1]?.trim();
    const div = divergence && !/^none$/i.test(divergence) ? `; div ${divergence}` : '';
    return `M:${stale}; ${steam}${lineState}${div}`;
}

function compactRowOptions(h: GameHeader, detailLevel: 0 | 1 | 2 | 3): string {
    const awayLower = String(h.away || '').toLowerCase();
    const homeLower = String(h.home || '').toLowerCase();
    const includeTotals = detailLevel === 0;
    return (h.options || [])
        .filter((o) => includeTotals || !/^(?:TOT|O\/U|O\s|U\s)\b/i.test(String(o.text || '').trim()))
        .map((o) => {
            let t = String(o.text || '').replace(/\s*\([+-]?\d+(?:\.\d+)?\)/g, '').trim();
            const market = t.match(/^(ML|SPR)\s+(.*)$/i);
            if (market) {
                let rest = String(market[2] || '').trim();
                const low = rest.toLowerCase();
                if (awayLower && low.startsWith(awayLower)) rest = `Away${rest.slice(h.away.length)}`;
                else if (homeLower && low.startsWith(homeLower)) rest = `Home${rest.slice(h.home.length)}`;
                t = `${String(market[1] || '').toUpperCase()} ${rest}`;
            }
            return `${o.id} ${t}`.trim();
        })
        .join('; ');
}

function buildChallengerBoardBrief(
    headers: GameHeader[],
    entries: UnifiedGameDossierEntry[],
    detailLevel: 0 | 1 | 2 | 3
): string {
    const entriesById = new Map(entries.map((e) => [e.eventId, e]));
    return headers
        .map((h) => {
            const entry = entriesById.get(h.eventId);
            const rows = compactRowOptions(h, detailLevel);
            const slate = `id=${h.eventId} | ${h.away} @ ${h.home} | ${rows}`;
            const fund = briefFundamentals(entry?.fundamentals || '', detailLevel === 0);
            const injury = briefInjuries(entry?.injuries || '');
            const market = briefMarket(entry?.market || '', detailLevel);
            return `${slate} || ${fund} | ${injury}${market ? ` | ${market}` : ''}`;
        })
        .join('\n');
}

function buildChallengerPrompts(input: {
    headers: GameHeader[];
    entries: UnifiedGameDossierEntry[];
    picks: any[];
    task: string;
}): { systemInstruction: string; prompt: string; boardChars: number; detailLevel: 0 | 1 | 2 | 3 } {
    const systemInstruction = `You are the Devil's Advocate (challenger) for a sports-betting analysis. You do NOT pick winners and you have NO veto. The producer already picked 1-3 sides. Your only job is to name concrete flaws in those picks using the full board and dossier facts.
Check only these flaws:
1. wrong_side_vs_line_move: ONLY if the stored market shows a real line change where Open and Current numbers differ. Quote both numbers exactly from the market in detail (before -> after). A flat or unchanged line (Open equals Current, or market says "line flat") is NOT a line move: never emit wrong_side_vs_line_move for it. If before/after numbers are equal or missing, do not emit this flaw.
2. priced_in_injury: injury called a health edge when Health Balance is uncertain_questionable/symmetric, or confirmed OUTs are priced in, not a new edge.
3. misquoted_stat: a record/split/net-margin/L5 claim does not match the dossier.
4. missing_data_ignored: one side has 0-0 / N/A stats.
5. ml_spread_mismatch: pick says moneyline but cites a spread (or the reverse), or row/line mismatch.
6. side_pick_type_mismatch: side vs pick type/row mismatch.
Do not invent flaws. If a pick has no concrete flaw, do not list it.
Output ONLY strict JSON: {"flaws":[{"row":"R##","flaw_type":"<one of the six>","detail":"one short sentence citing exact dossier/market fact"}]}. Max 6 flaws total. For wrong_side_vs_line_move, detail must quote both the before and after line numbers from the stored market; never flag a flat line.`;
    const picksCompact = input.picks.map((p: any) => ({
        row: p.row,
        eventId: p.eventId,
        side: p.side,
        pick: p.pick,
        market: p.market,
        confidence: p.confidence,
        reason: p.reason,
        reasons: p.reasons
    }));
    const buildPrompt = (detailLevel: 0 | 1 | 2 | 3) => {
        const boardBrief = buildChallengerBoardBrief(input.headers, input.entries, detailLevel);
        return [
            `Task: Review only these producer picks for concrete flaws. Do not pick. Producer picks (${picksCompact.length}):`,
            JSON.stringify(picksCompact),
            `Full board & dossier brief (${input.headers.length} games; every game included):`,
            boardBrief,
            `Return strict JSON only: {"flaws":[{"row":"R##","flaw_type":"...","detail":"..."}]}. Max 6 flaws; no flaw-free picks.`
        ].join('\n\n');
    };
    // Groq's limiter budget is tight (8k TPM bucket for gpt-oss-120b; seat estimate counts system+prompt).
    // Keep the whole challenger request fit under 6,800 estimated tokens so prompt + 600 output fit.
    for (const level of [0, 1, 2, 3] as const) {
        const prompt = buildPrompt(level);
        const boardChars = prompt.length;
        const est = estimateTokens(`${systemInstruction}\n${prompt}`);
        if (boardChars <= TWO_SEAT_CHALLENGER_PROMPT_CHAR_LIMIT && est <= 6800) {
            return { systemInstruction, prompt, boardChars, detailLevel: level };
        }
    }
    const prompt = buildPrompt(3);
    return { systemInstruction, prompt, boardChars: prompt.length, detailLevel: 3 };
}

function buildProducerRevisionPrompts(input: {
    headers: GameHeader[];
    entries: UnifiedGameDossierEntry[];
    originalPicks: any[];
    flaws: Array<{ row: string; flaw_type: string; detail: string }>;
}): { systemInstruction: string; prompt: string } {
    const systemInstruction = `You are the producer in a two-seat test profile. A challenger listed concrete flaws in your picks, but the challenger has NO veto. You decide the final answer for every original pick.
For each original pick, you must either keep it, change it, or drop it, with a one-line answer to each challenger flaw about that pick. Use only facts in the supplied dossier. If you keep a pick, include it unchanged in "picks". If you change a pick, put the changed pick in "picks" with an exact R# row and eventId. If you drop it, omit it from "picks". Do not add unrelated new picks. If you drop every pick, return picks: [].
Output ONLY strict JSON:
{
  "ui_title": "Two-Seat Producer Pick — <date>",
  "summary": "2-3 sentences on final picks or the pass decision.",
  "analysis": "Concise note on the producer decisions and reasons.",
  "decisions": [{"row":"R##","action":"keep|change|drop","answer":"one-line response to the flaw or why kept"}],
  "picks": [same pick shape as before],
  "wageringPass": false,
  "pass": false,
  "criticApproved": true,
  "status": "ok"
}`;
    const pickEventIds = new Set(
        input.originalPicks
            .map((p: any) => String(p.eventId || ''))
            .filter(Boolean)
    );
    const briefBoard = buildChallengerBoardBrief(
        input.headers.filter((h) => pickEventIds.size === 0 || pickEventIds.has(h.eventId)),
        input.entries,
        0
    );
    const lines = [
        `Task: Answer the challenger and decide keep/change/drop for each original pick.`,
        `Original picks (${input.originalPicks.length}):\n${JSON.stringify(input.originalPicks)}`,
        `Challenger flaws (${input.flaws.length}):\n${JSON.stringify(input.flaws)}`,
        `Dossier facts for the picked games:\n${briefBoard}`,
        `The producer decides; the challenger has no veto. Every original row needs one decision and one-line answer. Return strict JSON only.`
    ];
    return { systemInstruction, prompt: lines.join('\n\n') };
}

export function resolveTwoSeatChallengerAgent(settings?: SwarmEngineSettings): {
    agent: Agent;
    chain: ProviderCredential[];
    testOverride: SeatProviderTarget | null;
} {
    const testOverride = resolveTestChallengerOverride();
    const targets = testOverride ? [testOverride] : TWO_SEAT_CHALLENGER_CHAIN;
    const chain = resolveSeatProviderChain(targets, settings);
    const primary = chain[0];
    if (!primary) {
        throw new Error('two_seat_missing_challenger_provider_key: set GROQ_API_KEY or another provider key before running the producer-challenger profile.');
    }
    const fallbacks = chain.slice(1);
    const agent = new Agent(
        TWO_SEAT_CHALLENGER_ROLE,
        primary.modelName || testOverride?.model || TWO_SEAT_CHALLENGER_MODEL,
        primary.provider,
        primary.apiKey,
        undefined,
        fallbacks,
        undefined,
        TWO_SEAT_CHALLENGER_ID
    );
    agent.preserveFallbackOrder = true;
    return { agent, chain, testOverride };
}

function summarizeSeatProviderAttempts(
    events: Array<{ action?: string; modelName?: string; failover?: any }>
): Record<string, number> {
    const counts: Record<string, number> = {};
    const bump = (provider: string) => {
        const p = String(provider || '').trim().toLowerCase();
        if (!p) return;
        counts[p] = (counts[p] || 0) + 1;
    };
    for (const ev of events) {
        const action = String(ev.action || '');
        const parsed = parseSeatProviderModel(ev.modelName);
        if (!parsed) continue;
        if (/^Completed execution/i.test(action)) {
            bump(parsed.provider);
        } else if (action === 'Provider Failover Triggered' && ev.failover?.fromProvider) {
            bump(String(ev.failover.fromProvider));
        } else if (action === 'Provider Timeout Retry') {
            bump(parsed.provider);
        }
    }
    return counts;
}

export async function executeTwoSeatProducerChallenger(input: {
    task: string;
    data: string;
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
    context: SwarmContext;
    settings?: SwarmEngineSettings;
    signal?: AbortSignal;
    bypassCache?: boolean;
}): Promise<{ finalAnalysis: any }> {
    const { task, data, headers, entries = [], context } = input;
    const producerResolved = resolveTwoSeatProducerAgent(input.settings);
    const produced = buildSingleSeatPrompt({ task, headers, entries });
    if (headers.length === 0) throw new Error('two_seat_empty_board: no game headers parsed.');
    if (!produced.coverage.fullBoardIncluded) {
        throw new Error(`two_seat_board_truncated: full board not present (${produced.coverage.games} games, ${produced.coverage.rows} rows).`);
    }
    producerResolved.agent.setSystemInstruction(produced.systemInstruction);
    context.addEvent({
        agentRole: TWO_SEAT_PRODUCER_ROLE,
        action: 'Two-Seat Board Coverage',
        modelName: 'Local/TypeScript',
        prompt: `Full board included: ${produced.coverage.games} games, ${produced.coverage.rows} rows (${produced.coverage.boardChars} board chars, ${produced.coverage.promptChars} total prompt chars).`,
        output: produced.coverage,
        durationMs: 0
    });

    const producerStart = context.events.length;
    const producerRunConfig = {
        responseMimeType: 'application/json',
        zodSchema: SingleSeatResponseSchema,
        forceTargetChain: [producerResolved.agent.getPrimaryCredential(), ...producerResolved.agent.getFallbacks()],
        noRetry: true,
        retryOnTimeout: false,
        requireFullPrompt: true,
        skipProviderAfterQuota: true,
        maxTokens: TWO_SEAT_PRODUCER_MAX_OUTPUT_TOKENS,
        timeoutMs: SINGLE_SEAT_TARGET_TIMEOUT_MS,
        reasoning: { enabled: false, exclude: true },
        bypassCache: input.bypassCache !== false,
        signal: input.signal
    };
    const producerRaw = await producerResolved.agent.run(produced.prompt, context, producerRunConfig);
    const firstNormalized = normalizePicks(producerRaw, 'Two-Seat Producer Pick', data, headers);
    const originalPicks = firstNormalized.finalPicks;
    const producerCompletedEvents = context.events
        .slice(producerStart)
        .filter((ev) => ev.agentRole === TWO_SEAT_PRODUCER_ROLE && /^Completed execution/i.test(String(ev.action || '')));
    const producerLastCompleted = producerCompletedEvents[producerCompletedEvents.length - 1];
    const producerActualModel = producerLastCompleted?.modelName || null;
    const producerServed = parseSeatProviderModel(producerActualModel);
    const producerActualProvider = producerServed?.provider || null;
    const producerServedModel = producerServed?.model || null;

    const testChallengerTarget = resolveTestChallengerOverride();
    const configuredChallengerProvider = testChallengerTarget?.provider || TWO_SEAT_CHALLENGER_PROVIDER;
    const configuredChallengerModel = testChallengerTarget?.model || TWO_SEAT_CHALLENGER_MODEL;
    let challenger: any = {
        provider: configuredChallengerProvider,
        model: configuredChallengerModel,
        primaryProvider: configuredChallengerProvider,
        primaryModel: configuredChallengerModel,
        actualProvider: null as string | null,
        actualModel: null as string | null,
        servedBy: null as string | null,
        fallbackUsed: false,
        providerAttempts: {} as Record<string, number>,
        maxOutputTokens: TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS,
        called: false,
        groqRequestCount: 0,
        durationMs: 0,
        promptChars: 0,
        detailLevel: null as number | null,
        flaws: [],
        flaggedRows: [],
        flaggedPickCount: 0,
        error: null
    };
    let revision: any = {
        attempted: false,
        succeeded: false,
        decisions: [],
        error: null,
        durationMs: 0
    };
    let finalPicks = originalPicks;
    let finalGuarded = firstNormalized.guarded;

    if (originalPicks.length > 0) {
        const challengerResolved = resolveTwoSeatChallengerAgent(input.settings);
        const challenge = buildChallengerPrompts({
            headers,
            entries,
            picks: originalPicks,
            task
        });
        challengerResolved.agent.setSystemInstruction(challenge.systemInstruction);
        const challengeStart = context.events.length;
        const challengeStartedAt = Date.now();
        let challengeRaw: any = null;
        try {
            challengeRaw = await challengerResolved.agent.run(challenge.prompt, context, {
                responseMimeType: 'application/json',
                zodSchema: TwoSeatChallengerSchema,
                forceTargetChain: [challengerResolved.agent.getPrimaryCredential(), ...challengerResolved.agent.getFallbacks()],
                noRetry: true,
                retryOnTimeout: false,
                skipProviderAfterQuota: true,
                strictMaxTokens: true,
                maxTokens: TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS,
                maxTokensCap: TWO_SEAT_CHALLENGER_MAX_OUTPUT_TOKENS,
                groqMode: 'chat',
                reasoning: { enabled: false, exclude: true },
                reasoning_effort: 'low',
                thinkingConfig: { thinkingLevel: 'MINIMAL' },
                timeoutMs: TWO_SEAT_CHALLENGER_TIMEOUT_MS,
                bypassCache: input.bypassCache !== false,
                signal: input.signal
            });
        } catch (err: any) {
            challenger.error = String(err?.message || err);
        }
        const challengeDuration = Date.now() - challengeStartedAt;
        const challengeEvents = context.events.slice(challengeStart);
        const challengeCompletedEvents = challengeEvents.filter(
            (ev) => ev.agentRole === TWO_SEAT_CHALLENGER_ROLE && /^Completed execution/i.test(String(ev.action || ''))
        );
        const challengeLastCompleted = challengeCompletedEvents[challengeCompletedEvents.length - 1];
        const challengeServed = parseSeatProviderModel(challengeLastCompleted?.modelName);
        const challengerActualProvider = challengeServed?.provider || null;
        const challengerActualModel = challengeServed?.model || null;
        const challengerServedBy =
            challengerActualProvider && challengerActualModel
                ? `${challengerActualProvider} / ${challengerActualModel}`
                : null;
        const challengerFallbackUsed = Boolean(
            challengerActualProvider &&
            (challengerActualProvider !== configuredChallengerProvider || challengerActualModel !== configuredChallengerModel)
        );
        const providerAttempts = summarizeSeatProviderAttempts(challengeEvents);
        const preProviderSkip = /prompt_exceeds_provider_limit|limiter_skip|skipped_tpm_wait|token budget remaining/i.test(
            String(challenger.error || '')
        );
        // One completed call or one failed attempt = one HTTP request; cascade/failed-execution events are follow-ups.
        let groqRequestCount = providerAttempts.groq || 0;
        if (challenger.error && !preProviderSkip && Object.keys(providerAttempts).length === 0) {
            providerAttempts[TWO_SEAT_CHALLENGER_PROVIDER] = 1;
            groqRequestCount = 1;
        }
        const rawFlaws = Array.isArray(challengeRaw?.flaws) ? challengeRaw.flaws : [];
        const pickRows = new Set(originalPicks.map((p: any) => String(p.row || '').toUpperCase()));
        const flaws = rawFlaws
            .filter((f: any) => f && typeof f === 'object')
            .map((f: any) => ({
                row: String(f.row || '').trim().toUpperCase(),
                flaw_type: String(f.flaw_type || f.flawType || 'concrete_flaw').trim(),
                detail: String(f.detail || f.reason || '').replace(/\s+/g, ' ').trim()
            }))
            .filter((f: any) => Boolean(f.row || f.detail))
            .filter((f: any) => isValidChallengerFlaw(f, originalPicks, entries));
        const flaggedRows = Array.from(new Set(flaws.map((f: any) => f.row).filter((r: string) => pickRows.has(r))));
        challenger = {
            ...challenger,
            called: true,
            groqRequestCount,
            providerAttempts,
            actualProvider: challengerActualProvider,
            actualModel: challengerActualModel,
            servedBy: challengerServedBy,
            fallbackUsed: challengerFallbackUsed,
            durationMs: challengeDuration,
            promptChars: challenge.prompt.length,
            detailLevel: challenge.detailLevel,
            flaws,
            flaggedRows,
            flaggedPickCount: flaggedRows.length
        };
        context.addEvent({
            agentRole: TWO_SEAT_CHALLENGER_ROLE,
            action: 'Two-Seat Challenger Review',
            modelName: challenger.error
                ? 'Local/ChallengerError'
                : (challengerServedBy || `${configuredChallengerProvider} / ${configuredChallengerModel}`),
            prompt: `Challenger reviewed ${originalPicks.length} pick(s); ${flaws.length} flaw(s) flagged; served by ${challengerServedBy || 'none'}; provider attempts ${JSON.stringify(providerAttempts)}; ${challenger.groqRequestCount} Groq request(s).`,
            output: {
                flaws,
                flaggedRows,
                groqRequestCount: challenger.groqRequestCount,
                providerAttempts,
                actualProvider: challengerActualProvider,
                actualModel: challengerActualModel,
                servedBy: challengerServedBy,
                error: challenger.error
            },
            durationMs: challengeDuration
        });

        if (!challenger.error && flaws.length === 0) {
            revision = {
                attempted: false,
                succeeded: true,
                decisions: originalPicks.map((p: any) => ({
                    row: String(p.row || '').trim().toUpperCase(),
                    action: 'keep',
                    answer: 'Challenger found no concrete flaws; kept original pick.'
                })),
                error: null,
                durationMs: 0
            };
        } else if (!challenger.error) {
            revision.attempted = true;
            const revisionPrompt = buildProducerRevisionPrompts({
                headers,
                entries,
                originalPicks,
                flaws
            });
            producerResolved.agent.setSystemInstruction(revisionPrompt.systemInstruction);
            const revisionStart = Date.now();
            const revisionEventStart = context.events.length;
            try {
                const revisionRaw: any = await producerResolved.agent.run(revisionPrompt.prompt, context, {
                    ...producerRunConfig,
                    zodSchema: TwoSeatRevisionSchema
                });
                const revised = normalizePicks(revisionRaw, 'Two-Seat Producer Pick', data, headers);
                const decisionsRaw = Array.isArray(revisionRaw?.decisions) ? revisionRaw.decisions : [];
                const decisions = decisionsRaw
                    .filter((d: any) => d && typeof d === 'object')
                    .map((d: any) => ({
                        row: String(d.row || '').trim().toUpperCase(),
                        action: ['keep', 'change', 'drop'].includes(String(d.action || '').trim().toLowerCase())
                            ? String(d.action).trim().toLowerCase()
                            : 'keep',
                        answer: String(d.answer || '').replace(/\s+/g, ' ').trim()
                    }));
                // Ensure every original row has a recorded decision (producer decides; challenger has no veto).
                for (const p of originalPicks) {
                    const row = String(p.row || '').toUpperCase();
                    if (!decisions.some((d: any) => d.row === row)) {
                        const kept = revised.finalPicks.some((x: any) => String(x.row || '').toUpperCase() === row);
                        decisions.push({
                            row,
                            action: kept ? 'keep' : 'drop',
                            answer: kept ? 'Kept original pick.' : 'Dropped original pick.'
                        });
                    }
                }
                revision = {
                    attempted: true,
                    succeeded: true,
                    decisions,
                    error: null,
                    durationMs: Date.now() - revisionStart
                };
                finalPicks = revised.finalPicks;
                finalGuarded = {
                    ...firstNormalized.guarded,
                    ...(typeof revisionRaw?.summary === 'string' && revisionRaw.summary.trim() ? { summary: revisionRaw.summary } : {}),
                    ...(typeof revisionRaw?.analysis === 'string' && revisionRaw.analysis.trim() ? { analysis: revisionRaw.analysis } : {})
                };
                context.addEvent({
                    agentRole: TWO_SEAT_PRODUCER_ROLE,
                    action: 'Two-Seat Producer Revision',
                    modelName: 'Local/TypeScript',
                    prompt: `Producer answered ${flaws.length} flaw(s) with ${decisions.length} decision(s).`,
                    output: { decisions, picks: finalPicks },
                    durationMs: revision.durationMs
                });
                const revisionCompleted = context.events
                    .slice(revisionEventStart)
                    .filter((ev) => ev.agentRole === TWO_SEAT_PRODUCER_ROLE && /^Completed execution/i.test(String(ev.action || '')));
                const revLast = revisionCompleted[revisionCompleted.length - 1];
                if (revLast?.modelName) {
                    // Keep first-pass model as primary metadata; revision event is local summary.
                    challenger.producerRevisionModel = revLast.modelName;
                    const revServed = parseSeatProviderModel(revLast.modelName);
                    challenger.producerRevisionProvider = revServed?.provider || null;
                    challenger.producerRevisionServedModel = revServed?.model || null;
                }
            } catch (err: any) {
                revision = {
                    attempted: true,
                    succeeded: false,
                    decisions: [],
                    error: String(err?.message || err),
                    durationMs: Date.now() - revisionStart
                };
                context.addEvent({
                    agentRole: TWO_SEAT_PRODUCER_ROLE,
                    action: 'Two-Seat Producer Revision',
                    modelName: 'Local/TypeScript',
                    prompt: `Producer revision failed; kept original picks.`,
                    output: { error: revision.error },
                    durationMs: revision.durationMs
                });
            }
        }
    }

    const { finalAnalysis, guardReport } = applyGuardsAndFinalize({
        guarded: finalGuarded,
        picks: finalPicks,
        droppedPicks: firstNormalized.droppedPicks,
        headers,
        entries,
        data,
        evidenceText: produced.evidenceText,
        eventRole: TWO_SEAT_PRODUCER_ROLE,
        context
    });

    const producerFailovers = context.events
        .slice(producerStart)
        .filter((ev) => ev.agentRole === TWO_SEAT_PRODUCER_ROLE && ev.failover)
        .map((ev) => ev.failover);
    const producerFallbackUsed = Boolean(
        producerFailovers.length > 0 ||
        (producerActualProvider && (producerActualProvider !== 'nvidia' || producerServedModel !== TWO_SEAT_PRODUCER_MODEL))
    );
    const challengerFallbackUsed = Boolean(challenger.fallbackUsed);
    const twoSeat = {
        enabled: true,
        profile: 'producer-challenger',
        role: TWO_SEAT_PRODUCER_ROLE,
        producerModel: TWO_SEAT_PRODUCER_MODEL,
        challengerModel: configuredChallengerModel,
        producerActualProvider,
        producerServedModel,
        producerActualModel,
        producerFallbackUsed,
        challengerActualProvider: challenger.actualProvider || null,
        challengerActualModel: challenger.actualModel || null,
        challengerFallbackUsed,
        challengerServedBy: challenger.servedBy || null,
        actualModel: producerActualModel,
        fallbackUsed: producerFallbackUsed || challengerFallbackUsed,
        providerChains: {
            producer: PRODUCER_SEAT_CHAIN.map((t) => `${t.provider}/${t.model}`),
            challenger: (testChallengerTarget ? [testChallengerTarget] : TWO_SEAT_CHALLENGER_CHAIN).map(
                (t) => `${t.provider}/${t.model}`
            )
        },
        seats: {
            producer: {
                role: 'producer',
                provider: 'nvidia',
                model: TWO_SEAT_PRODUCER_MODEL,
                actualProvider: producerActualProvider,
                servedModel: producerServedModel,
                thinking: 'off',
                maxOutputTokens: TWO_SEAT_PRODUCER_MAX_OUTPUT_TOKENS,
                actualModel: producerActualModel,
                failovers: producerFailovers
            },
            challenger: {
                role: 'challenger',
                provider: configuredChallengerProvider,
                model: configuredChallengerModel,
                picks: false,
                ...challenger
            }
        },
        decisions: revision.decisions,
        revision: {
            attempted: revision.attempted,
            succeeded: revision.succeeded,
            error: revision.error,
            durationMs: revision.durationMs
        },
        picksBeforeChallenger: originalPicks.length,
        picksAfterChallenger: finalPicks.length,
        challengerFlagCount: challenger.flaws.length,
        challengerFlaggedPickCount: challenger.flaggedPickCount,
        challengerFlaggedRows: challenger.flaggedRows,
        challengerGroqRequestCount: challenger.groqRequestCount,
        coverage: produced.coverage,
        rowGuard: {
            inputPicks: firstNormalized.normalizedPicks.length,
            keptPicks: finalPicks.length,
            droppedPicks: firstNormalized.droppedPicks.map((p: any) => ({
                row: p.row,
                eventId: p.eventId,
                side: p.side,
                pick: p.pick
            }))
        },
        guards: guardReport,
        picksAfterGuards: finalAnalysis.picks.length
    };
    finalAnalysis.twoSeat = twoSeat;
    finalAnalysis.metadata = {
        ...(finalAnalysis.metadata && typeof finalAnalysis.metadata === 'object' ? finalAnalysis.metadata : {}),
        twoSeat
    };
    normalizeFinalPickStakes(finalAnalysis);
    syncVerdictV1WithFinalAnalysis(finalAnalysis);
    return { finalAnalysis };
}

export async function executeTwoSeatProfile(input: {
    profile: TwoSeatProfileName;
    task: string;
    data: string;
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
    context: SwarmContext;
    settings?: SwarmEngineSettings;
    defaultAi?: GoogleGenAI;
    signal?: AbortSignal;
    bypassCache?: boolean;
}): Promise<{ finalAnalysis: any }> {
    if (input.profile === 'gemini-pair') {
        return executeTwoSeatGeminiPair(input);
    }
    return executeTwoSeatProducerChallenger(input);
}

export function parseTwoSeatBoard(data: string | undefined, eventIds?: string[]): GameHeader[] {
    return parseGameHeaders(typeof data === 'string' && data.trim() ? data : '', eventIds);
}
