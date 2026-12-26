import type { AdapterTimeoutAttemptDiagnostic, ProviderAdapter, ProviderCallOptions } from '../types.ts';
import { globalTelemetryCollector, extractTokenUsage, estimateTokens } from '../telemetry.ts';
import { isBlockedBuiltinTool } from '../tools/blockedBuiltin.ts';

export type { ProviderAdapter, ProviderCallOptions };

export const BILLING_PREFLIGHT_ROLE = 'billing-preflight';
export const BILLING_PREFLIGHT_PROMPT = 'Reply with the single word ok.';
export const BILLING_PREFLIGHT_MAX_TOKENS = 8;
export const BILLING_PREFLIGHT_TIMEOUT_MS = 6000;

/** Small real-call options used to prove provider billing eligibility before seat selection. */
export function buildBillingPreflightCallOptions(options: ProviderCallOptions): ProviderCallOptions {
    return {
        ...options,
        prompt: BILLING_PREFLIGHT_PROMPT,
        role: BILLING_PREFLIGHT_ROLE,
        timeoutMs: Math.min(options.timeoutMs || BILLING_PREFLIGHT_TIMEOUT_MS, BILLING_PREFLIGHT_TIMEOUT_MS),
        config: {
            ...(options.config || {}),
            maxTokens: BILLING_PREFLIGHT_MAX_TOKENS,
            maxTokensCap: BILLING_PREFLIGHT_MAX_TOKENS,
            responseMimeType: 'text/plain',
            groqMode: 'chat',
            reasoning: { enabled: false, exclude: true },
            reasoning_effort: 'low',
            reasoningEffort: 'low',
            temperature: 0,
            bypassCache: true,
            tools: undefined,
            toolRegistry: undefined,
        },
    };
}

function timeoutStatusOf(value: unknown): number | null {
    const num = typeof value === 'string' && /^\d{3}$/.test(value.trim()) ? Number(value.trim()) : value;
    return typeof num === 'number' && Number.isFinite(num) && num >= 100 && num <= 599 ? Math.round(num) : null;
}

function extractTimeoutStatus(err: any): number | null {
    if (err && typeof err === 'object') {
        const direct = timeoutStatusOf(err.status ?? err.statusCode ?? err.code ?? err.response?.status);
        if (direct !== null) return direct;
    }
    const msg = typeof err === 'string' ? err : String(err?.message || err || '');
    const tagged = msg.match(/(?:RATE_LIMIT_|SERVER_ERROR_|HTTP\s+|status[=:\s]+|API Error\s*\()([1-5]\d{2})\b/i);
    if (tagged) return Number(tagged[1]);
    const generic = msg.match(/\b(408|500|502|503|504)\b/);
    return generic ? Number(generic[1]) : null;
}

function redactTimeoutText(value: unknown, maxLen: number): string | undefined {
    if (value === undefined || value === null) return undefined;
    let raw: string;
    if (typeof value === 'string') {
        raw = value;
    } else {
        try {
            raw = JSON.stringify(value);
        } catch {
            raw = String(value);
        }
    }
    const redacted = raw
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
        .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s'"]+/gi, '$1[REDACTED]')
        .replace(/\b(?:AIza[0-9A-Za-z_-]{8,}|gsk_[0-9A-Za-z_-]{8,}|sk-(?:or-v1-)?[0-9A-Za-z_-]{8,}|ghp_[0-9A-Za-z_-]{8,}|nvapi-[0-9A-Za-z_-]{8,})\b/g, '[REDACTED]')
        .replace(/\s+/g, ' ')
        .trim();
    if (!redacted) return undefined;
    return redacted.length <= maxLen ? redacted : `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

function extractTimeoutBody(err: any): string | undefined {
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
        err?.cause?.body
    ];
    for (const candidate of candidates) {
        const text = redactTimeoutText(candidate, 240);
        if (text) return text;
    }
    return undefined;
}

function timeoutTokenNumber(raw: unknown): number | undefined {
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : undefined;
}

/** Records one timed-out attempt (including an adapter-internal retry) for run diagnostics. */
export function reportAdapterTimeoutAttempt(
    options: ProviderCallOptions,
    params: {
        provider: string;
        model?: string;
        elapsedMs: number;
        error?: unknown;
        status?: number | null;
        body?: string;
        tokenUsage?: { promptTokens?: number; completionTokens?: number; reasoningTokens?: number; totalTokens?: number };
    }
): boolean {
    const err: any = params.error;
    const provider = String(params.provider || '').trim() || 'unknown';
    const model = String(params.model || options.modelName || '').trim() || 'unknown';
    const elapsedRaw = Number(params.elapsedMs);
    const elapsedMs = Number.isFinite(elapsedRaw) ? Math.max(0, Math.round(elapsedRaw)) : 0;
    const httpStatus = timeoutStatusOf(params.status) ?? extractTimeoutStatus(err);
    const errorMessage = redactTimeoutText(err?.message ?? (typeof err === 'string' ? err : undefined), 400);
    const errorBody = redactTimeoutText(params.body, 240) ?? extractTimeoutBody(err);
    const fullPrompt = options.systemInstruction
        ? `${options.systemInstruction}\n${options.prompt || ''}`
        : String(options.prompt || '');
    const promptChars = fullPrompt.length;
    const estimatedPromptTokens = estimateTokens(fullPrompt);
    const tokenSource = params.tokenUsage ?? err?.tokenUsage ?? err?.usage ?? err?.usageMetadata;
    const promptTokens = timeoutTokenNumber(
        tokenSource?.promptTokens ?? tokenSource?.prompt_tokens ?? tokenSource?.promptTokenCount ?? err?.promptTokens
    );
    const completionTokens = timeoutTokenNumber(
        tokenSource?.completionTokens ?? tokenSource?.completion_tokens ?? tokenSource?.candidatesTokenCount ?? err?.completionTokens
    );
    const reasoningTokens = timeoutTokenNumber(
        tokenSource?.reasoningTokens ?? tokenSource?.reasoning_tokens ?? tokenSource?.completion_tokens_details?.reasoning_tokens ?? err?.reasoningTokens
    );
    const totalTokens = timeoutTokenNumber(tokenSource?.totalTokens ?? tokenSource?.total_tokens ?? err?.totalTokens)
        ?? (promptTokens !== undefined || completionTokens !== undefined
            ? (promptTokens ?? 0) + (completionTokens ?? 0)
            : undefined);
    const diagnostic: AdapterTimeoutAttemptDiagnostic = {
        provider,
        model,
        elapsedMs,
        errorType: 'timeout',
        httpStatus,
        ...(errorMessage ? { errorMessage } : {}),
        ...(errorBody ? { errorBody } : {}),
        ...(promptChars > 0 ? { promptChars } : {}),
        ...(estimatedPromptTokens > 0 ? { estimatedPromptTokens } : {}),
        ...(promptTokens !== undefined ? { promptTokens } : {}),
        ...(completionTokens !== undefined ? { completionTokens } : {}),
        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {})
    };
    const callback = options.onTimeoutAttempt;
    if (!callback) return false;
    try {
        callback(diagnostic);
    } catch {
        // Diagnostics must never break a provider call.
    }
    return true;
}

/**
 * One-line request-shape log for each seat attempt. Uses provider-returned
 * prompt tokens when present, or a local estimate when the attempt times out.
 */
export function formatSeatShapeLog(input: {
    seat: string;
    provider?: string;
    model: string;
    thinkingLevel?: string;
    visibleCap?: number;
    wireCap?: number;
    promptTokens: number;
    tools: number;
    toolSchemaChars: number;
    maxTokens: number;
    stream: boolean;
    finishReason?: string;
    completionTokens?: number | null;
    thoughtsTokenCount?: number | null;
    ttftMs?: number | null;
    firstVisibleMs?: number | null;
    thinkingTokens?: number | null;
    visibleTokens?: number | null;
    thinkingTokPerSec?: number | null;
    stopTrigger?: string | null;
}): string {
    const num = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
    const tokenValue = (value: number | null | undefined) => (value === null || value === undefined ? 'unknown' : num(value));
    const rateValue = (value: number | null | undefined) =>
        (value === null || value === undefined || !Number.isFinite(value) ? 'unknown' : String(Math.round(value * 100) / 100));
    const finishReason = String(input.finishReason || 'unknown').trim().replace(/\s+/g, '_') || 'unknown';
    const stopTrigger = String(input.stopTrigger || 'unknown').trim().replace(/\s+/g, '_') || 'unknown';
    const wireCap = num(input.wireCap ?? input.maxTokens);
    return `[seat-shape] seat=${input.seat || 'unknown'} provider=${input.provider || 'unknown'} model=${input.model || 'unknown'} thinkingLevel=${input.thinkingLevel || 'medium'} visibleCap=${num(input.visibleCap ?? 0)} wireCap=${wireCap} promptTokens=${num(input.promptTokens)} tools=${num(input.tools)} toolSchemaChars=${num(input.toolSchemaChars)} maxTokens=${wireCap} stream=${input.stream ? 'true' : 'false'} finishReason=${finishReason} completionTokens=${tokenValue(input.completionTokens)} thoughtsTokenCount=${tokenValue(input.thoughtsTokenCount)} ttftMs=${tokenValue(input.ttftMs)} firstVisibleMs=${tokenValue(input.firstVisibleMs)} thinkingTokens=${tokenValue(input.thinkingTokens ?? input.thoughtsTokenCount)} visibleTokens=${tokenValue(input.visibleTokens)} thinkingTokPerSec=${rateValue(input.thinkingTokPerSec)} stopTrigger=${stopTrigger}`;
}

export function buildStandardMessages(options: ProviderCallOptions): any[] {
    const messages: any[] = [];
    if (options.systemInstruction) {
        messages.push({ role: 'system', content: options.systemInstruction });
    }
    messages.push({ role: 'user', content: options.prompt });
    return messages;
}

/**
 * Strips redundant prefixes ('Bearer ', 'Token '), backticks, quotes, and whitespace from API keys.
 */
export function cleanToken(key: string | undefined | null): string {
    if (!key || typeof key !== 'string') return '';
    return key
        .replace(/^(?:Bearer\s*:?|Token\s*:?)+/i, '')
        .replace(/["'`<>]/g, '')
        .trim();
}

/**
 * Known reasoning models that emit raw thoughts/reasoning traces when JSON mode is forced.
 * For these models, forcing response_format: { type: 'json_object' } can cause server-side 400
 * validation failures or corrupted output; freeform generation with repair extraction is safer.
 */
export const KNOWN_REASONING_MODELS = new Set<string>([
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    'deepseek-ai/deepseek-r1',
    'deepseek-r1',
    'deepseek-reasoner'
]);

export function isKnownReasoningModel(modelName: string | undefined): boolean {
    if (!modelName) return false;
    const lower = modelName.toLowerCase().trim();
    if (KNOWN_REASONING_MODELS.has(lower)) return true;
    return lower.endsWith('-reasoning') || lower.includes('/deepseek-r1');
}

/**
 * Scans a string for all balanced JSON structures (objects or arrays) that parse
 * cleanly via JSON.parse, returning the largest (longest) valid JSON substring found.
 * Handles nested braces and strings with escaped quotes.
 */
export function extractLargestValidJson(text: string): string | null {
    if (!text || typeof text !== 'string') return null;

    let longestJson: string | null = null;

    for (let i = 0; i < text.length; i++) {
        const openChar = text[i];
        if (openChar !== '{' && openChar !== '[') continue;
        const closeChar = openChar === '{' ? '}' : ']';
        let depth = 0;
        let inString = false;
        let escape = false;

        for (let j = i; j < text.length; j++) {
            const ch = text[j];
            if (escape) {
                escape = false;
                continue;
            }
            if (ch === '\\' && inString) {
                escape = true;
                continue;
            }
            if (ch === '"') {
                inString = !inString;
                continue;
            }
            if (!inString) {
                if (ch === openChar) {
                    depth++;
                } else if (ch === closeChar) {
                    depth--;
                    if (depth === 0) {
                        const candidate = text.substring(i, j + 1);
                        try {
                            JSON.parse(candidate);
                            if (!longestJson || candidate.length > longestJson.length) {
                                longestJson = candidate;
                            }
                        } catch {
                            // not valid JSON, keep looking
                        }
                    }
                }
            }
        }
    }

    return longestJson;
}

/**
 * Sanitizes model outputs:
 * 1. Strips all reasoning traces (<think>, <thought>, <reasoning>, [THOUGHT]) emitted by reasoning models.
 * 2. Recovers from truncated unclosed reasoning tags.
 * 3. Strips markdown code blocks.
 * 4. Extracts clean JSON object or array substring if requested (resilient against reasoning noise).
 */
export function sanitizeModelOutput(raw: string, isJson: boolean = false): string {
    if (!raw || typeof raw !== 'string') return '';

    // 1. Universal reasoning tag sanitization (DeepSeek R1, LLaMA 3.3, Qwen, etc.)
    let text = raw
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
        .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
        .replace(/\[THOUGHT\][\s\S]*?\[\/THOUGHT\]/gi, '');

    // 2. Handle unclosed reasoning tags if model output was truncated mid-reasoning
    for (const tag of ['<think>', '<thought>', '<reasoning>', '[THOUGHT]']) {
        const tagIdx = text.toLowerCase().indexOf(tag.toLowerCase());
        if (tagIdx !== -1) {
            const containerIdx = text.slice(tagIdx).search(/[{\[]/);
            if (containerIdx !== -1) {
                text = text.substring(0, tagIdx) + text.substring(tagIdx + containerIdx);
            } else {
                text = text.substring(0, tagIdx);
            }
        }
    }

    text = text.trim();
    if (!isJson) return text;

    // 3. Strip outer markdown fences
    text = text.replace(/^```(?:json|javascript|js|jsonc)?\s*/i, '');
    text = text.replace(/\s*```$/i, '');
    text = text.replace(/```(?:json|javascript|js|jsonc)?/gi, '').trim();

    // 4. Try extracting the largest valid balanced JSON substring (strips leading/trailing reasoning prose)
    const validJson = extractLargestValidJson(text);
    if (validJson) {
        return validJson;
    }

    // 5. Fallback: Locate outer JSON container boundary (for partial/truncated JSON repair downstream)
    const firstObj = text.indexOf('{');
    const firstArr = text.indexOf('[');

    if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
        const lastObj = text.lastIndexOf('}');
        if (lastObj !== -1 && lastObj >= firstObj) {
            return text.substring(firstObj, lastObj + 1);
        }
    } else if (firstArr !== -1) {
        const lastArr = text.lastIndexOf(']');
        if (lastArr !== -1 && lastArr >= firstArr) {
            return text.substring(firstArr, lastArr + 1);
        }
    }

    return text;
}

/**
 * Parses a standard chat completion response, extracts token usage, records telemetry,
 * and returns the sanitized model output.
 */
export function parseStandardResponse(
    data: any,
    providerName: string,
    options: ProviderCallOptions,
    isJson: boolean,
    effectiveModel?: string,
    durationMs?: number
): string {
    const message = data?.choices?.[0]?.message || {};
    const rawContent = message.content || '';
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const legacyFunctionCall = message.function_call;
    const modelToRecord = effectiveModel || options.modelName;

    const serializeToolCall = (toolCall: any): string | null => {
        if (!toolCall) return null;
        const fn = toolCall.function || toolCall;
        const toolName = typeof fn.name === 'string' ? fn.name : (toolCall.name || null);
        if (!toolName || isBlockedBuiltinTool(toolName)) return null;

        let parsedArgs: any = {};
        if (typeof fn.arguments === 'string') {
            try {
                parsedArgs = JSON.parse(fn.arguments);
            } catch {
                parsedArgs = { raw: fn.arguments };
            }
        } else if (fn.arguments && typeof fn.arguments === 'object') {
            parsedArgs = fn.arguments;
        }

        return `[TOOL_CALL:${JSON.stringify({ tool: toolName, parameters: parsedArgs })}]`;
    };

    const serializedToolOutput = toolCalls.length > 0
        ? toolCalls.map(serializeToolCall).filter(Boolean).join('\n')
        : (legacyFunctionCall ? serializeToolCall(legacyFunctionCall) || '' : '');
    const outputText = serializedToolOutput || rawContent;

    if (durationMs !== undefined) {
        globalTelemetryCollector.recordModelLatency(durationMs);
    }

    // Record token usage
    const tokens = extractTokenUsage(data, providerName);
    if (tokens) {
        globalTelemetryCollector.recordTokenUsage({
            promptTokens: tokens.promptTokens,
            completionTokens: tokens.completionTokens,
            provider: providerName,
            model: modelToRecord
        });
        options.onTokenUsage?.({
            promptTokens: tokens.promptTokens,
            completionTokens: tokens.completionTokens,
            ...(tokens.reasoningTokens !== undefined ? { reasoningTokens: tokens.reasoningTokens } : {}),
            totalTokens: tokens.promptTokens + tokens.completionTokens
        });
    } else {
        const promptTokens = estimateTokens(options.prompt + (options.systemInstruction || ''));
        const completionTokens = estimateTokens(outputText);
        globalTelemetryCollector.recordTokenUsage({
            promptTokens,
            completionTokens,
            provider: providerName,
            model: modelToRecord
        });
    }

    const finishReasonRaw = data?.choices?.[0]?.finish_reason;
    const finishReason = finishReasonRaw ?? 'unknown';
    const completionTokens = data?.usage?.completion_tokens ?? 'unknown';
    const reasoningTokens = data?.usage?.completion_tokens_details?.reasoning_tokens ?? 'unknown';
    const sanitizedOutput = sanitizeModelOutput(outputText, isJson);
    // EOF without a provider finish reason is an incomplete stream. Reject it unless
    // the visible payload is already a complete, parseable JSON document.
    if (/incomplete_stream/i.test(String(finishReason))) {
        let completeJson = false;
        if (sanitizedOutput.trim()) {
            try {
                JSON.parse(sanitizedOutput);
                completeJson = true;
            } catch {
                completeJson = false;
            }
        }
        if (!completeJson) {
            const rawSnippet = (sanitizedOutput || outputText || '[INCOMPLETE_STREAM]').replace(/\s+/g, ' ').slice(0, 120);
            const incompleteErr: any = new Error(
                `[PARSE_FAILED:incomplete_stream] ${providerName}/${modelToRecord} stream ended without a finish_reason completion_tokens=${completionTokens} reasoning_tokens=${reasoningTokens}: ${rawSnippet}`
            );
            incompleteErr.parseFailed = true;
            incompleteErr.truncatedJson = true;
            incompleteErr.reason = 'incomplete_stream';
            incompleteErr.finishReason = String(finishReason);
            incompleteErr.completionTokens = completionTokens;
            incompleteErr.reasoningTokens = reasoningTokens;
            incompleteErr.rawSnippet = rawSnippet;
            throw incompleteErr;
        }
    }
    // A reasoning model can spend the whole max_tokens budget on hidden thinking and
    // still return finish_reason=length. That is a distinct failure from a blank reply:
    // the completion ceiling was reached with zero visible content.
    const isLengthFinish = /length/i.test(String(finishReason));
    if (!sanitizedOutput.trim()) {
        if (isLengthFinish) {
            const reasoningErr: any = new Error(
                `[EMPTY_REASONING] ${providerName}/${modelToRecord} finish_reason=${finishReason} completion_tokens=${completionTokens} reasoning_tokens=${reasoningTokens}`
            );
            reasoningErr.reason = 'reasoning_exhausted';
            reasoningErr.finishReason = String(finishReason);
            reasoningErr.completionTokens = completionTokens;
            reasoningErr.reasoningTokens = reasoningTokens;
            reasoningErr.emptyAtLength = true;
            throw reasoningErr;
        }
        const emptyErr: any = new Error(
            `[EMPTY_COMPLETION] ${providerName}/${modelToRecord} finish_reason=${finishReason} completion_tokens=${completionTokens} reasoning_tokens=${reasoningTokens}`
        );
        emptyErr.finishReason = String(finishReason);
        emptyErr.completionTokens = completionTokens;
        emptyErr.reasoningTokens = reasoningTokens;
        throw emptyErr;
    }

    // Reject truncated text instead of passing it on as a valid reply (or as unstructured
    // scorecard text) so the caller retries cleanly. Complete JSON is still accepted,
    // matching the Gemini MAX_TOKENS behavior.
    const trimmedRaw = String(outputText || '').trim();
    const needsCompleteJson =
        isJson ||
        trimmedRaw.startsWith('{') ||
        trimmedRaw.startsWith('[') ||
        /quant|market|proposer|manager|critic|verifier|analyst/i.test(options.role || '');
    if (isLengthFinish && needsCompleteJson) {
        let completeJson = false;
        try {
            JSON.parse(sanitizedOutput);
            completeJson = true;
        } catch {
            completeJson = false;
        }
        if (!completeJson) {
            const rawSnippet = (sanitizedOutput || outputText || '[MAX_TOKENS]').replace(/\s+/g, ' ').slice(0, 120);
            const truncErr: any = new Error(
                `[PARSE_FAILED:max_tokens] ${providerName}/${modelToRecord} output truncated at finish_reason=${finishReason} completion_tokens=${completionTokens} reasoning_tokens=${reasoningTokens}: ${rawSnippet}`
            );
            truncErr.parseFailed = true;
            truncErr.truncatedJson = true;
            truncErr.reason = 'max_tokens';
            truncErr.finishReason = String(finishReason);
            truncErr.completionTokens = completionTokens;
            truncErr.reasoningTokens = reasoningTokens;
            truncErr.rawSnippet = rawSnippet;
            throw truncErr;
        }
    }

    return sanitizedOutput;
}
