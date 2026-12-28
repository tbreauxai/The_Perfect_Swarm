import { BILLING_PREFLIGHT_ROLE, formatSeatShapeLog, parseStandardResponse, reportAdapterTimeoutAttempt, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import { estimateTokens, extractTokenUsage } from '../telemetry.ts';
import { parseRetryAfterHeader, parseRetryAfterMs } from '../utils/httpTimeouts.ts';
import { isBlockedBuiltinTool } from '../tools/blockedBuiltin.ts';
import { isBillingOrAuthError } from './limiter.ts';
import { combineAbortSignals, combineSignals, createAbortError, throwIfAborted } from '../utils/abort.ts';
import { executeProviderCall, resolveCallPolicy } from './callExecutor.ts';
import { StreamWatchdog, isVisibleJsonComplete, visibleAnswerCapExceeded, type StreamWatchdogMetrics } from './streaming.ts';
import { recordObservedThinkingRate, resolveSeatThinkingLevel } from '../seatOutputBudget.ts';
import { resolveSeatProfile } from './profiles/registry.ts';

function makeHttpError(message: string, status: number): Error & { status: number } {
    const err = new Error(message) as Error & { status: number };
    err.status = status;
    return err;
}

export function sanitizeOpenAiTools(tools: any[]): any[] {
    if (!Array.isArray(tools)) return [];
    return tools.filter((t) => {
        if (!t || typeof t !== 'object') return false;
        const toolType = String(t.type || '').toLowerCase().trim();
        if (toolType === 'code_interpreter' || toolType === 'browser_search') return false;
        const name = t.function?.name ?? t.name ?? '';
        if (isBlockedBuiltinTool(name)) return false;
        return true;
    });
}

export interface OpenAiCompatibleConfig {
    providerName: string;
    providerLabel?: string;
    endpoint: string;
    apiKey: string;
    modelName: string;
    effectiveModel?: string;
    messages: any[];
    maxTokens: number;
    visibleAnswerCap?: number;
    temperature?: number;
    isJson: boolean;
    responseFormat?: Record<string, any>;
    timeoutMs: number;
    headers?: Record<string, string>;
    extraBody?: Record<string, any>;
    /** Replacement extra-body keys to try after a provider rejects the first extra body with HTTP 400. */
    extraBodyOn400Fallback?: Record<string, any>;
    /** Set false to force a unary request (for example Groq strict JSON schema). */
    stream?: boolean;
    tools?: any[];
    toolChoice?: any;
    retryOnTimeout?: boolean;
    aliasFallbackModel?: string;
    formatTimeoutError?: (timeoutMs: number, providerLabel: string) => string;
    format429Error?: (status: number, errorText: string, retryAfter: string | null, providerLabel: string) => string;
    format500Error?: (status: number, errorText: string, providerLabel: string) => string;
    formatGenericError?: (status: number, errorText: string, providerLabel: string) => string;
}

function trySalvageToolUseFailed(errorText: string): string | null {
    if (!errorText) return null;
    try {
        const parsed = JSON.parse(errorText);
        const errObj = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
        if (errObj?.code !== 'tool_use_failed' || typeof errObj?.failed_generation !== 'string') {
            return null;
        }
        const gen = JSON.parse(errObj.failed_generation.trim());
        if (!gen || typeof gen !== 'object' || typeof gen.name !== 'string') {
            return null;
        }
        if (!gen.arguments || typeof gen.arguments !== 'object' || Array.isArray(gen.arguments)) {
            return null;
        }
        const args = gen.arguments as Record<string, unknown>;
        if (
            gen.name.toLowerCase() === 'json' &&
            typeof args.pass === 'boolean' &&
            (typeof args.verdict === 'string' || typeof args.feedback === 'string')
        ) {
            return JSON.stringify(gen.arguments);
        }
    } catch {
        return null;
    }
    return null;
}

type OpenAiFormatMode = 'initial' | 'json_object' | 'none';

interface OpenAiCallDirective {
    useJson: boolean;
    formatMode: OpenAiFormatMode;
    model: string;
    stream: boolean;
    stripStreamOptions?: boolean;
    useExtraBodyFallback?: boolean;
}

function isStreamUnsupportedText(status: number, text: string): boolean {
    if (status < 400 || status >= 500 || status === 429) return false;
    const lower = String(text || '').toLowerCase();
    return /(?:stream(?:ing)?\b[^\n]{0,80}(?:not\s+supported|unsupported|not\s+available|not\s+allowed|unknown)|(?:unsupported|does\s+not\s+support|not\s+support)[^\n]{0,80}\bstream(?:ing)?\b)/i.test(lower);
}

/**
 * Shared executor for OpenAI-compatible REST endpoints.
 * Handles:
 * - JSON/Bearer headers and request payloads
 * - One logical-call wrapper around per-attempt request execution
 * - Normalized 429, 500, and generic error categorization
 * - Token extraction and telemetry recording via parseStandardResponse
 *
 * Retry policy (timeout, format downgrade, 429, transient 5xx, alias) lives in callExecutor.ts.
 */
export async function executeOpenAiCompatibleChat(
    options: ProviderCallOptions,
    config: OpenAiCompatibleConfig
): Promise<string> {
    const providerLabel = config.providerLabel || config.providerName;
    const effectiveModel = config.effectiveModel || options.modelName;
    const resolvedTools = sanitizeOpenAiTools(config.tools ?? options.config?.tools ?? []);
    const rawToolChoice = config.toolChoice ?? options.config?.toolChoice;
    const isToolChoiceNone = typeof rawToolChoice === 'string' && rawToolChoice.toLowerCase().trim() === 'none';
    const resolvedToolChoice = resolvedTools.length > 0
        ? (!rawToolChoice || isToolChoiceNone ? 'auto' : rawToolChoice)
        : undefined;
    const responseJsonSchema = options.config?.responseJsonSchema;
    const useStrictJsonSchema = Boolean(
        config.isJson &&
        !resolvedTools.length &&
        options.config?.strictJsonSchema &&
        responseJsonSchema &&
        typeof responseJsonSchema === 'object'
    );
    const hasSchemaResponseFormat = config.responseFormat?.type === 'json_schema';
    const supportsSchemaDowngrade = useStrictJsonSchema || hasSchemaResponseFormat;
    const buildResponseFormat = (formatMode: OpenAiFormatMode): Record<string, any> | undefined => {
        if (formatMode === 'none' || !config.isJson || resolvedTools.length) return undefined;
        if (formatMode === 'json_object') return { type: 'json_object' };
        if (config.responseFormat) return config.responseFormat;
        if (useStrictJsonSchema) {
            return {
                type: 'json_schema',
                json_schema: {
                    name: 'swarm_response',
                    strict: true,
                    schema: responseJsonSchema,
                },
            };
        }
        return { type: 'json_object' };
    };
    const notifyRequest = options.onRequest || options.config?.onProviderRequest;
    const seatId = options.agentId || options.role || 'unknown';
    const toolSchemaChars = resolvedTools.length > 0 ? JSON.stringify(resolvedTools).length : 0;
    const estimatedPromptTokens = estimateTokens(`${options.systemInstruction || ''}\n${options.prompt || ''}`);
    const logStreamPath = (model: string, path: 'stream' | 'unary' | 'unary_fallback', reason?: string): void => {
        console.warn(`[stream-path] provider=${config.providerName} model=${model} path=${path}${reason ? ` reason=${reason}` : ''}`);
    };
    const logSeatShape = (
        model: string,
        promptTokens: number,
        finishReason = 'unknown',
        thoughtsTokenCount: number | null | undefined = 0,
        completionTokens: number | null | undefined = 0,
        streamed = false,
        extras?: {
            metrics?: StreamWatchdogMetrics | null;
            stopTrigger?: string | null;
            visibleTokens?: number | null;
            thinkingTokPerSec?: number | null;
        }
    ): void => {
        if (options.role === BILLING_PREFLIGHT_ROLE) return;
        const wireCap = Number(config.maxTokens) || 0;
        console.warn(formatSeatShapeLog({
            seat: seatId,
            provider: config.providerName,
            model,
            thinkingLevel: resolveSeatThinkingLevel(options.config ?? {}, {
                provider: config.providerName,
                model,
                seat: seatId,
                role: options.role
            }),
            visibleCap: config.visibleAnswerCap ?? 0,
            wireCap,
            promptTokens,
            tools: resolvedTools.length,
            toolSchemaChars,
            maxTokens: wireCap,
            stream: streamed,
            finishReason,
            completionTokens,
            thoughtsTokenCount,
            ttftMs: extras?.metrics?.ttftMs ?? null,
            firstVisibleMs: extras?.metrics?.firstVisibleMs ?? null,
            thinkingTokens: thoughtsTokenCount,
            visibleTokens: extras?.visibleTokens ?? null,
            thinkingTokPerSec: extras?.thinkingTokPerSec ?? null,
            stopTrigger: extras?.stopTrigger ?? null
        }));
    };

    const makeRequest = async (directive: OpenAiCallDirective, extraAbortSignal?: AbortSignal): Promise<Response> => {
        throwIfAborted(options.signal);
        const sanitizedExtraBody = config.extraBody ? { ...config.extraBody } : undefined;
        if (sanitizedExtraBody && directive.useExtraBodyFallback && config.extraBodyOn400Fallback) {
            for (const [key, value] of Object.entries(config.extraBodyOn400Fallback)) {
                if (value === undefined) delete sanitizedExtraBody[key];
                else sanitizedExtraBody[key] = value;
            }
        }
        if (sanitizedExtraBody && 'tool_choice' in sanitizedExtraBody) {
            const extraTc = String(sanitizedExtraBody.tool_choice ?? '').toLowerCase().trim();
            if (resolvedTools.length === 0 || extraTc === 'none') {
                delete sanitizedExtraBody.tool_choice;
            }
        }
        const responseFormat = directive.useJson ? buildResponseFormat(directive.formatMode) : undefined;
        const bodyPayload: Record<string, any> = {
            model: directive.model,
            messages: config.messages,
            max_tokens: config.maxTokens,
            ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
            ...(responseFormat ? { response_format: responseFormat } : {}),
            ...(sanitizedExtraBody || {}),
            stream: directive.stream,
            ...(directive.stream && !directive.stripStreamOptions ? { stream_options: { include_usage: true } } : {}),
            ...(resolvedTools.length > 0 ? { tools: resolvedTools, tool_choice: resolvedToolChoice } : {})
        };
        notifyRequest?.({
            source: 'provider',
            provider: config.providerName,
            model: directive.model,
            maxTokens: config.maxTokens,
            systemPrompt: options.systemInstruction,
            userPrompt: options.prompt,
            responseFormat,
            responseJsonSchema,
            body: JSON.parse(JSON.stringify(bodyPayload)),
        });

        const headers: Record<string, string> = {
            'Authorization': `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
            'Accept': directive.stream ? 'text/event-stream, application/json' : 'application/json',
            ...(config.headers || {})
        };

        return fetch(config.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload),
            signal: combineSignals(
                combineAbortSignals(config.timeoutMs, options.signal),
                extraAbortSignal
            )
        });
    };

    const readSseResponse = async (
        response: Response,
        watchdog: StreamWatchdog,
        visibleAnswerCap: number | undefined,
        progress?: { thinkingChars: number }
    ): Promise<any> => {
        const body = response.body;
        if (!body || typeof (body as any).getReader !== 'function') {
            throw new Error(`${providerLabel} stream response has no readable body`);
        }
        const reader = (body as any).getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let content = '';
        let finishReason = '';
        let usage: any;
        let stopReason: 'json_complete' | 'visible_cap' | null = null;
        const toolCalls = new Map<number, any>();
        const STREAM_USAGE_GRACE_MS = 750;

        const processEvent = (block: string): boolean => {
            const dataLines = block
                .split('\n')
                .filter((line) => line.startsWith('data:'))
                .map((line) => line.slice(5).replace(/^ /, ''));
            if (!dataLines.length) return false;
            const payload = dataLines.join('\n').trim();
            if (!payload) return false;
            if (payload === '[DONE]') return true;
            let chunk: any;
            try {
                chunk = JSON.parse(payload);
            } catch {
                return false;
            }
            if (chunk?.error) {
                const detail = typeof chunk.error === 'string' ? chunk.error : JSON.stringify(chunk.error);
                throw new Error(`${providerLabel} stream error: ${detail}`);
            }
            if (chunk?.usage) usage = { ...(usage || {}), ...chunk.usage };
            const choice = chunk?.choices?.[0];
            if (choice?.finish_reason) finishReason = String(choice.finish_reason);
            else if (typeof chunk?.finish_reason === 'string' && chunk.finish_reason) finishReason = chunk.finish_reason;
            const appendVisible = (text: string): boolean => {
                content += text;
                watchdog.noteVisibleChunk();
                if (visibleAnswerCapExceeded(content, visibleAnswerCap)) {
                    stopReason = 'visible_cap';
                    return true;
                }
                if (isVisibleJsonComplete(content)) {
                    stopReason = 'json_complete';
                }
                return false;
            };
            if (!choice) {
                // Some Cloudflare Workers AI SSE chunks carry text in `response`.
                if (typeof chunk?.response === 'string' && chunk.response.length > 0) {
                    if (appendVisible(chunk.response)) return true;
                }
                return false;
            }
            if (stopReason) return false;
            const delta = choice.delta || choice.message || {};
            // Thinking deltas are separated from visible content and never counted
            // toward the visible answer cap. They still reset the idle timer above.
            const reasoningDelta = typeof delta.reasoning_content === 'string'
                ? delta.reasoning_content
                : (typeof delta.reasoning === 'string' ? delta.reasoning : '');
            if (reasoningDelta.length > 0) {
                watchdog.noteThoughtChunk();
                if (progress) progress.thinkingChars += reasoningDelta.length;
            }
            if (typeof delta.content === 'string' && delta.content.length > 0) {
                if (appendVisible(delta.content)) return true;
            } else if (typeof chunk?.response === 'string' && chunk.response.length > 0) {
                if (appendVisible(chunk.response)) return true;
            }
            if (Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                    const idx = typeof tc?.index === 'number' ? tc.index : 0;
                    const cur = toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
                    if (tc?.id) cur.id = tc.id;
                    if (tc?.function?.name) cur.function.name += tc.function.name;
                    if (tc?.function?.arguments) cur.function.arguments += tc.function.arguments;
                    toolCalls.set(idx, cur);
                }
            }
            return false;
        };

        const processBuffer = (flush = false): boolean => {
            buffer = buffer.replace(/\r\n/g, '\n');
            let idx: number;
            while ((idx = buffer.indexOf('\n\n')) >= 0) {
                const block = buffer.slice(0, idx);
                buffer = buffer.slice(idx + 2);
                if (processEvent(block)) return true;
            }
            if (flush && buffer.trim()) {
                const block = buffer;
                buffer = '';
                if (processEvent(block)) return true;
            }
            return false;
        };

        let reachedDone = false;
        let usageGracePromise: Promise<'grace'> | undefined;
        let usageGraceTimer: ReturnType<typeof setTimeout> | undefined;
        const startUsageGrace = (): Promise<'grace'> => {
            if (!usageGracePromise) {
                usageGracePromise = new Promise<'grace'>((resolve) => {
                    usageGraceTimer = setTimeout(() => resolve('grace'), STREAM_USAGE_GRACE_MS);
                });
            }
            return usageGracePromise;
        };
        try {
            while (!reachedDone) {
                let value: any;
                let done: boolean;
                if (stopReason === 'json_complete' && !usage) {
                    const raced = await Promise.race([
                        watchdog.race<{ value: any; done: boolean }>(reader.read()).then((result) => ({ kind: 'read' as const, ...result })),
                        startUsageGrace().then(() => ({ kind: 'grace' as const, value: undefined, done: true }))
                    ]);
                    if (raced.kind === 'grace') {
                        reachedDone = true;
                        break;
                    }
                    value = raced.value;
                    done = raced.done;
                } else {
                    const result = await watchdog.race<{ value: any; done: boolean }>(reader.read());
                    value = result.value;
                    done = result.done;
                }
                if (done) {
                    reachedDone = true;
                    processBuffer(true);
                    break;
                }
                if (value && value.length) {
                    watchdog.touch();
                    buffer += decoder.decode(value, { stream: true });
                    if (processBuffer(false)) {
                        reachedDone = true;
                        break;
                    }
                }
                if (stopReason === 'json_complete' && usage) {
                    reachedDone = true;
                    break;
                }
            }
            if (stopReason) {
                try {
                    await reader.cancel();
                } catch {
                    // The stream can already be closed by the provider.
                }
            }
        } finally {
            if (usageGraceTimer) clearTimeout(usageGraceTimer);
            watchdog.dispose();
            try {
                reader.releaseLock?.();
            } catch {
                // Ignore lock cleanup failures.
            }
        }

        const message: Record<string, any> = { content };
        if (toolCalls.size > 0) {
            message.tool_calls = [...toolCalls.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([, tc]) => tc);
        }
        const resolvedFinish = finishReason || (
            stopReason === 'visible_cap' ? 'length' : (stopReason === 'json_complete' ? 'stop' : 'incomplete_stream')
        );
        const stopTrigger = stopReason === 'visible_cap'
            ? 'visible_cap'
            : stopReason === 'json_complete'
                ? 'json_complete'
                : (finishReason ? 'finish_reason' : 'incomplete_stream');
        return {
            choices: [{ message, finish_reason: resolvedFinish }],
            ...(usage ? { usage } : {}),
            __streamMeta: {
                stopTrigger,
                visibleText: content,
                metrics: watchdog.getMetrics()
            }
        };
    };

    const isTimeoutAbort = (err: any): boolean => err?.name === 'TimeoutError' || err?.name === 'AbortError';
    const formatTimeoutMessage = (): string => config.formatTimeoutError
        ? config.formatTimeoutError(config.timeoutMs, providerLabel)
        : `[TIMEOUT] ${providerLabel} request timed out after ${config.timeoutMs}ms.`;
    const reportTimeout = (error: unknown, elapsedMs: number): boolean => reportAdapterTimeoutAttempt(options, {
        provider: config.providerName,
        model: effectiveModel,
        elapsedMs,
        error
    });

    const providerProfile = resolveSeatProfile(config.providerName, effectiveModel);
    const policy = resolveCallPolicy({
        provider: config.providerName,
        role: options.role,
        noRetry: Boolean(options.config?.noRetry),
        timeoutRetry: Boolean(config.retryOnTimeout),
        aliasFallbackModel: config.aliasFallbackModel && effectiveModel !== config.aliasFallbackModel
            ? config.aliasFallbackModel
            : undefined
    });
    if (config.stream !== false || config.extraBodyOn400Fallback) {
        policy.shapeRetry = true;
        if (policy.maxAttempts < 2) policy.maxAttempts = 2;
    }

    const runAttempt = async (directive: OpenAiCallDirective, attemptNumber: number): Promise<string> => {
        const attemptStartedAt = Date.now();
        const progress = { thinkingChars: 0 };
        const attachThinkingProgress = (err: any): void => {
            if (!err || typeof err !== 'object' || progress.thinkingChars <= 0) return;
            err.observedThinkingTokens = Math.max(1, Math.ceil(progress.thinkingChars / 4));
            err.observedAttemptMs = Math.max(1, Date.now() - attemptStartedAt);
        };
        const activeJson = directive.useJson;
        const detect400RetryField = (d: OpenAiCallDirective, text: string): string | null => {
            const lower = String(text || '').toLowerCase();
            if (d.stream && !d.stripStreamOptions && /stream_options|include_usage/.test(lower)) {
                return 'stream_options';
            }
            if (config.extraBodyOn400Fallback && !d.useExtraBodyFallback) {
                const keys = Object.keys(config.extraBodyOn400Fallback);
                const genericRejection = /unsupported|unknown|unrecognized|not permitted|extra[_ ]?(?:inputs?|fields?|keys?)|invalid[^\n]{0,40}(?:param|argument|field)/i.test(lower);
                if (keys.some((key) => lower.includes(key.toLowerCase())) || genericRejection) {
                    return keys.join(',');
                }
            }
            return null;
        };
        let response: Response;
        let attemptUsedStream = directive.stream;
        let streamAbort: AbortController | undefined;
        let watchdog: StreamWatchdog | undefined;
        if (directive.stream) {
            streamAbort = new AbortController();
            watchdog = new StreamWatchdog({
                providerLabel,
                hardTimeoutMs: config.timeoutMs,
                firstChunkTimeoutMs: providerProfile.streaming.firstChunkTimeoutMs,
                chunkIdleTimeoutMs: providerProfile.streaming.chunkIdleTimeoutMs,
                onTimeout: () => {
                    try {
                        streamAbort?.abort('stream_timeout');
                    } catch {
                        // Ignore abort hook failures.
                    }
                }
            });
        }
        const performRequest = async (
            reqDirective: OpenAiCallDirective,
            extraAbortSignal?: AbortSignal
        ): Promise<Response> => {
            try {
                const reqPromise = makeRequest(reqDirective, extraAbortSignal);
                return reqDirective.stream && watchdog ? await watchdog.race(reqPromise) : await reqPromise;
            } catch (err: any) {
                if (options.signal?.aborted) throw createAbortError('Run aborted');
                const timeoutMetrics = watchdog?.getMetrics();
                watchdog?.dispose();
                logSeatShape(reqDirective.model, estimatedPromptTokens, 'unknown', 0, 0, reqDirective.stream, {
                    metrics: timeoutMetrics,
                    stopTrigger: err?.streamTimeoutKind || 'timeout'
                });
                if (isTimeoutAbort(err) || err?.reason === 'timeout' || err?.timeoutAbort === true) {
                    attachThinkingProgress(err);
                    const attemptReported = reportTimeout(err, Date.now() - attemptStartedAt);
                    if (attemptReported) err.adapterTimeoutReported = true;
                    if (err?.streamTimeout) throw err;
                    const timeoutError: any = new Error(formatTimeoutMessage());
                    timeoutError.reason = 'timeout';
                    timeoutError.timeoutAbort = true;
                    if (attemptReported) timeoutError.adapterTimeoutReported = true;
                    throw timeoutError;
                }
                throw err;
            }
        };
        response = await performRequest(directive, streamAbort?.signal);
        if (options.onHeaders && response?.headers) options.onHeaders(response.headers);

        let streamPath: 'stream' | 'unary' | 'unary_fallback' = directive.stream ? 'stream' : 'unary';
        if (directive.stream && !response.ok && response.status >= 400 && response.status < 500 && response.status !== 429) {
            const peek = typeof (response as any).clone === 'function'
                ? await response.clone().text().catch(() => '')
                : (typeof response.text === 'function' ? await response.text().catch(() => '') : '');
            if (isStreamUnsupportedText(response.status, peek)) {
                watchdog?.dispose();
                console.warn(`[stream-fallback] ${providerLabel} ${directive.model} returned ${response.status} for stream; retrying once unary.`);
                streamPath = 'unary_fallback';
                attemptUsedStream = false;
                response = await performRequest({ ...directive, stream: false });
                if (options.onHeaders && response?.headers) options.onHeaders(response.headers);
            }
        }
        if (!response.ok) watchdog?.dispose();

        const isQuotaOrRateLimitText = (text: string): boolean =>
            /(?:^|[^0-9])429(?:[^0-9]|$)|RESOURCE_EXHAUSTED|insufficient[\s_-]*quota|quota[\s_-]*(?:exceeded|exhausted|limit|rate)|rate[\s_-]*limit|too many requests/i.test(text);

        if (!response.ok && response.status === 400 && activeJson) {
            const peekError = await response.clone().text().catch(() => '');
            // Quota/rate-limit signals are never format rejections.
            if (!isQuotaOrRateLimitText(peekError)) {
                const rejectedField = detect400RetryField(directive, peekError);
                if (rejectedField) {
                    const retryFieldError: any = makeHttpError(
                        `${providerLabel} rejected ${rejectedField} (400): ${peekError}`,
                        400
                    );
                    retryFieldError.formatRejection = true;
                    retryFieldError.retryStripField = rejectedField;
                    retryFieldError.formatErrorText = peekError;
                    throw retryFieldError;
                }
                const salvaged = trySalvageToolUseFailed(peekError);
                if (salvaged !== null) {
                    return salvaged;
                }
                const isFormatRejection = !peekError.includes('tool_use_failed') && (
                    !peekError ||
                    peekError.toLowerCase().includes('response_format') ||
                    peekError.toLowerCase().includes('format') ||
                    peekError.toLowerCase().includes('schema') ||
                    peekError.toLowerCase().includes('json')
                );
                if (isFormatRejection) {
                    const message = config.formatGenericError
                        ? config.formatGenericError(400, peekError, providerLabel)
                        : `${providerLabel} API Error (400): ${peekError}`;
                    const formatError: any = makeHttpError(message, 400);
                    formatError.formatRejection = true;
                    formatError.formatErrorText = peekError;
                    throw formatError;
                }
            }
        }

        // Billing preflight must read a literal HTTP 200 from the provider response.
        if (response.ok && response.status !== 200 && options.role === 'billing-preflight') {
            watchdog?.dispose();
            const bodyText = await response.text().catch(() => '');
            throw makeHttpError(
                `${providerLabel} billing preflight returned HTTP ${response.status} (expected 200): ${bodyText}`,
                response.status
            );
        }

        if (!response.ok) {
            const errorText = await response.text();
            if (response.status === 400) {
                const rejectedField = detect400RetryField(directive, errorText);
                if (rejectedField) {
                    const retryFieldError: any = makeHttpError(
                        `${providerLabel} rejected ${rejectedField} (400): ${errorText}`,
                        400
                    );
                    retryFieldError.formatRejection = true;
                    retryFieldError.retryStripField = rejectedField;
                    retryFieldError.formatErrorText = errorText;
                    throw retryFieldError;
                }
                const salvaged = trySalvageToolUseFailed(errorText);
                if (salvaged !== null) {
                    return salvaged;
                }
            }
            const retryAfter = response.headers?.get ? response.headers.get('retry-after') : null;

            if (response.status === 400 && isQuotaOrRateLimitText(errorText)) {
                const err = config.format429Error
                    ? makeHttpError(config.format429Error(429, errorText, retryAfter, providerLabel), 429)
                    : makeHttpError(`[RATE_LIMIT_429] ${providerLabel} quota error: ${errorText}`, 429);
                throw err;
            }

            if (response.status === 429) {
                const billingCheck = isBillingOrAuthError({ status: 429, message: errorText });
                let retryAfterMs: number | null = null;
                if (!billingCheck.match) {
                    const rawHeader = response.headers?.get
                        ? (response.headers.get('retry-after') || response.headers.get('x-ratelimit-reset'))
                        : (response.headers as any)?.['retry-after'];
                    let parsedMs = parseRetryAfterHeader(rawHeader);
                    if (parsedMs === null) {
                        parsedMs = parseRetryAfterMs(errorText, 0, 100, 30000);
                    }
                    if (parsedMs !== null && parsedMs > 0) retryAfterMs = parsedMs;
                }
                const err = config.format429Error
                    ? makeHttpError(config.format429Error(response.status, errorText, retryAfter, providerLabel), response.status)
                    : makeHttpError(`[RATE_LIMIT_429] ${providerLabel} rate limit / quota exceeded: ${errorText}${retryAfter ? ` (retry-after: ${retryAfter}s)` : ''}`, response.status);
                if (retryAfterMs !== null) (err as any).retryAfterMs = retryAfterMs;
                throw err;
            }

            if (response.status >= 500) {
                if (config.format500Error) {
                    throw makeHttpError(config.format500Error(response.status, errorText, providerLabel), response.status);
                }
                throw makeHttpError(`[SERVER_ERROR_${response.status}] ${providerLabel} service unavailable: ${errorText}`, response.status);
            }

            if (config.formatGenericError) {
                throw makeHttpError(config.formatGenericError(response.status, errorText, providerLabel), response.status);
            }
            throw makeHttpError(`${providerLabel} API Error (${response.status}): ${errorText}`, response.status);
        }

        let data: any;
        const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
        const hasReadableBody = Boolean(response.body && typeof (response.body as any).getReader === 'function');
        const isSseResponse = directive.stream && streamPath === 'stream' && watchdog && hasReadableBody && (
            contentType.includes('text/event-stream') ||
            contentType.includes('application/x-ndjson') ||
            contentType === ''
        );
        try {
            if (isSseResponse) {
                data = await readSseResponse(response, watchdog!, config.visibleAnswerCap, progress);
            } else {
                watchdog?.dispose();
                if (directive.stream && streamPath === 'stream') {
                    streamPath = 'unary';
                    attemptUsedStream = false;
                    logStreamPath(directive.model, 'unary', 'non_stream_response');
                }
                data = await response.json();
            }
        } catch (err: any) {
            watchdog?.dispose();
            if (options.signal?.aborted) throw createAbortError('Run aborted');
            if (err?.reason === 'timeout' || err?.timeoutAbort === true) {
                attachThinkingProgress(err);
                logSeatShape(directive.model, estimatedPromptTokens, 'unknown', 0, 0, attemptUsedStream, {
                    metrics: watchdog?.getMetrics() ?? null,
                    stopTrigger: err?.streamTimeoutKind || 'timeout'
                });
                const attemptReported = reportTimeout(err, Date.now() - attemptStartedAt);
                if (attemptReported) err.adapterTimeoutReported = true;
                throw err;
            }
            throw err;
        }
        if (streamPath === 'stream') logStreamPath(directive.model, streamPath);
        else if (streamPath === 'unary_fallback') logStreamPath(directive.model, streamPath, 'stream_unsupported');
        const durationMs = Date.now() - overallStartTime;
        const providerUsage = extractTokenUsage(data, config.providerName);
        const streamedUsageUnavailable = attemptUsedStream && !providerUsage;
        if (streamedUsageUnavailable) {
            console.warn(
                `[stream-usage] seat=${seatId} provider=${config.providerName} model=${directive.model} stream=true usage=unavailable`
            );
        }
        const providerPromptTokens = providerUsage?.promptTokens;
        const providerCompletionTokens = streamedUsageUnavailable ? null : (Number(providerUsage?.completionTokens) || 0);
        const finishReason = String(data?.choices?.[0]?.finish_reason ?? 'unknown');
        const thoughtsTokenCount = streamedUsageUnavailable
            ? null
            : (Number(data?.usage?.completion_tokens_details?.reasoning_tokens ?? data?.usage?.reasoning_tokens ?? 0) ||
                Math.ceil(progress.thinkingChars / 4));
        if (thoughtsTokenCount !== null && thoughtsTokenCount > 0 && durationMs > 0) {
            recordObservedThinkingRate(config.providerName, directive.model, thoughtsTokenCount, durationMs);
        }
        const streamMeta = data?.__streamMeta;
        const shapeMetrics = streamMeta?.metrics ?? (attemptUsedStream ? watchdog?.getMetrics() : null);
        const shapeSpanMs = Math.max(1, shapeMetrics?.elapsedMs ?? durationMs);
        const thinkingTokPerSec = thoughtsTokenCount !== null && thoughtsTokenCount > 0 && shapeSpanMs > 0
            ? Math.round((thoughtsTokenCount / (shapeSpanMs / 1000)) * 100) / 100
            : null;
        const visibleTokens = streamMeta
            ? estimateTokens(String(streamMeta.visibleText || ''))
            : (providerCompletionTokens !== null ? Math.max(0, providerCompletionTokens - (thoughtsTokenCount || 0)) : null);
        logSeatShape(
            directive.model,
            providerPromptTokens ?? estimatedPromptTokens,
            finishReason,
            thoughtsTokenCount,
            providerCompletionTokens,
            attemptUsedStream,
            {
                metrics: shapeMetrics,
                stopTrigger: streamMeta?.stopTrigger ?? (attemptUsedStream ? 'unknown' : 'unary'),
                visibleTokens,
                thinkingTokPerSec
            }
        );
        options.onCallMeta?.({
            finishReason,
            ...(shapeMetrics?.ttftMs !== null && shapeMetrics?.ttftMs !== undefined ? { ttftMs: shapeMetrics.ttftMs } : {}),
            ...(shapeMetrics?.firstVisibleMs !== null && shapeMetrics?.firstVisibleMs !== undefined ? { firstVisibleMs: shapeMetrics.firstVisibleMs } : {}),
            ...(visibleTokens !== null && visibleTokens !== undefined ? { visibleTokens } : {}),
            ...(thoughtsTokenCount !== null && thoughtsTokenCount !== undefined ? { thinkingTokens: thoughtsTokenCount } : {}),
            ...(providerCompletionTokens !== null && providerCompletionTokens !== undefined ? { completionTokens: providerCompletionTokens } : {}),
            stopTrigger: streamMeta?.stopTrigger ?? (attemptUsedStream ? 'unknown' : 'unary'),
            elapsedMs: durationMs
        });
        return parseStandardResponse(data, config.providerName, options, config.isJson, directive.model, durationMs);
    };

    const overallStartTime = Date.now();
    const initialDirective: OpenAiCallDirective = {
        useJson: config.isJson,
        formatMode: 'initial',
        model: effectiveModel,
        stream: config.stream !== false
    };

    return executeProviderCall({
        options,
        policy,
        retryTimeoutMs: config.timeoutMs,
        initialDirective,
        attempt: runAttempt,
        advanceDirective: (directive, retryKind, _policy, error) => {
            if (retryKind === 'alias') {
                return { ...directive, model: policy.aliasFallbackModel || directive.model };
            }
            if (retryKind === 'format') {
                const retryField = String((error as any)?.retryStripField || '');
                if (retryField === 'stream_options') {
                    return { ...directive, stripStreamOptions: true };
                }
                if (retryField && config.extraBodyOn400Fallback) {
                    return { ...directive, useExtraBodyFallback: true };
                }
                const nextFormatMode: OpenAiFormatMode = directive.formatMode === 'initial' && supportsSchemaDowngrade
                    ? 'json_object'
                    : 'none';
                return {
                    ...directive,
                    formatMode: nextFormatMode,
                    useJson: nextFormatMode !== 'none' && config.isJson
                };
            }
            return directive;
        },
        onRetry: (info) => {
            if (info.kind === 'format') {
                const peek = String((info.error as any)?.formatErrorText ?? (info.error as any)?.message ?? '');
                const retryField = String((info.error as any)?.retryStripField || '');
                if (retryField) {
                    console.warn(`[${providerLabel}] Model '${options.modelName}' rejected ${retryField} (${peek}); retrying with the fallback request shape.`);
                } else if (info.directive.formatMode === 'json_object') {
                    console.warn(`[${providerLabel}] Model '${options.modelName}' rejected json_schema response_format (${peek}); retrying with json_object.`);
                } else {
                    console.warn(`[${providerLabel}] Model '${options.modelName}' rejected response_format (${peek}); retrying without format flag.`);
                }
            } else if (info.kind === 'timeout') {
                console.warn(`[${providerLabel}] Request timed out after ${config.timeoutMs}ms for '${options.modelName}'; retrying once.`);
            } else if (info.kind === 'alias') {
                console.warn(`[${providerLabel}] ${options.modelName} returned Nvidia 404; retrying with ${policy.aliasFallbackModel}`);
            }
        }
    });
}

/**
 * Base class for OpenAI-compatible chat completion adapters.
 */
export abstract class BaseOpenAiAdapter implements ProviderAdapter {
    abstract readonly providerName: string;
    protected defaultTimeoutMs: number = 30000;
    protected defaultMaxTokens: number = 8192;

    abstract call(options: ProviderCallOptions): Promise<string>;
}
