import type { GoogleGenAI } from '@google/genai';
import type { Provider, AgentRunConfig, ProviderCredential } from './types.ts';
import { SwarmContext } from './context.ts';
import { ProviderRegistry, isRemovedProvider, NO_REMAINING_PROVIDER_OUTCOME } from './providers/registry.ts';
import { sanitizeModelOutput, extractLargestValidJson } from './providers/adapter.ts';
import { recordRunDebugFailover } from './engine/runDebugRecord.ts';
import { getContextSeatCallTracker } from './engine/seatCallTracker.ts';
import { seatBudget } from './context/promptBudget.ts';
import { normalizeInjurySummary } from './injuryState.ts';
import { getModelCapabilities } from './modelCapabilities.ts';
import { fitSeatContent, getSeatFitBounds, seatContentFits, SeatContentFitError, type SeatFitRecord } from './engine/seatFit.ts';
import { SwarmTracer } from './profiler.ts';
import { globalLoadBalancer, type AdaptiveLoadBalancer } from './loadBalancer.ts';
import { globalTokenBudgetManager } from './loadBalancer/tokenBudgetManager.ts';
import {
    globalProviderLimiter,
    estimateTokens,
    PROVIDER_CALL_TIMEOUT_MS,
    MAX_BUDGET_WAIT_MS,
    DEFAULT_STRICT_BUDGET_WAIT_MS,
    INTERACTIVE_MAX_BUDGET_WAIT_MS,
    FAILOVER_MAX_TPM_WAIT_MS,
    UNSATISFIABLE_BUDGET_WAIT_MS,
    MODEL_COOLDOWN_MS,
    BREAKER_OPEN_MS,
    isBillingOrAuthError,
    classifyAuthOrBillingFailure,
    classifyProviderError,
    assessProviderCapacityFailure,
    ALL_PROVIDERS_EXHAUSTED_OUTCOME,
    isBadOutputError,
    isGeminiProjectWideFailure,
    LimiterSkipError
} from './providers/limiter.ts';
import { preflightProviderBillingEligibility } from './providers/billingEligibility.ts';
import { NVIDIA_ULTRA_TIMEOUT_MS, NVIDIA_ULTRA_MAX_TIMEOUT_MS, NVIDIA_CRITIC_MAX_TIMEOUT_MS, isNvidiaSuperModel } from './providers/nvidia.ts';
import { parseRetryAfterMs } from './utils/httpTimeouts.ts';
import { isModelDead, DEFAULT_PROVIDER_MODELS } from './server/modelsProvider.ts';
import { isGroqGptOss120b, isManagerSeatRole, resolveGroqGptOss120bReasoningEffort } from './providers/groq.ts';
import {
    isFree1MContextModel,
    isManagerLongContextRoutingEnabled
} from './engine/seatIndependence.ts';
import { findPromptSection, PROMPT_TRIM_MARKER, trimPromptToLimit } from './engine/promptTrimmer.ts';
import { globalPayloadCache, PayloadCache } from './cache.ts';
import { parseJsonSafe, parseJsonSafeWithStatus, parseStrictJsonObject, guardManagerResponse, guardAnalystResponse, isUsableManagerOutput } from './parser.ts';
import { COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION, COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION, CRITIC_VERDICT_SYSTEM_INSTRUCTION } from './engine/constants.ts';
import { ManagerResponseSchema, AnalystResponseSchema } from './schemas.ts';
import { isBlockedBuiltinTool } from './tools/registry.ts';
import { throwIfAborted, isAbortError } from './utils/abort.ts';
import { boundExplicitOutputCap, getSeatOutputCap, getSeatRuntimeBudget } from './seatOutputBudget.ts';
import { GEMINI_REQUEST_POLICY } from './capabilityRegistry.ts';
import { getSeatModelFailure, isSeatModelFailed, markSeatModelFailed } from './seatModelFailures.ts';

export { DEFAULT_PROVIDER_MODELS } from './server/modelsProvider.ts';

/** L42: bounded Gemini fallback timeout for proposer seats (was an arbitrary 12s cap). */
export const GEMINI_PROPOSER_TIMEOUT_MS = GEMINI_REQUEST_POLICY.proposerTimeoutCapMs;

/**
 * Autonomous Swarm Agent decoupled from specific LLM provider implementations.
 * Features:
 * - Dynamic execution via ProviderRegistry adapters
 * - Multi-provider failover cascades on free-tier rate limits (429), timeouts, and 5xx errors
 * - Robust reasoning model sanitization (<think> tag stripping)
 */
/**
 * Extracts a numeric HTTP status code (e.g. 400, 429, 503) from an adapter error object or message.
 */
/** True when an object/array reply stops before its JSON closes (string open or bracket depth > 0). */
function looksLikeUnclosedJson(text: unknown): boolean {
    const raw = String(text || '').trim();
    if (!raw || (raw[0] !== '{' && raw[0] !== '[')) return false;
    const last = raw[raw.length - 1];
    if ((raw[0] === '{' && last === '}') || (raw[0] === '[' && last === ']')) return false;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (const ch of raw) {
        if (inString) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '{' || ch === '[') depth += 1;
        else if (ch === '}' || ch === ']') depth = Math.max(0, depth - 1);
    }
    return inString || depth > 0;
}

export function extractHttpStatus(err: unknown): number | null {
    if (!err) return null;
    if (typeof err === 'object') {
        const obj = err as Record<string, any>;
        const direct = obj.status ?? obj.statusCode ?? obj.code ?? obj.response?.status;
        if (typeof direct === 'number' && direct >= 100 && direct <= 599) {
            return direct;
        }
        if (typeof direct === 'string' && /^\d{3}$/.test(direct.trim())) {
            const parsed = Number(direct.trim());
            if (parsed >= 100 && parsed <= 599) return parsed;
        }
    }
    const msg = typeof err === 'string' ? err : String((err as any)?.message || err || '');
    const tagged = msg.match(/(?:RATE_LIMIT_|SERVER_ERROR_|HTTP\s+|status[=:\s]+|API Error\s*\()([1-5]\d{2})\b/i);
    if (tagged) return Number(tagged[1]);
    const generic = msg.match(/\b(400|401|402|403|404|408|409|422|429|500|502|503|504)\b/);
    if (generic) return Number(generic[1]);
    return null;
}

/**
 * Redacts API keys/tokens and truncates error text to <= maxLen (default 160 chars) for Flight Recorder / SSE telemetry.
 */
export function redactErrorSnippet(err: unknown, maxLen: number = 160): string {
    const raw = typeof err === 'string' ? err : String((err as any)?.message || err || '');
    const redacted = raw
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s'"]+/gi, '$1[REDACTED]')
        .replace(/\b(?:AIza[0-9A-Za-z_-]{8,}|gsk_[0-9A-Za-z_-]{8,}|sk-(?:or-v1-)?[0-9A-Za-z_-]{8,}|ghp_[0-9A-Za-z_-]{8,}|nvapi-[0-9A-Za-z_-]{8,})\b/g, '[REDACTED]')
        .replace(/\s+/g, ' ')
        .trim();
    if (redacted.length <= maxLen) return redacted;
    return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

export type SeatAttemptErrorType = 'timeout' | 'empty_completion' | '429' | 'other';

function classifyAttemptErrorType(err: any, message: string, status: number | null): SeatAttemptErrorType {
    const text = `${message || ''} ${String(err?.code || '')} ${String(err?.name || '')}`;
    if (err?.name === 'TimeoutError' || status === 408 || /timed out|timeout|\[TIMEOUT\]|AbortError/i.test(text)) {
        return 'timeout';
    }
    if (/EMPTY_COMPLETION|empty completion/i.test(text)) {
        return 'empty_completion';
    }
    if (status === 429 || err?.status === 429 || err?.statusCode === 429 || /\b429\b|RATE_LIMIT_429/i.test(text)) {
        return '429';
    }
    return 'other';
}

function extractAttemptTokenFields(
    err: any,
    captured?: { promptTokens?: number; completionTokens?: number; totalTokens?: number }
): { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined {
    const source = captured || err?.tokenUsage || err?.usage || err?.usageMetadata;
    const promptRaw = source?.promptTokens ?? source?.prompt_tokens ?? source?.promptTokenCount ?? err?.promptTokens;
    const completionRaw = source?.completionTokens ?? source?.completion_tokens ?? source?.candidatesTokenCount ?? err?.completionTokens;
    const totalRaw = source?.totalTokens ?? source?.total_tokens ?? err?.totalTokens;
    const promptTokens = typeof promptRaw === 'number' && Number.isFinite(promptRaw) ? Math.max(0, Math.round(promptRaw)) : undefined;
    const completionTokens = typeof completionRaw === 'number' && Number.isFinite(completionRaw) ? Math.max(0, Math.round(completionRaw)) : undefined;
    const computedTotal = promptTokens !== undefined || completionTokens !== undefined
        ? (promptTokens ?? 0) + (completionTokens ?? 0)
        : undefined;
    const totalTokens = typeof totalRaw === 'number' && Number.isFinite(totalRaw) ? Math.max(0, Math.round(totalRaw)) : computedTotal;
    if (promptTokens === undefined && completionTokens === undefined && totalTokens === undefined) return undefined;
    return {
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(completionTokens !== undefined ? { completionTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {})
    };
}

function extractAttemptErrorBody(err: any): string | undefined {
    const candidates = [
        err?.responseBody,
        err?.body,
        err?.responseText,
        err?.errorBody,
        err?.rawBody,
        err?.details,
        err?.data,
        err?.response?.body,
        err?.response?.data,
        err?.cause?.responseBody,
        err?.cause?.body,
        err?.rawSnippet
    ];
    for (const candidate of candidates) {
        if (candidate === undefined || candidate === null) continue;
        let text: string;
        if (typeof candidate === 'string') {
            text = candidate;
        } else {
            try {
                text = JSON.stringify(candidate);
            } catch {
                text = String(candidate);
            }
        }
        if (!text || !text.trim()) continue;
        return redactErrorSnippet(text, 400);
    }
    return undefined;
}

function normalizeExplicitModelName(modelName?: string): string {
    const trimmed = String(modelName || '').trim();
    return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : '';
}

function resolveTargetModelName(
    target: { provider: string; modelName?: string },
    primaryProvider: string,
    defaultModelName: string
): string {
    const provider = String(target.provider || '').toLowerCase();
    const providerDefault = DEFAULT_PROVIDER_MODELS[provider] || '';
    const explicitModelName = normalizeExplicitModelName(target.modelName);
    if (explicitModelName) return explicitModelName;
    if (provider === String(primaryProvider || '').toLowerCase()) {
        const primaryModelName = normalizeExplicitModelName(defaultModelName);
        if (primaryModelName) return primaryModelName;
    }
    return providerDefault || defaultModelName;
}

export interface CriticPromptLimitInfo {
    provider: string;
    modelName?: string;
    maxPromptChars: number;
    maxInputTokens?: number;
    tight: boolean;
}

/** Provider char + token limits that a critic payload must fit before it is sent. */
export function getCriticPromptLimitInfo(provider: string, modelName?: string): CriticPromptLimitInfo {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const bounds = getSeatFitBounds(providerNorm, modelName, 'critic');
    const caps = getModelCapabilities(providerNorm, modelName);
    const tokenCap = bounds.maxInputTokens;
    return {
        provider: providerNorm,
        ...(modelName ? { modelName } : {}),
        maxPromptChars: bounds.maxPromptChars,
        ...(tokenCap !== undefined ? { maxInputTokens: tokenCap } : {}),
        tight: bounds.maxPromptChars <= 8000 || (tokenCap !== undefined && tokenCap <= 2000) || caps.maxPromptChars <= 8000
    };
}

/**
 * Resolve every usable critic target in configured order with its prompt limits.
 * Callers use this to pick a provider budget that can fit the full-board frame,
 * instead of planning against a tight backup that is later skipped as unfit.
 */
export function resolveCriticPromptLimitCandidates(params: {
    provider: string;
    modelName?: string;
    fallbacks?: Array<{ provider: string; modelName?: string }>;
}): CriticPromptLimitInfo[] {
    const primaryProvider = String(params.provider || '').toLowerCase().trim();
    const chain: Array<{ provider: string; modelName?: string }> = [
        { provider: primaryProvider, modelName: params.modelName },
        ...(Array.isArray(params.fallbacks) ? params.fallbacks : [])
    ];
    const out: CriticPromptLimitInfo[] = [];
    const seen = new Set<string>();
    for (const target of chain) {
        const provider = String(target?.provider || '').toLowerCase().trim();
        if (!provider) continue;
        const modelName = target.modelName || (provider === primaryProvider ? params.modelName : '') || DEFAULT_PROVIDER_MODELS[provider] || '';
        const key = `${provider}::${String(modelName || '').toLowerCase()}`;
        if (seen.has(key)) continue;
        if (modelName && isModelDead(provider, modelName)) continue;
        if (globalProviderLimiter.getSkipReason(provider, modelName || undefined)) continue;
        seen.add(key);
        out.push(getCriticPromptLimitInfo(provider, modelName || undefined));
    }
    if (out.length === 0) return [getCriticPromptLimitInfo(primaryProvider, params.modelName)];
    return out;
}

/**
 * Resolve the critic limits for the first usable target in the configured chain.
 * A circuit-open primary is skipped, so the fallback that will actually be called
 * (for example Groq) supplies the prompt budget and compact verdict instruction.
 */
export function resolveCriticPromptLimitInfo(params: {
    provider: string;
    modelName?: string;
    fallbacks?: Array<{ provider: string; modelName?: string }>;
}): CriticPromptLimitInfo {
    return resolveCriticPromptLimitCandidates(params)[0]!;
}

/**
 * Critic prompts are long (slate context + reports). Check the provider's real seat
 * budget (char cap + input token cap) before trying it, so failover skips providers
 * like Groq that cannot accept the prompt instead of burning a call or truncating.
 */
export function criticPromptFitsProvider(provider: string, prompt: string, systemInstruction?: string, modelName?: string): boolean {
    const providerNorm = String(provider || '').toLowerCase().trim();
    return seatContentFits(systemInstruction || '', prompt, getSeatFitBounds(providerNorm, modelName, 'critic'));
}

export interface CriticPromptFitResult {
    prompt: string;
    compacted: boolean;
    fits: boolean;
    chars: number;
    estimatedTokens: number;
}

const CRITIC_COMPACT_MARKER = '…[critic prompt compacted for provider budget]…';

type CriticPromptChunkKind = 'contract' | 'task' | 'picks' | 'verdictTask' | 'slate' | 'dossier' | 'evidence' | 'other';

function classifyCriticPromptChunk(chunk: string): CriticPromptChunkKind {
    const head = chunk.trimStart();
    if (/^(?:OUTPUT FORMAT|OUTPUT CONTRACT|CRITIC VERDICT OUTPUT FORMAT|Audit each enumerated row|Respond with|Return (?:only )?JSON\b)/i.test(head)) return 'contract';
    if (/^Critic task\b[^\n]*\b(?:exact )?cited rows/i.test(head)) return 'verdictTask';
    if (/^(?:Task:|<user_task>)/i.test(head)) return 'task';
    if (/^(?:Proposed Picks|Specialist seat readings)/i.test(head)) return 'picks';
    if (/^(?:Game Slate:|Full Board \(all games\b)/i.test(head)) return 'slate';
    if (/^(?:Curated Matchup Dossier:|Unified Matchup Dossier|=== GAME DOSSIER:)/i.test(head)) return 'dossier';
    if (/^(?:Existing Run Tool Evidence|Injury evidence:|Tool results:|Known gaps|\[Deterministic Pre-Check Flags\]|Specialist Coverage|Caller scorecards?)/i.test(head)) return 'evidence';
    return 'other';
}

function trimCriticTextAtBoundary(text: string, maxChars: number): string {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    if (maxChars <= 1) return text.slice(0, maxChars);
    const slice = text.slice(0, maxChars - 1);
    const breakAt = Math.max(
        slice.lastIndexOf('\n'),
        slice.lastIndexOf(' | '),
        slice.lastIndexOf('; '),
        slice.lastIndexOf('. '),
        slice.lastIndexOf(' ')
    );
    const base = breakAt > Math.floor(maxChars * 0.55) ? slice.slice(0, breakAt) : slice;
    return `${base.trimEnd()}…`;
}

function compactCriticTaskChunk(chunk: string, maxChars: number): string {
    if (chunk.length <= maxChars) return chunk;
    const open = chunk.indexOf('<user_task>');
    const close = chunk.indexOf('</user_task>');
    if (open >= 0 && close > open) {
        const before = chunk.slice(0, open + '<user_task>'.length);
        const body = chunk.slice(open + '<user_task>'.length, close).trim();
        const after = chunk.slice(close);
        const bodyRoom = Math.max(60, maxChars - before.length - after.length - 4);
        return `${before}\n${trimCriticTextAtBoundary(body, bodyRoom)}\n${after}`;
    }
    return trimCriticTextAtBoundary(chunk, maxChars);
}

function compactCriticPicksChunk(chunk: string, citedIds: string[], maxChars: number): string {
    const lines = chunk.split('\n');
    const compacted = lines.map(line => {
        if (!line.trim()) return line;
        const segments = line.split(/\s*\|\s*/);
        const cleaned = segments.map(segment => {
            const withoutReason = segment.replace(/\s+[—–]\s+.*$/, '').replace(/\s+--\s+.*$/, '').trim();
            return withoutReason;
        });
        let merged = cleaned.join(' | ');
        if (merged.length > 220) {
            const missingIds = citedIds.filter(id => new RegExp(`\\b${id}\\b`, 'i').test(line) && !new RegExp(`\\b${id}\\b`, 'i').test(merged));
            merged = trimCriticTextAtBoundary(merged, 220);
            if (missingIds.length > 0) merged += ` [${missingIds.join(', ')}]`;
        }
        return merged;
    });
    const text = compacted.join('\n');
    return trimCriticTextAtBoundary(text, maxChars);
}

function compactCriticSlateChunk(chunk: string, citedIds: string[], citedEventIds: string[], maxChars: number): string {
    const header = chunk.startsWith('Game Slate:') ? 'Game Slate:' : '';
    const body = header ? chunk.slice(header.length).replace(/^\n+/, '') : chunk;
    const lines = body.split('\n').filter(Boolean);
    const formatLine = (line: string, extraOptionCount: number): string => {
        const markerIndex = line.search(/\s*\|\s*(?:options:|rows=)/i);
        const prefix = markerIndex >= 0 ? line.slice(0, markerIndex) : line;
        const optionsPart = markerIndex >= 0
            ? line.slice(markerIndex).replace(/^\s*\|\s*(?:options:|rows=)\s*/i, '')
            : '';
        if (!optionsPart) return prefix;
        const optionSegments = optionsPart
            .split(/\s*(?:,|;)\s*(?=R\d+)/i)
            .map(s => s.trim())
            .filter(Boolean);
        const citedOptions = optionSegments.filter(seg => {
            const idMatch = seg.match(/\bR\d+\b/i);
            return Boolean(idMatch && citedIds.includes(idMatch[0].toUpperCase()));
        });
        const extraOptions = optionSegments
            .filter(seg => !citedOptions.includes(seg))
            .slice(0, extraOptionCount);
        const keepOptions = citedOptions.length > 0 ? [...citedOptions, ...extraOptions] : optionSegments.slice(0, Math.max(1, extraOptionCount));
        return keepOptions.length > 0 ? `${prefix} | options: ${keepOptions.join(', ')}` : prefix;
    };
    const ordered = [
        ...lines.filter(line => citedEventIds.some(id => line.includes(id))),
        ...lines.filter(line => !citedEventIds.some(id => line.includes(id)))
    ];
    let compacted = ordered.map(line => formatLine(line, 2));
    const buildText = () => `${header ? `${header}\n` : ''}${compacted.join('\n')}`;
    let text = buildText();
    if (text.length > maxChars) {
        compacted = ordered.map(line => formatLine(line, 0));
        text = buildText();
    }
    if (text.length > maxChars) {
        // Keep whole lines only; never cut an event_id / cited R# line mid-option.
        const kept: string[] = [];
        let used = header ? header.length + 1 : 0;
        for (const line of compacted) {
            if (used + line.length + 1 > maxChars) break;
            kept.push(line);
            used += line.length + 1;
        }
        text = `${header ? `${header}\n` : ''}${kept.join('\n')}`;
        if (text.length > maxChars) {
            const roomForFirst = Math.max(0, maxChars - (header ? header.length + 1 : 0));
            text = `${header ? `${header}\n` : ''}${trimCriticTextAtBoundary(compacted[0] || '', roomForFirst)}`;
        }
    }
    return text;
}

function compactCriticDossierChunk(chunk: string, citedIds: string[], maxChars: number): string {
    if (chunk.length <= maxChars) return chunk;
    const lines = chunk.split('\n').map(line => line.trim()).filter(Boolean);
    const header = lines.find(line => /^=== GAME DOSSIER:/i.test(line)) || lines[0] || '';
    const fields = new Map<string, string>();
    let currentField = '';
    for (const line of lines) {
        const fieldMatch = line.match(/^(Rows|Fundamentals|Injuries|Market|Gaps):\s*(.*)$/i);
        if (fieldMatch) {
            currentField = fieldMatch[1]!.toLowerCase();
            fields.set(currentField, `${fieldMatch[1]}: ${fieldMatch[2] || ''}`.trim());
        } else if (currentField && !/^=== GAME DOSSIER:/i.test(line)) {
            fields.set(currentField, `${fields.get(currentField) || ''} ${line}`.trim());
        }
    }
    const rowsLine = fields.get('rows') || '';
    const injuriesRaw = fields.get('injuries') || '';
    const marketRaw = fields.get('market') || '';
    const fundamentalsRaw = fields.get('fundamentals') || '';
    const gapsRaw = fields.get('gaps') || '';

    const compactRows = (cap: number): string => {
        if (!rowsLine || cap <= 7) return '';
        const prefix = 'Rows:';
        const body = rowsLine.slice(prefix.length).trim();
        if (rowsLine.length <= cap) return rowsLine;
        const rowParts = body.split(/\s*\|\s*/).map(part => part.trim()).filter(Boolean);
        const citedRows = rowParts.filter(part => {
            const idMatch = part.match(/\bR\d+\b/i);
            return Boolean(idMatch && citedIds.includes(idMatch[0].toUpperCase()));
        });
        const citedCompact = citedRows.length > 0 ? `${prefix} ${citedRows.join('|')}` : '';
        if (citedCompact && citedCompact.length <= cap) return citedCompact;
        if (rowsLine.length <= cap) return rowsLine;
        return trimCriticTextAtBoundary(`${prefix} ${body.replace(/\s*\|\s*/g, '|')}`, cap);
    };
    const compactInjuries = (_cap: number): string => {
        const body = injuriesRaw.replace(/^Injuries:\s*/i, '').trim();
        const normalized = normalizeInjurySummary(
            body,
            'missing_injury_data: dossier has no usable injury line'
        );
        if (normalized.state !== 'available') {
            return `Injuries: ${normalized.text}`;
        }
        // Keep the full injury payload when it is present; never trim or drop it.
        return /^Injuries:/i.test(injuriesRaw) ? injuriesRaw : `Injuries: ${injuriesRaw}`;
    };
    const compactMarket = (cap: number): string => {
        if (!marketRaw || cap <= 10) return '';
        if (marketRaw.length <= cap) return marketRaw;
        const body = marketRaw.replace(/^Market:\s*/i, '').trim();
        const asOfMatch = body.match(/\bAs of:\s*([^\n]+?)(?=\s+(?:Steam:|Divergence:|Gaps:)|$)/i);
        const asOfText = asOfMatch?.[1] ? `As of: ${asOfMatch[1].trim()}` : '';
        const steam = /Steam:\s*([^\n]+)/i.exec(body)?.[1]?.trim();
        const divergence = /Divergence:\s*([^|\n]+)/i.exec(body)?.[1]?.trim();
        const steamSegment = steam
            ? steam.split(/\s*\|\s*/)[0]?.replace(/\s*(?:AGAINST|Divergence|As of):.*$/i, '').trim()
            : '';
        const divText = divergence
            ? `Divergence: ${divergence.replace(/\s+As of:.*$/i, '').trim()}`
            : '';
        const cutAt = body.search(/\b(?:Steam:|Divergence:|As of:)/i);
        const priceRaw = (cutAt >= 0 ? body.slice(0, cutAt) : body).trim();
        const priceText = priceRaw
            .replace(/\b(?:home|away)\s+/gi, '')
            .replace(/\s*->\s*/g, '->')
            .replace(/\s+/g, ' ')
            .trim();
        // Keep the row price/line source first; Steam/Divergence/As-of only if room.
        let focused = priceText ? `Market: ${priceText}` : '';
        if (!focused) {
            const fallbackParts = [
                steamSegment ? `Steam: ${steamSegment}` : '',
                divText
            ].filter(Boolean);
            focused = fallbackParts.length > 0 ? `Market: ${fallbackParts.join(' | ')}` : marketRaw;
        }
        for (const extra of [asOfText, steamSegment ? `Steam: ${steamSegment}` : '', divText]) {
            if (!extra) continue;
            if (focused.length + 1 + extra.length <= cap) {
                focused += ` | ${extra}`;
            }
        }
        return trimCriticTextAtBoundary(focused, cap);
    };
    const compactFundamentals = (cap: number): string => {
        if (!fundamentalsRaw || cap <= 15) return '';
        return trimCriticTextAtBoundary(fundamentalsRaw, cap);
    };
    const compactGaps = (cap: number): string => {
        if (!gapsRaw || cap <= 8) return '';
        return trimCriticTextAtBoundary(gapsRaw, cap);
    };

    // Priority: header + Rows + Health Balance + Market signals. Fundamentals and gaps
    // take only leftover room so steam/divergence and cited rows survive tight caps.
    const mandatoryBase = header;
    const remaining = maxChars - mandatoryBase.length - 1;
    if (remaining <= 30) return trimCriticTextAtBoundary(header, maxChars);
    let rowsCap = Math.min(260, Math.max(60, Math.floor(remaining * 0.46)));
    let injuriesCap = Math.min(150, Math.max(40, Math.floor(remaining * 0.22)));
    let marketCap = Math.min(160, Math.max(40, Math.floor(remaining * 0.24)));
    const build = (): string => {
        const parts = [
            header,
            compactRows(rowsCap),
            compactInjuries(injuriesCap),
            compactMarket(marketCap),
            compactFundamentals(leftoverFor(['header', 'rows', 'inj', 'mkt'], 80)),
            compactGaps(leftoverFor(['header', 'rows', 'inj', 'mkt', 'fund'], 50))
        ].filter(Boolean);
        return parts.join('\n');
    };
    const leftoverFor = (keys: string[], maxFund: number): number => {
        const used = header.length
            + (keys.includes('rows') && rowsLine ? compactRows(rowsCap).length + 1 : 0)
            + (keys.includes('inj') && injuriesRaw ? compactInjuries(injuriesCap).length + 1 : 0)
            + (keys.includes('mkt') && marketRaw ? compactMarket(marketCap).length + 1 : 0)
            + (keys.includes('fund') && fundamentalsRaw ? Math.min(maxFund, fundamentalsRaw.length) + 1 : 0);
        return Math.max(0, Math.min(maxFund, maxChars - used));
    };
    let text = build();
    if (text.length > maxChars) {
        // Shrink the least important fields first, then rows/market if truly needed.
        while (text.length > maxChars && rowsCap > 50) {
            rowsCap = Math.max(50, rowsCap - 24);
            injuriesCap = Math.max(36, injuriesCap - 10);
            marketCap = Math.max(36, marketCap - 10);
            text = build();
        }
    }
    return text.length <= maxChars ? text : trimCriticTextAtBoundary(text, maxChars);
}

function buildStructuredCriticCompaction(prompt: string, targetChars: number): string | null {
    const chunks = prompt.split(/\n\n+/).filter(chunk => chunk.trim().length > 0);
    if (chunks.length === 0) return '';
    const classified = chunks.map((text, index) => ({ text, index, kind: classifyCriticPromptChunk(text) }));
    const hasStructuredSections = classified.some(item => item.kind !== 'other');
    if (!hasStructuredSections) return null;

    const picksText = classified.filter(item => item.kind === 'picks').map(item => item.text).join('\n');
    const citedIds = Array.from(new Set((picksText.match(/\bR\d+\b/gi) || []).map(id => id.toUpperCase())));
    const citedIdSet = new Set(citedIds);
    const citedEventIdSet = new Set<string>();
    const eventIdRegex = /\b(?:nba|nfl|nhl|mlb|college-[a-z]+|[a-z][a-z0-9_]*?)-\d+\b/gi;
    for (const item of classified) {
        if (item.kind === 'picks') {
            for (const match of item.text.matchAll(eventIdRegex)) citedEventIdSet.add(match[0]);
        } else if (item.kind === 'dossier') {
            const head = /=== GAME DOSSIER:\s*([^\s=]+)\s*===/i.exec(item.text);
            const containsCitedRow = citedIds.some(id => new RegExp(`\\b${id}\\b`, 'i').test(item.text));
            if (head && (citedIds.length === 0 || containsCitedRow)) citedEventIdSet.add(head[1]!);
        } else if (item.kind === 'slate') {
            for (const line of item.text.split('\n')) {
                const rowIds = line.match(/\bR\d+\b/gi) || [];
                if (rowIds.some(id => citedIdSet.has(id.toUpperCase()))) {
                    const eventMatch = /event_id=([^\s|]+)/.exec(line);
                    if (eventMatch) citedEventIdSet.add(eventMatch[1]!);
                }
            }
        }
    }
    const citedEventIds = Array.from(citedEventIdSet);
    const marker = CRITIC_COMPACT_MARKER;
    const usable = Math.max(240, targetChars - marker.length - 2);

    const contractChunks = classified.filter(item => item.kind === 'contract');
    const verdictTaskChunks = classified.filter(item => item.kind === 'verdictTask');
    const taskChunks = classified.filter(item => item.kind === 'task');
    const picksChunks = classified.filter(item => item.kind === 'picks');
    const slateChunks = classified.filter(item => item.kind === 'slate');
    const dossierChunks = classified.filter(item => item.kind === 'dossier');
    const evidenceChunks = classified.filter(item => item.kind === 'evidence' || item.kind === 'other');

    const contractText = contractChunks.length > 0
        ? contractChunks.map(item => item.text).join('\n\n')
        : '';
    // Enumerated critic task is mandatory: keep every row and its exact order verbatim.
    const verdictTaskText = verdictTaskChunks.length > 0
        ? verdictTaskChunks.map(item => item.text).join('\n\n')
        : '';
    const taskBudget = Math.min(420, Math.max(140, Math.floor(usable * 0.12)));
    const taskText = taskChunks.length > 0
        ? taskChunks.map(item => compactCriticTaskChunk(item.text, taskBudget)).join('\n\n')
        : '';
    const picksBudget = Math.min(1100, Math.max(180, Math.floor(usable * 0.32)));
    let picksCompacted = picksChunks.length > 0
        ? picksChunks.map(item => compactCriticPicksChunk(item.text, citedIds, picksBudget)).join('\n\n')
        : '';
    if (picksCompacted.length > picksBudget) picksCompacted = trimCriticTextAtBoundary(picksCompacted, picksBudget);

    let remaining = usable - contractText.length - verdictTaskText.length - taskText.length - picksCompacted.length - 8;
    if (remaining < 120) {
        // Protect the verdict contract/enumerated task and picks first; task keeps its rules.
        const pickRoom = Math.max(80, usable - contractText.length - verdictTaskText.length - taskText.length - 8);
        picksCompacted = trimCriticTextAtBoundary(picksCompacted, pickRoom);
        remaining = Math.max(0, usable - contractText.length - verdictTaskText.length - taskText.length - picksCompacted.length - 8);
    }

    const hasSlate = slateChunks.length > 0;
    const hasDossier = dossierChunks.length > 0;
    const hasEvidence = evidenceChunks.length > 0;
    const slateWeight = hasSlate ? 0.34 : 0;
    const dossierWeight = hasDossier ? 0.46 : 0;
    const evidenceWeight = hasEvidence ? 0.2 : 0;
    const sectionWeight = slateWeight + dossierWeight + evidenceWeight || 1;
    const slateBudget = hasSlate ? Math.floor(remaining * (slateWeight / sectionWeight)) : 0;
    const dossierBudget = hasDossier ? Math.floor(remaining * (dossierWeight / sectionWeight)) : 0;
    const evidenceBudget = hasEvidence ? Math.max(0, remaining - slateBudget - dossierBudget) : 0;

    let slateText = '';
    if (hasSlate && slateBudget >= 40) {
        slateText = slateChunks
            .map(item => compactCriticSlateChunk(item.text, citedIds, citedEventIds, slateBudget))
            .join('\n\n');
        slateText = trimCriticTextAtBoundary(slateText, slateBudget);
    }

    let dossierText = '';
    if (hasDossier && dossierBudget >= 80) {
        const hasCuratedHeader = dossierChunks.some(item => item.text.startsWith('Curated Matchup Dossier:'));
        const dossierHeader = hasCuratedHeader ? 'Curated Matchup Dossier:' : '';
        const blocks: string[] = [];
        for (const item of dossierChunks) {
            let text = item.text;
            if (text.startsWith('Curated Matchup Dossier:')) {
                text = text.slice('Curated Matchup Dossier:'.length).replace(/^\s+/, '');
            }
            if (text.trim()) blocks.push(text);
        }
        const headerCost = dossierHeader ? dossierHeader.length + 2 : 0;
        // Cited-event dossiers first, then the rest; share the budget across blocks
        // instead of only ever showing the first four games on a 37-game slate.
        const isCitedBlock = (block: string): boolean =>
            citedIds.some(id => new RegExp(`\b${id}\b`, 'i').test(block));
        const orderedBlocks = [
            ...blocks.filter(isCitedBlock),
            ...blocks.filter(block => !isCitedBlock(block))
        ];
        const perBlock = Math.max(120, Math.floor((dossierBudget - headerCost) / Math.max(1, Math.min(orderedBlocks.length, 8))));
        const kept: string[] = [];
        let used = headerCost;
        for (const block of orderedBlocks) {
            if (used >= dossierBudget) break;
            const room = Math.min(perBlock, dossierBudget - used);
            if (room < 100) break;
            const compactedBlock = compactCriticDossierChunk(block, citedIds, room);
            if (!compactedBlock) break;
            kept.push(compactedBlock);
            used += compactedBlock.length + 2;
        }
        dossierText = `${dossierHeader ? `${dossierHeader}\n` : ''}${kept.join('\n\n')}`;
        dossierText = trimCriticTextAtBoundary(dossierText, dossierBudget);
    }

    let evidenceText = '';
    if (hasEvidence && evidenceBudget >= 40) {
        const combined = evidenceChunks.map(item => item.text).join('\n\n');
        evidenceText = trimCriticTextAtBoundary(combined, evidenceBudget);
    }

    const mandatory = [contractText, verdictTaskText].filter(Boolean).join('\n\n');
    // Never trim the enumerated rows or the verdict output format to fit a budget.
    if (mandatory.length >= targetChars - 40) return mandatory;
    const parts = [
        marker,
        contractText,
        verdictTaskText,
        taskText,
        picksCompacted,
        slateText,
        dossierText,
        evidenceText
    ].filter(Boolean);
    const assembled = parts.join('\n\n');
    return trimCriticTextAtBoundary(assembled, targetChars);
}

function legacyCompactCriticPrompt(prompt: string, targetChars: number): string {
    const marker = `\n${CRITIC_COMPACT_MARKER}\n`;
    const keepBase = Math.max(120, targetChars - marker.length);
    if (prompt.length <= keepBase + marker.length) return prompt;
    const build = (keep: number): string => {
        const headLen = Math.max(60, Math.ceil(keep * 0.65));
        const tailLen = Math.max(0, keep - headLen);
        return prompt.slice(0, headLen) + marker + (tailLen > 0 ? prompt.slice(-tailLen) : '');
    };
    let keep = Math.max(100, keepBase);
    let out = build(keep);
    let guard = 0;
    while (out.length > targetChars && keep > 140 && guard < 10) {
        keep = Math.max(140, Math.floor(keep * 0.85));
        out = build(keep);
        guard++;
    }
    return out;
}

/**
 * Fit a critic prompt to the provider's char + input token caps. Structure-aware:
 * keeps the verdict/output contract, task, proposed picks, slate, scoped dossier,
 * and evidence while trimming prose and non-cited rows first. Falls back to
 * head+tail compaction only for unstructured prompts.
 */
export function fitCriticPromptToProvider(
    provider: string,
    prompt: string,
    systemInstruction?: string,
    modelName?: string
): CriticPromptFitResult {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const budget = getSeatFitBounds(providerNorm, modelName, 'critic');
    const tokenCap = budget.maxInputTokens;
    const sysLen = systemInstruction?.length || 0;
    const fitsAt = (candidate: string): boolean => criticPromptFitsProvider(providerNorm, candidate, systemInstruction, modelName);
    const estimateFor = (candidate: string): number => estimateTokens(systemInstruction ? `${systemInstruction}\n${candidate}` : candidate);
    if (fitsAt(prompt)) {
        return { prompt, compacted: false, fits: true, chars: sysLen + prompt.length, estimatedTokens: estimateFor(prompt) };
    }

    const charBudget = Math.max(180, budget.maxPromptChars - sysLen);
    let targetChars = charBudget;
    if (tokenCap !== undefined) {
        const tokenCharHint = Math.max(500, Math.floor(Math.max(0, tokenCap - estimateTokens(systemInstruction || '')) * 3.1));
        targetChars = Math.min(targetChars, tokenCharHint);
    }
    let candidate = '';
    let guard = 0;
    while (guard < 14) {
        const structured = buildStructuredCriticCompaction(prompt, targetChars);
        const legacy = structured === null ? legacyCompactCriticPrompt(prompt, targetChars) : null;
        candidate = structured !== null ? structured : (legacy || '');
        if (candidate && fitsAt(candidate)) {
            return {
                prompt: candidate,
                compacted: candidate !== prompt,
                fits: true,
                chars: sysLen + candidate.length,
                estimatedTokens: estimateFor(candidate)
            };
        }
        const overChars = Math.max(1, sysLen + candidate.length - budget.maxPromptChars);
        const overTokens = tokenCap !== undefined ? Math.max(0, estimateFor(candidate) - tokenCap) : 0;
        if (targetChars <= 240) break;
        const currentChars = Math.max(1, sysLen + candidate.length);
        const currentTokens = Math.max(1, estimateFor(candidate));
        const charPerToken = currentChars / currentTokens;
        const tokenShrink = overTokens > 0 ? Math.ceil(overTokens * charPerToken) + 16 : 0;
        const ratioShrink = Math.ceil(targetChars * (overTokens > 0 ? 0.06 : 0.1));
        const shrink = Math.max(overChars + 20, tokenShrink, ratioShrink, 30);
        targetChars = Math.max(220, targetChars - shrink);
        guard++;
    }
    return {
        prompt: candidate || prompt,
        compacted: Boolean(candidate) && candidate !== prompt,
        fits: candidate ? fitsAt(candidate) : false,
        chars: sysLen + (candidate || prompt).length,
        estimatedTokens: estimateFor(candidate || prompt)
    };
}

/**
 * Compact a critic prompt to fit a single provider budget when no later failover
 * target can accept the raw prompt. Returns the fitted prompt (or the best trimmed
 * candidate; callers still check criticPromptFitsProvider before sending).
 */
export function compactCriticPromptForProvider(provider: string, prompt: string, systemInstruction?: string): string {
    return fitCriticPromptToProvider(provider, prompt, systemInstruction).prompt;
}

/** L39b: return the compact verdict system instruction for a full verdict critic system. */
export function getCompactCriticSystemInstruction(systemInstruction?: string): string | null {
    const sys = String(systemInstruction || '');
    const trimmed = sys.trim();
    if (!trimmed) return null;
    if (trimmed === COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim()) return null;
    if (trimmed.includes(COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim())) return null;
    if (trimmed === COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION.trim()) return null;
    if (trimmed.includes(COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION.trim())) return null;
    // Enumerated verdict critics (one verdict per cited row in order) must never be
    // swapped to the legacy free-pick scorecard system during budget compaction.
    if (/CRITIC VERDICT OUTPUT FORMAT/i.test(trimmed)) return null;
    if (/verdicts?\b/i.test(trimmed) && /one verdict per enumerated row|exact cited row|enumerated rows?/i.test(trimmed)) return null;
    // L39c: scorecard-mode critic systems (stage-1 and stage-2) can swap to the
    // compact scorecard critic system when a fallback provider's budget is tight.
    if (/^You are the Swarm (?:Risk Critic in scorecard mode|Scorecard Critic)\./i.test(trimmed)) {
        const feedbackMatch = trimmed.match(/(=== SEAT FEEDBACK FOR [\s\S]*)$/);
        return feedbackMatch && feedbackMatch[1]
            ? `${COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION}\n\n${feedbackMatch[1].trim()}`
            : COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION;
    }
    const fullVerdict = CRITIC_VERDICT_SYSTEM_INSTRUCTION.trim();
    const isFullVerdictSystem =
        trimmed === fullVerdict ||
        /^Swarm Risk Critic:\s*audit proposed picks for risk\/rule compliance/i.test(trimmed);
    if (!isFullVerdictSystem) return null;
    let suffix = '';
    if (trimmed.startsWith(fullVerdict)) {
        suffix = trimmed.slice(fullVerdict.length).trim();
    } else {
        const feedbackMatch = trimmed.match(/(=== SEAT FEEDBACK FOR [\s\S]*)$/);
        if (feedbackMatch && feedbackMatch[1]) suffix = feedbackMatch[1].trim();
    }
    return suffix
        ? `${COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION}\n\n${suffix}`
        : COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION;
}

export interface CriticPayloadFitResult extends CriticPromptFitResult {
    systemInstruction?: string;
    systemSwapped: boolean;
}

/**
 * L39b: fit prompt and system instruction together per target provider. When a
 * tighter provider cannot take the full verdict critic system, swap in the compact
 * verdict system and refit the prompt against it before considering a skip.
 */
export function fitCriticPayloadToProvider(
    provider: string,
    prompt: string,
    systemInstruction?: string,
    modelName?: string
): CriticPayloadFitResult {
    const providerNorm = String(provider || '').toLowerCase().trim();
    const sysLen = systemInstruction?.length || 0;
    const estimateFor = (candidatePrompt: string, candidateSystem?: string) =>
        estimateTokens(candidateSystem ? `${candidateSystem}\n${candidatePrompt}` : candidatePrompt);
    if (criticPromptFitsProvider(providerNorm, prompt, systemInstruction, modelName)) {
        return {
            prompt,
            compacted: false,
            fits: true,
            chars: sysLen + prompt.length,
            estimatedTokens: estimateFor(prompt, systemInstruction),
            systemInstruction,
            systemSwapped: false
        };
    }
    const compactSystem = getCompactCriticSystemInstruction(systemInstruction);
    if (compactSystem) {
        const compactFit = fitCriticPromptToProvider(providerNorm, prompt, compactSystem, modelName);
        if (compactFit.fits) {
            return {
                ...compactFit,
                systemInstruction: compactSystem,
                systemSwapped: true
            };
        }
    }
    const fit = fitCriticPromptToProvider(providerNorm, prompt, systemInstruction, modelName);
    return {
        ...fit,
        systemInstruction,
        systemSwapped: false
    };
}

interface ManagerFallbackFitResult {
    ok: boolean;
    prompt: string;
    trimmed?: boolean;
    refused?: boolean;
    reason?: string;
    fit?: SeatFitRecord;
}

function managerPromptEvidenceSnapshot(prompt: string): {
    toolEvidence: string | null;
    analystReports: string | null;
} {
    return {
        toolEvidence: findPromptSection(prompt, 'Tool evidence:')?.core.trim() ?? null,
        analystReports: findPromptSection(prompt, 'Analyst Reports:')?.core.trim() ?? null
    };
}

function managerPromptHasEvidenceSections(prompt: string): boolean {
    const snap = managerPromptEvidenceSnapshot(prompt);
    return snap.toolEvidence !== null || snap.analystReports !== null;
}

function managerEvidenceWouldBeLost(before: string, after: string): boolean {
    const beforeEvidence = managerPromptEvidenceSnapshot(before);
    const afterEvidence = managerPromptEvidenceSnapshot(after);
    if (beforeEvidence.toolEvidence !== null && beforeEvidence.toolEvidence !== afterEvidence.toolEvidence) {
        return true;
    }
    if (beforeEvidence.analystReports !== null && beforeEvidence.analystReports !== afterEvidence.analystReports) {
        return true;
    }
    return false;
}

/**
 * Manager fallback context safety (behind SWARM_MANAGER_1M_CONTEXT):
 * - Bounds come from the target model capability profile, not the provider name.
 * - Content that fits is sent unchanged.
 * - Content that does not fit is trimmed in a defined order; if the trim would
 *   lose Tool evidence / Analyst Reports, the seat records a named unfit result
 *   and stops. It never switches provider because of prompt size.
 */
function fitManagerPromptForFallback(
    prompt: string,
    systemInstruction: string | undefined,
    provider: string,
    modelName: string,
    _groqMode?: 'chat' | 'morning'
): ManagerFallbackFitResult {
    if (!isManagerLongContextRoutingEnabled()) return { ok: true, prompt };
    if (isFree1MContextModel(provider, modelName)) return { ok: true, prompt };

    const bounds = getSeatFitBounds(provider, modelName, 'manager');
    const sysLen = systemInstruction?.length || 0;
    const payloadForEstimate = systemInstruction ? `${systemInstruction}\n${prompt}` : prompt;
    const rawFitsChars = sysLen + prompt.length <= bounds.maxPromptChars;
    const rawFitsTokens =
        bounds.maxInputTokens === undefined || estimateTokens(payloadForEstimate) <= bounds.maxInputTokens;
    if (rawFitsChars && rawFitsTokens) return { ok: true, prompt };

    const tokenCharBudget = bounds.maxInputTokens !== undefined
        ? Math.max(400, Math.floor(bounds.maxInputTokens * 4) - sysLen - 20)
        : Number.POSITIVE_INFINITY;
    const limitChars = Math.max(1, Math.min(bounds.maxPromptChars - sysLen, tokenCharBudget));
    const fit = fitSeatContent({
        provider,
        model: modelName,
        kind: 'manager',
        systemInstruction: systemInstruction || '',
        prompt,
        trimSteps: [{
            name: 'manager_prompt_trim',
            apply: (candidate) => {
                let limit = limitChars;
                const trim = (limitValue: number) => trimPromptToLimit(candidate, limitValue, {
                    scope: 'manager_fallback',
                    marker: PROMPT_TRIM_MARKER
                }).prompt;
                let trimmed = trim(limit);
                // The token estimate can be stricter than the char budget; keep the
                // explicit marked trimmer shrinking until the target actually fits.
                for (let attempt = 0; attempt < 12; attempt += 1) {
                    if (trimmed === candidate || seatContentFits(systemInstruction || '', trimmed, bounds)) break;
                    limit = Math.max(400, Math.floor(limit * 0.85));
                    const next = trim(limit);
                    if (next === trimmed) break;
                    trimmed = next;
                }
                return trimmed;
            }
        }]
    });
    if (!fit.fits || managerEvidenceWouldBeLost(prompt, fit.prompt)) {
        return {
            ok: false,
            prompt,
            refused: true,
            fit: fit.fit,
            reason: managerPromptHasEvidenceSections(prompt)
                ? 'manager_fallback_evidence_loss'
                : 'seat_content_unfit_for_model'
        };
    }
    if (fit.prompt === prompt) return { ok: true, prompt };
    return { ok: true, prompt: fit.prompt, trimmed: true, fit: fit.fit };
}

function checkTargetLimits(
    target: { provider: string; modelName?: string },
    defaultModelName: string,
    prompt: string,
    systemInstruction: string | undefined,
    maxBudgetWait: number,
    groqMode?: 'chat' | 'morning',
    primaryProvider?: string,
    criticMode?: boolean,
    agentId?: string
): {
    ok: boolean;
    targetModel: string;
    reason?: string;
    needsBudgetWait?: boolean;
    estimatedTokens: number;
    estimatedWaitMs: number;
} {
    const targetModel = primaryProvider
        ? resolveTargetModelName(target, primaryProvider, defaultModelName)
        : (target.modelName || defaultModelName);
    const knownSkip = globalProviderLimiter.getSkipReason(String(target.provider), targetModel);
    // Content is already fitted to this model by the capability layer. Prompt size
    // never skips a target here; capacity overflow returns a named fit result.
    const payloadToEstimate = systemInstruction
        ? `${systemInstruction}\n${prompt}`
        : prompt;
    const estimatedTokens = estimateTokens(payloadToEstimate);
    if (globalProviderLimiter.exceedsTokenBudgetCapacity(String(target.provider), estimatedTokens, targetModel)) {
        return {
            ok: false,
            targetModel,
            reason: knownSkip || 'seat_content_unfit_for_model',
            needsBudgetWait: false,
            estimatedTokens,
            estimatedWaitMs: UNSATISFIABLE_BUDGET_WAIT_MS
        };
    }
    const limiterWait = globalProviderLimiter.budgetWaitMs(String(target.provider), estimatedTokens, targetModel, agentId);
    // A provider/model with its own TPM limit is paced by the limiter up front;
    // provider response-header remaining counts must not force a ~58s window stall.
    // Locally recorded usage (recordUsage) is still enforced.
    const limiterPaces = globalProviderLimiter.hasUpfrontTokenPacing(String(target.provider), targetModel) &&
        !globalTokenBudgetManager.hasRecordedUsage(String(target.provider), targetModel);
    const canAlloc = limiterPaces ? true : globalTokenBudgetManager.canAllocate(target.provider as any, estimatedTokens, targetModel);
    const managerWait = canAlloc
        ? 0
        : globalTokenBudgetManager.estimateWaitMs(target.provider as any, estimatedTokens, targetModel);
    const estimatedWaitMs = Math.max(limiterWait, managerWait);

    if (knownSkip || !Number.isFinite(limiterWait) || limiterWait >= UNSATISFIABLE_BUDGET_WAIT_MS || limiterWait > maxBudgetWait) {
        const waitReason = !Number.isFinite(limiterWait) || limiterWait >= UNSATISFIABLE_BUDGET_WAIT_MS
            ? 'seat_content_unfit_for_model'
            : `skipped_tpm_wait: ${Math.ceil(limiterWait)}ms`;
        return {
            ok: false,
            targetModel,
            reason: knownSkip || waitReason,
            needsBudgetWait: false,
            estimatedTokens,
            estimatedWaitMs
        };
    }
    const remainingBudget = limiterPaces
        ? Number.MAX_SAFE_INTEGER
        : globalTokenBudgetManager.getRemainingBudget(target.provider as any, targetModel);
    if (!canAlloc || remainingBudget < estimatedTokens) {
        if (managerWait > maxBudgetWait) {
            return {
                ok: false,
                targetModel,
                reason: `skipped_tpm_wait: ${Math.ceil(managerWait)}ms`,
                needsBudgetWait: false,
                estimatedTokens,
                estimatedWaitMs
            };
        }
        return {
            ok: false,
            targetModel,
            reason: `token budget remaining ${remainingBudget} < ${estimatedTokens}; shifting seat`,
            needsBudgetWait: true,
            estimatedTokens,
            estimatedWaitMs
        };
    }
    return { ok: true, targetModel, estimatedTokens, estimatedWaitMs };
}

function hasHealthyFastAlternative(
    targetChain: ProviderCredential[],
    currentIndex: number,
    primaryProvider: string,
    defaultModelName: string,
    prompt: string,
    systemInstruction: string | undefined,
    groqMode?: 'chat' | 'morning',
    criticMode?: boolean,
    agentId?: string
): boolean {
    for (let j = currentIndex + 1; j < targetChain.length; j++) {
        const cand = targetChain[j];
        if (cand === undefined) continue;
        const candModel = resolveTargetModelName(cand, primaryProvider, defaultModelName);
        if (isModelDead(String(cand.provider), candModel)) continue;
        const candCheck = checkTargetLimits(
            cand,
            defaultModelName,
            prompt,
            systemInstruction,
            FAILOVER_MAX_TPM_WAIT_MS,
            groqMode,
            primaryProvider,
            criticMode,
            agentId
        );
        if (candCheck.ok && candCheck.estimatedWaitMs <= FAILOVER_MAX_TPM_WAIT_MS) {
            return true;
        }
    }
    return false;
}

export function isQuantOpenRouterReasoningEnabled(): boolean {
    return typeof process !== 'undefined' && process.env?.SWARM_QUANT_OPENROUTER_REASONING === 'true';
}

export interface AnalystPeerTarget {
    seat?: string;
    role?: string;
    provider: string;
    model?: string;
}

interface ActiveAnalystTarget {
    seat: string;
    role?: string;
    provider: string;
    model: string;
}

const analystActiveTargetsByContext = new WeakMap<object, Map<string, ActiveAnalystTarget>>();

function getAnalystActiveMap(context: SwarmContext): Map<string, ActiveAnalystTarget> {
    let map = analystActiveTargetsByContext.get(context as object);
    if (!map) {
        map = new Map<string, ActiveAnalystTarget>();
        analystActiveTargetsByContext.set(context as object, map);
    }
    return map;
}

function modelFamilyForDiversity(model?: string): string {
    return String(model || '').trim().toLowerCase().replace(/^[a-z0-9_-]+\//, '');
}

function analystTargetsCollide(
    a: { provider: string; model: string },
    b: { provider: string; model: string }
): boolean {
    const aModel = modelFamilyForDiversity(a.model);
    const bModel = modelFamilyForDiversity(b.model);
    if (!aModel || !bModel) return false;
    if (aModel === bModel) return true;
    return String(a.provider || '').toLowerCase() === String(b.provider || '').toLowerCase() &&
        String(a.model || '').toLowerCase() === String(b.model || '').toLowerCase();
}

export class Agent {
    public role: string;
    public modelName: string;
    public provider: Provider;
    public id?: string;
    public maxTokens?: number;
    private apiKey: string;
    private aiClient?: GoogleGenAI;
    private systemInstruction?: string;
    private fallbacks: ProviderCredential[] = [];
    private loadBalancer?: AdaptiveLoadBalancer;
    /** PS3: when true, fallbacks run in the given order (manager chain) instead of load-balancer score order. */
    public preserveFallbackOrder = false;
    public disableFallback = false;
    public peerPrimaryModels?: string[];
    public peerPrimaryTargets?: AnalystPeerTarget[];

    constructor(
        role: string,
        modelName: string,
        provider: Provider,
        apiKey: string,
        aiClient?: GoogleGenAI,
        fallbacks: ProviderCredential[] = [],
        loadBalancer?: AdaptiveLoadBalancer,
        id?: string,
        maxTokens?: number
    ) {
        this.role = role;
        const providerKey = String(provider || '').toLowerCase();
        this.modelName = normalizeExplicitModelName(modelName) || DEFAULT_PROVIDER_MODELS[providerKey] || modelName;
        this.provider = provider;
        this.apiKey = apiKey;
        this.aiClient = aiClient;
        this.fallbacks = [...fallbacks];
        this.loadBalancer = loadBalancer;
        this.id = id;
        this.maxTokens = maxTokens;
    }

    setSystemInstruction(instruction: string): void {
        this.systemInstruction = instruction;
    }

    getSystemInstruction(): string | undefined {
        return this.systemInstruction;
    }

    /** Public credential snapshot for provider-aware page dispatch. */
    getPrimaryCredential(): ProviderCredential {
        return {
            provider: this.provider,
            modelName: this.modelName,
            apiKey: this.apiKey,
            ...(this.aiClient ? { aiClient: this.aiClient } : {})
        };
    }

    setFallbacks(fallbacks: ProviderCredential[]): void {
        this.fallbacks = [...fallbacks];
    }

    addFallback(fallback: ProviderCredential): void {
        this.fallbacks.push(fallback);
    }

    getFallbacks(): ProviderCredential[] {
        return [...this.fallbacks];
    }

    async run(prompt: string, context: SwarmContext, config?: AgentRunConfig): Promise<any> {
        const startTime = Date.now();
        const runSignal = config?.signal || ((context as any)?.abortSignal as AbortSignal | undefined);
        throwIfAborted(runSignal);
        const eventRole = config?.agentRoleOverride || this.role;
        const seatCallTracker = config?.seatCallTracker ?? getContextSeatCallTracker(context);
        const promptGameIdMatch = /\[PER-GAME DOSSIER event=([^\]\s]+)\]/.exec(prompt);
        const attemptGameId = config?.attemptGameId || (promptGameIdMatch ? promptGameIdMatch[1] : undefined);
        const roleNorm = this.role.toLowerCase();
        const isCriticRole =
            roleNorm.includes('critic') ||
            roleNorm.includes('risk') ||
            /critic/i.test(String(this.id || '')) ||
            /^You are the Swarm Scorecard Critic\./i.test(String(this.systemInstruction || '').trim());
        const isQuantRole = roleNorm.includes('quant') || this.id === 'a1';
        // Page-aware seat budget from the capability profile is authoritative for the call timeout.
        const seatTimeoutBudgetMs =
            typeof config?.seatTimeoutBudgetMs === 'number' &&
            Number.isFinite(config.seatTimeoutBudgetMs) &&
            config.seatTimeoutBudgetMs > 0
                ? Math.floor(config.seatTimeoutBudgetMs)
                : undefined;
        const seatRuntime = getSeatRuntimeBudget(this.role, this.id);
        const rawTimeoutMs = seatTimeoutBudgetMs ?? (config?.timeoutMs || seatRuntime.callDeadlineMs || PROVIDER_CALL_TIMEOUT_MS);
        const timeoutMs = seatTimeoutBudgetMs ?? rawTimeoutMs; // Fresh per-target budget; analysts fit a thinking reply.

        const lb = (config?.loadBalancer as AdaptiveLoadBalancer) || this.loadBalancer || globalLoadBalancer;
        const removedProvidersSeen = new Set<string>();
        const rejectRemovedTarget = (cred: ProviderCredential | undefined | null): boolean => {
            if (!cred || !cred.provider) return false;
            if (!isRemovedProvider(String(cred.provider))) return false;
            removedProvidersSeen.add(String(cred.provider).toLowerCase());
            return true;
        };
        const rawCandidateFallbacks =
            Array.isArray(config?.fallbackProviders) && config.fallbackProviders.length > 0
                ? config.fallbackProviders
                : this.fallbacks;
        const candidateFallbacks = rawCandidateFallbacks.filter((fb) => !rejectRemovedTarget(fb));
        const sortedFallbacks = candidateFallbacks.length > 1 && !this.preserveFallbackOrder
            ? [...candidateFallbacks].sort((a, b) => lb.calculateScore(b.provider) - lb.calculateScore(a.provider))
            : candidateFallbacks;

        const peerPrimarySet = isQuantRole && isQuantOpenRouterReasoningEnabled()
            ? new Set((this.peerPrimaryModels || []).map((m) => String(m || '').trim().toLowerCase()).filter(Boolean))
            : new Set<string>();
        const filteredFallbacks = peerPrimarySet.size > 0
            ? sortedFallbacks.filter((fb) => {
                const fbModel = resolveTargetModelName(fb, this.provider, this.modelName).toLowerCase();
                return !fbModel || !peerPrimarySet.has(fbModel);
            })
            : sortedFallbacks;

        const forcedTargetRaw = (config as any)?.forceTarget as ProviderCredential | undefined;
        const forcedTarget = forcedTargetRaw && !rejectRemovedTarget(forcedTargetRaw) ? forcedTargetRaw : undefined;
        const forcedTargetChainRaw = (config as any)?.forceTargetChain as ProviderCredential[] | undefined;
        const forcedTargetChain = Array.isArray(forcedTargetChainRaw)
            ? forcedTargetChainRaw.filter((target): target is ProviderCredential => Boolean(target && target.provider) && !rejectRemovedTarget(target))
            : [];
        const primaryCredential: ProviderCredential = {
            provider: this.provider,
            modelName: this.modelName,
            apiKey: this.apiKey,
            aiClient: this.aiClient
        };
        const selfSeatKey = String(this.id || this.role);
        const isAnalystSeat =
            !isCriticRole &&
            !/manager|compiler|grader|verifier/i.test(roleNorm) &&
            !/manager|critic|grader|verifier/i.test(String(this.id || ''));
        const activeAnalystTargets = isAnalystSeat ? getAnalystActiveMap(context) : null;
        const primaryResolvedModel = resolveTargetModelName(primaryCredential, String(this.provider), this.modelName);
        if (activeAnalystTargets) {
            activeAnalystTargets.set(selfSeatKey, {
                seat: selfSeatKey,
                role: this.role,
                provider: String(this.provider),
                model: primaryResolvedModel
            });
        }
        const currentPeerTargets = (): ActiveAnalystTarget[] => {
            if (!isAnalystSeat) return [];
            const bySeat = new Map<string, ActiveAnalystTarget>();
            if (activeAnalystTargets) {
                for (const [key, target] of activeAnalystTargets) {
                    if (key !== selfSeatKey) bySeat.set(key, target);
                }
            }
            for (const peer of this.peerPrimaryTargets || []) {
                const key = String(peer.seat || peer.role || '').trim();
                if (!key || key === selfSeatKey || bySeat.has(key)) continue;
                bySeat.set(key, {
                    seat: key,
                    ...(peer.role ? { role: peer.role } : {}),
                    provider: String(peer.provider || ''),
                    model: String(peer.model || '')
                });
            }
            return Array.from(bySeat.values());
        };
        const peerTargetsAtStart = isAnalystSeat ? currentPeerTargets() : [];
        const diverseFallbacks = isAnalystSeat && peerTargetsAtStart.length > 0
            ? (() => {
                const nonColliding: ProviderCredential[] = [];
                const colliding: ProviderCredential[] = [];
                for (const fb of filteredFallbacks) {
                    const fbModel = resolveTargetModelName(fb, String(this.provider), this.modelName);
                    const isCollision = peerTargetsAtStart.some((peer) =>
                        analystTargetsCollide({ provider: String(fb.provider), model: fbModel }, peer)
                    );
                    (isCollision ? colliding : nonColliding).push(fb);
                }
                return [...nonColliding, ...colliding];
            })()
            : filteredFallbacks;
        const targetChain: ProviderCredential[] = forcedTargetChain.length > 0
            ? forcedTargetChain
            : forcedTarget
                ? [forcedTarget]
                : [primaryCredential, ...diverseFallbacks].filter((target) => !rejectRemovedTarget(target));
        if (targetChain.length === 0) {
            const removed = Array.from(removedProvidersSeen);
            const message = `${NO_REMAINING_PROVIDER_OUTCOME}: no provider target remains in the chain${removed.length > 0 ? ` (removed: ${removed.join(', ')})` : ''}`;
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${this.provider} / ${this.modelName}`,
                prompt: 'No provider target remains in the chain.',
                output: {
                    outcome: NO_REMAINING_PROVIDER_OUTCOME,
                    ...(removed.length > 0 ? { removedProviders: removed } : {}),
                    remainingProviders: 0
                },
                error: message,
                durationMs: 0
            });
            const emptyChainError: any = new Error(message);
            emptyChainError.outcome = NO_REMAINING_PROVIDER_OUTCOME;
            throw emptyChainError;
        }
        // Critic prompt may be compacted only when no remaining target can take the raw prompt.
        let activePrompt = prompt;

        context.addEvent({
            agentRole: eventRole,
            action: 'Started execution',
            modelName: `${this.provider} / ${this.modelName}`,
            prompt
        });

        let lastError: any = null;
        let lastFailedProvider = this.provider;
        let lastFailedModel = this.modelName;
        let geminiTimeoutRetryUsed = false;
        let truncatedJsonRetryUsed = false;
        const seatLabel = String(this.id || this.role);
        let capacityChainActive = false;
        let nonCapacityFailureSeen = false;
        const capacityFailures: Array<{
            provider: string;
            model: string;
            status: number | null;
            attempt: number;
            kind: 'capacity' | 'unfit' | 'unavailable';
            reason: string;
        }> = [];
        const recordProviderFailure = (failure: {
            provider: string;
            model: string;
            status: number | null;
            attempt: number;
            kind: 'capacity' | 'unfit' | 'unavailable';
            reason: string;
        }) => {
            capacityFailures.push(failure);
            const outcome = failure.kind === 'unfit'
                ? 'unfit_skipped'
                : (failure.kind === 'unavailable' ? 'provider_unavailable' : 'capacity_failure');
            console.warn(`[ProviderCapacity] seat=${seatLabel} provider=${failure.provider} model=${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} outcome=${outcome} reason=${JSON.stringify(redactErrorSnippet(failure.reason, 180))}`);
        };

        for (let targetIdx = 0; targetIdx < targetChain.length; targetIdx++) {
            throwIfAborted(runSignal);
            const currentTarget = targetChain[targetIdx];
            if (currentTarget === undefined) continue;
            const isFallback = targetIdx > 0;
            const targetModel = resolveTargetModelName(currentTarget, String(this.provider), this.modelName);
            // A model the probe proved dead (404) is skipped, even if it is assigned
            // to this seat. The probe never opens the seat circuit; seats read its mark.
            if (isModelDead(String(currentTarget.provider), targetModel)) {
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = targetModel;
                lastError = new Error(`model marked dead by catalog probe`);
                let deadFallback: ProviderCredential | undefined;
                let deadFallbackModel = '';
                for (let j = targetIdx + 1; j < targetChain.length; j++) {
                    const cand = targetChain[j];
                    if (cand === undefined) continue;
                    const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                    if (isModelDead(String(cand.provider), candModel)) continue;
                    if (!globalProviderLimiter.getSkipReason(String(cand.provider), candModel)) {
                        deadFallback = cand;
                        deadFallbackModel = candModel;
                        break;
                    }
                }
                if (deadFallback) {
                    recordRunDebugFailover(
                        (context as any)?.id,
                        this.role,
                        String(deadFallback.provider),
                        seatBudget(String(deadFallback.provider)).maxPromptChars
                    );
                }
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${targetModel}`,
                    prompt: `Skipped provider target: model marked dead by catalog probe`,
                    durationMs: 0,
                    failover: {
                        fromProvider: String(currentTarget.provider),
                        fromModel: targetModel,
                        ...(deadFallback ? { toProvider: String(deadFallback.provider), toModel: deadFallbackModel } : {}),
                        status: null,
                        reason: 'dead_model',
                        errorSnippet: 'model marked dead by catalog probe',
                        durationMs: 0
                    },
                    output: {
                        provider: currentTarget.provider,
                        model: targetModel,
                        fromProvider: String(currentTarget.provider),
                        fromModel: targetModel,
                        ...(deadFallback ? { toProvider: String(deadFallback.provider), toModel: deadFallbackModel } : {}),
                        reason: 'model marked dead by catalog probe',
                        errorSnippet: 'model marked dead by catalog probe',
                        durationMs: 0
                    }
                });
                continue;
            }
            const failedSeatReason = getSeatModelFailure(context, seatLabel, String(currentTarget.provider), targetModel);
            if (failedSeatReason) {
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = targetModel;
                lastError = new Error(`${NO_REMAINING_PROVIDER_OUTCOME}: model ${currentTarget.provider}/${targetModel} already failed seat ${seatLabel} in this run (${failedSeatReason})`);
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${targetModel}`,
                    prompt: `Skipped seat model: already failed this seat in this run (${failedSeatReason})`,
                    durationMs: 0,
                    output: {
                        provider: currentTarget.provider,
                        model: targetModel,
                        fromProvider: currentTarget.provider,
                        fromModel: targetModel,
                        reason: 'seat_model_failed_in_run',
                        failureReason: failedSeatReason,
                        seat: seatLabel,
                        durationMs: 0
                    }
                });
                continue;
            }
            // Manager fallback safety (behind SWARM_MANAGER_1M_CONTEXT): record safe trims and
            // refuse any fallback that would drop evidence. Groq only accepts short prompts.
            if (isManagerSeatRole(this.role, this.id) && isManagerLongContextRoutingEnabled() && targetIdx > 0) {
                const fallbackFit = fitManagerPromptForFallback(
                    activePrompt,
                    this.systemInstruction,
                    String(currentTarget.provider),
                    targetModel,
                    config?.groqMode
                );
                if (!fallbackFit.ok) {
                    const reason = fallbackFit.reason || 'manager_fallback_refused';
                    const message = reason === 'manager_fallback_evidence_loss'
                        ? 'Refused manager fallback: trimming would lose evidence'
                        : (reason === 'groq_short_prompt_only'
                            ? 'Refused Groq manager fallback: prompt is not a narrow short prompt'
                            : 'Refused manager fallback: prompt exceeds provider ceiling');
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Manager Fallback Refused',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: message,
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            reason,
                            fromChars: activePrompt.length
                        },
                        durationMs: 0
                    });
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: `Skipped provider target: ${message}`,
                        durationMs: 0,
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: null,
                            reason,
                            errorSnippet: message,
                            durationMs: 0
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            reason,
                            errorSnippet: message,
                            durationMs: 0
                        }
                    });
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = targetModel;
                    lastError = reason === 'seat_content_unfit_for_model'
                        ? new SeatContentFitError(
                            String(currentTarget.provider),
                            targetModel,
                            fallbackFit.fit || {
                                strategy: 'unfit',
                                droppedBlocks: [],
                                pages: 1,
                                originalChars: activePrompt.length,
                                sentChars: 0
                            },
                            'manager'
                        )
                        : new Error(reason);
                    // Prompt fit failure stops this seat. Only hard failures move on.
                    break;
                }
                if (fallbackFit.trimmed) {
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Manager Prompt Trimmed for Fallback',
                        modelName: `${currentTarget.provider}/${targetModel}`,
                        prompt: `Manager prompt trimmed from ${activePrompt.length} to ${fallbackFit.prompt.length} chars for fallback ${currentTarget.provider}/${targetModel}; evidence preserved.`,
                        output: {
                            provider: currentTarget.provider,
                            model: targetModel,
                            beforeChars: activePrompt.length,
                            afterChars: fallbackFit.prompt.length,
                            reason: 'fallback_context_ceiling',
                            evidencePreserved: true,
                            ...(fallbackFit.fit ? { fit: fallbackFit.fit } : {})
                        },
                        durationMs: 0
                    });
                    activePrompt = fallbackFit.prompt;
                }
            }
            // Prompt-aware critic failover: fit prompt and system instruction together per
            // target. A tighter provider swaps in the compact verdict system and refits the
            // prompt against that system so Groq is called instead of skipped for size.
            let targetPrompt = activePrompt;
            let targetSystemInstruction = this.systemInstruction;
            if (isCriticRole) {
                const providerName = String(currentTarget.provider);
                if (!criticPromptFitsProvider(providerName, targetPrompt, targetSystemInstruction, targetModel)) {
                    const originalPromptChars = targetPrompt.length;
                    const originalSystemChars = targetSystemInstruction?.length || 0;
                    if (capacityChainActive) {
                        // A capacity failure moved the seat off its primary provider. Keep the
                        // seat content unchanged (no trim, no shorter prompt, no capability
                        // downgrade for the backup); skip unfit backups and try the next one.
                        const fitRecord = {
                            strategy: 'unfit' as const,
                            droppedBlocks: [] as string[],
                            pages: 1,
                            originalChars: originalPromptChars + originalSystemChars,
                            sentChars: 0
                        };
                        lastFailedProvider = providerName;
                        lastFailedModel = targetModel;
                        lastError = new SeatContentFitError(providerName, targetModel, fitRecord, 'critic');
                        recordProviderFailure({
                            provider: providerName,
                            model: targetModel,
                            status: null,
                            attempt: 1,
                            kind: 'unfit',
                            reason: `seat_content_unfit_for_model: content kept unchanged for backup ${providerName}/${targetModel}`
                        });
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: `Critic content does not fit ${currentTarget.provider}/${targetModel} unchanged; skipped backup without trimming or capability downgrade.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fit: fitRecord,
                                reason: 'critic_content_unfit_for_model',
                                capacityFallback: true
                            },
                            durationMs: 0
                        });
                        if (targetIdx < targetChain.length - 1) continue;
                        break;
                    }
                    const payloadFit = fitCriticPayloadToProvider(
                        providerName,
                        targetPrompt,
                        targetSystemInstruction,
                        targetModel
                    );
                    if (!payloadFit.fits) {
                        // A seat asks for the same content on every model. If the
                        // configured model cannot take it after fit, record a named
                        // unfit result and stop; never switch provider on prompt size.
                        const fitRecord = {
                            strategy: 'unfit' as const,
                            droppedBlocks: [] as string[],
                            pages: 1,
                            originalChars: originalPromptChars + originalSystemChars,
                            sentChars: 0
                        };
                        lastFailedProvider = providerName;
                        lastFailedModel = targetModel;
                        lastError = new SeatContentFitError(providerName, targetModel, fitRecord, 'critic');
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: `Critic content does not fit ${currentTarget.provider}/${targetModel} after fit; seat stopped without provider switch.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fit: fitRecord,
                                reason: 'critic_content_unfit_for_model'
                            },
                            durationMs: 0
                        });
                        break;
                    }
                    if (payloadFit.compacted || payloadFit.systemSwapped) {
                        const nextSystem = payloadFit.systemInstruction ?? targetSystemInstruction;
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Critic Prompt Compacted for Provider Budget',
                            modelName: `${currentTarget.provider}/${targetModel}`,
                            prompt: payloadFit.systemSwapped
                                ? `Compacted critic prompt from ${originalPromptChars} to ${payloadFit.prompt.length} chars and swapped system instruction ${originalSystemChars} to ${(nextSystem?.length || 0)} chars (${payloadFit.estimatedTokens} est tokens) to fit ${currentTarget.provider} budget before retry.`
                                : `Compacted critic prompt from ${originalPromptChars} to ${payloadFit.prompt.length} chars (${payloadFit.estimatedTokens} est tokens) to fit ${currentTarget.provider} budget before retry.`,
                            output: {
                                provider: currentTarget.provider,
                                model: targetModel,
                                fromChars: originalPromptChars,
                                toChars: payloadFit.prompt.length,
                                ...(payloadFit.systemSwapped
                                    ? {
                                        fromSystemChars: originalSystemChars,
                                        toSystemChars: nextSystem?.length || 0,
                                        systemSwapped: true
                                    }
                                    : { systemSwapped: false }),
                                estimatedTokens: payloadFit.estimatedTokens,
                                fits: payloadFit.fits
                            },
                            durationMs: 0
                        });
                    }
                    targetPrompt = payloadFit.prompt;
                    targetSystemInstruction = payloadFit.systemInstruction ?? targetSystemInstruction;
                }
            }
            // Don't call a provider the limiter already knows will refuse. A circuit,
            // a dead model, or a token budget that needs more than the wait cap is not
            // an error worth logging: move to the next target.
            // Hard failover wait cap (5000ms): if this candidate needs > 5s of TPM wait AND
            // another healthy failover provider has <= 5s wait, immediately skip without sleeping.
            const baseMaxBudgetWait = config?.interactive
                ? INTERACTIVE_MAX_BUDGET_WAIT_MS
                : (config?.maxBudgetWaitMs ?? DEFAULT_STRICT_BUDGET_WAIT_MS);
            const hasFastBackup = (!this.preserveFallbackOrder || targetIdx > 0 || forcedTargetChain.length > 0) && hasHealthyFastAlternative(
                targetChain,
                targetIdx,
                String(this.provider),
                this.modelName,
                targetPrompt,
                targetSystemInstruction,
                config?.groqMode,
                isCriticRole,
                this.id || this.role
            );
            const maxBudgetWait = hasFastBackup
                ? Math.min(baseMaxBudgetWait, FAILOVER_MAX_TPM_WAIT_MS)
                : baseMaxBudgetWait;
            const preCheck = checkTargetLimits(
                currentTarget,
                this.modelName,
                targetPrompt,
                targetSystemInstruction,
                maxBudgetWait,
                config?.groqMode,
                String(this.provider),
                isCriticRole,
                this.id || this.role
            );
            if (!preCheck.ok) {
                if (!preCheck.needsBudgetWait) {
                    const skipReason = preCheck.reason || 'skipped by limiter/budget';
                    if (skipReason.includes('seat_content_unfit_for_model')) {
                        lastFailedProvider = String(currentTarget.provider);
                        lastFailedModel = preCheck.targetModel;
                        lastError = new SeatContentFitError(
                            String(currentTarget.provider),
                            preCheck.targetModel,
                            {
                                strategy: 'unfit',
                                droppedBlocks: [],
                                pages: 1,
                                originalChars: targetPrompt.length + (targetSystemInstruction?.length || 0),
                                sentChars: 0
                            }
                        );
                        const capacityBackupSkip = capacityChainActive;
                        if (capacityBackupSkip) {
                            recordProviderFailure({
                                provider: String(currentTarget.provider),
                                model: preCheck.targetModel,
                                status: null,
                                attempt: 1,
                                kind: 'unfit',
                                reason: `seat_content_unfit_for_model: content kept unchanged for backup ${currentTarget.provider}/${preCheck.targetModel}`
                            });
                        }
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Content Unfit for Model',
                            modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                            prompt: capacityBackupSkip
                                ? `Seat content does not fit ${currentTarget.provider}/${preCheck.targetModel} unchanged; skipped backup without trimming or capability downgrade.`
                                : `Seat content does not fit ${currentTarget.provider}/${preCheck.targetModel}; stopped without provider switch.`,
                            output: {
                                provider: currentTarget.provider,
                                model: preCheck.targetModel,
                                reason: 'seat_content_unfit_for_model',
                                ...(capacityBackupSkip ? { capacityFallback: true } : {})
                            },
                            durationMs: 0
                        });
                        if (capacityBackupSkip && targetIdx < targetChain.length - 1) continue;
                        break;
                    }
                    if (skipReason.startsWith('skipped_tpm_wait:')) {
                        console.warn(`[${this.role}][${currentTarget.provider}/${preCheck.targetModel}] ${skipReason}`);
                    }
                    const authBillingSkipMatch = skipReason.match(/\b(auth_failure|billing_failure)\b/);
                    const namedSkipReason = authBillingSkipMatch
                        ? authBillingSkipMatch[1]
                        : (skipReason.includes('daily_cap_reached')
                            ? 'daily_cap_reached'
                            : (skipReason.includes('rate_limited') ? 'rate_limited' : null));
                    const isBillingCooldownSkip = Boolean(authBillingSkipMatch) || skipReason.includes('[BILLING_COOLDOWN_SKIP]');
                    const isCooldownSkip = isBillingCooldownSkip || skipReason.includes('[COOLDOWN_SKIP]') || skipReason.includes('model on cooldown') || Boolean(namedSkipReason);
                    let nextHealthyFallback: ProviderCredential | undefined;
                    let nextHealthyFallbackModel = '';
                    for (let j = targetIdx + 1; j < targetChain.length; j++) {
                        const cand = targetChain[j];
                        if (cand === undefined) continue;
                        const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                        if (isModelDead(String(cand.provider), candModel)) continue;
                        if (isCriticRole && !criticPromptFitsProvider(String(cand.provider), targetPrompt, targetSystemInstruction)) continue;
                        if (!globalProviderLimiter.getSkipReason(String(cand.provider), candModel)) {
                            nextHealthyFallback = cand;
                            nextHealthyFallbackModel = candModel;
                            break;
                        }
                    }
                    if (nextHealthyFallback) {
                        recordRunDebugFailover(
                            (context as any)?.id,
                            this.role,
                            String(nextHealthyFallback.provider),
                            seatBudget(String(nextHealthyFallback.provider)).maxPromptChars
                        );
                    }
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = preCheck.targetModel;
                    lastError = new Error(skipReason);
                    const skipCapacity = assessProviderCapacityFailure(String(currentTarget.provider), skipReason);
                    if (skipCapacity.capacity) {
                        capacityChainActive = true;
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: preCheck.targetModel,
                            status: skipCapacity.status,
                            attempt: 1,
                            kind: 'capacity',
                            reason: `limiter skip: ${skipReason}`
                        });
                    } else if (capacityChainActive) {
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: preCheck.targetModel,
                            status: skipCapacity.status,
                            attempt: 1,
                            kind: 'unavailable',
                            reason: `limiter skip: ${skipReason}`
                        });
                    }
                    const redactedSkipReason = redactErrorSnippet(skipReason);
                    const resolvedReason = namedSkipReason
                        || (isBillingCooldownSkip
                            ? '[BILLING_COOLDOWN_SKIP]'
                            : (isCooldownSkip ? '[COOLDOWN_SKIP]' : skipReason));
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                        prompt: `Skipped provider target: ${skipReason}`,
                        durationMs: 0,
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                            status: null,
                            reason: resolvedReason,
                            errorSnippet: redactedSkipReason,
                            durationMs: 0
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: preCheck.targetModel,
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                            reason: resolvedReason,
                            errorSnippet: redactedSkipReason,
                            durationMs: 0,
                            ...(skipReason.startsWith('skipped_tpm_wait:')
                                ? { skipped_tpm_wait: Math.ceil(preCheck.estimatedWaitMs) }
                                : {})
                        }
                    });
                    continue;
                }
            }

            // Billing-eligibility guard: probe the provider once per run with a small real call.
            // HTTP 402/code 2314 is a hard run-scoped billing_failure (zero retries, blocks the
            // roster for this run). Timeouts/5xx/429 are preflight_unavailable and never block.
            const billingGate = await preflightProviderBillingEligibility({
                provider: String(currentTarget.provider),
                model: preCheck.targetModel,
                apiKey: currentTarget.apiKey,
                aiClient: currentTarget.aiClient,
                signal: runSignal,
                runScope: context,
            });
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Billing Preflight',
                modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                prompt: `Billing preflight decision=${billingGate.decision} status=${billingGate.status ?? 'none'} code=${billingGate.errorCode ?? 'none'} elapsedMs=${billingGate.elapsedMs}${billingGate.cached ? ' cached=true' : ''}`,
                durationMs: billingGate.elapsedMs,
                output: {
                    provider: String(currentTarget.provider),
                    model: preCheck.targetModel,
                    status: billingGate.status,
                    errorCode: billingGate.errorCode,
                    elapsedMs: billingGate.elapsedMs,
                    decision: billingGate.decision,
                    cached: Boolean(billingGate.cached),
                },
            });
            if (!billingGate.ok) {
                const skipReason = billingGate.reason || 'billing_preflight_failed';
                const authBillingSkipMatch = skipReason.match(/\b(auth_failure|billing_failure)\b/);
                const resolvedReason = billingGate.billingFailure
                    ? 'billing_failure'
                    : (authBillingSkipMatch ? authBillingSkipMatch[1] || skipReason : skipReason);
                let nextHealthyFallback: ProviderCredential | undefined;
                let nextHealthyFallbackModel = '';
                for (let j = targetIdx + 1; j < targetChain.length; j++) {
                    const cand = targetChain[j];
                    if (cand === undefined) continue;
                    const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                    if (isModelDead(String(cand.provider), candModel)) continue;
                    if (isCriticRole && !criticPromptFitsProvider(String(cand.provider), targetPrompt, targetSystemInstruction)) continue;
                    if (!globalProviderLimiter.getSkipReason(String(cand.provider), candModel)) {
                        nextHealthyFallback = cand;
                        nextHealthyFallbackModel = candModel;
                        break;
                    }
                }
                if (nextHealthyFallback) {
                    recordRunDebugFailover(
                        (context as any)?.id,
                        this.role,
                        String(nextHealthyFallback.provider),
                        seatBudget(String(nextHealthyFallback.provider)).maxPromptChars
                    );
                }
                lastFailedProvider = String(currentTarget.provider);
                lastFailedModel = preCheck.targetModel;
                lastError = new Error(skipReason);
                const redactedSkipReason = redactErrorSnippet(skipReason);
                context.addEvent({
                    agentRole: eventRole,
                    action: 'Provider Skipped',
                    modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                    prompt: `Skipped provider target: ${skipReason}`,
                    durationMs: 0,
                    failover: {
                        fromProvider: String(currentTarget.provider),
                        fromModel: preCheck.targetModel,
                        ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                        status: billingGate.status,
                        reason: resolvedReason,
                        errorSnippet: redactedSkipReason,
                        durationMs: 0
                    },
                    output: {
                        provider: currentTarget.provider,
                        model: preCheck.targetModel,
                        fromProvider: String(currentTarget.provider),
                        fromModel: preCheck.targetModel,
                        ...(nextHealthyFallback ? { toProvider: String(nextHealthyFallback.provider), toModel: nextHealthyFallbackModel } : {}),
                        status: billingGate.status,
                        reason: resolvedReason,
                        errorSnippet: redactedSkipReason,
                        billingPreflightFailed: true,
                        preflightDecision: billingGate.decision,
                        errorCode: billingGate.errorCode,
                        elapsedMs: billingGate.elapsedMs,
                        durationMs: 0
                    }
                });
                continue;
            }

            {
                const rawWaitMs = Math.min(
                    maxBudgetWait,
                    Math.max(
                        globalProviderLimiter.budgetWaitMs(String(currentTarget.provider), preCheck.estimatedTokens, preCheck.targetModel, this.id || this.role),
                        preCheck.estimatedWaitMs || 0
                    )
                );
                // L43: when a healthy fallback can take the call now, do not sleep on a
                // budget wait (for example Groq TPM exhaustion) before shifting seat.
                const waitMs = hasFastBackup ? 0 : rawWaitMs;
                if (Number.isFinite(waitMs) && waitMs > 0) {
                    await new Promise(resolve => setTimeout(resolve, waitMs));
                }
                const limiterPaces = globalProviderLimiter.hasUpfrontTokenPacing(currentTarget.provider, preCheck.targetModel) &&
                    !globalTokenBudgetManager.hasRecordedUsage(currentTarget.provider, preCheck.targetModel);
                const canAllocateAfterWait = limiterPaces || globalTokenBudgetManager.canAllocate(currentTarget.provider, preCheck.estimatedTokens, preCheck.targetModel);
                const remainingAfterWait = limiterPaces
                    ? Number.MAX_SAFE_INTEGER
                    : globalTokenBudgetManager.getRemainingBudget(currentTarget.provider, preCheck.targetModel);
                if (!canAllocateAfterWait || remainingAfterWait < preCheck.estimatedTokens) {
                    const reason = `token budget remaining ${remainingAfterWait} < ${preCheck.estimatedTokens}; shifting seat`;
                    let budgetFallback: ProviderCredential | undefined;
                    let budgetFallbackModel = '';
                    for (let j = targetIdx + 1; j < targetChain.length; j++) {
                        const cand = targetChain[j];
                        if (cand === undefined) continue;
                        const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                        if (isModelDead(String(cand.provider), candModel)) continue;
                        if (!globalProviderLimiter.getSkipReason(String(cand.provider), candModel)) {
                            budgetFallback = cand;
                            budgetFallbackModel = candModel;
                            break;
                        }
                    }
                    if (budgetFallback) {
                        recordRunDebugFailover(
                            (context as any)?.id,
                            this.role,
                            String(budgetFallback.provider),
                            seatBudget(String(budgetFallback.provider)).maxPromptChars
                        );
                    }
                    const redactedBudgetReason = redactErrorSnippet(reason);
                    lastFailedProvider = String(currentTarget.provider);
                    lastFailedModel = preCheck.targetModel;
                    lastError = new Error(reason);
                    context.addEvent({
                        agentRole: eventRole,
                        action: 'Provider Skipped',
                        modelName: `${currentTarget.provider}/${preCheck.targetModel}`,
                        prompt: `Skipped provider target: ${reason}`,
                        durationMs: Math.max(0, Math.round(waitMs || 0)),
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(budgetFallback ? { toProvider: String(budgetFallback.provider), toModel: budgetFallbackModel } : {}),
                            status: null,
                            reason: 'LIMITER_SKIP',
                            errorSnippet: redactedBudgetReason,
                            durationMs: Math.max(0, Math.round(waitMs || 0))
                        },
                        output: {
                            provider: currentTarget.provider,
                            model: preCheck.targetModel,
                            fromProvider: String(currentTarget.provider),
                            fromModel: preCheck.targetModel,
                            ...(budgetFallback ? { toProvider: String(budgetFallback.provider), toModel: budgetFallbackModel } : {}),
                            reason,
                            errorSnippet: redactedBudgetReason,
                            durationMs: Math.max(0, Math.round(waitMs || 0))
                        }
                    });
                    continue;
                }
            }
            // Two attempts max: fail fast on free-tier stalls. Fatal (4xx) errors
            // never recover by retrying; transient (429/5xx/timeout) errors either
            // fail over immediately (when a backup exists) or get one quick retry.
            // S3.2: a1/Quant on NVIDIA uses a single-attempt 30s timeout so stalls fail over immediately.
            // L42: Gemini gets one bounded retry on timeout when a non-Gemini backup exists.
            // config.noRetry (startup benchmark): one attempt per target, so a 429 is never retried.
            const maxRetries = (config?.noRetry || (isQuantRole && currentTarget.provider === 'nvidia')) ? 1 : 2;

            for (let attempt = 1; attempt <= maxRetries; attempt++) {
                throwIfAborted(runSignal);
                const attemptStartTime = Date.now();
                let attemptCacheFingerprint = '';
                let attemptEffectiveMaxTokens = 0;
                let attemptTokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number } | undefined;
                let attemptInFlightSeatCalls: number | undefined;
                let attemptInFlightProviderCalls: number | undefined;
                let attemptProviderElapsedMs: number | undefined;
                try {
                    const adapter = ProviderRegistry.get(currentTarget.provider);
                    
                    const explicitTokens = config?.maxTokens ?? this.maxTokens;
                    const effectiveMaxTokens = typeof explicitTokens === 'number' && Number.isFinite(explicitTokens) && explicitTokens > 0
                        ? boundExplicitOutputCap(String(currentTarget.provider), targetModel, explicitTokens)
                        : getSeatOutputCap(String(currentTarget.provider), targetModel, this.role, this.id).cap;
                    attemptEffectiveMaxTokens = effectiveMaxTokens;
                    const effectiveConfig: AgentRunConfig = {
                        ...config,
                        maxTokens: effectiveMaxTokens
                    };
                    // Dispatch-only provider override never goes to provider adapters.
                    delete (effectiveConfig as any).forceTarget;
                    delete (effectiveConfig as any).forceTargetChain;
                    const isStrictJsonRequest =
                        effectiveConfig.responseMimeType === 'application/json' ||
                        Boolean(effectiveConfig.zodSchema || (effectiveConfig as any)?.responseSchema || (effectiveConfig as any)?.schema);

                    let effectiveRuntimeConfig: AgentRunConfig;
                    if (isStrictJsonRequest) {
                        const { tools: _discardTools, toolChoice: _discardToolChoice, toolRegistry: _discardRegistry, ...restConfig } = effectiveConfig as any;
                        effectiveRuntimeConfig = restConfig;
                    } else {
                        const rawNativeTools = Array.isArray(effectiveConfig.tools)
                            ? effectiveConfig.tools
                            : (effectiveConfig.toolRegistry && typeof (effectiveConfig.toolRegistry as any).toOpenAiTools === 'function'
                                ? (effectiveConfig.toolRegistry as any).toOpenAiTools()
                                : undefined);
                        const nativeTools = Array.isArray(rawNativeTools)
                            ? rawNativeTools.filter((t: any) => !isBlockedBuiltinTool(t?.function?.name ?? t?.name ?? ''))
                            : undefined;
                        const requestedToolChoice = effectiveConfig.toolChoice;
                        const resolvedToolChoice = !requestedToolChoice || String(requestedToolChoice).toLowerCase().trim() === 'none'
                            ? 'auto'
                            : requestedToolChoice;
                        if (nativeTools && nativeTools.length > 0) {
                            effectiveRuntimeConfig = {
                                ...effectiveConfig,
                                tools: nativeTools,
                                toolChoice: resolvedToolChoice
                            };
                        } else {
                            const { tools: _discardTools, toolChoice: _discardToolChoice, ...restConfig } = effectiveConfig as any;
                            effectiveRuntimeConfig = restConfig;
                        }
                    }

                    const cacheFingerprint = PayloadCache.computeFingerprint(
                        `agent_run:${this.role}`,
                        targetPrompt,
                        { model: currentTarget.modelName || this.modelName, maxTokens: effectiveConfig.maxTokens }
                    );
                    attemptCacheFingerprint = cacheFingerprint;
                    
                    let textOutput: string;
                    const cachedText = effectiveConfig.bypassCache ? null : globalPayloadCache.get<string>(cacheFingerprint);
                    
                    if (cachedText) {
                        textOutput = cachedText;
                        
                        const cacheHitEvent = {
                            agentRole: eventRole,
                            action: 'Cache Hit',
                            modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                            prompt: `[CACHE HIT] ${prompt.substring(0, 100)}...`
                        };
                        context.addEvent(cacheHitEvent);
                        SwarmTracer.getInstance().logEvent(cacheHitEvent);
                    } else {
                        const targetModel = resolveTargetModelName(currentTarget, String(this.provider), this.modelName);
                        // Budget estimate uses the content already fitted to this model.
                        const payloadToEstimate = targetSystemInstruction
                            ? `${targetSystemInstruction}\n${targetPrompt}`
                            : targetPrompt;
                        // Hard cap check: never send a critic prompt over the provider's
                        // configured char or input-token limit.
                        if (isCriticRole && !criticPromptFitsProvider(String(currentTarget.provider), targetPrompt, targetSystemInstruction, targetModel)) {
                            const payload = targetSystemInstruction ? `${targetSystemInstruction}\n${targetPrompt}` : targetPrompt;
                            throw new SeatContentFitError(
                                String(currentTarget.provider),
                                targetModel,
                                {
                                    strategy: 'unfit',
                                    droppedBlocks: [],
                                    pages: 1,
                                    originalChars: payload.length,
                                    sentChars: 0
                                },
                                'critic'
                            );
                        }
                        textOutput = await globalProviderLimiter.run(
                            {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                estTokens: estimateTokens(payloadToEstimate),
                                maxBudgetWaitMs: maxBudgetWait,
                                agentId: this.id || this.role
                            },
                            () => lb.executeWithTelemetry(
                                currentTarget.provider,
                                async () => {
                                    let capturedHeaders: any = null;
                                    // Ultra/550b and Nemotron 3.5 Super get the slow-model timeout on manager/critic
                                    // seats. Analysts keep their raised per-seat call deadline (45s) with thinking ON.
                                    const isSlowNvidiaTarget =
                                        currentTarget.provider === 'nvidia' &&
                                        (/nemotron.*ultra|550b/i.test(targetModel) ||
                                            (isNvidiaSuperModel(targetModel) &&
                                                (isManagerSeatRole(this.role, this.id) || isCriticRole)));
                                    const isProposerGeminiTarget =
                                        currentTarget.provider === 'gemini' &&
                                        (this.id === 'a1' || this.id === 'a2' || /\b(?:quant|market)\s*proposer\b|\bquant\b|\bmarket\s*analyst\b/i.test(this.role || ''));
                                    const slowNvidiaMaxMs = isCriticRole ? NVIDIA_CRITIC_MAX_TIMEOUT_MS : NVIDIA_ULTRA_MAX_TIMEOUT_MS;
                                    const targetTimeoutMs = seatTimeoutBudgetMs ?? (isSlowNvidiaTarget
                                        ? Math.min(Math.max(timeoutMs, NVIDIA_ULTRA_TIMEOUT_MS), slowNvidiaMaxMs)
                                        : (isProposerGeminiTarget ? Math.min(timeoutMs, GEMINI_PROPOSER_TIMEOUT_MS) : timeoutMs));
                                    const effectiveCallConfig = (() => {
                                        if (currentTarget.provider === 'groq' && isGroqGptOss120b(targetModel) && isManagerSeatRole(this.role, this.id)) {
                                            const cappedEffort = resolveGroqGptOss120bReasoningEffort({
                                                role: this.role,
                                                agentId: this.id,
                                                config: effectiveRuntimeConfig as Record<string, any> | undefined
                                            });
                                            return {
                                                ...effectiveRuntimeConfig,
                                                reasoning_effort: cappedEffort,
                                                ...(effectiveRuntimeConfig?.reasoning
                                                    ? { reasoning: { ...effectiveRuntimeConfig.reasoning, effort: cappedEffort } }
                                                    : {})
                                            };
                                        }
                                        if (currentTarget.provider !== 'gemini') return effectiveRuntimeConfig;
                                        const hasExplicitLevel = Boolean(
                                            (effectiveRuntimeConfig as any)?.thinkingLevel ||
                                            (effectiveRuntimeConfig as any)?.thinking_level ||
                                            (effectiveRuntimeConfig as any)?.thinkingConfig?.thinkingLevel ||
                                            (effectiveRuntimeConfig as any)?.thinkingConfig?.thinking_level
                                        );
                                        if (hasExplicitLevel) return effectiveRuntimeConfig;
                                        if (isQuantRole && String(targetModel || '').toLowerCase().includes('gemini-3.5-flash-lite')) {
                                            return { ...effectiveRuntimeConfig, thinkingLevel: 'medium' };
                                        }
                                        if (isProposerGeminiTarget && /gemini-(?:3\.8-flash|4-hydrogen|4-helium)/i.test(String(targetModel || ''))) {
                                            return { ...effectiveRuntimeConfig, thinkingLevel: 'low' };
                                        }
                                        if (roleNorm.includes('manager') || isCriticRole || roleNorm.includes('verifier')) {
                                            return { ...effectiveRuntimeConfig, thinkingLevel: 'low' };
                                        }
                                        return effectiveRuntimeConfig;
                                    })();
                                    const providerRequestHook = effectiveConfig?.onProviderRequest || config?.onProviderRequest;
                                    if (providerRequestHook) {
                                        const plannedResponseFormat = (effectiveCallConfig as any).responseFormat ??
                                            ((effectiveCallConfig as any).strictJsonSchema && (effectiveCallConfig as any).responseJsonSchema
                                                ? {
                                                    type: 'json_schema',
                                                    json_schema: {
                                                        name: 'swarm_response',
                                                        strict: true,
                                                        schema: (effectiveCallConfig as any).responseJsonSchema
                                                    }
                                                }
                                                : ((effectiveCallConfig as any).responseJsonSchema ? { type: 'json_object' } : undefined));
                                        providerRequestHook({
                                            source: 'agent',
                                            provider: String(currentTarget.provider),
                                            model: targetModel,
                                            maxTokens: (effectiveCallConfig as any).maxTokens,
                                            systemPrompt: targetSystemInstruction,
                                            userPrompt: targetPrompt,
                                            responseFormat: plannedResponseFormat,
                                            responseJsonSchema: (effectiveCallConfig as any).responseJsonSchema
                                        });
                                    }
                                    const callStartedAt = Date.now();
                                    const seatCallTicket = seatCallTracker.beginSeatCall({
                                        seat: seatLabel,
                                        provider: String(currentTarget.provider),
                                        model: targetModel
                                    });
                                    try {
                                        const out = await adapter.call({
                                            modelName: targetModel,
                                            prompt: targetPrompt,
                                            systemInstruction: targetSystemInstruction,
                                            apiKey: currentTarget.apiKey,
                                            aiClient: currentTarget.aiClient || this.aiClient,
                                            config: effectiveCallConfig,
                                            timeoutMs: targetTimeoutMs,
                                            role: this.role,
                                            agentId: this.id,
                                            signal: runSignal,
                                            onRequest: providerRequestHook,
                                            onTokenUsage: (usage) => {
                                                attemptTokenUsage = usage;
                                            },
                                            onHeaders: (headers) => {
                                                capturedHeaders = headers;
                                                globalTokenBudgetManager.applyProviderHeaders(currentTarget.provider, headers, targetModel);
                                            },
                                            onTimeoutAttempt: (timeout) => {
                                                const timeoutProvider = String(timeout.provider || currentTarget.provider);
                                                const timeoutModel = String(timeout.model || targetModel);
                                                const timeoutEarlierAnswer = seatCallTracker.findEarlierAnswer({
                                                    provider: timeoutProvider,
                                                    model: timeoutModel,
                                                    ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                                                });
                                                const timeoutElapsedMs = Math.max(0, Math.round(
                                                    typeof timeout.elapsedMs === 'number' && Number.isFinite(timeout.elapsedMs) ? timeout.elapsedMs : 0
                                                ));
                                                const timeoutAttemptEvent = {
                                                    agentRole: eventRole,
                                                    action: 'Seat Attempt',
                                                    modelName: `${timeoutProvider} / ${timeoutModel}`,
                                                    prompt: `Seat attempt ${attempt} timed out inside ${timeoutProvider}/${timeoutModel}; adapter retried.`,
                                                    error: timeout.errorMessage || 'Request timed out',
                                                    output: {
                                                        seat: seatLabel,
                                                        provider: timeoutProvider,
                                                        model: timeoutModel,
                                                        attempt,
                                                        outcome: 'error',
                                                        elapsedMs: timeoutElapsedMs,
                                                        errorType: 'timeout',
                                                        failover: isFallback,
                                                        httpStatus: timeout.httpStatus ?? null,
                                                        ...(timeout.errorMessage ? { errorMessage: timeout.errorMessage } : {}),
                                                        ...(timeout.errorBody ? { errorBody: timeout.errorBody } : {}),
                                                        earlierProviderOrModelAnswered: Boolean(timeoutEarlierAnswer),
                                                        earlierProviderOrModelAnswer: timeoutEarlierAnswer,
                                                        inFlightSeatCalls: seatCallTracker.inFlightCount(),
                                                        inFlightProviderCalls: seatCallTracker.inFlightCount(timeoutProvider),
                                                        ...(extractAttemptTokenFields(timeout) || {})
                                                    },
                                                    durationMs: timeoutElapsedMs
                                                };
                                                context.addEvent(timeoutAttemptEvent);
                                                SwarmTracer.getInstance().logEvent(timeoutAttemptEvent);
                                            }
                                        });
                                        if (capturedHeaders) {
                                            globalTokenBudgetManager.applyProviderHeaders(currentTarget.provider, capturedHeaders, targetModel);
                                        }
                                        return out;
                                    } finally {
                                        attemptProviderElapsedMs = Math.max(0, Date.now() - callStartedAt);
                                        attemptInFlightSeatCalls = seatCallTracker.inFlightCount();
                                        attemptInFlightProviderCalls = seatCallTracker.inFlightCount(String(currentTarget.provider));
                                        seatCallTracker.endSeatCall(seatCallTicket);
                                    }
                                }
                            )
                        );
                    }

                    if (textOutput.trim() === '') {
                        if (!effectiveConfig.bypassCache) {
                            globalPayloadCache.invalidate(cacheFingerprint);
                        }
                        throw new Error(`[EMPTY_COMPLETION] ${currentTarget.provider}/${targetModel} returned blank output`);
                    }
                    const durationMs = Date.now() - startTime;
                    let parsedOutput: any = textOutput;
                    let validationSuccess = true;

                    if (config?.responseMimeType === 'application/json' || config?.zodSchema) {
                        if (textOutput.includes('```tool_call') || textOutput.includes('[TOOL_CALL') || textOutput.includes('[TOOL_EXECUTION')) {
                            parsedOutput = textOutput;
                        } else {
                            const isManagerSeat = isManagerSeatRole(this.role, this.id);
                            if (isCriticRole) {
                                const strictCriticJson = parseStrictJsonObject(textOutput);
                                if (!strictCriticJson.ok) {
                                    const rawSnippet = redactErrorSnippet(String(textOutput || 'empty response'), 120);
                                    const parseErr: any = new Error(
                                        `[PARSE_FAILED:unparsed_json] critic reply is not a strict JSON object (${strictCriticJson.error || 'invalid JSON'}): ${rawSnippet}`
                                    );
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                            }
                            if (isManagerSeat) {
                                // L44: never repair malformed/quoted/truncated manager JSON or null-field shells.
                                // Rejecting here triggers the normal retry/failover chain to a usable manager provider.
                                const strictManagerJson = parseStrictJsonObject(textOutput);
                                const managerError = !strictManagerJson.ok
                                    ? (strictManagerJson.error || 'invalid JSON')
                                    : (!isUsableManagerOutput(strictManagerJson.data)
                                        ? 'reply has no usable manager fields (null or empty payload)'
                                        : '');
                                if (managerError) {
                                    const rawSnippet = redactErrorSnippet(String(textOutput || 'empty response'), 120);
                                    const parseErr: any = new Error(
                                        `[PARSE_FAILED:unparsed_json] manager reply is not a strict usable JSON object (${managerError}): ${rawSnippet}`
                                    );
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                                parsedOutput = strictManagerJson.data;
                            } else {
                                const { data: candidate, repaired: parseRepaired } = parseJsonSafeWithStatus(textOutput);
                                const hasParsedKeys = candidate && typeof candidate === 'object' && (
                                    Array.isArray(candidate) ? candidate.length > 0 : Object.keys(candidate).length > 0
                                );
                                // S2/S3: Treat unparsed/truncated non-JSON output on proposer seats (a1/a2) as parse_failed
                                // and trigger failover/retry instead of returning status: "ok" with truncated prose & picks: [].
                                const isProposerSeat =
                                    this.id === 'a1' ||
                                    this.id === 'a2' ||
                                    /\b(?:quant|market)\s*proposer\b|\bquant\b|\bmarket\s*analyst\b/i.test(this.role || '');
                                const hasNativeToolCallInText =
                                    typeof textOutput === 'string' &&
                                    /"tool"\s*:|"tool_calls"\s*:|get_(?:matchup|injury|market|environment|player_prop|historical)/i.test(textOutput);
                                const rawTrimmedForTrunc = typeof textOutput === 'string' ? textOutput.trim() : '';
                                const hasTruncatedJson =
                                    Boolean(rawTrimmedForTrunc) &&
                                    (rawTrimmedForTrunc.startsWith('{') || rawTrimmedForTrunc.startsWith('[')) &&
                                    extractLargestValidJson(rawTrimmedForTrunc) === null;
                                const missingProposerFieldsAfterRepair =
                                    parseRepaired &&
                                    !Array.isArray((candidate as any)?.scorecards) &&
                                    (
                                        (hasTruncatedJson && (!Array.isArray((candidate as any)?.picks) || (candidate as any).picks.length === 0)) ||
                                        (
                                            !Array.isArray((candidate as any)?.picks) &&
                                            (!Array.isArray((candidate as any)?.insights) || (candidate as any).insights.length === 0)
                                        )
                                    );
                                if (
                                    (!hasParsedKeys || missingProposerFieldsAfterRepair) &&
                                    isProposerSeat &&
                                    !hasNativeToolCallInText &&
                                    (targetIdx < targetChain.length - 1 || attempt < maxRetries)
                                ) {
                                    const rawSnippet = redactErrorSnippet(textOutput || 'empty response', 120);
                                    const parseErr: any = new Error(`[PARSE_FAILED:unparsed_json] ${rawSnippet}`);
                                    parseErr.reason = 'unparsed_json';
                                    parseErr.parseFailed = true;
                                    parseErr.truncatedJson = hasTruncatedJson || looksLikeUnclosedJson(textOutput);
                                    parseErr.rawSnippet = rawSnippet;
                                    throw parseErr;
                                }
                                parsedOutput = hasParsedKeys ? candidate : textOutput;
                            }
                            
                            if (config?.zodSchema) {
                                let parsed = config.zodSchema.safeParse(parsedOutput);
                                if (!parsed.success) {
                                    // Resilient schema repair before declaring validation failure
                                    if (
                                        config.zodSchema === ManagerResponseSchema ||
                                        (parsedOutput && typeof parsedOutput === 'object' && ('components' in (parsedOutput as any) || 'ui_title' in (parsedOutput as any)))
                                    ) {
                                        try {
                                            const repaired = guardManagerResponse(parsedOutput);
                                            parsed = config.zodSchema.safeParse(repaired);
                                        } catch {
                                            // Fall through to error reporting
                                        }
                                    } else if (
                                        config.zodSchema === AnalystResponseSchema ||
                                        (parsedOutput && typeof parsedOutput === 'object' && ('insights' in (parsedOutput as any) || 'anomalies' in (parsedOutput as any) || 'findings' in (parsedOutput as any)))
                                    ) {
                                        try {
                                            const repaired = guardAnalystResponse(parsedOutput, this.role);
                                            parsed = config.zodSchema.safeParse(repaired);
                                        } catch {
                                            // Fall through to error reporting
                                        }
                                    }
                                }

                                if (!parsed.success) {
                                    const errors = parsed.error.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`).join(', ');
                                    validationSuccess = false;
                                    
                                    // Tracing the validation error
                                    const valErrorEvent = {
                                        agentRole: eventRole,
                                        action: 'Schema Validation Failed',
                                        modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                                        prompt,
                                        error: `Zod Error: ${errors}`
                                    };
                                    context.addEvent(valErrorEvent);
                                    SwarmTracer.getInstance().logEvent(valErrorEvent);

                                    throw new Error(`SCHEMA_VALIDATION_FAILED: ${errors}`);
                                } else {
                                    parsedOutput = parsed.data;
                                }
                            }
                        }
                    }

                    // L44: only cache output after strict JSON/manager validation succeeds.
                    if (!cachedText && !effectiveConfig.bypassCache) {
                        globalPayloadCache.set(cacheFingerprint, textOutput);
                    }

                    if (isAnalystSeat) {
                        const resolvedSelf = {
                            seat: selfSeatKey,
                            role: this.role,
                            provider: String(currentTarget.provider),
                            model: targetModel
                        };
                        if (isFallback) {
                            const collided = currentPeerTargets().filter((peer) => analystTargetsCollide(resolvedSelf, peer));
                            if (collided.length > 0) {
                                const peerSummary = collided.map((p) => `${p.seat}(${p.provider}/${p.model})`).join(', ');
                                const note = `diversity_degraded: ${selfSeatKey} fell back to ${resolvedSelf.provider}/${resolvedSelf.model}, already used by ${peerSummary}`;
                                const diversityEventBase = {
                                    agentRole: eventRole,
                                    action: 'diversity_degraded',
                                    modelName: `${currentTarget.provider} / ${targetModel}`,
                                    prompt: note,
                                    output: {
                                        note: 'diversity_degraded',
                                        seat: selfSeatKey,
                                        provider: resolvedSelf.provider,
                                        model: resolvedSelf.model,
                                        peerSeats: collided.map((p) => p.seat),
                                        peerTargets: collided.map((p) => ({ seat: p.seat, provider: p.provider, model: p.model })),
                                        detail: note
                                    },
                                    durationMs
                                };
                                context.addEvent(diversityEventBase);
                                SwarmTracer.getInstance().logEvent(diversityEventBase);
                                console.warn(`[DiversityGuard] ${note}`);
                            }
                        }
                        activeAnalystTargets?.set(selfSeatKey, resolvedSelf);
                    }

                    const eventBase = {
                        agentRole: eventRole,
                        action: isFallback ? `Completed execution via failover (${currentTarget.provider})` : 'Completed execution',
                        modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                        prompt,
                        output: parsedOutput,
                        durationMs
                    };
                    context.addEvent(eventBase);
                    SwarmTracer.getInstance().logEvent(eventBase);
                    if (attemptProviderElapsedMs !== undefined) {
                        seatCallTracker.recordAnswer({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            elapsedMs: attemptProviderElapsedMs,
                            ...(attemptGameId ? { gameId: attemptGameId } : {}),
                            answerSnippet: redactErrorSnippet(textOutput, 160)
                        });
                    }
                    const attemptTokenFields = extractAttemptTokenFields(null, attemptTokenUsage);
                    const attemptEvent = {
                        agentRole: eventRole,
                        action: 'Seat Attempt',
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt: `Seat attempt ${attempt} served by ${currentTarget.provider}/${targetModel}`,
                        output: {
                            seat: seatLabel,
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            attempt,
                            outcome: 'success',
                            elapsedMs: Math.max(0, Date.now() - attemptStartTime),
                            failover: isFallback,
                            ...(attemptTokenFields || {})
                        },
                        durationMs: Math.max(0, Date.now() - attemptStartTime)
                    };
                    context.addEvent(attemptEvent);
                    SwarmTracer.getInstance().logEvent(attemptEvent);
                    if (capacityChainActive) {
                        console.info(`[ProviderCapacity] seat=${seatLabel} provider=${currentTarget.provider} model=${targetModel} status=200 attempt=${attempt} answeredBy=${currentTarget.provider}/${targetModel}`);
                    }

                    return parsedOutput;
                } catch (err: any) {
                    // An aborted run never retries or fails over.
                    if (runSignal?.aborted || isAbortError(err)) {
                        const abortDurationMs = Math.max(0, Date.now() - attemptStartTime);
                        const abortMessage = err?.message || String(err || 'Run aborted');
                        const abortHttpStatus = extractHttpStatus(err);
                        const abortErrorBody = extractAttemptErrorBody(err);
                        const abortEarlierAnswer = seatCallTracker.findEarlierAnswer({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                        });
                        const abortAttemptEvent = {
                            agentRole: eventRole,
                            action: 'Seat Attempt',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Seat attempt ${attempt} aborted on ${currentTarget.provider}/${targetModel}`,
                            output: {
                                seat: seatLabel,
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                attempt,
                                outcome: 'error',
                                elapsedMs: abortDurationMs,
                                errorType: classifyAttemptErrorType(err, abortMessage, abortHttpStatus),
                                failover: isFallback,
                                httpStatus: abortHttpStatus,
                                errorMessage: redactErrorSnippet(abortMessage, 400),
                                ...(abortErrorBody ? { errorBody: abortErrorBody } : {}),
                                earlierProviderOrModelAnswered: Boolean(abortEarlierAnswer),
                                earlierProviderOrModelAnswer: abortEarlierAnswer,
                                inFlightSeatCalls: attemptInFlightSeatCalls ?? seatCallTracker.inFlightCount(),
                                inFlightProviderCalls: attemptInFlightProviderCalls ?? seatCallTracker.inFlightCount(String(currentTarget.provider)),
                                ...(extractAttemptTokenFields(err, attemptTokenUsage) || {})
                            },
                            durationMs: abortDurationMs
                        };
                        context.addEvent(abortAttemptEvent);
                        SwarmTracer.getInstance().logEvent(abortAttemptEvent);
                        const abortEvent = {
                            agentRole: eventRole,
                            action: 'Failed execution',
                            modelName: `${currentTarget.provider} / ${currentTarget.modelName || this.modelName}`,
                            prompt,
                            error: abortMessage,
                            durationMs: abortDurationMs
                        };
                        context.addEvent(abortEvent);
                        SwarmTracer.getInstance().logEvent(abortEvent);
                        throwIfAborted(runSignal);
                        throw err;
                    }
                    lastError = err;
                    lastFailedProvider = currentTarget.provider;
                    lastFailedModel = currentTarget.modelName || this.modelName;
                    const errMsg = err?.message || String(err);
                    const errLower = errMsg.toLowerCase();
                    const isBadOutputFailure = isBadOutputError(err);
                    // L44: invalidate any cached malformed manager/JSON output before retry or failover.
                    if (attemptCacheFingerprint && (err?.parseFailed || errMsg.includes('SCHEMA_VALIDATION_FAILED'))) {
                        globalPayloadCache.invalidate(attemptCacheFingerprint);
                    }
                    console.warn(`[${this.role}][${currentTarget.provider}] Attempt ${attempt}/${maxRetries} failed:`, errMsg);

                    const isMaxTokensFailure =
                        err?.reason === 'max_tokens' ||
                        /\[PARSE_FAILED:max_tokens\]/i.test(errMsg) ||
                        /\[MAX_TOKENS\]/i.test(errMsg) ||
                        /^MAX_TOKENS$/i.test(String(err?.finishReason || ''));
                    const isEmptyCompletionFailure = errMsg.includes('EMPTY_COMPLETION');
                    const isSeatModelCapFailure = isMaxTokensFailure || isEmptyCompletionFailure;
                    if (isSeatModelCapFailure) {
                        const capFailureReason = isMaxTokensFailure ? 'max_tokens' : 'empty_completion';
                        markSeatModelFailed(context, seatLabel, String(currentTarget.provider), targetModel, capFailureReason);
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Seat Model Skipped for Run',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Marked ${currentTarget.provider}/${targetModel} failed for seat ${seatLabel} for the rest of this run (${capFailureReason}); moving to the next provider.`,
                            error: redactErrorSnippet(err?.rawSnippet || errMsg, 160),
                            output: {
                                seat: seatLabel,
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                reason: capFailureReason,
                                maxTokens: attemptEffectiveMaxTokens,
                                nextAction: 'next_provider'
                            },
                            durationMs: Math.max(0, Date.now() - attemptStartTime)
                        });
                    }

                    // Auto-correction for schema failures (retry same provider once)
                    if (!isSeatModelCapFailure && errMsg.includes('SCHEMA_VALIDATION_FAILED') && attempt < maxRetries) {
                        prompt = `${prompt}\n\n[SYSTEM: Your previous response failed schema validation. Please correct the following errors and output STRICT JSON only: ${errMsg}]`;
                        continue;
                    }

                    const isParseFailure = Boolean(err?.parseFailed) || /\[PARSE_FAILED:(?:unparsed_json|max_tokens)\]/i.test(errMsg);
                    const isTruncatedJsonFailure = isParseFailure && (
                        Boolean(err?.truncatedJson) ||
                        err?.reason === 'max_tokens' ||
                        /\[PARSE_FAILED:max_tokens\]/i.test(errMsg)
                    );
                    // One same-provider retry when a reply stopped before the JSON closed,
                    // before failover, so a tight output cap gets a complete second reply.
                    if (!isSeatModelCapFailure && isTruncatedJsonFailure && !truncatedJsonRetryUsed && !config?.noRetry && attempt < maxRetries) {
                        truncatedJsonRetryUsed = true;
                        const correctedPrompt = `${targetPrompt}\n\n[SYSTEM: Your previous reply stopped before the JSON object closed. Reply again with one complete JSON object that ends with a closing brace, and obey every schema maximum length and array maximum size so the output fits the token cap.]`;
                        prompt = correctedPrompt;
                        targetPrompt = correctedPrompt;
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Truncated JSON Retry',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Retrying once on the same provider after truncated JSON: ${redactErrorSnippet(errMsg, 160)}`,
                            output: {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                attempt,
                                reason: 'truncated_json_retry'
                            },
                            durationMs: Math.max(0, Date.now() - attemptStartTime)
                        });
                        continue;
                    }
                    const httpStatus = isBadOutputFailure ? null : extractHttpStatus(err);
                    const errorSnippet = isParseFailure
                        ? redactErrorSnippet(err?.rawSnippet || errMsg.replace(/^\[PARSE_FAILED:[^\]]+\]\s*/i, ''), 120)
                        : redactErrorSnippet(err, 160);
                    const failoverReason = typeof err?.reason === 'string' && err.reason.trim()
                        ? err.reason.trim()
                        : errorSnippet;
                    const authBillingNamedReason = isBadOutputFailure
                        ? null
                        : classifyAuthOrBillingFailure(err);
                    const providerFailureKind = isBadOutputFailure
                        ? null
                        : classifyProviderError(String(currentTarget.provider), errMsg);
                    const namedProviderFailureReason = authBillingNamedReason
                        || (providerFailureKind === 'daily_cap' && (httpStatus === 429 || /429|quota|daily|rpd/i.test(errMsg))
                            ? 'daily_cap_reached'
                            : (providerFailureKind === 'rate_limit' && httpStatus === 429 ? 'rate_limited' : null));
                    const capacityAssessment = isBadOutputFailure
                        ? { capacity: false, status: httpStatus, kind: 'other' as const, reason: null }
                        : assessProviderCapacityFailure(String(currentTarget.provider), err);
                    const isCapacityFailure = Boolean(capacityAssessment.capacity);
                    const isFitFailure = err instanceof SeatContentFitError || errMsg.includes('seat_content_unfit_for_model');
                    if (isCapacityFailure) {
                        capacityChainActive = true;
                        recordProviderFailure({
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            status: capacityAssessment.status ?? httpStatus,
                            attempt,
                            kind: 'capacity',
                            reason: errMsg
                        });
                    } else if (isBadOutputFailure || (!isFitFailure && !errMsg.includes('[LIMITER_SKIP]'))) {
                        nonCapacityFailureSeen = true;
                    }
                    const attemptDurationMs = Math.max(0, Date.now() - attemptStartTime);
                    const attemptErrorType = classifyAttemptErrorType(err, errMsg, httpStatus);
                    const attemptErrorMessage = redactErrorSnippet(errMsg, 400);
                    const attemptErrorBody = extractAttemptErrorBody(err);
                    const earlierProviderOrModelAnswer = seatCallTracker.findEarlierAnswer({
                        provider: String(currentTarget.provider),
                        model: targetModel,
                        ...(attemptGameId ? { excludeGameId: attemptGameId } : {})
                    });
                    const attemptInFlightAtFailure = attemptInFlightSeatCalls ?? seatCallTracker.inFlightCount();
                    const errorEvent = {
                        agentRole: eventRole,
                        action: `Provider Failover Triggered`,
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt,
                        error: errorSnippet,
                        durationMs: attemptDurationMs,
                        output: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: httpStatus,
                            errorSnippet,
                            reason: failoverReason,
                            ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                            durationMs: attemptDurationMs
                        },
                        failover: {
                            fromProvider: String(currentTarget.provider),
                            fromModel: targetModel,
                            status: httpStatus,
                            errorSnippet,
                            reason: failoverReason,
                            ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                            durationMs: attemptDurationMs
                        }
                    };
                    context.addEvent(errorEvent);
                    SwarmTracer.getInstance().logEvent(errorEvent);
                    const failedAttemptEvent = {
                        agentRole: eventRole,
                        action: 'Seat Attempt',
                        modelName: `${currentTarget.provider} / ${targetModel}`,
                        prompt: `Seat attempt ${attempt} failed on ${currentTarget.provider}/${targetModel}`,
                        error: redactErrorSnippet(errMsg, 240),
                        output: {
                            seat: seatLabel,
                            provider: String(currentTarget.provider),
                            model: targetModel,
                            attempt,
                            outcome: 'error',
                            elapsedMs: attemptDurationMs,
                            errorType: attemptErrorType,
                            failover: isFallback,
                            reason: failoverReason,
                            httpStatus,
                            errorMessage: attemptErrorMessage,
                            ...(attemptErrorBody ? { errorBody: attemptErrorBody } : {}),
                            earlierProviderOrModelAnswered: Boolean(earlierProviderOrModelAnswer),
                            earlierProviderOrModelAnswer,
                            inFlightSeatCalls: attemptInFlightAtFailure,
                            inFlightProviderCalls: attemptInFlightProviderCalls ?? seatCallTracker.inFlightCount(String(currentTarget.provider)),
                            ...(extractAttemptTokenFields(err, attemptTokenUsage) || {})
                        },
                        durationMs: attemptDurationMs
                    };
                    if (!err?.adapterTimeoutReported) {
                        context.addEvent(failedAttemptEvent);
                        SwarmTracer.getInstance().logEvent(failedAttemptEvent);
                    }

                    if (err instanceof SeatContentFitError || errMsg.includes('seat_content_unfit_for_model')) {
                        lastFailedProvider = String(currentTarget.provider);
                        lastFailedModel = targetModel;
                        lastError = err instanceof Error ? err : new Error(errMsg);
                        if (capacityChainActive) {
                            recordProviderFailure({
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                status: null,
                                attempt,
                                kind: 'unfit',
                                reason: errMsg
                            });
                        }
                        break;
                    }
                    const isLimiterSkip = errMsg.includes('[LIMITER_SKIP]');
                    const isRateLimit429 =
                        !isBadOutputFailure && (
                            httpStatus === 429 ||
                            errMsg.includes('429') ||
                            errMsg.includes('RATE_LIMIT') ||
                            errLower.includes('rate limit') ||
                            errLower.includes('quota') ||
                            errMsg.includes('RESOURCE_EXHAUSTED')
                        );

                    const isTransientRateLimitOrSkip = isCapacityFailure || isRateLimit429 || isLimiterSkip;

                    const effectiveDisableFallback = Boolean(
                        this.disableFallback ||
                        config?.disableFallback ||
                        (config as any)?.disableFallback
                    );

                    // Never disable provider fallbacks on transient rate limits (429) or limiter skips even if disableFallback is toggled
                    if (effectiveDisableFallback && !isTransientRateLimitOrSkip) {
                        targetIdx = targetChain.length;
                        break;
                    }

                    const isQuotaExhausted =
                        !isBadOutputFailure && (
                            errMsg.includes('RESOURCE_EXHAUSTED') ||
                            errLower.includes('quota') ||
                            ((httpStatus === 429 || errMsg.includes('429')) && errLower.includes('quota'))
                        );

                    const isFailoverEligible =
                        isCapacityFailure ||
                        isTransientRateLimitOrSkip ||
                        isParseFailure ||
                        (httpStatus !== null && httpStatus >= 500) ||
                        errMsg.includes('EMPTY_COMPLETION') ||
                        errMsg.includes('503') ||
                        errMsg.includes('502') ||
                        errMsg.includes('504') ||
                        errMsg.includes('500') ||
                        errMsg.includes('SERVER_ERROR') ||
                        errMsg.includes('401') ||
                        errMsg.includes('402') ||
                        errMsg.includes('403') ||
                        errMsg.includes('model_decommissioned') ||
                        errLower.includes('timeout') ||
                        errLower.includes('timed out') || // provider adapters emit "[TIMEOUT] ... timed out after Nms"
                        errLower.includes('tool choice') ||
                        errLower.includes('tool_use_failed') ||
                        errLower.includes('high traffic') ||
                        errLower.includes('overloaded') ||
                        errLower.includes('unavailable') ||
                        errLower.includes('capacity') ||
                        errLower.includes('econnreset') ||
                        errLower.includes('fetch failed');

                    const billingErrorInfo = isBadOutputFailure
                        ? { match: false, status: null, scope: null, reason: '' }
                        : isBillingOrAuthError(err);
                    const isTimeout =
                        !isBadOutputFailure && (
                            errLower.includes('timeout') ||
                            errLower.includes('timed out') ||
                            err?.name === 'AbortError'
                        );
                    // Timeouts never open a 10-minute model cooldown. Retry/failover handles them;
                    // cooldowns stay scoped to rate-limit/overload/billing failures.
                    if (isTimeout) {
                        console.warn(`[${this.role}][${currentTarget.provider}] ${targetModel} timed out after ${attemptDurationMs}ms; failing over without model cooldown`);
                    }
                    const isFatal =
                        !isBadOutputFailure && (
                            billingErrorInfo.match ||
                            httpStatus === 400 ||
                        httpStatus === 401 ||
                        httpStatus === 402 ||
                        httpStatus === 403 ||
                        httpStatus === 404 ||
                        errMsg.includes('404') ||
                        errMsg.includes('NOT_FOUND') ||
                        errMsg.includes('400') ||
                        errMsg.includes('401') ||
                        errMsg.includes('402') ||
                        errMsg.includes('403') ||
                        errMsg.includes('model_decommissioned') ||
                        errLower.includes('api key not valid') ||
                        errLower.includes('invalid api key') ||
                        errLower.includes('not found') ||
                            errLower.includes('does not exist') ||
                            errLower.includes('unsupported model')
                        );

                    if (billingErrorInfo.match && !(currentTarget.provider === 'gemini' && /free_tier/i.test(errMsg) && /\blimit\s*:\s*0\b/i.test(errMsg))) {
                        globalProviderLimiter.recordFailure(
                            String(currentTarget.provider),
                            targetModel,
                            errMsg,
                            true
                        );
                    }

                    const findUsableLaterFallback = (predicate: (cand: ProviderCredential) => boolean): number => {
                        for (let j = targetIdx + 1; j < targetChain.length; j++) {
                            const cand = targetChain[j];
                            if (!cand || !predicate(cand)) continue;
                            const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                            if (isModelDead(String(cand.provider), candModel)) continue;
                            if (globalProviderLimiter.getSkipReason(String(cand.provider), candModel)) continue;
                            return j;
                        }
                        return -1;
                    };

                    // L42: one bounded Gemini timeout retry before leaving the provider
                    // (the real adapter marks its own timeout retry to avoid a double retry).
                    const isGeminiTimeout = currentTarget.provider === 'gemini' && isTimeout;
                    const hasNonGeminiFallbackLater = isGeminiTimeout && findUsableLaterFallback((cand) => cand.provider !== 'gemini') >= 0;
                    const geminiTimeoutRetriedByAdapter = Boolean((err as any)?.retryAttempted);
                    const canRetryGeminiTimeout =
                        isGeminiTimeout &&
                        !geminiTimeoutRetriedByAdapter &&
                        !geminiTimeoutRetryUsed &&
                        !config?.noRetry &&
                        !effectiveDisableFallback &&
                        attempt < maxRetries &&
                        hasNonGeminiFallbackLater;
                    if (canRetryGeminiTimeout) {
                        geminiTimeoutRetryUsed = true;
                        console.warn(`[${this.role}][gemini] ${targetModel} timed out; retrying once before failover`);
                        context.addEvent({
                            agentRole: eventRole,
                            action: 'Provider Timeout Retry',
                            modelName: `${currentTarget.provider} / ${targetModel}`,
                            prompt: `Retrying Gemini once after timeout: ${errorSnippet}`,
                            durationMs: attemptDurationMs,
                            output: {
                                provider: String(currentTarget.provider),
                                model: targetModel,
                                attempt,
                                reason: 'timeout_retry'
                            }
                        });
                        continue;
                    }

                    const isProjectWideGeminiFailure =
                        !isBadOutputFailure && currentTarget.provider === 'gemini' && isGeminiProjectWideFailure(err);
                    const skipGeminiAfterTimeout =
                        isGeminiTimeout &&
                        hasNonGeminiFallbackLater &&
                        (geminiTimeoutRetriedByAdapter || geminiTimeoutRetryUsed);
                    const skipGeminiSiblings = isProjectWideGeminiFailure || skipGeminiAfterTimeout;
                    if (isProjectWideGeminiFailure && httpStatus !== 401 && httpStatus !== 402 && httpStatus !== 403) {
                        // Auth/billing already set a run-scoped cooldown via recordFailure; never add a timed retry path.
                        globalProviderLimiter.openProviderCooldown(
                            'gemini',
                            MODEL_COOLDOWN_MS,
                            `gemini_project_wide_error (${httpStatus ?? 'unknown'}): ${errorSnippet}`
                        );
                    }

                    const hasNextProvider = targetIdx < targetChain.length - 1;

                    if ((isFatal || isLimiterSkip || isTimeout) && !hasNextProvider) {
                        break; // Fatal error, limiter skip, or timeout: zero retry on same target
                    }
                    if (isCapacityFailure && !hasNextProvider) {
                        break; // 429/quota is provider capacity: no in-place retry without a backup
                    }

                    // If eligible for failover and a backup provider is ready, failover immediately without waiting
                    if ((isFailoverEligible || isFatal || isTimeout || isTransientRateLimitOrSkip || attempt === maxRetries) && hasNextProvider) {
                        let realFallback: typeof currentTarget | undefined;
                        let realFallbackIdx = -1;
                        for (let j = targetIdx + 1; j < targetChain.length; j++) {
                            const cand = targetChain[j];
                            if (cand === undefined) continue;
                            if (skipGeminiSiblings && cand.provider === 'gemini') continue;
                            const candModel = resolveTargetModelName(cand, String(this.provider), this.modelName);
                            if (isSeatModelFailed(context, seatLabel, String(cand.provider), candModel)) continue;
                            if (isModelDead(String(cand.provider), candModel)) continue;
                            const candHasFastBackup = hasHealthyFastAlternative(
                                targetChain,
                                j,
                                String(this.provider),
                                this.modelName,
                                targetPrompt,
                                targetSystemInstruction,
                                config?.groqMode,
                                isCriticRole,
                                this.id || this.role
                            );
                            const candMaxWait = candHasFastBackup
                                ? Math.min(baseMaxBudgetWait, FAILOVER_MAX_TPM_WAIT_MS)
                                : baseMaxBudgetWait;
                            if (checkTargetLimits(cand, this.modelName, targetPrompt, targetSystemInstruction, candMaxWait, config?.groqMode, String(this.provider), isCriticRole, this.id || this.role).ok) {
                                realFallback = cand;
                                realFallbackIdx = j;
                                break;
                            }
                        }
                        if (realFallback) {
                            const fallbackModel = resolveTargetModelName(realFallback, String(this.provider), this.modelName);
                            recordRunDebugFailover(
                                (context as any)?.id,
                                this.role,
                                String(realFallback.provider),
                                seatBudget(String(realFallback.provider)).maxPromptChars
                            );
                            context.addEvent({
                                agentRole: eventRole,
                                action: 'Provider Failover Triggered',
                                modelName: `${currentTarget.provider} -> ${realFallback.provider}`,
                                prompt: `Cascading to backup provider due to error: ${errorSnippet}`,
                                durationMs: attemptDurationMs,
                                output: {
                                    fromProvider: String(currentTarget.provider),
                                    fromModel: targetModel,
                                    toProvider: String(realFallback.provider),
                                    toModel: fallbackModel,
                                    failedProvider: currentTarget.provider,
                                    failedModel: targetModel,
                                    fallbackProvider: realFallback.provider,
                                    fallbackModel,
                                    status: httpStatus,
                                    errorSnippet,
                                    reason: failoverReason,
                                    ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                                    durationMs: attemptDurationMs
                                },
                                failover: {
                                    fromProvider: String(currentTarget.provider),
                                    fromModel: targetModel,
                                    toProvider: String(realFallback.provider),
                                    toModel: fallbackModel,
                                    status: httpStatus,
                                    errorSnippet,
                                    reason: failoverReason,
                                    ...(namedProviderFailureReason ? { providerFailureReason: namedProviderFailureReason } : {}),
                                    durationMs: attemptDurationMs
                                }
                            });
                            // S3.1: Jump directly to the chosen non-Gemini fallback in 1 hop
                            if (skipGeminiSiblings && realFallbackIdx > targetIdx + 1) {
                                targetIdx = realFallbackIdx - 1;
                            }
                        } else if (skipGeminiSiblings) {
                            // No non-Gemini fallback available; skip remaining Gemini siblings so loop exits cleanly
                            let lastSkippedIdx = targetIdx;
                            while (lastSkippedIdx + 1 < targetChain.length) {
                                const nextTarget = targetChain[lastSkippedIdx + 1];
                                if (nextTarget === undefined || nextTarget.provider !== 'gemini') break;
                                lastSkippedIdx += 1;
                            }
                            targetIdx = lastSkippedIdx;
                        }
                        break; // Exit retry loop to advance to next target in chain
                    }

                    // A MAX_TOKENS or EMPTY_COMPLETION model is never retried on the same seat/model.
                    if (isSeatModelCapFailure) {
                        break;
                    }

                    // Quota exhaustion won't recover in seconds — surface immediately if no fallback
                    if (isQuotaExhausted && !hasNextProvider) {
                        break;
                    }

                    if (attempt < maxRetries) {
                        await new Promise(resolve => setTimeout(resolve, 2000 * Math.pow(2, attempt - 1)));
                    }
                }
            }
        }

        const durationMs = Date.now() - startTime;
        const allProvidersExhausted =
            capacityFailures.length > 0 &&
            capacityFailures.some((failure) => failure.kind === 'capacity') &&
            !nonCapacityFailureSeen;
        if (allProvidersExhausted) {
            const reasonSummary = capacityFailures
                .map((failure) => `${failure.provider}/${failure.model || 'default'} status=${failure.status ?? 'none'} attempt=${failure.attempt} ${failure.kind}: ${failure.reason}`)
                .join(' | ');
            const exhaustedMessage = `${ALL_PROVIDERS_EXHAUSTED_OUTCOME}: seat=${seatLabel} every provider failed or was unavailable: ${reasonSummary}`;
            const exhaustedError = lastError && typeof lastError === 'object' ? lastError : new Error(exhaustedMessage);
            exhaustedError.outcome = ALL_PROVIDERS_EXHAUSTED_OUTCOME;
            exhaustedError.providerFailures = capacityFailures;
            exhaustedError.message = exhaustedMessage;
            lastError = exhaustedError;
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${lastFailedProvider} / ${lastFailedModel}`,
                prompt: exhaustedMessage,
                output: {
                    outcome: ALL_PROVIDERS_EXHAUSTED_OUTCOME,
                    seat: seatLabel,
                    providerFailures: capacityFailures,
                    lastFailedProvider,
                    lastFailedModel
                },
                durationMs
            });
            console.warn(`[ProviderCapacity] seat=${seatLabel} provider=chain model=multiple status=${capacityFailures.find((f) => f.kind === 'capacity')?.status ?? 'none'} attempt=${capacityFailures[0]?.attempt ?? 1} outcome=${ALL_PROVIDERS_EXHAUSTED_OUTCOME} answeredBy=none reasons=${JSON.stringify(reasonSummary)}`);
        }
        const removedProviders = Array.from(removedProvidersSeen);
        if (removedProviders.length > 0) {
            context.addEvent({
                agentRole: eventRole,
                action: 'Provider Chain Exhausted',
                modelName: `${lastFailedProvider} / ${lastFailedModel}`,
                prompt: 'Provider chain exhausted with no remaining provider target.',
                output: {
                    outcome: NO_REMAINING_PROVIDER_OUTCOME,
                    removedProviders,
                    remainingProviders: 0,
                    lastFailedProvider,
                    lastFailedModel
                },
                durationMs
            });
        }
        const errorEvent = {
            agentRole: eventRole,
            action: 'Failed execution',
            modelName: `${lastFailedProvider} / ${lastFailedModel}`,
            prompt,
            error: lastError?.stack || lastError?.message || String(lastError),
            ...(removedProviders.length > 0 ? { output: { outcome: NO_REMAINING_PROVIDER_OUTCOME, removedProviders } } : {}),
            durationMs
        };
        context.addEvent(errorEvent);
        SwarmTracer.getInstance().logEvent(errorEvent);

        if (lastError && typeof lastError === 'object' && removedProviders.length > 0) {
            (lastError as any).outcome = (lastError as any).outcome || NO_REMAINING_PROVIDER_OUTCOME;
            if (!/no_remaining_provider/.test(String((lastError as any).message || ''))) {
                (lastError as any).message = `${(lastError as any).message || 'provider chain exhausted'} [${NO_REMAINING_PROVIDER_OUTCOME}]`;
            }
        }

        if (activeAnalystTargets) activeAnalystTargets.delete(selfSeatKey);
        throw lastError || new Error(`${NO_REMAINING_PROVIDER_OUTCOME}: provider chain exhausted`);
    }
}
