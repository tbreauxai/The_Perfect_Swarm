import { z } from 'zod';
import type { GoogleGenAI } from '@google/genai';
import { Agent } from '../agent.ts';
import type { SwarmContext } from '../context.ts';
import type { ProviderCredential, SwarmEngineSettings } from '../types.ts';
import { parseSeatProviderModel, resolveSeatProviderChain, type SeatProviderTarget } from './seatProviderChain.ts';
import {
    parseGameHeaders,
    filterPicksByCoverage,
    renderHeaders,
    type GameHeader
} from '../context/gameHeaders.ts';
import { promptContainsFullBoard } from './fullBoardContext.ts';
import { buildFullBoardEntries } from './fullSlatePaging.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { guardManagerResponse } from '../parser.ts';
import { sanitizeRowMismatchedPicks } from '../tools/marketRowBinding.ts';
import { normalizeFinalPickStakes } from '../tools/pickStakes.ts';
import { syncVerdictV1WithFinalAnalysis } from '../tools/criticAudit.ts';
import { BOTH_SIDES_SIGNAL_RULE, UNCERTAIN_QUESTIONABLE_RULE } from './constants.ts';
import { applySingleSeatGuards } from './singleSeatGuards.ts';

/**
 * Test-only single-seat profile. One reasoning seat covers Analysts + Manager +
 * Risk Critic in a single full-board pass. Default multi-seat roster is untouched.
 */
export const SINGLE_SEAT_PRIMARY_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export const SINGLE_SEAT_BACKUP_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
export const PRODUCER_COHERE_FALLBACK_MODEL = 'command-a-03-2025';
export const SINGLE_SEAT_ROLE = 'Single-Seat Shadow Manager';
export const SINGLE_SEAT_ID = 'single-seat';
export const SINGLE_SEAT_MAX_OUTPUT_TOKENS = 6144;
/** One attempt per target: Super, Gemini 3.8 Flash, Groq 120b, Cohere, Ultra last. */
export const SINGLE_SEAT_TARGET_TIMEOUT_MS = 75_000;
export const PRODUCER_SEAT_CHAIN: readonly SeatProviderTarget[] = [
    { provider: 'nvidia', model: SINGLE_SEAT_PRIMARY_MODEL },
    { provider: 'gemini', model: 'gemini-3.8-flash' },
    { provider: 'groq', model: 'openai/gpt-oss-120b' },
    { provider: 'cohere', model: PRODUCER_COHERE_FALLBACK_MODEL },
    { provider: 'nvidia', model: SINGLE_SEAT_BACKUP_MODEL }
];

export const SINGLE_SEAT_AGENT_CONFIG = {
    id: SINGLE_SEAT_ID,
    role: SINGLE_SEAT_ROLE,
    provider: 'nvidia',
    model: SINGLE_SEAT_PRIMARY_MODEL
} as const;

export function isSingleSeatMode(
    settings?: SwarmEngineSettings | Record<string, any>,
    params?: { singleSeatMode?: boolean } | Record<string, any>
): boolean {
    return params?.singleSeatMode === true || (settings as any)?.singleSeatMode === true;
}

const SingleSeatPickSchema = z.object({
    row: z.string().regex(/^R\d+$/i, 'row must be a board row id like R12'),
    side: z.string().optional(),
    pick: z.string().optional(),
    selection: z.string().optional(),
    team: z.string().optional(),
    eventId: z.string().optional(),
    market: z.string().optional(),
    line: z.union([z.number(), z.string()]).optional(),
    confidence: z.number().min(0).max(1).optional(),
    reason: z.string().min(1),
    reasons: z.array(z.string()).optional(),
    reasonSource: z.string().optional()
}).passthrough();

export const SingleSeatResponseSchema = z.object({
    ui_title: z.string().optional(),
    summary: z.string().optional(),
    analysis: z.string().optional(),
    picks: z.array(SingleSeatPickSchema),
    wageringPass: z.boolean().optional(),
    criticApproved: z.boolean().optional(),
    pass: z.boolean().optional(),
    status: z.string().optional(),
    reason: z.string().optional(),
    metadata: z.record(z.string(), z.any()).optional()
}).passthrough();

export function buildSingleSeatSystemInstruction(): string {
    return `You are the DuelOdds Shadow Analyst running as ONE seat (single-seat mode). You do the work of the Analysts, the Manager and the Risk Critic in one pass. There is no ensemble, no second seat and no other model to confirm your read.

Read the entire board once. Do not page, tile, or skip games. For every game, read BOTH sides (away and home, plus Over and Under when a total is offered) before deciding.

Weigh the supplied evidence for each game:
1. Form and matchup fundamentals (recent form, splits, net margin, efficiency, schedule/rest).
2. Injuries and roster availability (who is OUT, questionable or returning; never invent injuries or call missing data healthy).
3. Line movement and market signal (steam direction, line/open-current movement, divergence, price). Never invert Steam TOWARD/AGAINST and never flip a spread sign.

Use ONLY facts in the Game Slate and Unified Matchup Dossier. Preserve home/away and team labels exactly as written; never swap a team's form or injuries to the other side. If a Market line says STALE, do not use its prices or movement as actionable evidence. If a pillar is missing or marked as a gap, note that honestly and do not invent it.

INJURY / HEALTH RULES: ${UNCERTAIN_QUESTIONABLE_RULE} Never call an uncertain_questionable injury a "health edge" or roster edge. Confirmed OUTs are already priced into the line: count them as priced in, not as a new edge or a fresh health advantage. Do not call confirmed OUTs a "health edge", "health-impact edge", "injury edge" or "fresh availability advantage". Do not claim a health edge when Health Balance is symmetric or uncertain_questionable.

MISSING-DATA PASS GATE: If one side has a 0-0 record or N/A stats, you MUST pass on that game instead of picking it. Do not invent form for a side with 0-0/N/A stats.

DETERMINISTIC GUARDS: A local guard enforces these rules after your response: side-signal/injury checks, a missing-data pass gate, exact record-fact rewrites, and a compact self-contradiction verifier. Never pick a game that the missing-data gate excludes.

Take the strongest side(s) on the board. Quality over quantity: prefer 1 to 3 highest-conviction straight picks, and pass (picks: []) when no game qualifies. For every pick, write a clear reason that explains why the chosen side beats the other side and names the main risk. Cite only supplied evidence.

Same-game signal rule: ${BOTH_SIDES_SIGNAL_RULE}

PROSE ACCURACY — QUOTE EXACTLY: Copy dossier labels and numbers verbatim. "overall W-L x-y" is each team's overall record; use the "Record facts (quote exactly)" line for every team record claim. Never merge an overall W-L with a team's side label: if the dossier says "Away team (NEW_MEXICO_LOBOS): overall W-L 8-2, away split 0-2", write "overall 8-2, 0-2 away", never "8-2 away", and never call that team's away form strong or call 0-2 a home split. Name each team exactly as shown and never swap home/away or sides. Quote injuries only for the team listed on that side of the Summary line.

Row rules: every pick must use an exact R# row id from the board, the matching eventId, and the side/line exactly as listed. Do not invent rows, teams, odds or counts. Never put picks only in prose or components; the top-level picks array must contain every recommended wager.

Output ONE strict JSON object and nothing else:
{
  "ui_title": "Single-Seat Shadow Pick — <date>",
  "summary": "2-4 sentences: the strongest sides and why.",
  "analysis": "Concise full-board walk-through of both sides, form, injuries and line movement for the games considered.",
  "picks": [
    {
      "row": "R##",
      "eventId": "<event_id>",
      "side": "exact side or team/line",
      "pick": "short pick label",
      "market": "moneyline|spread|total",
      "confidence": 0.0,
      "reason": "why this side wins the game and the main risk",
      "reasons": ["supporting point 1", "supporting point 2"],
      "reasonSource": "Fundamentals|Injuries|Market|R##"
    }
  ],
  "wageringPass": false,
  "pass": false,
  "criticApproved": true,
  "status": "ok"
}
Set wageringPass=true, pass=true, criticApproved=false and picks=[] only when you intentionally pass. JSON only.`;
}

export interface SingleSeatCoverage {
    games: number;
    rows: number;
    boardChars: number;
    promptChars: number;
    fullBoardIncluded: boolean;
}

export interface SingleSeatPromptResult {
    systemInstruction: string;
    prompt: string;
    evidenceText: string;
    coverage: SingleSeatCoverage;
}

function splitDossierSegments(value: string): string[] {
    return String(value || '')
        .split(/\s*\|\s*/)
        .map((s) => s.trim())
        .filter(Boolean);
}

/** Make dossier records unambiguous: overall W-L never reads as a home/away split. */
/** Compact fact line that binds each overall record to its explicit home/away split. */
export function buildSingleSeatRecordFacts(raw: string): string | null {
    const text = String(raw || '').trim();
    if (!text) return null;
    const segments = text.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
    const sides: Record<'Home' | 'Away', { team?: string; overall?: string; split?: string }> = {
        Home: {},
        Away: {}
    };
    for (const seg of segments) {
        let m = seg.match(/^(Home|Away)\s*\(([^)]+)\):\s*W-L\s*(\d+-\d+)/i);
        if (m) {
            const key = (m[1] || '').toLowerCase() === 'home' ? 'Home' : 'Away';
            sides[key].team = m[2];
            sides[key].overall = m[3];
            continue;
        }
        m = seg.match(/^Season\s+\d+-\d+\s*\((\d+-\d+)\s+(Home|Away)\b/i);
        if (m) {
            const key = (m[2] || '').toLowerCase() === 'home' ? 'Home' : 'Away';
            sides[key].split = m[1];
        }
    }
    const parts: string[] = [];
    for (const key of ['Home', 'Away'] as const) {
        const side = sides[key];
        if (!side.team || !side.overall) continue;
        const split = side.split ? `, ${key.toLowerCase()} split ${side.split}` : '';
        parts.push(`${key} team (${side.team}): overall W-L ${side.overall}${split}`);
    }
    return parts.length > 0 ? `Record facts (quote exactly): ${parts.join('. ')}.` : null;
}

export function formatSingleSeatFundamentals(raw: string): string {
    const text = String(raw || '').trim();
    if (!text) return 'Unavailable';
    const segments = text.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean);
    const formatted = segments.map((seg) => {
        let m = seg.match(/^(Home|Away)\s*\(([^)]+)\):\s*W-L\s*(\d+-\d+)(.*)$/i);
        if (m) return `${m[1]} team (${m[2]}) overall W-L ${m[3]}${m[4] || ''}`;
        m = seg.match(/^PF\/PA\s+(.+)$/i);
        if (m) return `Overall PF/PA ${m[1]}`;
        m = seg.match(/^Net Margin\s+(.+)$/i);
        if (m) return `Overall Net Margin ${m[1]}`;
        m = seg.match(/^Season\s+(\d+-\d+)\s*\(([^)]+)\)(.*)$/i);
        if (m) {
            const inner = (m[2] || '')
                .replace(/\b(\d+-\d+)\s+Home\b/i, 'Home split $1')
                .replace(/\b(\d+-\d+)\s+Away\b/i, 'Away split $1');
            return `Season ${m[1]} (${inner})${m[3] || ''}`;
        }
        return seg;
    });
    return formatted.join(' | ');
}

/** Keep team attribution (Summary + Health Balance), drop long bullet lists. */
function compactSingleSeatInjuries(raw: string): string {
    const segments = splitDossierSegments(raw);
    const kept = segments.filter((s) => /^(?:Summary:|Health\s*Balance:)/i.test(s));
    return (kept.length > 0 ? kept.join(' | ') : String(raw || '').trim()) || 'None';
}

/** Keep the STALE warning, open/current line, steam and divergence; drop consensus/boilerplate. */
function compactSingleSeatMarket(raw: string): string {
    const segments = splitDossierSegments(raw);
    if (segments.length === 0) return 'Unavailable';
    const stale = segments.some((s) => /\bSTALE\b/i.test(s));
    const out: string[] = [];
    if (stale) out.push('STALE: line and consensus older than 6h - do not use for a pick');
    for (const seg of segments) {
        if (/^(?:Open|Current|Spread|Line):/i.test(seg)) {
            out.push(seg);
        } else if (/^(?:Side\s+|Total\s+)?Steam:/i.test(seg)) {
            out.push(seg);
        } else if (/^Divergence:/i.test(seg)) {
            out.push(seg);
        } else if (/^Total:/i.test(seg) && /->/.test(seg)) {
            out.push(seg);
        }
    }
    return out.length > 0 ? out.join(' | ') : segments.join(' | ');
}

export function buildSingleSeatPrompt(input: {
    task: string;
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
}): SingleSeatPromptResult {
    const systemInstruction = buildSingleSeatSystemInstruction();
    const headers = input.headers || [];
    const entries = buildFullBoardEntries(headers, input.entries);
    const entriesById = new Map(entries.map((entry) => [entry.eventId, entry]));
    const maxOptions = Math.max(1, ...headers.map((h) => (h.options || []).length));
    const headersText = renderHeaders(headers, 1_000_000, maxOptions);
    // Single-seat mode keeps home/away team labels, injury attribution, and STALE
    // market warnings that the tight compact formatter drops, while staying inside
    // the NVIDIA token-budget ceiling for one full-board call.
    const dossierBlocks = headers.map((header) => {
        const entry = entriesById.get(header.eventId);
        const lines = [`=== GAME DOSSIER: ${header.eventId} ===`];
        if (entry?.rows && entry.rows.trim()) lines.push(`Rows: ${entry.rows.trim()}`);
        const recordFacts = buildSingleSeatRecordFacts(entry?.fundamentals || '');
        lines.push(
            `Fundamentals: ${formatSingleSeatFundamentals(entry?.fundamentals || 'Unavailable')}`,
            ...(recordFacts ? [recordFacts] : []),
            `Injuries: ${compactSingleSeatInjuries(entry?.injuries || 'None')}`,
            `Market: ${compactSingleSeatMarket(entry?.market || 'Unavailable')}`
        );
        if (entry?.weather && entry.weather !== 'Unavailable') lines.push(`Weather: ${entry.weather}`);
        return lines.join('\n');
    });
    const boardText = [
        headersText,
        dossierBlocks.length > 0 ? `Unified Matchup Dossier (full):\n${dossierBlocks.join('\n\n')}` : ''
    ].filter(Boolean).join('\n\n');
    const rowIds = new Set<string>();
    for (const header of headers) {
        for (const option of header.options || []) {
            if (option?.id) rowIds.add(String(option.id).toUpperCase());
        }
    }
    for (const entry of entries) {
        for (const match of String(entry.rows || '').matchAll(/\bR\d+\b/gi)) {
            rowIds.add(match[0].toUpperCase());
        }
    }
    const prompt = [
        `Task: ${input.task}`,
        `Board coverage: ${headers.length} games, ${rowIds.size} R# rows. This is the COMPLETE board; do not page, tile, or drop games.`,
        `Game Slate & Full-Board Unified Matchup Dossier (full context; read both sides of every game):\n${boardText}`,
        `OUTPUT CONTRACT: Return only the JSON object from the system instruction. Every pick must cite an exact R# row and eventId from the board.`
    ].join('\n\n');
    const fullBoardIncluded = promptContainsFullBoard(prompt, headers, entries);
    return {
        systemInstruction,
        prompt,
        evidenceText: boardText,
        coverage: {
            games: headers.length,
            rows: rowIds.size,
            boardChars: boardText.length,
            promptChars: prompt.length + systemInstruction.length,
            fullBoardIncluded
        }
    };
}

export function resolveSingleSeatAgent(
    settings: SwarmEngineSettings | undefined,
    defaultAi?: GoogleGenAI
): {
    agent: Agent;
    primaryModel: string;
    backupModel: string;
    chain: ProviderCredential[];
} {
    const chain = resolveSeatProviderChain(PRODUCER_SEAT_CHAIN, settings, defaultAi);
    const primary = chain[0];
    if (!primary) {
        throw new Error('single_seat_missing_provider_keys: set NVIDIA_API_KEY or another provider key before running the single-seat profile.');
    }
    const fallbacks = chain.slice(1);
    const agent = new Agent(
        SINGLE_SEAT_ROLE,
        primary.modelName || SINGLE_SEAT_PRIMARY_MODEL,
        primary.provider,
        primary.apiKey,
        primary.aiClient,
        fallbacks,
        undefined,
        SINGLE_SEAT_ID
    );
    agent.preserveFallbackOrder = true;
    agent.setSystemInstruction(buildSingleSeatSystemInstruction());
    return {
        agent,
        primaryModel: primary.modelName || SINGLE_SEAT_PRIMARY_MODEL,
        backupModel: SINGLE_SEAT_BACKUP_MODEL,
        chain
    };
}

export interface SingleSeatReasoningResult {
    finalAnalysis: any;
    coverage: SingleSeatCoverage;
    actualModel: string | null;
    actualProvider: string | null;
    servedModel: string | null;
    providerChain: string[];
    fallbackUsed: boolean;
    failovers: any[];
    rawPromptChars: number;
}

export async function executeSingleSeatReasoning(input: {
    agent: Agent;
    task: string;
    data: string;
    headers: GameHeader[];
    entries?: UnifiedGameDossierEntry[];
    context: SwarmContext;
    signal?: AbortSignal;
    bypassCache?: boolean;
    eventIds?: string[];
}): Promise<SingleSeatReasoningResult> {
    const { agent, task, data, headers, entries, context } = input;
    const built = buildSingleSeatPrompt({ task, headers, entries });
    const { systemInstruction, prompt, evidenceText, coverage } = built;
    if (headers.length === 0) {
        throw new Error('single_seat_empty_board: no game headers parsed for single-seat run.');
    }
    if (!coverage.fullBoardIncluded) {
        throw new Error(
            `single_seat_board_truncated: full board not present in prompt (${coverage.games} games, ${coverage.rows} rows).`
        );
    }
    agent.setSystemInstruction(systemInstruction);
    context.addEvent({
        agentRole: SINGLE_SEAT_ROLE,
        action: 'Single-Seat Board Coverage',
        modelName: 'Local/TypeScript',
        prompt: `Full board included: ${coverage.games} games, ${coverage.rows} rows (${coverage.boardChars} board chars, ${coverage.promptChars} total prompt chars).`,
        output: coverage,
        durationMs: 0
    });

    const rawOutput = await agent.run(prompt, context, {
        responseMimeType: 'application/json',
        zodSchema: SingleSeatResponseSchema,
        forceTargetChain: [
            agent.getPrimaryCredential(),
            ...agent.getFallbacks()
        ],
        noRetry: true,
        retryOnTimeout: false,
        requireFullPrompt: true,
        skipProviderAfterQuota: true,
        maxTokens: SINGLE_SEAT_MAX_OUTPUT_TOKENS,
        timeoutMs: SINGLE_SEAT_TARGET_TIMEOUT_MS,
        bypassCache: input.bypassCache !== false,
        signal: input.signal
    });

    const guarded: any = guardManagerResponse(rawOutput, 'Single-Seat Shadow Pick');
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
            if (!pick.reasonSource) {
                pick.reasonSource = pick.row || 'Unified Matchup Dossier';
            }
            return pick;
        });

    const boardEventIds = headers.map((h) => h.eventId);
    const rowGuarded: any = sanitizeRowMismatchedPicks(
        { picks: normalizedPicks },
        data,
        headers
    );
    const rowGuardedPicks = Array.isArray(rowGuarded?.picks) ? rowGuarded.picks : [];
    const finalPicks = filterPicksByCoverage(rowGuardedPicks, boardEventIds, headers);
    const droppedPicks = normalizedPicks.filter(
        (pick: any) => !finalPicks.includes(pick)
    );
    let finalAnalysis: any = {
        ...guarded,
        picks: finalPicks,
        wageringPass: finalPicks.length === 0,
        pass: finalPicks.length === 0,
        criticApproved: finalPicks.length > 0,
        status: finalPicks.length > 0 ? 'ok' : 'no_play',
        ...(finalPicks.length === 0 && !guarded.reason
            ? { reason: 'No game on the full board offered a strong enough edge.' }
            : {})
    };

    // Deterministic second-stage guards on the surviving picks.
    const guardResult = applySingleSeatGuards({
        analysis: finalAnalysis,
        headers,
        entries,
        data,
        evidenceText
    });
    finalAnalysis = guardResult.analysis;
    const guardReport = guardResult.report;
    const postGuardPicks = Array.isArray(finalAnalysis.picks) ? finalAnalysis.picks : [];
    finalAnalysis.picks = postGuardPicks;
    finalAnalysis.wageringPass = postGuardPicks.length === 0;
    finalAnalysis.pass = postGuardPicks.length === 0;
    finalAnalysis.criticApproved = postGuardPicks.length > 0;
    finalAnalysis.status = postGuardPicks.length > 0 ? 'ok' : 'no_play';
    if (postGuardPicks.length === 0 && guardReport.droppedPicks.length > 0) {
        finalAnalysis.reason = `Deterministic single-seat guards removed all ${guardReport.droppedPicks.length} pick(s): ${guardReport.droppedPicks.map((p) => p.guard).join(', ')}.`;
    } else if (postGuardPicks.length === 0 && !finalAnalysis.reason) {
        finalAnalysis.reason = 'No game on the full board offered a strong enough edge.';
    }

    if (droppedPicks.length > 0) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Row Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Dropped ${droppedPicks.length} pick(s) that failed row/side/coverage binding.`,
            output: { droppedPicks },
            durationMs: 0
        });
    }
    if (guardReport.missingDataGate.applied) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Missing-Data Gate',
            modelName: 'Local/DeterministicGuard',
            prompt: `Pass gate gated ${guardReport.missingDataGate.gatedEventIds.length} game(s) with 0-0/N/A stats.`,
            output: guardReport.missingDataGate,
            durationMs: 0
        });
    }
    if (guardReport.sideSignalGuard.applied) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Side-Signal Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Side-signal guard dropped ${guardReport.sideSignalGuard.droppedRows.length} pick(s).`,
            output: guardReport.sideSignalGuard,
            durationMs: 0
        });
    }
    if (guardReport.injuryGuard.applied || guardReport.pricedInOutGuard.applied) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Injury Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Injury guard dropped ${guardReport.injuryGuard.droppedRows.length} pick(s); priced-in OUT guard dropped ${guardReport.pricedInOutGuard.droppedRows.length} pick(s).`,
            output: {
                injuryGuard: guardReport.injuryGuard,
                pricedInOutGuard: guardReport.pricedInOutGuard
            },
            durationMs: 0
        });
    }
    if (guardReport.factGuard.applied) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Fact Guard',
            modelName: 'Local/DeterministicGuard',
            prompt: `Fact guard rewrote ${guardReport.factGuard.rewrites.length} unsupported record claim(s).`,
            output: guardReport.factGuard,
            durationMs: 0
        });
    }
    if (guardReport.consistencyVerifier.applied) {
        context.addEvent({
            agentRole: SINGLE_SEAT_ROLE,
            action: 'Single-Seat Consistency Verifier',
            modelName: 'Local/DeterministicGuard',
            prompt: `Consistency verifier dropped ${guardReport.consistencyVerifier.droppedRows.length} pick(s) and rewrote ${guardReport.consistencyVerifier.summaryRewrites.length} summary phrase(s).`,
            output: guardReport.consistencyVerifier,
            durationMs: 0
        });
    }

    const completedEvents = context.events.filter(
        (ev) =>
            ev.agentRole === SINGLE_SEAT_ROLE &&
            typeof ev.action === 'string' &&
            ev.action.startsWith('Completed execution')
    );
    const lastCompleted = completedEvents[completedEvents.length - 1];
    const served = parseSeatProviderModel(lastCompleted?.modelName);
    const actualProvider = served?.provider || null;
    const servedModel = served?.model || null;
    const providerChain = PRODUCER_SEAT_CHAIN.map((t) => `${t.provider}/${t.model}`);
    const fallbackUsed = Boolean(
        lastCompleted && (lastCompleted.action.includes('via failover') || actualProvider !== 'nvidia' || servedModel !== SINGLE_SEAT_PRIMARY_MODEL)
    );
    const failovers = context.events
        .filter(
            (ev) =>
                ev.agentRole === SINGLE_SEAT_ROLE &&
                (ev.failover || /failover|failed execution/i.test(String(ev.action || '')))
        )
        .map((ev) => ({
            action: ev.action,
            modelName: ev.modelName,
            durationMs: ev.durationMs,
            error: ev.error,
            failover: ev.failover
        }));

    finalAnalysis.singleSeat = {
        enabled: true,
        role: SINGLE_SEAT_ROLE,
        primaryModel: SINGLE_SEAT_PRIMARY_MODEL,
        backupModel: SINGLE_SEAT_BACKUP_MODEL,
        providerChain,
        actualProvider,
        servedModel,
        actualModel: lastCompleted?.modelName || null,
        fallbackUsed,
        coverage,
        rowGuard: {
            inputPicks: normalizedPicks.length,
            keptPicks: finalPicks.length,
            droppedPicks: droppedPicks.map((p: any) => ({
                row: p.row,
                eventId: p.eventId,
                side: p.side,
                pick: p.pick
            }))
        },
        guards: guardReport,
        picksAfterGuards: postGuardPicks.length,
        failovers
    };
    finalAnalysis.metadata = {
        ...(finalAnalysis.metadata && typeof finalAnalysis.metadata === 'object' ? finalAnalysis.metadata : {}),
        singleSeat: finalAnalysis.singleSeat
    };

    normalizeFinalPickStakes(finalAnalysis);
    syncVerdictV1WithFinalAnalysis(finalAnalysis);

    return {
        finalAnalysis,
        coverage,
        actualModel: lastCompleted?.modelName || null,
        actualProvider,
        servedModel,
        providerChain,
        fallbackUsed,
        failovers,
        rawPromptChars: prompt.length + systemInstruction.length
    };
}

export function parseSingleSeatBoard(
    data: string | undefined,
    eventIds?: string[]
): GameHeader[] {
    return parseGameHeaders(typeof data === 'string' && data.trim() ? data : '', eventIds);
}
