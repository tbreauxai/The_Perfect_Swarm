import { BILLING_PREFLIGHT_ROLE, formatSeatShapeLog, parseStandardResponse, reportAdapterTimeoutAttempt, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import { estimateTokens, extractTokenUsage } from '../telemetry.ts';
import { parseRetryAfterHeader, parseRetryAfterMs } from '../utils/httpTimeouts.ts';
import { isBlockedBuiltinTool } from '../tools/blockedBuiltin.ts';
import { isBillingOrAuthError } from './limiter.ts';
import { combineAbortSignals, createAbortError, throwIfAborted } from '../utils/abort.ts';
import { executeProviderCall, resolveCallPolicy } from './callExecutor.ts';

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
    temperature?: number;
    isJson: boolean;
    responseFormat?: Record<string, any>;
    timeoutMs: number;
    headers?: Record<string, string>;
    extraBody?: Record<string, any>;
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
    const streamRequested = Boolean((config.extraBody as any)?.stream);
    const logSeatShape = (model: string, promptTokens: number, finishReason = 'unknown', thoughtsTokenCount = 0, completionTokens = 0): void => {
        if (options.role === BILLING_PREFLIGHT_ROLE) return;
        console.warn(formatSeatShapeLog({
            seat: seatId,
            model,
            promptTokens,
            tools: resolvedTools.length,
            toolSchemaChars,
            maxTokens: config.maxTokens,
            stream: streamRequested,
            finishReason,
            completionTokens,
            thoughtsTokenCount
        }));
    };

    const makeRequest = async (directive: OpenAiCallDirective): Promise<Response> => {
        throwIfAborted(options.signal);
        const sanitizedExtraBody = config.extraBody ? { ...config.extraBody } : undefined;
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
            'Accept': 'application/json',
            ...(config.headers || {})
        };

        return fetch(config.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(bodyPayload),
            signal: combineAbortSignals(config.timeoutMs, options.signal)
        });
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

    const policy = resolveCallPolicy({
        provider: config.providerName,
        role: options.role,
        noRetry: Boolean(options.config?.noRetry),
        timeoutRetry: Boolean(config.retryOnTimeout),
        aliasFallbackModel: config.aliasFallbackModel && effectiveModel !== config.aliasFallbackModel
            ? config.aliasFallbackModel
            : undefined
    });

    const runAttempt = async (directive: OpenAiCallDirective, attemptNumber: number): Promise<string> => {
        const attemptStartedAt = Date.now();
        const activeJson = directive.useJson;
        let response: Response;
        try {
            response = await makeRequest(directive);
        } catch (err: any) {
            if (options.signal?.aborted) throw createAbortError('Run aborted');
            logSeatShape(directive.model, estimatedPromptTokens);
            if (isTimeoutAbort(err)) {
                const attemptReported = reportTimeout(err, Date.now() - attemptStartedAt);
                const timeoutError: any = new Error(formatTimeoutMessage());
                timeoutError.reason = 'timeout';
                timeoutError.timeoutAbort = true;
                if (attemptReported) timeoutError.adapterTimeoutReported = true;
                throw timeoutError;
            }
            throw err;
        }
        if (options.onHeaders && response?.headers) options.onHeaders(response.headers);

        const isQuotaOrRateLimitText = (text: string): boolean =>
            /(?:^|[^0-9])429(?:[^0-9]|$)|RESOURCE_EXHAUSTED|insufficient[\s_-]*quota|quota[\s_-]*(?:exceeded|exhausted|limit|rate)|rate[\s_-]*limit|too many requests/i.test(text);

        if (!response.ok && response.status === 400 && activeJson) {
            const peekError = await response.clone().text().catch(() => '');
            // Quota/rate-limit signals are never format rejections.
            if (!isQuotaOrRateLimitText(peekError)) {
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
            const bodyText = await response.text().catch(() => '');
            throw makeHttpError(
                `${providerLabel} billing preflight returned HTTP ${response.status} (expected 200): ${bodyText}`,
                response.status
            );
        }

        if (!response.ok) {
            const errorText = await response.text();
            if (response.status === 400) {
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

        const data = await response.json();
        const durationMs = Date.now() - overallStartTime;
        const providerUsage = extractTokenUsage(data, config.providerName);
        const providerPromptTokens = providerUsage?.promptTokens;
        const providerCompletionTokens = Number(providerUsage?.completionTokens) || 0;
        const finishReason = String(data?.choices?.[0]?.finish_reason ?? 'unknown');
        const thoughtsTokenCount = Number(
            data?.usage?.completion_tokens_details?.reasoning_tokens ?? data?.usage?.reasoning_tokens ?? 0
        ) || 0;
        logSeatShape(directive.model, providerPromptTokens ?? estimatedPromptTokens, finishReason, thoughtsTokenCount, providerCompletionTokens);
        return parseStandardResponse(data, config.providerName, options, config.isJson, directive.model, durationMs);
    };

    const overallStartTime = Date.now();
    const initialDirective: OpenAiCallDirective = {
        useJson: config.isJson,
        formatMode: 'initial',
        model: effectiveModel
    };

    return executeProviderCall({
        options,
        policy,
        retryTimeoutMs: config.timeoutMs,
        initialDirective,
        attempt: runAttempt,
        advanceDirective: (directive, retryKind) => {
            if (retryKind === 'alias') {
                return { ...directive, model: policy.aliasFallbackModel || directive.model };
            }
            if (retryKind === 'format') {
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
                if (info.directive.formatMode === 'json_object') {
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
