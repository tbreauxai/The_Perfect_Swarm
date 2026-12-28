import { z } from 'zod';
import { Agent, DEFAULT_PROVIDER_MODELS } from "../agent.ts";
import type { SwarmContext } from "../context.ts";
import type { AgentRunConfig, SwarmEngineSettings } from "../types.ts";
import {
  AnalystScorecardSchema,
  AnalystScorecardSchemaV2,
  CriticScorecardSchema,
  CriticScorecardSchemaV2,
  type AnalystScorecard,
} from "../types.ts";
import { isJudgmentSchemaV2, sideEvColumn } from "../morning/judgment.ts";
import { parseJsonSafe, parseStrictJsonObject } from "../parser.ts";
import { recordDegraded } from "./partialResult.ts";
import type { ToolRegistry } from "../tools/index.ts";
import { runSeatWithTools } from "./seatToolLoop.ts";
import type { MemoryCortex } from "../memory.ts";
import { recordSeatFeedback } from "./seatFeedback.ts";
import { isModelDead } from "../server/modelsProvider.ts";
import { globalProviderLimiter } from "../providers/limiter.ts";

/** R2-S2: free text kept when a seat never produces a valid scorecard. */
export const SCORECARD_UNSTRUCTURED_MAX_CHARS = 600;

/** Fast anomaly triage scorecard schema (~20 tokens output). */
export const AnomalyScorecardSchema = z.object({
  risk_score: z.number().min(0).max(1).describe("Risk score between 0.0 and 1.0"),
  anomaly: z.boolean().describe("Whether an anomaly was detected"),
  reason: z.string().optional().describe("Brief reason if anomaly or elevated risk")
});

export type AnomalyScorecard = z.infer<typeof AnomalyScorecardSchema>;

/** Decides whether full paragraph analysis workflow must be dispatched. */
export function shouldDispatchFullAnalysis(scorecard: AnomalyScorecard, threshold: number = 0.5): boolean {
  return scorecard.anomaly === true || scorecard.risk_score > threshold;
}

/** Instruction appended to prompt for compact anomaly triage scorecard. */
export function renderAnomalyScorecardInstruction(): string {
  return `\n\nOUTPUT FORMAT (triage scorecard mode):
Reply with ONE JSON object and nothing else:
{"risk_score":0.05,"anomaly":false}
Rules:
- risk_score is a number between 0.0 and 1.0.
- anomaly is boolean (true if an issue, regression, or anomaly is detected; otherwise false).
JSON only.`;
}

/** Scorecard mode is opt-in, defaults to true for routine batch/anomaly triage, and never applies to morning_judge runs. */
export function isScorecardMode(
    params: { scorecardMode?: boolean; workflow?: string; task?: string; anomalyDetection?: boolean } | undefined,
    settings?: SwarmEngineSettings & { workflow?: string; defaultScorecardForAnomaly?: boolean }
): boolean {
    if ((settings as any)?.responseSchema === 'morning_judge') return false;
    if (params?.scorecardMode !== undefined) return params.scorecardMode;
    if (settings?.scorecardMode !== undefined) return settings.scorecardMode;
    if (params?.anomalyDetection === true) return true;
    const taskOrWf = `${params?.workflow || ''} ${params?.task || ''} ${(settings as any)?.workflow || ''}`.toLowerCase();
    if (/\b(anomaly|triage|routine batch|health check|anomaly detection)\b/.test(taskOrWf)) {
        return true;
    }
    return false;
}

/** Optional caller override only; no default scorecard completion cap. */
export function scorecardAnalystMaxTokens(settings?: SwarmEngineSettings): number | undefined {
    const raw = settings?.scorecardAnalystMaxTokens;
    if (raw === undefined || raw === null) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/**
 * No-LLM-edge scorecard v2 is the default for proposers/critics. An explicit
 * JUDGMENT_SCHEMA_V2=0/false/off keeps the legacy v1 edge field for rollback.
 */
export function scorecardV2(env: Record<string, string | undefined> | undefined = typeof process !== 'undefined' ? process.env : {}): boolean {
    const raw = String(env?.JUDGMENT_SCHEMA_V2 ?? '').trim().toLowerCase();
    if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no') return false;
    return raw === '' ? true : isJudgmentSchemaV2(env);
}

export interface CodeEdgeMetrics {
    winProbability: number;
    fairProbability: number;
    edgePct: number;
    decimalOdds: number;
    evPct: number;
    kellyFraction: number;
}

/** Code-computed edge, EV and Kelly fraction from a proposer win probability and market price. */
export function computeCodeEdgeMetrics(input: {
    winProbability: number;
    fairProbability?: number;
    impliedProbability?: number;
    americanOdds?: number;
    decimalOdds?: number;
}): CodeEdgeMetrics | null {
    const win = Number(input.winProbability);
    if (!Number.isFinite(win) || win < 0 || win > 1) return null;
    let fair = Number(input.fairProbability);
    if (!Number.isFinite(fair) || fair <= 0) fair = Number(input.impliedProbability);
    if (!Number.isFinite(fair) || fair <= 0) {
        const odds = Number(input.americanOdds);
        if (Number.isFinite(odds) && Math.abs(odds) >= 100) {
            fair = odds < 0 ? (-odds) / (-odds + 100) : 100 / (odds + 100);
        }
    }
    let decimal = Number(input.decimalOdds);
    if (!Number.isFinite(decimal) || decimal <= 1) {
        const odds = Number(input.americanOdds);
        if (Number.isFinite(odds) && Math.abs(odds) >= 100) {
            decimal = odds < 0 ? 1 + 100 / -odds : 1 + odds / 100;
        } else if (Number.isFinite(fair) && fair > 0) {
            decimal = 1 / fair;
        }
    }
    if (!Number.isFinite(fair) || fair <= 0 || fair > 1) return null;
    if (!Number.isFinite(decimal) || decimal <= 1) decimal = 1 / fair;
    const edgePct = Math.round((win - fair) * 1000) / 10;
    const ev = win * decimal - 1;
    const evPct = Math.round(ev * 1000) / 10;
    const b = decimal - 1;
    const kellyFraction = b > 0 ? Math.max(0, Math.min(1, ev / b)) : 0;
    return {
        winProbability: win,
        fairProbability: fair,
        edgePct,
        decimalOdds: decimal,
        evPct,
        kellyFraction,
    };
}

export interface CandidateLegCombo {
    rows: string[];
    winProbability: number;
    decimalOdds: number;
    evPct: number;
    edgePct: number;
}

/** Builds up to `limit` candidate 3-leg combos from proposer picks with win_probability. */
export function computeCandidateThreeLegCombos(
    picks: Array<{ row?: string; win_probability?: number; eventId?: string; event_id?: string; americanOdds?: number; decimalOdds?: number }>,
    limit: number = 5,
): CandidateLegCombo[] {
    const usable = (Array.isArray(picks) ? picks : [])
        .filter((p) => Boolean(p && p.row && typeof p.win_probability === 'number' && Number.isFinite(p.win_probability) && p.win_probability > 0 && p.win_probability < 1))
        .slice(0, 12);
    const combos: CandidateLegCombo[] = [];
    for (let i = 0; i < usable.length && combos.length < limit; i++) {
        for (let j = i + 1; j < usable.length && combos.length < limit; j++) {
            for (let k = j + 1; k < usable.length && combos.length < limit; k++) {
                const legs = [usable[i]!, usable[j]!, usable[k]!];
                const eventKeys = legs.map((l) => String(l.eventId || l.event_id || '').trim()).filter(Boolean);
                if (eventKeys.length === 3 && new Set(eventKeys).size < 3) continue;
                const winProbability = legs.reduce((prod, l) => prod * (l.win_probability as number), 1);
                const decimalOdds = legs.reduce((prod, l) => {
                    const dec = Number(l.decimalOdds);
                    if (Number.isFinite(dec) && dec > 1) return prod * dec;
                    const odds = Number(l.americanOdds);
                    if (Number.isFinite(odds) && Math.abs(odds) >= 100) return prod * (odds < 0 ? 1 + 100 / -odds : 1 + odds / 100);
                    return prod * (1 / (l.win_probability as number));
                }, 1);
                const evPct = Math.round((winProbability * decimalOdds - 1) * 1000) / 10;
                combos.push({
                    rows: legs.map((l) => String(l.row).toUpperCase()),
                    winProbability: Math.round(winProbability * 10000) / 10000,
                    decimalOdds: Math.round(decimalOdds * 10000) / 10000,
                    evPct,
                    edgePct: evPct,
                });
            }
        }
    }
    return combos.sort((a, b) => b.evPct - a.evPct).slice(0, Math.max(0, limit));
}

/**
 * L85: minimal Cohere-compatible JSON schema for scorecard response_format.
 * Uses only keywords Cohere supports (no composition, ranges, maxItems, maxLength,
 * regex anchors, or additionalProperties) and gives every object a required field.
 */
export interface BuildScorecardResponseSchemaOptions {
    /** Add maxLength/maxItems limits for providers that enforce strict JSON schema output caps (Groq). */
    includeLimits?: boolean;
}

export function buildScorecardResponseSchema(
    schema: { safeParse: (data: unknown) => any } = AnalystScorecardSchema,
    v2: boolean = scorecardV2(),
    options: BuildScorecardResponseSchemaOptions = {}
): Record<string, any> {
    const includeLimits = Boolean(options.includeLimits);
    const effectiveV2 =
        v2 || schema === AnalystScorecardSchemaV2 || schema === CriticScorecardSchemaV2;
    const isCritic = schema === CriticScorecardSchema || schema === CriticScorecardSchemaV2;
    const text = (maxLength: number) => (includeLimits ? { type: 'string', maxLength } : { type: 'string' });
    const arr = (maxItems: number) => (includeLimits ? { maxItems } : {});
    const properties: Record<string, any> = {
        seat: text(80),
        picks: {
            type: 'array',
            ...arr(8),
            items: (() => {
                const pickProperties = {
                    row: text(12),
                    note: text(60),
                    win_probability: { type: 'number' }
                };
                return {
                    type: 'object',
                    additionalProperties: false,
                    properties: pickProperties,
                    // Strict JSON schema providers (Groq/OpenAI) require every property in required.
                    required: Object.keys(pickProperties)
                };
            })()
        },
        parlay: {
            type: 'object',
            additionalProperties: false,
            properties: {
                rows: { type: 'array', ...arr(8), items: { type: 'string', maxLength: includeLimits ? 12 : undefined } },
                targetFit: { type: 'string', enum: ['in', 'near', 'none'] }
            },
            required: ['rows', 'targetFit']
        },
        key_risk: text(120),
        confidence: { type: 'number' },
        win_probability: { type: 'number' },
        status: { type: 'string', enum: ['ok', 'no_play'] }
    };
    if (!effectiveV2) {
        properties.edge = { type: 'number' };
    }
    if (isCritic) {
        properties.row_risks = {
            type: 'array',
            ...arr(30),
            items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    row: text(12),
                    key_risk: text(120)
                },
                required: ['row', 'key_risk']
            }
        };
    }
    // List every property key in required so one schema is valid for strict structured-output
    // providers (Groq/OpenAI) and non-strict providers alike. The property shape is unchanged.
    return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

/** Build the scorecard schema per failover target: strict limits only where supported (Groq). */
export function buildScorecardResponseSchemaForProvider(
    provider: string | undefined,
    schema: { safeParse: (data: unknown) => any } = AnalystScorecardSchema,
    v2: boolean = scorecardV2()
): Record<string, any> {
    const includeLimits = String(provider || '').toLowerCase().trim() === 'groq';
    return buildScorecardResponseSchema(schema, v2, { includeLimits });
}

/** L85: repair retry prompt states the nested parlay shape explicitly. */
export function buildScorecardRepairPrompt(
    prompt: string,
    error?: string,
    options: { includeLimits?: boolean } = {}
): string {
    const reason = error || 'schema validation failed';
    const limitsRule = options.includeLimits === false
        ? 'Keep the JSON concise and complete.'
        : 'obey field limits and array max size.';
    return `${prompt}\n\n[SYSTEM: Your previous reply was not a valid scorecard (${reason}). Reply again with the corrected scorecard JSON only. Return one complete JSON object that ends with a closing brace; ${limitsRule} If "parlay" is present, include "rows" (an array of row ids like ["R12","R40"]) and "targetFit" ("in", "near", or "none").]`;
}

/**
 * S7: the code edge for a pick, from a game_judgments row (flag on only): the picked side's EV column
 * (home -> ev_home, away -> ev_away, over -> ev_over, under -> ev_under). null = skip the code edge.
 */
export function codeEdgeForPick(row: Record<string, any> | null | undefined, side: string | null | undefined, v2: boolean = scorecardV2()): number | null {
    if (!v2 || !row) return null;
    const col = sideEvColumn(side);
    if (!col) return null;
    const v = row[col];
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** R2-S2: appended at the very END of the analyst prompt (after any compression). */
export function renderScorecardInstruction(seat: string, v2: boolean = scorecardV2()): string {
    if (v2) return `\n\nOUTPUT FORMAT (scorecard mode, this overrides any other output format above):
Reply with ONE JSON object and nothing else:
{"seat":"${seat}","picks":[{"row":"R12","win_probability":0.62,"note":"one brief phrase"}]}
Rules:
- One-pass triage: read the supplied dossier once, pick the best rows, and answer once; do not re-scan or overthink.
- Cite rows ONLY by the row ids from the tables above (R1..Rn). At most 8 picks.
- Each pick emits only row, win_probability, and note. Do not emit edge, EV, or Kelly; code computes them plus candidate 3-leg combos.
- "win_probability" is the estimated win probability (0 to 1) for each pick's row side; it is not confidence.
- Use "status":"no_play" with "picks": [] only when nothing qualifies.
- Record both sides' form, injuries, and line movement; match pick to same-game signal; counter-reason if against.
JSON only.`;
    return `\n\nOUTPUT FORMAT (scorecard mode, this overrides any other output format above):
Reply with ONE JSON object and nothing else:
{"seat":"${seat}","picks":[{"row":"R12","note":"one brief phrase","win_probability":0.62}],"parlay":{"rows":["R12","R40"],"targetFit":"in"},"edge":3.5,"key_risk":"one concrete risk","confidence":0.62,"status":"ok"}
Rules:
- One-pass triage: read the supplied dossier once, pick the best rows, and answer once.
- Cite rows ONLY by the row ids from the tables above (R1..Rn). At most 8 picks.
- "parlay" is optional. targetFit is one of "in", "near", "none".
- "edge" is a number in percent. "confidence" is a number from 0 to 1.
- "win_probability" is the estimated win probability (0 to 1) for each pick's row side; it is not confidence.
- "status" is "ok" or "no_play" (use "no_play" with "picks": [] when nothing qualifies).
- Record both sides' form, injuries, and line movement; match pick to same-game signal; counter-reason if against; never approve a bare exception or self-contradicting pick.
JSON only.`;
}

/** L27: shorter output contract for full-slate split pages on a tight provider. Same schema and rules. */
export function renderCompactScorecardInstruction(seat: string, v2: boolean = scorecardV2()): string {
    const edgeRule = v2
        ? 'Picks emit only row, win_probability, note; code computes edge/EV/Kelly.'
        : 'edge percent; ';
    return `\n\nOUTPUT FORMAT (scorecard mode):
{"seat":"${seat}","picks":[{"row":"R1","win_probability":0.62,"note":"one brief phrase"}]${v2 ? '' : `,"edge":3.5`}}
Rules
One-pass triage: read once, pick best rows, answer once
Rows R1..Rn; max 8
${edgeRule}
win_probability 0..1
Status ok/no_play; no_play: []
JSON only`;
}

/** L60: terse single-game scorecard contract without a literal JSON snippet, keeping the full payload under tight input caps. */
export function renderTightSingleGameScorecardInstruction(seat: string, v2: boolean = scorecardV2()): string {
    const edgeField = v2 ? '' : 'edge number percent; ';
    return `\n\nOUTPUT FORMAT (scorecard mode):\nReply ONE JSON object only: seat ${seat}; picks array ({row, note, win_probability}) max 8, one-pass triage, win_probability 0..1 per pick, rows R1..Rn only; ${edgeField}status ok or no_play (no_play uses picks []).\nJSON only`;
}

/** L39c: critic scorecard output contract. Adds row_risks required by CriticScorecardSchema. */
export function renderCriticScorecardInstruction(seat: string, v2: boolean = scorecardV2()): string {
    if (v2) return `\n\nOUTPUT FORMAT (scorecard mode, this overrides any other output format above):
Reply with ONE JSON object and nothing else:
{"seat":"${seat}","picks":[{"row":"R12","note":"one brief phrase","win_probability":0.62}],"key_risk":"one concrete risk","confidence":0.62,"status":"ok","row_risks":[{"row":"R12","key_risk":"one concrete risk"}]}
Rules:
- One-pass triage: audit the proposed legs once and answer once.
- Cite rows ONLY by the row ids from the tables above (R1..Rn). At most 8 picks.
- No edge field (code computes it). "confidence" is a number from 0 to 1.
- "win_probability" is the estimated win probability (0 to 1) for each pick's row side; it is not confidence.
- Include row_risks: one key_risk per cited row, max 30.
- "status" is "ok" or "no_play" (use "no_play" with "picks": [] only when nothing qualifies).
- Record both sides' form, injuries, and line movement; match pick to same-game signal; counter-reason if against; never approve a bare exception or self-contradicting pick.
JSON only.`;
    return `\n\nOUTPUT FORMAT (scorecard mode, this overrides any other output format above):
Reply with ONE JSON object and nothing else:
{"seat":"${seat}","picks":[{"row":"R12","note":"one brief phrase","win_probability":0.62}],"edge":3.5,"key_risk":"one concrete risk","confidence":0.62,"status":"ok","row_risks":[{"row":"R12","key_risk":"one concrete risk"}]}
Rules:
- One-pass triage: audit the proposed legs once and answer once.
- Cite rows ONLY by the row ids from the tables above (R1..Rn). At most 8 picks.
- "edge" is a number in percent. "confidence" is a number from 0 to 1.
- "win_probability" is the estimated win probability (0 to 1) for each pick's row side; it is not confidence.
- Include row_risks: one key_risk per cited row, max 30.
- "status" is "ok" or "no_play" (use "no_play" with "picks": [] only when nothing qualifies).
- Record both sides' form, injuries, and line movement; match pick to same-game signal; counter-reason if against; never approve a bare exception or self-contradicting pick.
JSON only.`;
}

/** L39c: compact critic scorecard contract for full-slate paged/tight critic prompts. */
export function renderCompactCriticScorecardInstruction(seat: string, v2: boolean = scorecardV2()): string {
    const edgeField = v2 ? '' : ',"edge":3.5';
    const edgeRule = v2 ? 'No edge field (code computes it).' : 'edge percent; ';
    return `\n\nOUTPUT FORMAT (scorecard mode):
{"seat":"${seat}","picks":[{"row":"R1","note":"one brief phrase"}],"key_risk":"one concrete risk","confidence":0.62,"status":"ok","row_risks":[{"row":"R1","key_risk":"one concrete risk"}]}
Rules
One-pass triage: audit once and answer once
Cite table rows only (R1..Rn)
Max 8 picks
${edgeRule}
Include row_risks (one key_risk per cited row, max 30)
Confidence 0..1
Status ok or no_play
no_play uses picks []
Both sides form/injuries/line; same-game signal; no bare exception
JSON only`;
}

export interface ScorecardValidation<T> {
    ok: boolean;
    scorecard?: T;
    error?: string;
    text: string;
    synthesized?: boolean;
}

function toText(raw: unknown): string {
    if (typeof raw === 'string') return raw;
    try { return JSON.stringify(raw ?? ''); } catch { return String(raw); }
}

function isScorecardLike(obj: any): boolean {
    return !!(obj && typeof obj === 'object' && !Array.isArray(obj) && (Array.isArray(obj.picks) || typeof obj.status === 'string'));
}

/** Parse with the shared parseJsonSafe, then validate with zod. The seat id is owned by code, not the model. */
export function validateScorecard<T = AnalystScorecard>(
    raw: unknown,
    seat: string,
    schema: { safeParse: (data: unknown) => any } = AnalystScorecardSchema,
    v2: boolean = scorecardV2(),
    strictCriticOption: boolean = false
): ScorecardValidation<T> {
    if (v2) {
        // S7: the LLM edge is dropped; the v1 schemas map to their no-edge v2 twins.
        if (schema === AnalystScorecardSchema) schema = AnalystScorecardSchemaV2;
        else if (schema === CriticScorecardSchema) schema = CriticScorecardSchemaV2;
    }
    const text = toText(raw);
    // L39b: critic replies must be strict scorecard JSON. Reject quoted/corrupted/
    // truncated JSON and never synthesize a scorecard from prose or R# regex matches
    // (analyst auto-synthesis stays unchanged below).
    const strictCritic =
        strictCriticOption ||
        schema === CriticScorecardSchema ||
        schema === CriticScorecardSchemaV2 ||
        /critic|\brisk\b/i.test(String(seat || ""));
    let parsed: any;
    if (strictCritic) {
        const strict = parseStrictJsonObject(raw);
        if (!strict.ok) {
            return { ok: false, error: strict.error || 'critic reply is not strict JSON object', text };
        }
        parsed = strict.data;
    } else {
        parsed = parseJsonSafe<any>(raw, null);
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsed = JSON.parse(JSON.stringify(parsed));
    }
    if (!isScorecardLike(parsed)) {
        // L79: never synthesize picks from R# mentions in prose. Picks must come
        // from structured pick fields; unstructured prose fails closed and the
        // scorecard path degrades the seat without inventing picks.
        return {
            ok: false,
            error: strictCritic ? 'critic reply is not a scorecard JSON object' : 'reply is not a JSON object',
            text,
        };
    }
    // A long note is not a bad pick. Cut it instead of rejecting the card and
    // forcing a repair call that walks the whole failover chain again.
    const normalizeWinProbability = (value: unknown): unknown => {
        if (typeof value === 'string') {
            const trimmed = value.trim();
            const percent = trimmed.endsWith('%');
            const n = Number(trimmed.replace(/%$/, ''));
            if (Number.isFinite(n)) return percent || n > 1 ? n / 100 : n;
            return value;
        }
        if (typeof value === 'number' && Number.isFinite(value) && value > 1 && value <= 100) {
            return value / 100;
        }
        return value;
    };
    const pickProbabilityAliases = [
        'win_probability',
        'winProbability',
        'trueWinProbability',
        'true_win_probability',
        'trueProbability',
        'true_probability',
        'trueProb',
        'true_prob',
        'probability',
        'fairProbability',
        'fair_probability',
        'fairProb',
        'fair_prob'
    ];
    for (const topKey of ['win_probability', 'winProbability']) {
        if (parsed[topKey] !== undefined) {
            parsed.win_probability = normalizeWinProbability(parsed[topKey]);
            break;
        }
    }
    if (Array.isArray(parsed.picks)) {
        for (const p of parsed.picks) {
            if (!p || typeof p !== 'object') continue;
            if (typeof p.note === 'string' && p.note.length > 60) p.note = p.note.slice(0, 60);
            for (const key of pickProbabilityAliases) {
                if (p[key] === undefined) continue;
                p.win_probability = normalizeWinProbability(p[key]);
                break;
            }
            if (p.win_probability === undefined && parsed.win_probability !== undefined) {
                p.win_probability = parsed.win_probability;
            }
        }
    }
    if (typeof parsed.key_risk === 'string' && parsed.key_risk.length > 120) {
        parsed.key_risk = parsed.key_risk.slice(0, 120);
    }
    // Models return confidence as a percentage and edge as text.
    // Coerce both so a valid pick is not rejected and retried.
    if (typeof parsed.confidence === 'number' && parsed.confidence > 1) {
        parsed.confidence = parsed.confidence / 100;
    }
    if (parsed.win_probability !== undefined && typeof parsed.win_probability === 'number' && parsed.win_probability > 1 && parsed.win_probability <= 100) {
        parsed.win_probability = parsed.win_probability / 100;
    }
    if (v2) {
        delete parsed.edge;
    } else if (typeof parsed.edge === 'string') {
        const n = parseFloat(parsed.edge.replace('%', ''));
        if (Number.isFinite(n)) parsed.edge = n;
    }
    if (!parsed.status) parsed.status = 'ok';
    // L39c: critics sometimes omit row_risks. Fill the mechanical field from the
    // cited picks and top-level key_risk so a valid scorecard is not rejected.
    const isCriticSchema = schema === CriticScorecardSchema || schema === CriticScorecardSchemaV2;
    if (isCriticSchema) {
        const fallbackRisk = typeof parsed.key_risk === 'string' && parsed.key_risk.trim()
            ? parsed.key_risk.trim().slice(0, 120)
            : 'Risk not specified';
        const parsedPicks = Array.isArray(parsed.picks) ? parsed.picks : [];
        if (!Array.isArray(parsed.row_risks) || (parsed.row_risks.length === 0 && parsedPicks.length > 0)) {
            parsed.row_risks = parsedPicks
                .slice(0, 30)
                .map((p: any) => ({
                    row: typeof p?.row === 'string' ? p.row.trim() : '',
                    key_risk: fallbackRisk
                }))
                .filter((r: any) => Boolean(r.row));
        } else {
            parsed.row_risks = parsed.row_risks.slice(0, 30).map((r: any) => ({
                ...(r && typeof r === 'object' ? r : {}),
                ...(typeof r?.row === 'string' ? { row: r.row.trim() } : {}),
                key_risk: typeof r?.key_risk === 'string' && r.key_risk.trim()
                    ? r.key_risk.trim().slice(0, 120)
                    : fallbackRisk
            }));
        }
    }
    if (v2) {
        const picks = Array.isArray(parsed.picks) ? parsed.picks : [];
        if (parsed.status === undefined) parsed.status = picks.length > 0 ? 'ok' : 'no_play';
        if (typeof parsed.key_risk !== 'string' || !parsed.key_risk.trim()) parsed.key_risk = 'Not specified';
        if (typeof parsed.confidence !== 'number' || !Number.isFinite(parsed.confidence)) {
            const probs = picks
                .map((p: any) => Number(p?.win_probability))
                .filter((n: number) => Number.isFinite(n));
            parsed.confidence = probs.length > 0 ? Math.max(...probs) : 0.5;
        }
    }
    const result = schema.safeParse({ ...parsed, seat });
    if (result.success) {
        return { ok: true, scorecard: result.data as T, text };
    }
    const error = (result.error?.issues || [])
        .map((i: any) => `${(i.path || []).join('.') || '(root)'}: ${i.message}`)
        .join('; ')
        .slice(0, 400);
    return { ok: false, error: error || 'invalid scorecard', text };
}

export interface ScorecardSeatResult<T = AnalystScorecard> {
    seat: string;
    scorecard?: T;
    unstructured?: string;
    repaired: boolean;
    coveredEventIds?: string[];
    toolEvidence?: string;
}

/**
 * R2-S2: run one seat in scorecard mode.
 * Invalid reply -> ONE repair attempt on the same seat with the validation error.
 * Still invalid -> keep <= 600 chars of free text as unstructured and mark the seat degraded. Never throws for
 * bad output (PS1). Provider failures on the first call still throw, so the existing failed-seat path handles them.
 */
export async function runScorecardSeat<T = AnalystScorecard>(opts: {
    agent: Agent;
    seat: string;
    prompt: string;
    context: SwarmContext;
    runConfig: AgentRunConfig;
    schema?: { safeParse: (data: unknown) => any };
    registry?: ToolRegistry;
    finalInstruction?: string;
    gameId?: string;
    gameIds?: string[];
    cache?: any;
    memoryCortex?: MemoryCortex;
    appId?: string;
    workflowId?: string;
    domain?: string;
}): Promise<ScorecardSeatResult<T>> {
    const { agent, seat, prompt, context, runConfig } = opts;
    const recordScorecardFeedback = async (
        kind: 'repair' | 'reject',
        source: string,
        reason: string,
        fix: string,
        produced: string
    ) => {
        if (!opts.memoryCortex || !opts.appId) return;
        await recordSeatFeedback({
            cortex: opts.memoryCortex,
            context,
            appId: opts.appId,
            workflowId: opts.workflowId,
            seat,
            role: agent.role,
            gameId: opts.gameId,
            gameIds: opts.gameIds,
            domain: opts.domain,
            kind,
            source,
            reason,
            fix,
            produced
        });
    };
    const schema = opts.schema || AnalystScorecardSchema;
    const buildSchemaForTarget = (provider: string | undefined) =>
        buildScorecardResponseSchemaForProvider(provider, schema, scorecardV2());
    const scorecardRunConfig: AgentRunConfig = {
        ...(runConfig || {}),
        responseJsonSchema: buildSchemaForTarget(String(agent.provider || '')),
        responseJsonSchemaForProvider: (provider: string) => buildSchemaForTarget(provider),
        strictJsonSchema: true
    };

    let seatToolRes: any;
    const first = opts.registry
        ? (seatToolRes = await runSeatWithTools({
            agent,
            seat,
            prompt,
            systemInstruction: (runConfig as any)?.systemInstruction,
            registry: opts.registry,
            context,
            finalInstruction: opts.finalInstruction || 'Answer now, no tool calls.',
            gameId: opts.gameId,
            gameIds: opts.gameIds,
            cache: opts.cache,
            runConfig: scorecardRunConfig
        })).report
        : await agent.run(prompt, context, scorecardRunConfig);
    const coveredEventIds: string[] | undefined = seatToolRes?.coveredEventIds;
    const toolEvidence: string = seatToolRes?.toolEvidence || '';
    const isCriticAgent =
        /critic|\brisk\b/i.test(String(agent.role || '')) ||
        /critic|\brisk\b/i.test(String((agent as any).id || ''));
    const validateSeatScorecard = (candidate: unknown) =>
        validateScorecard<T>(candidate, seat, schema, scorecardV2(), isCriticAgent);
    const v1 = validateSeatScorecard(first);
    if (v1.ok) {
        return {
            seat,
            scorecard: v1.scorecard,
            unstructured: v1.synthesized ? v1.text.slice(0, SCORECARD_UNSTRUCTURED_MAX_CHARS) : undefined,
            repaired: false,
            coveredEventIds,
            toolEvidence
        };
    }

    context.addEvent({
        agentRole: agent.role,
        action: 'Scorecard Invalid (one repair attempt)',
        modelName: `${agent.provider} / ${agent.modelName}`,
        prompt: `Scorecard for seat '${seat}' failed validation; retrying once on the same seat.`,
        error: v1.error,
        durationMs: 0
    });

    let lastText = v1.text;
    try {
        const repairPrompt = buildScorecardRepairPrompt(prompt, v1.error);
        const second = await agent.run(repairPrompt, context, { ...scorecardRunConfig, bypassCache: true });
        const v2 = validateSeatScorecard(second);
        if (v2.ok) {
            await recordScorecardFeedback(
                'repair',
                'scorecard_repair',
                `invalid scorecard: ${v1.error || 'schema validation failed'}`,
                'validated the corrected scorecard from one repair retry on the same seat',
                v1.text
            );
            return {
                seat,
                scorecard: v2.scorecard,
                unstructured: v2.synthesized ? v2.text.slice(0, SCORECARD_UNSTRUCTURED_MAX_CHARS) : undefined,
                repaired: true,
                coveredEventIds,
                toolEvidence
            };
        }
        lastText = v2.text || lastText;
    } catch (repairErr: any) {
        context.addEvent({
            agentRole: agent.role,
            action: 'Scorecard Repair Call Failed',
            modelName: `${agent.provider} / ${agent.modelName}`,
            prompt: `Repair attempt for seat '${seat}' failed; keeping the first reply as unstructured text.`,
            error: repairErr?.message || String(repairErr),
            durationMs: 0
        });
    }

    // L39c: a malformed critic scorecard must fail over to a usable critic provider
    // before degrading to Critic Unavailable.
    const isCriticSchema = schema === CriticScorecardSchema || schema === CriticScorecardSchemaV2;
    // Any seat with fallbacks may fail over after an invalid scorecard. Critics keep
    // their existing explicit failover path; analyst seats use it when fallbacks exist.
    if (isCriticSchema || isCriticAgent || Array.isArray((agent as any).getFallbacks?.() || (agent as any).fallbacks)) {
        const rawFallbacks: any[] =
            typeof (agent as any).getFallbacks === 'function'
                ? (agent as any).getFallbacks()
                : (Array.isArray((agent as any).fallbacks) ? (agent as any).fallbacks : []);
        const systemInstruction =
            (runConfig as any)?.systemInstruction ||
            (typeof (agent as any).getSystemInstruction === 'function'
                ? (agent as any).getSystemInstruction()
                : (agent as any).systemInstruction);
        for (const fb of Array.isArray(rawFallbacks) ? rawFallbacks : []) {
            if (!fb || !fb.provider) continue;
            const fbProv = String(fb.provider).toLowerCase();
            const failoverRepairPrompt = buildScorecardRepairPrompt(prompt, v1.error, { includeLimits: fbProv === 'groq' });
            const fbModel = String(fb.modelName || DEFAULT_PROVIDER_MODELS[fbProv] || '').trim();
            if (!fbModel) continue;
            if (
                fbProv === String(agent.provider || '').toLowerCase() &&
                fbModel.toLowerCase() === String(agent.modelName || '').toLowerCase()
            ) continue;
            if (isModelDead(fbProv, fbModel)) continue;
            if (!globalProviderLimiter.isAvailable(fbProv, fbModel)) continue;
            if (!fb.apiKey && !fb.aiClient) continue;
            try {
                const backupAgent = new Agent(
                    agent.role,
                    fbModel,
                    fb.provider,
                    fb.apiKey || '',
                    fb.aiClient,
                    [],
                    undefined,
                    (agent as any).id
                );
                backupAgent.preserveFallbackOrder = true;
                backupAgent.disableFallback = true;
                if (systemInstruction) backupAgent.setSystemInstruction(systemInstruction);
                const failoverRaw = await backupAgent.run(failoverRepairPrompt, context, {
                    ...scorecardRunConfig,
                    responseJsonSchema: buildSchemaForTarget(fbProv),
                    responseMimeType: 'application/json',
                    bypassCache: true
                });
                const vFailover = validateSeatScorecard(failoverRaw);
                if (vFailover.ok) {
                    context.addEvent({
                        agentRole: agent.role,
                        action: 'Critic Scorecard Failover Succeeded',
                        modelName: `${fb.provider} / ${fbModel}`,
                        prompt: `Critic scorecard failed on ${agent.provider}/${agent.modelName}; recovered on fallback provider ${fb.provider}/${fbModel}.`,
                        durationMs: 0
                    });
                    await recordScorecardFeedback(
                        'repair',
                        'scorecard_failover',
                        `invalid scorecard: ${v1.error || 'schema validation failed'}`,
                        `validated the corrected scorecard from fallback provider ${fb.provider}/${fbModel}`,
                        v1.text
                    );
                    return {
                        seat,
                        scorecard: vFailover.scorecard,
                        unstructured: vFailover.synthesized ? vFailover.text.slice(0, SCORECARD_UNSTRUCTURED_MAX_CHARS) : undefined,
                        repaired: true,
                        coveredEventIds,
                        toolEvidence
                    };
                }
                lastText = vFailover.text || lastText;
            } catch (failoverErr: any) {
                context.addEvent({
                    agentRole: agent.role,
                    action: 'Critic Scorecard Failover Failed',
                    modelName: `${fb.provider} / ${fbModel}`,
                    prompt: `Critic scorecard failover to ${fb.provider}/${fbModel} failed.`,
                    error: failoverErr?.message || String(failoverErr),
                    durationMs: 0
                });
            }
        }
    }

    await recordScorecardFeedback(
        'reject',
        'scorecard_unstructured',
        `invalid scorecard after repair retry: ${v1.error || 'schema validation failed'}`,
        'kept bounded unstructured text and marked the seat degraded',
        lastText
    );
    recordDegraded(context, seat);
    const unstructured = (lastText || '').slice(0, SCORECARD_UNSTRUCTURED_MAX_CHARS);
    context.addEvent({
        agentRole: agent.role,
        action: 'Scorecard Unstructured (seat degraded)',
        modelName: `${agent.provider} / ${agent.modelName}`,
        prompt: `Seat '${seat}' gave no valid scorecard after one repair; keeping ${unstructured.length} chars of free text.`,
        output: { seat, unstructured: true },
        durationMs: 0
    });
    return { seat, unstructured, repaired: false, coveredEventIds, toolEvidence };
}

/**
 * Wraps a scorecard result in the analyst report shape the rest of the engine already reads
 * (insights / anomalies / summary), so consensus, the PS1 partial fallback and the hierarchy bus keep working.
 */
export interface ScorecardMarketRowMetric {
    fairProbability?: number;
    impliedProbability?: number;
    americanOdds?: number;
    decimalOdds?: number;
}

export interface ScorecardReportOptions {
    marketByRow?: Map<string, ScorecardMarketRowMetric>;
}

export function scorecardToAnalystReport(
    result: ScorecardSeatResult<AnalystScorecard>,
    role: string,
    /** S7 flag on: codeEdgeForPick(...) for the seat's pick; null/undefined = no code edge shown. */
    codeEdge?: number | null,
    v2: boolean = scorecardV2(),
    options?: ScorecardReportOptions,
): any {
    if (result.scorecard) {
        const sc = result.scorecard;
        const marketByRow = options?.marketByRow;
        const firstPick = sc.picks?.[0];
        const firstMarket = firstPick && marketByRow ? marketByRow.get(String(firstPick.row || '').toUpperCase()) : undefined;
        let resolvedCodeEdge = codeEdge;
        const codeMetrics = v2 && firstPick && typeof firstPick.win_probability === 'number' && firstMarket
            ? computeCodeEdgeMetrics({
                  winProbability: firstPick.win_probability,
                  ...(typeof firstMarket.fairProbability === 'number' ? { fairProbability: firstMarket.fairProbability } : {}),
                  ...(typeof firstMarket.impliedProbability === 'number' ? { impliedProbability: firstMarket.impliedProbability } : {}),
                  ...(typeof firstMarket.americanOdds === 'number' ? { americanOdds: firstMarket.americanOdds } : {}),
                  ...(typeof firstMarket.decimalOdds === 'number' ? { decimalOdds: firstMarket.decimalOdds } : {}),
              })
            : null;
        if (v2 && (resolvedCodeEdge === undefined || resolvedCodeEdge === null) && codeMetrics) {
            resolvedCodeEdge = codeMetrics.edgePct;
        }
        const candidateCombos = v2
            ? computeCandidateThreeLegCombos(sc.picks.map((p) => {
                  const market = marketByRow?.get(String(p.row || '').toUpperCase());
                  return {
                      row: p.row,
                      win_probability: p.win_probability,
                      ...(market?.americanOdds !== undefined ? { americanOdds: market.americanOdds } : {}),
                      ...(market?.decimalOdds !== undefined ? { decimalOdds: market.decimalOdds } : {}),
                  };
              }))
            : [];
        const modelProse = typeof result.unstructured === 'string' ? result.unstructured : '';
        const citedRowsInProse = new Set(
            (modelProse.match(/\bR\d+\b/gi) || []).map(row => row.toUpperCase())
        );
        // Prose citations may only come from model-authored text. When model prose is
        // missing or has no R# citations, keep fallback insights citation-free; picks
        // stay in the structured scorecard fields.
        const insights = modelProse && citedRowsInProse.size > 0
            ? sc.picks
                .filter(p => citedRowsInProse.has(p.row.toUpperCase()))
                .map(p => (p.note ? `${p.row}: ${p.note}` : p.row))
            : sc.picks
                .map(p => (typeof p.note === 'string' ? p.note.trim() : ''))
                .filter(Boolean);
        if (
            modelProse &&
            citedRowsInProse.size > 0 &&
            sc.parlay &&
            sc.parlay.rows.every(row => citedRowsInProse.has(row.toUpperCase()))
        ) {
            insights.push(`Parlay ${sc.parlay.rows.join(' + ')} (target fit: ${sc.parlay.targetFit})`);
        }
        const probabilityBits = sc.picks
            .filter((p): p is typeof p & { win_probability: number } =>
                typeof p.win_probability === 'number' && Number.isFinite(p.win_probability)
            )
            .map(p => `${p.row} ${(p.win_probability * 100).toFixed(1)}%`);
        if (probabilityBits.length > 0) {
            insights.push(`Win probability ${probabilityBits.join(', ')}`);
        }
        const headline = sc.status === 'no_play'
            ? 'No play'
            : v2
                ? (typeof resolvedCodeEdge === 'number' && Number.isFinite(resolvedCodeEdge) ? `Code edge ${resolvedCodeEdge}%` : 'Play')
                : `Edge ${sc.edge}%`;
        const summary = modelProse
            ? `${headline} | ${modelProse}`
            : `${headline} | confidence ${sc.confidence} | key risk: ${sc.key_risk}`;
        return {
            insights,
            anomalies: [],
            summary,
            seat: result.seat,
            role,
            scorecard: sc,
            scorecardRepaired: result.repaired,
            coveredEventIds: result.coveredEventIds || [],
            toolEvidence: result.toolEvidence || '',
            ...(typeof resolvedCodeEdge === 'number' && Number.isFinite(resolvedCodeEdge) ? { codeEdge: resolvedCodeEdge } : {}),
            ...(codeMetrics ? { codeMetrics } : {}),
            ...(v2 ? { candidateCombos } : {}),
            ...(result.unstructured ? { unstructured: result.unstructured } : {})
        };
    }
    return {
        insights: [],
        anomalies: [],
        summary: result.unstructured || '',
        seat: result.seat,
        role,
        unstructured: true,
        coveredEventIds: result.coveredEventIds || [],
        toolEvidence: result.toolEvidence || ''
    };
}
