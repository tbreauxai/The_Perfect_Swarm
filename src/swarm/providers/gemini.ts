import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import { BILLING_PREFLIGHT_ROLE, buildBillingPreflightCallOptions, cleanToken, formatSeatShapeLog, reportAdapterTimeoutAttempt, sanitizeModelOutput, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { globalTelemetryCollector, estimateTokens } from '../telemetry.ts';
import { parseRetryAfterMs } from '../utils/httpTimeouts.ts';
import { remapDeprecatedGeminiModel } from '../server/modelsProvider.ts';
import { isBillingOrAuthError, isFreeTierZeroLimitError } from './limiter.ts';
import { createAbortError, throwIfAborted } from '../utils/abort.ts';
import { getModelOutputProfile, getProviderProfile, isGeminiProposerSeat } from './profiles/registry.ts';
import { getPracticalMaxOutputTokens, getSeatOutputCap, isOutputProbeRole, recordObservedThinkingRate, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';
import { StreamWatchdog, isVisibleJsonComplete, visibleAnswerCapExceeded, type StreamWatchdogMetrics } from './streaming.ts';
import { executeProviderCall, resolveCallPolicy } from './callExecutor.ts';

export function isGemini3Or4Model(modelName: string): boolean {
    const norm = String(modelName || '').replace(/^models\//i, '').replace(/^gemini\//i, '').trim().toLowerCase();
    return /^gemini-(?:3(?:\.\d+)?|4)(?:[-.]|$)/i.test(norm);
}

export function isGemini4Model(modelName: string): boolean {
    const norm = String(modelName || '').replace(/^models\//i, '').trim().toLowerCase();
    return /^gemini-4(?:[-.]|$)/i.test(norm);
}

export function isGemini36PlusOr4Model(modelName: string): boolean {
    const norm = String(modelName || '').replace(/^models\//i, '').trim().toLowerCase();
    return /^gemini-(?:3\.(?:[6-9]|\d{2,})|4)(?:[-.]|$)/i.test(norm);
}

export const GEMINI_STREAM_FIRST_CHUNK_TIMEOUT_MS = getProviderProfile('gemini').streaming.firstChunkTimeoutMs;

const VALID_THINKING_LEVELS: Record<string, ThinkingLevel> = {
    minimal: ThinkingLevel.MINIMAL,
    low: ThinkingLevel.LOW,
    medium: ThinkingLevel.MEDIUM,
    high: ThinkingLevel.HIGH,
};

/**
 * Builds a clean `@google/genai` GenerateContentConfig for the target Gemini model.
 * For Gemini 3.x and Gemini 4.x models, strips deprecated Gemini 2.5 parameters
 * (`thinking_budget` / `thinkingBudget`, unsupported sampling fields) and sets
 * `thinkingConfig.thinkingLevel = ThinkingLevel.MEDIUM` when no level is configured.
 */
export function buildGeminiRequestConfig(
    effectiveModelName: string,
    options: ProviderCallOptions
): Record<string, any> {
    const reqConfig: Record<string, any> = { ...(options.config || {}) };
    delete reqConfig.maxTokens;
    delete reqConfig.maxTokensCap;
    delete reqConfig.__seatOutputCapApplied;
    delete reqConfig.__visibleAnswerCap;
    delete reqConfig.groqMode;
    delete reqConfig.timeoutMs;
    delete reqConfig.reasoning;
    delete reqConfig.reasoning_effort;
    delete reqConfig.reasoningEffort;
    delete reqConfig.zodSchema;
    delete reqConfig.strictJsonSchema;
    delete reqConfig.onProviderRequest;
    delete reqConfig.onRequest;
    delete reqConfig.bypassCache;
    delete reqConfig.fallbackProviders;
    delete reqConfig.loadBalancer;
    delete reqConfig.disableFallback;
    delete reqConfig.interactive;
    delete reqConfig.maxBudgetWaitMs;
    delete reqConfig.noRetry;
    delete reqConfig.toolRegistry;

    const isBillingPreflightRole = options.role === 'billing-preflight';
    const isProbeRole = isOutputProbeRole(options.role);
    const modelProfile = getModelOutputProfile('gemini', effectiveModelName);
    const practicalMax = getPracticalMaxOutputTokens('gemini', effectiveModelName, options.role, options.agentId);
    if (isProbeRole) {
        const probeTokens = Math.max(
            options.config?.maxTokens || getProviderProfile('gemini').requestPolicy.probeMinOutputTokens!,
            getProviderProfile('gemini').requestPolicy.probeMinOutputTokens!
        );
        reqConfig.maxOutputTokens = Math.max(1, Math.min(probeTokens, modelProfile.realMaxOutputTokens));
    } else {
        const appliedWire = (options.config as any)?.__seatOutputCapApplied === true;
        const seatCap = getSeatOutputCap('gemini', effectiveModelName, options.role, options.agentId, {
            visibleAnswerCap: options.config?.maxTokens,
            thinkingLevel: resolveSeatThinkingLevel(options.config ?? {}, {
                provider: 'gemini',
                model: effectiveModelName,
                seat: options.agentId,
                role: options.role
            })
        });
        const proposedTokens = appliedWire
            ? Math.max(1, Math.floor(Number(options.config?.maxTokens) || 0))
            : seatCap.cap;
        reqConfig.maxOutputTokens = Math.max(
            1,
            Math.min(proposedTokens, modelProfile.realMaxOutputTokens, practicalMax)
        );
    }
    if (options.systemInstruction) {
        reqConfig.systemInstruction = options.systemInstruction;
    }

    const toolsPresent = Boolean(reqConfig.tools && (Array.isArray(reqConfig.tools) ? reqConfig.tools.length > 0 : true));
    if (toolsPresent) {
        delete reqConfig.responseMimeType;
        delete reqConfig.responseSchema;
        delete reqConfig.responseJsonSchema;
        delete reqConfig.tools;
        delete reqConfig.toolChoice;
    } else if (reqConfig.responseMimeType !== 'application/json') {
        delete reqConfig.responseJsonSchema;
    } else if (/proposer|analyst/i.test(String(options.role || '')) || /^a[12]$/i.test(String(options.agentId || ''))) {
        // Gemini constrained decoding can loop inside a JSON number literal on
        // analyst scorecards (for example win_probability). Keep JSON mode but
        // omit the response schema for proposer calls; prompt + parser enforce it.
        delete reqConfig.responseJsonSchema;
    }

    if (isGemini3Or4Model(effectiveModelName)) {
        const rawThinkingConfig =
            reqConfig.thinkingConfig && typeof reqConfig.thinkingConfig === 'object'
                ? { ...reqConfig.thinkingConfig }
                : undefined;

        const requestedLevelRaw =
            rawThinkingConfig?.thinkingLevel ??
            rawThinkingConfig?.thinking_level ??
            reqConfig.thinkingLevel ??
            reqConfig.thinking_level;

        // Strip all deprecated Gemini 2.5 thinking_budget & snake_case aliases
        delete reqConfig.thinking_budget;
        delete reqConfig.thinkingBudget;
        delete reqConfig.thinking_level;
        delete reqConfig.thinkingLevel;
        if (rawThinkingConfig) {
            delete rawThinkingConfig.thinking_budget;
            delete rawThinkingConfig.thinkingBudget;
            delete rawThinkingConfig.thinking_level;
        }

        // Strip snake_case sampling fields everywhere on Gemini 3.x/4.x
        delete reqConfig.top_p;
        delete reqConfig.top_k;
        delete reqConfig.candidate_count;
        delete reqConfig.max_output_tokens;
        delete reqConfig.max_completion_tokens;

        // Gemini 3.6+ and Gemini 4 reject/ignore legacy sampling params (temperature, topP, topK, candidateCount)
        if (isGemini36PlusOr4Model(effectiveModelName)) {
            delete reqConfig.temperature;
            delete reqConfig.topP;
            delete reqConfig.topK;
            delete reqConfig.candidateCount;
        }

        let resolvedLevel: ThinkingLevel | undefined;
        if (isBillingPreflightRole) {
            // Gemini 3.8 Flash rejects MINIMAL with HTTP 400, which turned the tiny billing
            // probe into preflight_unavailable. LOW is supported on every Gemini 3.x/4.x model.
            resolvedLevel = ThinkingLevel.LOW;
        } else if (typeof requestedLevelRaw === 'string' && requestedLevelRaw.trim()) {
            const normLevel = requestedLevelRaw.trim().toLowerCase();
            resolvedLevel = VALID_THINKING_LEVELS[normLevel] ?? (normLevel.toUpperCase() as ThinkingLevel);
            // MINIMAL is not supported on Gemini 4 (returns 400); clamp to LOW
            if (resolvedLevel === ThinkingLevel.MINIMAL && isGemini4Model(effectiveModelName)) {
                resolvedLevel = ThinkingLevel.LOW;
            }
        } else {
            // Default to medium thinking when the seat config does not name a level.
            resolvedLevel = ThinkingLevel.MEDIUM;
        }

        if (resolvedLevel) {
            reqConfig.thinkingConfig = {
                ...(rawThinkingConfig || {}),
                thinkingLevel: resolvedLevel,
                includeThoughts: !isProbeRole
            };
        } else if (rawThinkingConfig && Object.keys(rawThinkingConfig).length > 0) {
            reqConfig.thinkingConfig = { ...rawThinkingConfig, includeThoughts: !isProbeRole };
        } else {
            delete reqConfig.thinkingConfig;
        }
    } else if (isBillingPreflightRole) {
        // Older Gemini models support thinkingBudget; use 0 so the tiny probe returns fast.
        reqConfig.thinkingConfig = { ...(reqConfig.thinkingConfig || {}), thinkingBudget: 0 };
    }

    return reqConfig;
}

export class GeminiAdapter implements ProviderAdapter {
    readonly providerName = 'gemini';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        throwIfAborted(options.signal);
        let client = options.aiClient;
        const key = cleanToken(options.apiKey);

        if (!client && key) {
            client = new GoogleGenAI({
                apiKey: key,
                httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
            });
        }

        if (!client) {
            throw new Error('Gemini API client could not be initialized. Please configure a valid Gemini API key.');
        }

        const effectiveModelName = remapDeprecatedGeminiModel(options.modelName);
        const reqConfig = buildGeminiRequestConfig(effectiveModelName, options);

        const isJson = reqConfig.responseMimeType === 'application/json';
        const geminiProfile = getProviderProfile('gemini');
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || geminiProfile.requestPolicy.defaultTimeoutMs;
        // Proposer seats try Gemini once, then fail over (profile retry policy).
        const isProposerSeat = isGeminiProposerSeat(this.providerName, options.agentId, options.role);
        const policy = resolveCallPolicy({
            provider: this.providerName,
            role: options.role,
            noRetry: Boolean(options.config?.noRetry),
            ...(isProposerSeat ? { timeoutRetry: false } : {})
        });

        const seatId = options.agentId || options.role || 'unknown';
        const requestedTools = options.config?.tools;
        const requestedToolCount = Array.isArray(requestedTools) ? requestedTools.length : 0;
        const requestedToolSchemaChars = requestedToolCount > 0 ? JSON.stringify(requestedTools).length : 0;
        const estimatedPromptTokens = estimateTokens(`${options.systemInstruction || ''}\n${options.prompt || ''}`);
        const logStreamPath = (path: 'stream' | 'unary', reason?: string): void => {
            console.warn(`[stream-path] provider=${this.providerName} model=${effectiveModelName} path=${path}${reason ? ` reason=${reason}` : ''}`);
        };
        const logSeatShape = (
            cfg: any,
            promptTokens: number,
            finishReason = 'unknown',
            thoughtsTokenCount = 0,
            completionTokens = 0,
            streamed = false,
            extras?: {
                metrics?: StreamWatchdogMetrics | null;
                stopTrigger?: string | null;
                visibleText?: string;
                thinkingTokPerSec?: number | null;
            }
        ): void => {
            if (options.role === BILLING_PREFLIGHT_ROLE) return;
            const wireCap = Number(cfg?.maxOutputTokens) || 0;
            console.warn(formatSeatShapeLog({
                seat: seatId,
                provider: this.providerName,
                model: effectiveModelName,
                thinkingLevel: resolveSeatThinkingLevel(options.config ?? {}, {
                    provider: this.providerName,
                    model: effectiveModelName,
                    seat: options.agentId,
                    role: options.role
                }),
                visibleCap: resolveVisibleAnswerCap(options.config as any) ?? 0,
                wireCap,
                promptTokens,
                tools: requestedToolCount,
                toolSchemaChars: requestedToolSchemaChars,
                maxTokens: wireCap,
                stream: streamed,
                finishReason,
                completionTokens,
                thoughtsTokenCount,
                ttftMs: extras?.metrics?.ttftMs ?? null,
                firstVisibleMs: extras?.metrics?.firstVisibleMs ?? null,
                thinkingTokens: thoughtsTokenCount,
                visibleTokens: extras?.visibleText !== undefined ? estimateTokens(extras.visibleText) : null,
                thinkingTokPerSec: extras?.thinkingTokPerSec ?? null,
                stopTrigger: extras?.stopTrigger ?? null
            }));
        };

        const isGeminiStreamUnsupported = (error: any): boolean => {
            const msg = String(error?.message || error || '');
            const rawStatus = Number(error?.status ?? error?.statusCode ?? error?.code ?? error?.response?.status);
            const msgStatus = Number(msg.match(/\b(4\d\d)\b/)?.[1]);
            const status = Number.isFinite(rawStatus) && rawStatus > 0
                ? rawStatus
                : (Number.isFinite(msgStatus) && msgStatus > 0 ? msgStatus : undefined);
            if (status !== undefined && !(status >= 400 && status < 500 && status !== 429)) return false;
            return /(?:stream(?:ing)?\b[^\n]{0,80}(?:not\s+supported|unsupported|not\s+available|not\s+allowed|unknown)|(?:unsupported|does\s+not\s+support|not\s+support)[^\n]{0,80}\bstream(?:ing)?\b)/i.test(msg);
        };

        const executeUnaryGeneration = async (cfg: any): Promise<any> => {
            throwIfAborted(options.signal);
            (options.onRequest || options.config?.onProviderRequest)?.({
                source: 'provider',
                provider: this.providerName,
                model: effectiveModelName,
                maxTokens: cfg.maxOutputTokens,
                systemPrompt: cfg.systemInstruction,
                userPrompt: options.prompt,
                body: { model: effectiveModelName, contents: options.prompt, config: cfg },
            });
            let timeoutId: any;
            let removeAbortListener: (() => void) | undefined;
            const requestAbort = new AbortController();
            const signal = options.signal;
            const onAbort = () => {
                if (!requestAbort.signal.aborted) requestAbort.abort();
            };
            const timeoutPromise = new Promise<never>((_, reject) => {
                timeoutId = setTimeout(() => {
                    // Abort the HTTP request itself so a timed-out call frees its socket and cannot return late.
                    if (!requestAbort.signal.aborted) requestAbort.abort('timeout');
                    reject(new Error(`[TIMEOUT] Gemini request timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            });
            const abortPromise = new Promise<never>((_, reject) => {
                if (!signal) return;
                const abortNow = () => reject(createAbortError('Run aborted'));
                if (signal.aborted) {
                    abortNow();
                    return;
                }
                signal.addEventListener('abort', abortNow, { once: true });
                removeAbortListener = () => signal.removeEventListener('abort', abortNow);
            });
            if (signal) {
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
            }
            try {
                return await Promise.race([
                    client.models.generateContent({
                        model: effectiveModelName,
                        contents: options.prompt,
                        config: { ...cfg, abortSignal: requestAbort.signal }
                    }),
                    timeoutPromise,
                    abortPromise
                ]);
            } finally {
                clearTimeout(timeoutId);
                removeAbortListener?.();
                if (signal) signal.removeEventListener('abort', onAbort);
            }
        };

        const progress = { thinkingChars: 0 };
        const executeStreamingGeneration = async (cfg: any): Promise<any> => {
            throwIfAborted(options.signal);
            (options.onRequest || options.config?.onProviderRequest)?.({
                source: 'provider',
                provider: this.providerName,
                model: effectiveModelName,
                maxTokens: cfg.maxOutputTokens,
                systemPrompt: cfg.systemInstruction,
                userPrompt: options.prompt,
                body: { model: effectiveModelName, contents: options.prompt, config: cfg },
            });
            const requestAbort = new AbortController();
            const signal = options.signal;
            const onAbort = () => {
                if (!requestAbort.signal.aborted) requestAbort.abort();
            };
            let removeAbortListener: (() => void) | undefined;
            const abortPromise = new Promise<never>((_, reject) => {
                if (!signal) return;
                const abortNow = () => reject(createAbortError('Run aborted'));
                if (signal.aborted) {
                    abortNow();
                    return;
                }
                signal.addEventListener('abort', abortNow, { once: true });
                removeAbortListener = () => signal.removeEventListener('abort', abortNow);
            });
            if (signal) {
                if (signal.aborted) onAbort();
                else signal.addEventListener('abort', onAbort, { once: true });
            }
            const watchdog = new StreamWatchdog({
                providerLabel: 'Gemini',
                hardTimeoutMs: timeoutMs,
                firstChunkTimeoutMs: Math.min(geminiProfile.streaming.firstChunkTimeoutMs, timeoutMs),
                chunkIdleTimeoutMs: geminiProfile.streaming.chunkIdleTimeoutMs,
                onTimeout: () => {
                    try {
                        if (!requestAbort.signal.aborted) requestAbort.abort('stream_timeout');
                    } catch {
                        // Ignore abort hook failures.
                    }
                }
            });
            let iterator: any;
            let visibleText = '';
            let finishReason = '';
            let usageMetadata: any;
            let stopReason: 'json_complete' | 'visible_cap' | null = null;
            const visibleAnswerCap = resolveVisibleAnswerCap(options.config as any);
            try {
                const streamPromise = client.models.generateContentStream({
                    model: effectiveModelName,
                    contents: options.prompt,
                    config: { ...cfg, abortSignal: requestAbort.signal }
                });
                iterator = await Promise.race([watchdog.race(Promise.resolve(streamPromise)), abortPromise]);
                while (!stopReason) {
                    const next: any = await Promise.race([watchdog.race<any>(iterator.next()), abortPromise]);
                    if (next.done) break;
                    const chunk = next.value;
                    watchdog.touch();
                    if (chunk?.usageMetadata) {
                        usageMetadata = { ...(usageMetadata || {}), ...chunk.usageMetadata };
                    }
                    const chunkFinish = chunk?.candidates?.[0]?.finishReason ?? chunk?.finishReason;
                    if (chunkFinish) finishReason = String(chunkFinish);
                    const parts = chunk?.candidates?.[0]?.content?.parts;
                    if (Array.isArray(parts)) {
                        for (const part of parts) {
                            if (part?.thought === true) {
                                watchdog.noteThoughtChunk();
                                if (typeof part?.text === 'string') progress.thinkingChars += part.text.length;
                                continue;
                            }
                            if (typeof part?.text !== 'string' || !part.text.length) continue;
                            watchdog.noteVisibleChunk();
                            visibleText += part.text;
                            if (visibleAnswerCapExceeded(visibleText, visibleAnswerCap)) {
                                stopReason = 'visible_cap';
                                break;
                            }
                            if (isVisibleJsonComplete(visibleText)) {
                                stopReason = 'json_complete';
                                break;
                            }
                        }
                    } else if (typeof chunk?.text === 'string' && chunk.text.length) {
                        watchdog.noteVisibleChunk();
                        visibleText += chunk.text;
                        if (visibleAnswerCapExceeded(visibleText, visibleAnswerCap)) {
                            stopReason = 'visible_cap';
                        } else if (isVisibleJsonComplete(visibleText)) {
                            stopReason = 'json_complete';
                        }
                    }
                    if (stopReason) break;
                }
                if (stopReason) {
                    try {
                        await iterator?.return?.();
                    } catch {
                        // Close failures must not change the early-stop result.
                    }
                }
            } finally {
                watchdog.dispose();
                removeAbortListener?.();
                if (signal) signal.removeEventListener('abort', onAbort);
            }
            const resolvedFinish = finishReason || (
                stopReason === 'visible_cap' ? 'MAX_TOKENS' : (stopReason === 'json_complete' ? 'STOP' : 'incomplete_stream')
            );
            const streamMetrics = watchdog.getMetrics();
            const stopTrigger = stopReason === 'visible_cap'
                ? 'visible_cap'
                : stopReason === 'json_complete'
                    ? 'json_complete'
                    : (finishReason ? 'finish_reason' : 'incomplete_stream');
            return {
                text: visibleText,
                candidates: [{
                    content: { parts: visibleText ? [{ text: visibleText }] : [] },
                    finishReason: resolvedFinish
                }],
                ...(usageMetadata ? { usageMetadata } : {}),
                __streamMetrics: streamMetrics,
                __stopTrigger: stopTrigger
            };
        };

        const executeGeneration = async (cfg: any): Promise<{ response: any; streamed: boolean }> => {
            const streamMethod = (client.models as any)?.generateContentStream;
            if (typeof streamMethod === 'function') {
                try {
                    const response = await executeStreamingGeneration(cfg);
                    logStreamPath('stream');
                    return { response, streamed: true };
                } catch (error: any) {
                    if (isGeminiStreamUnsupported(error)) {
                        console.warn(`[stream-fallback] Gemini ${effectiveModelName} rejected streaming; retrying once unary.`);
                        logStreamPath('unary', 'stream_unsupported');
                        return { response: await executeUnaryGeneration(cfg), streamed: false };
                    }
                    throw error;
                }
            }
            logStreamPath('unary', 'no_stream_method');
            return { response: await executeUnaryGeneration(cfg), streamed: false };
        };

        const runAttempt = async (directive: { removeFormat: boolean }): Promise<string> => {
            progress.thinkingChars = 0;
            const activeConfig = { ...reqConfig };
            if (directive.removeFormat) {
                delete activeConfig.responseMimeType;
                delete activeConfig.responseSchema;
            }
            const generationStartedAt = Date.now();
            let response: any;
            let attemptUsedStream = typeof (client.models as any)?.generateContentStream === 'function';
            try {
                const generated = await executeGeneration(activeConfig);
                response = generated.response;
                attemptUsedStream = generated.streamed;
            } catch (error: any) {
                if (options.signal?.aborted) throw createAbortError('Run aborted');
                if (error && typeof error === 'object' && progress.thinkingChars > 0) {
                    error.observedThinkingTokens = Math.max(1, Math.ceil(progress.thinkingChars / 4));
                    error.observedAttemptMs = Math.max(1, Date.now() - generationStartedAt);
                }
                logSeatShape(activeConfig, estimatedPromptTokens, 'unknown', 0, 0, attemptUsedStream);
                const errStr = String(error?.message || error || '');
                const errStatus = typeof error?.status === 'number' ? error.status : undefined;
                const billingInfo = isBillingOrAuthError(error);
                const isBillingOrZeroLimit = billingInfo.match || isFreeTierZeroLimitError(errStr);

                const isTimeoutFailure =
                    error?.name === 'TimeoutError' ||
                    error?.timeoutAbort === true ||
                    error?.reason === 'timeout' ||
                    errStr.includes('[TIMEOUT]') ||
                    /timed out|timeout/i.test(errStr);
                if (isTimeoutFailure) {
                    const timeoutReported = reportAdapterTimeoutAttempt(options, {
                        provider: this.providerName,
                        model: effectiveModelName,
                        elapsedMs: Date.now() - generationStartedAt,
                        error,
                        ...(errStatus !== undefined ? { status: errStatus } : {})
                    });
                    const wrapped: any = error instanceof Error ? error : new Error(errStr);
                    wrapped.timeoutAbort = true;
                    wrapped.reason = 'timeout';
                    if (timeoutReported) wrapped.adapterTimeoutReported = true;
                    throw wrapped;
                }

                if (isBillingOrZeroLimit && (errStatus === 401 || errStatus === 402 || errStatus === 403 || billingInfo.status === 401 || billingInfo.status === 402 || billingInfo.status === 403)) {
                    if (errStatus && !(error instanceof Error)) {
                        const wrapped: any = new Error(`Gemini API Error (${errStatus}): ${errStr}`);
                        wrapped.status = errStatus;
                        throw wrapped;
                    }
                    throw error;
                }
                // Check 429/quota before format rejection: a quota error is never a
                // responseMimeType downgrade retry; it must go to parking and failover.
                const isRateOrQuotaFailure =
                    errStatus === 429 ||
                    /(?:^|[^0-9])429(?:[^0-9]|$)|RESOURCE_EXHAUSTED|quota/i.test(errStr);
                if (isRateOrQuotaFailure) {
                    const retryMs = isBillingOrZeroLimit ? 0 : parseRetryAfterMs(error, 0, 100, 30000);
                    const wrapped: any = errStr.startsWith('[RATE_LIMIT_429]')
                        ? (error instanceof Error ? error : new Error(errStr))
                        : new Error(`[RATE_LIMIT_429] Gemini quota/rate limit exceeded: ${errStr}`);
                    wrapped.status = 429;
                    if (!isBillingOrZeroLimit && retryMs > 0) wrapped.retryAfterMs = retryMs;
                    throw wrapped;
                }

                const isTruncationFailure =
                    error?.reason === 'max_tokens' ||
                    error?.reason === 'incomplete_stream' ||
                    error?.truncatedJson === true ||
                    (error?.parseFailed === true && /max_tokens|truncat/i.test(errStr)) ||
                    /\[PARSE_FAILED:(?:max_tokens|incomplete_stream)\]|MAX_TOKENS|truncat(?:ed|ion)/i.test(errStr);
                if (isTruncationFailure) {
                    const wrapped: any = error instanceof Error ? error : new Error(errStr);
                    wrapped.parseFailed = true;
                    wrapped.truncatedJson = true;
                    wrapped.reason = error?.reason === 'incomplete_stream' ? 'incomplete_stream' : 'max_tokens';
                    wrapped.formatRejection = false;
                    if (wrapped.finishReason === undefined && error?.finishReason !== undefined) wrapped.finishReason = error.finishReason;
                    if (wrapped.status === undefined && errStatus !== undefined) wrapped.status = errStatus;
                    throw wrapped;
                }

                const isNonFormatHttpStatus =
                    errStatus === 401 || errStatus === 402 || errStatus === 403 || errStatus === 404 || errStatus === 429;
                // Only a real HTTP 400 (or an explicit formatRejection flag) is a format error.
                const isFormatRejection = isJson && !directive.removeFormat && !isNonFormatHttpStatus && (
                    error?.formatRejection === true ||
                    (errStatus === 400 && (
                        /INVALID_ARGUMENT|responsemimetype|format|schema|json/i.test(errStr)
                    ))
                );
                if (isFormatRejection) {
                    const wrapped: any = error instanceof Error ? error : new Error(errStr);
                    wrapped.formatRejection = true;
                    if (wrapped.status === undefined && errStatus !== undefined) wrapped.status = errStatus;
                    throw wrapped;
                }
                if (errStatus && !(error instanceof Error)) {
                    const wrapped: any = new Error(`Gemini API Error (${errStatus}): ${errStr}`);
                    wrapped.status = errStatus;
                    throw wrapped;
                }
                throw error;
            }

            const durationMs = Date.now() - startTime;
            globalTelemetryCollector.recordModelLatency(durationMs);
            const observedThoughtTokens = Number(response?.usageMetadata?.thoughtsTokenCount) || Math.ceil(progress.thinkingChars / 4);
            if (observedThoughtTokens > 0 && durationMs > 0) {
                recordObservedThinkingRate(this.providerName, effectiveModelName, observedThoughtTokens, durationMs);
            }
            const rawText = typeof response?.text === 'string'
                ? response.text
                : (Array.isArray(response?.candidates?.[0]?.content?.parts)
                    ? response.candidates[0].content.parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('')
                    : '');
            const finishReason = String(response?.candidates?.[0]?.finishReason ?? response?.finishReason ?? '');
            const thoughtsTokenCount = Number(response?.usageMetadata?.thoughtsTokenCount) || 0;
            const completionTokenCount = Number(response?.usageMetadata?.candidatesTokenCount) || 0;
            const streamMetrics: StreamWatchdogMetrics | null = response?.__streamMetrics ?? null;
            const shapeSpanMs = Math.max(1, streamMetrics?.elapsedMs ?? durationMs);
            const shapeThinkingTokens = thoughtsTokenCount || observedThoughtTokens;
            const thinkingTokPerSec = shapeThinkingTokens > 0 && shapeSpanMs > 0
                ? Math.round((shapeThinkingTokens / (shapeSpanMs / 1000)) * 100) / 100
                : null;
            logSeatShape(
                activeConfig,
                Number(response.usageMetadata?.promptTokenCount) || estimatedPromptTokens,
                finishReason || 'unknown',
                thoughtsTokenCount,
                completionTokenCount,
                attemptUsedStream,
                {
                    metrics: streamMetrics,
                    stopTrigger: response?.__stopTrigger ?? (attemptUsedStream ? 'unknown' : 'unary'),
                    visibleText: rawText,
                    thinkingTokPerSec
                }
            );
            options.onCallMeta?.({
                finishReason: finishReason || 'unknown',
                ...(streamMetrics?.ttftMs !== null && streamMetrics?.ttftMs !== undefined ? { ttftMs: streamMetrics.ttftMs } : {}),
                ...(streamMetrics?.firstVisibleMs !== null && streamMetrics?.firstVisibleMs !== undefined ? { firstVisibleMs: streamMetrics.firstVisibleMs } : {}),
                thinkingTokens: shapeThinkingTokens,
                completionTokens: completionTokenCount,
                visibleTokens: estimateTokens(rawText),
                stopTrigger: response?.__stopTrigger ?? (attemptUsedStream ? 'unknown' : 'unary'),
                elapsedMs: Math.max(1, streamMetrics?.elapsedMs ?? durationMs)
            });
            const isMaxTokens = /MAX_TOKENS/i.test(finishReason);

            // Record token usage
            if (response.usageMetadata) {
                const promptTokens = response.usageMetadata.promptTokenCount || 0;
                const completionTokens = response.usageMetadata.candidatesTokenCount || 0;
                globalTelemetryCollector.recordTokenUsage({
                    promptTokens,
                    completionTokens,
                    provider: this.providerName,
                    model: effectiveModelName
                });
                options.onTokenUsage?.({ promptTokens, completionTokens, totalTokens: promptTokens + completionTokens });
            } else {
                const promptTokens = estimateTokens(options.prompt + (options.systemInstruction || ''));
                const completionTokens = estimateTokens(rawText);
                globalTelemetryCollector.recordTokenUsage({
                    promptTokens,
                    completionTokens,
                    provider: this.providerName,
                    model: effectiveModelName
                });
            }

            const sanitized = sanitizeModelOutput(rawText, isJson);
            if (/incomplete_stream/i.test(finishReason)) {
                let completeJson = false;
                if (sanitized.trim()) {
                    try {
                        JSON.parse(sanitized);
                        completeJson = true;
                    } catch {
                        completeJson = false;
                    }
                }
                if (!completeJson) {
                    const rawSnippet = (sanitized || rawText || '[INCOMPLETE_STREAM]').replace(/\s+/g, ' ').slice(0, 120);
                    const incompleteErr: any = new Error(
                        `[PARSE_FAILED:incomplete_stream] Gemini output ended without a finish reason (maxOutputTokens=${reqConfig.maxOutputTokens}): ${rawSnippet}`
                    );
                    incompleteErr.parseFailed = true;
                    incompleteErr.truncatedJson = true;
                    incompleteErr.reason = 'incomplete_stream';
                    incompleteErr.finishReason = finishReason;
                    incompleteErr.rawSnippet = rawSnippet;
                    throw incompleteErr;
                }
            }
            if (isMaxTokens && options.role !== 'catalog-probe' && options.role !== 'billing-preflight') {
                const strippedRaw = rawText
                    .replace(/<think>[\s\S]*?<\/think>/gi, '')
                    .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
                    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
                    .replace(/\[THOUGHT\][\s\S]*?\[\/THOUGHT\]/gi, '')
                    .replace(/```(?:json|javascript|js|jsonc)?/gi, '')
                    .trim();
                let rawIsCompleteJson = false;
                if (strippedRaw) {
                    try {
                        JSON.parse(strippedRaw);
                        rawIsCompleteJson = true;
                    } catch {
                        rawIsCompleteJson = false;
                    }
                }
                const needsCompleteJson =
                    isJson ||
                    strippedRaw.startsWith('{') ||
                    strippedRaw.startsWith('[') ||
                    /quant|market|proposer|manager|critic|verifier|analyst/i.test(options.role || '');
                if (!sanitized.trim()) {
                    const reasoningErr: any = new Error(
                        `[EMPTY_REASONING] Gemini output had zero visible content at ${finishReason} (maxOutputTokens=${reqConfig.maxOutputTokens})`
                    );
                    reasoningErr.reason = 'reasoning_exhausted';
                    reasoningErr.finishReason = finishReason;
                    reasoningErr.emptyAtLength = true;
                    throw reasoningErr;
                }
                if (needsCompleteJson && !rawIsCompleteJson) {
                    const rawSnippet = (sanitized || strippedRaw || '[MAX_TOKENS]').replace(/\s+/g, ' ').slice(0, 120);
                    const truncErr: any = new Error(`[PARSE_FAILED:max_tokens] Gemini output truncated at ${finishReason} (maxOutputTokens=${reqConfig.maxOutputTokens}): ${rawSnippet}`);
                    truncErr.parseFailed = true;
                    truncErr.truncatedJson = true;
                    truncErr.reason = 'max_tokens';
                    truncErr.finishReason = finishReason;
                    truncErr.rawSnippet = rawSnippet;
                    throw truncErr;
                }
            }

            return sanitized;
        };

        const startTime = Date.now();
        return executeProviderCall({
            options,
            policy,
            retryTimeoutMs: timeoutMs,
            initialDirective: { removeFormat: false },
            attempt: (directive) => runAttempt(directive),
            advanceDirective: (directive, retryKind) => {
                if (retryKind === 'format') return { ...directive, removeFormat: true };
                return directive;
            },
            onRetry: (info) => {
                const errStr = String((info.error as any)?.message || info.error || '');
                if (info.kind === 'format') {
                    console.warn(`[Gemini] Model '${options.modelName}' rejected responseMimeType (${errStr}); retrying without format flag.`);
                } else if (info.kind === 'timeout') {
                    console.warn(`[Gemini] Model '${options.modelName}' ${errStr}; retrying once.`);
                }
            }
        });
    }
}
