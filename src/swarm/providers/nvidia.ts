import { BILLING_PREFLIGHT_ROLE, BILLING_PREFLIGHT_TIMEOUT_MS, buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, isKnownReasoningModel, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { getSignalDeadlineAt } from '../utils/abort.ts';
import { NVIDIA_REQUEST_POLICY, NVIDIA_REASONING_SEAT_TIMEOUT_MS, NVIDIA_REASONING_SEAT_CLEANUP_MS, NVIDIA_REASONING_SEAT_DEADLINE_MS, NVIDIA_THINKING_RETRY_MIN_TIMEOUT_MS, applyReasoningOutputReserve, getModelOutputProfile, getNvidiaThinkingBudget, getProposerOutputTokenFloor, getSeatOutputTokenCap, getSeatRuntimeBudget, isNvidiaLongThinkingProposerSeat, isNvidiaMarketProposerSeat, isNvidiaQuantSeat, supportsNvidiaReasoningBudget } from '../capabilityRegistry.ts';

export { NVIDIA_REASONING_SEAT_TIMEOUT_MS };
export const QUANT_NVIDIA_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.quantTimeoutMs;
export const MARKET_NVIDIA_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.marketTimeoutMs;
export const NVIDIA_ULTRA_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraTimeoutMs;
export const NVIDIA_ULTRA_MIN_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraMinTimeoutMs;
export const NVIDIA_ULTRA_MAX_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.ultraMaxTimeoutMs;
// Critic calls get 150s per attempt so the 330s critic stage fits a timeout + fallback answer.
export const NVIDIA_CRITIC_MAX_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.criticMaxTimeoutMs;
// Analysts keep thinking ON on Nemotron fallbacks; the deadline fits a thinking reply.
export const NVIDIA_SUPER_FALLBACK_TIMEOUT_MS = NVIDIA_REQUEST_POLICY.superFallbackTimeoutMs;
// a1's lightning fallback cannot answer a reasoning prompt in the 100s x2 budget, so it gets one 60s attempt.
export const NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS = 60_000;

export function isNvidiaSuperModel(modelName?: string): boolean {
    return /nemotron-3\.5-super|super-vl/i.test(String(modelName || ''));
}

export function isNvidiaCriticSeat(role?: string, agentId?: string): boolean {
    const r = String(role || '').toLowerCase();
    const id = String(agentId || '').toLowerCase();
    return r.includes('critic') || r.includes('risk') || id === 'critic' || id.includes('critic');
}

export function isNvidiaManagerOrCriticSeat(role?: string, agentId?: string): boolean {
    const r = String(role || '').toLowerCase();
    const id = String(agentId || '').toLowerCase();
    return (
        r.includes('manager') ||
        r.includes('compiler') ||
        r.includes('critic') ||
        r.includes('risk') ||
        r.includes('verifier') ||
        r.includes('verification') ||
        id === 'manager' ||
        id === 'critic' ||
        id.includes('critic') ||
        id.includes('manager')
    );
}

export class NvidiaAdapter implements ProviderAdapter {
    readonly providerName = 'nvidia';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) throw new Error('Missing NVIDIA API Key.');

        const messages = buildStandardMessages(options);
        const isJson = options.config?.responseMimeType === 'application/json';
        const isReasoning =
            isKnownReasoningModel(options.modelName) ||
            /nemotron|deepseek-r1|qwq/i.test(options.modelName || '');
        const isUltraModel = /nemotron.*ultra|550b/i.test(String(options.modelName || ''));
        const isSuperModel = isNvidiaSuperModel(options.modelName);
        const isSuperFallbackSeat = isSuperModel && !isNvidiaManagerOrCriticSeat(options.role, options.agentId);
        // Ultra/550b and Nemotron 3.5 Super on manager/critic seats get the slow-model budget.
        // Nemotron 3.5 Super analyst fallbacks get the 45s thinking deadline.
        const isSlowModel = isUltraModel || (isSuperModel && !isSuperFallbackSeat);
        // Quant a1 and Market a2 proposer seats are matched by seat id or role,
        // not only by the seat's primary provider.
        const isProposer = isNvidiaLongThinkingProposerSeat('nvidia', options.agentId, options.role);
        const isMarketProposer = isNvidiaMarketProposerSeat('nvidia', options.agentId, options.role);
        // a1's NVIDIA lightning fallback is a short single attempt instead of two 100s attempts.
        const isQuantLightningFallback =
            isNvidiaQuantSeat('nvidia', options.agentId, options.role) &&
            /lightning/i.test(String(options.modelName || ''));
        const proposerTimeoutMs = isQuantLightningFallback
            ? NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS
            : (isMarketProposer ? MARKET_NVIDIA_TIMEOUT_MS : QUANT_NVIDIA_TIMEOUT_MS);
        const isBillingPreflight = options.role === BILLING_PREFLIGHT_ROLE;
        const requestedTimeout =
            options.timeoutMs ||
            options.config?.timeoutMs ||
            (isProposer
                ? proposerTimeoutMs
                : (isSlowModel
                    ? NVIDIA_ULTRA_TIMEOUT_MS
                    : (isSuperFallbackSeat
                        ? NVIDIA_SUPER_FALLBACK_TIMEOUT_MS
                        : NVIDIA_REQUEST_POLICY.defaultNonSlowTimeoutMs)));
        // Slow models (Ultra/550b, Manager/Critic Nemotron 3.5 Super) get 60-90s (default 75s).
        // Quant a1 gets a 102s call deadline (100s request) and Market a2 gets 152s (150s request),
        // including a Super fallback; other Super analyst fallbacks stay capped at 45s.
        // Billing preflight always gets the small bounded probe timeout, never the slow-model budget.
        const slowModelMaxTimeoutMs = isNvidiaCriticSeat(options.role, options.agentId)
            ? NVIDIA_CRITIC_MAX_TIMEOUT_MS
            : NVIDIA_ULTRA_MAX_TIMEOUT_MS;
        const timeoutMs = isBillingPreflight
            ? Math.min(requestedTimeout, BILLING_PREFLIGHT_TIMEOUT_MS)
            : (isProposer
                ? Math.min(requestedTimeout, proposerTimeoutMs)
                : (isSlowModel
                    ? Math.min(Math.max(requestedTimeout, NVIDIA_ULTRA_MIN_TIMEOUT_MS), slowModelMaxTimeoutMs)
                    : (isSuperFallbackSeat
                        ? Math.min(requestedTimeout, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS)
                        : requestedTimeout)));
        const modelProfile = getModelOutputProfile('nvidia', options.modelName);
        const seatMaxTokens = getSeatOutputTokenCap('nvidia', options.modelName, options.agentId, options.role);
        const baseRequestedMaxTokens = Math.min(options.config?.maxTokens || seatMaxTokens, seatMaxTokens);
        // Thinking stays ON for every seat. The reasoning reserve only lifts a caller
        // cap below the provider's real maximum; the seat cap clamps the result.
        const requestedMaxTokens = !isBillingPreflight
            ? applyReasoningOutputReserve('nvidia', options.modelName, baseRequestedMaxTokens)
            : baseRequestedMaxTokens;
        // NVIDIA reasoning seats need the seat cap for hidden thinking plus the JSON answer.
        const proposerTokenFloor = !isBillingPreflight
            ? getProposerOutputTokenFloor('nvidia', options.modelName, options.agentId, options.role)
            : 0;
        const flooredMaxTokens = Math.max(requestedMaxTokens, proposerTokenFloor);
        const maxTokens = Math.max(1, Math.min(flooredMaxTokens, modelProfile.realMaxOutputTokens, seatMaxTokens));
        if (isQuantLightningFallback && !isBillingPreflight) {
            console.warn(
                `[NVIDIA] a1 lightning fallback shortened to a single attempt at ${timeoutMs}ms (no timeout retry; 100s x2 could not answer a reasoning prompt).`
            );
        }
        if (!isBillingPreflight && timeoutMs < NVIDIA_REASONING_SEAT_TIMEOUT_MS) {
            const promptChars = String(options.systemInstruction || '').length + String(options.prompt || '').length;
            console.warn(
                `[seat-budget] seat=${options.agentId || options.role || 'unknown'} timeoutMs=${timeoutMs} promptChars=${promptChars}`
            );
        }

        const reasoningBudgetModel = isReasoning && !isBillingPreflight && supportsNvidiaReasoningBudget(options.modelName);
        const thinkingRetrySteps = reasoningBudgetModel ? 2 : 1;
        const buildExtraBody = (retryStep: number) => {
            if (!isReasoning) return undefined;
            if (isBillingPreflight) {
                return { chat_template_kwargs: { enable_thinking: false } };
            }
            if (isSuperModel) {
                // Hosted Super-VL documents only reasoning_effort (none/low/high). Its request
                // template gives chat_template_kwargs precedence over reasoning_effort, so send
                // the documented low translation instead of a bare enable_thinking flag that
                // would leave the model on full reasoning. A retry turns thinking off.
                if (retryStep >= 1) {
                    return {
                        reasoning_effort: 'none',
                        chat_template_kwargs: { enable_thinking: false }
                    };
                }
                return {
                    reasoning_effort: 'low',
                    chat_template_kwargs: { enable_thinking: true, low_effort: true }
                };
            }
            if (reasoningBudgetModel) {
                return {
                    reasoning_budget: getNvidiaThinkingBudget(maxTokens, retryStep),
                    reasoning_effort: 'low',
                    ...(isJson ? { chat_template_kwargs: { enable_thinking: true } } : {})
                };
            }
            if (retryStep >= 1) {
                return {
                    reasoning_effort: 'none',
                    chat_template_kwargs: { enable_thinking: false }
                };
            }
            // Keep thinking enabled on every seat, including NVIDIA fallbacks and JSON calls.
            return {
                reasoning_effort: 'low',
                ...(isJson ? { chat_template_kwargs: { enable_thinking: true } } : {})
            };
        };

        // Honor the seat deadline when a reduced-thinking retry follows an empty-reasoning stop.
        const callStartedAt = Date.now();
        const seatDeadlineMs = isProposer
            ? NVIDIA_REASONING_SEAT_DEADLINE_MS
            : getSeatRuntimeBudget(options.role, options.agentId).seatDeadlineMs;
        const signalDeadlineAt = getSignalDeadlineAt(options.signal);
        const seatDeadlineAt = signalDeadlineAt !== undefined
            ? Math.min(callStartedAt + seatDeadlineMs, signalDeadlineAt)
            : callStartedAt + seatDeadlineMs;
        const seatLabel = options.agentId || options.role || 'unknown';
        const maxAttempts = isReasoning && !isBillingPreflight ? thinkingRetrySteps + 1 : 1;
        let lastError: unknown;

        for (let retryStep = 0; retryStep < maxAttempts; retryStep++) {
            let attemptTimeoutMs = timeoutMs;
            let retryReason = retryStep === 0
                ? 'initial'
                : (reasoningBudgetModel
                    ? (retryStep === 1 ? 'empty_reasoning_retry_half' : 'empty_reasoning_retry_floor')
                    : 'empty_reasoning_retry_thinking_off');
            if (retryStep > 0) {
                const remainingMs = seatDeadlineAt - Date.now();
                const usableRetryMs = remainingMs - NVIDIA_REASONING_SEAT_CLEANUP_MS;
                if (options.signal?.aborted || usableRetryMs < NVIDIA_THINKING_RETRY_MIN_TIMEOUT_MS) {
                    console.warn(
                        `[nvidia-thinking] seat=${seatLabel} model=${options.modelName || 'unknown'} attempt=${retryStep + 1} reason=empty_reasoning_retry_skipped_no_deadline_room remainingMs=${Math.max(0, Math.round(remainingMs))} minRetryMs=${NVIDIA_THINKING_RETRY_MIN_TIMEOUT_MS}`
                    );
                    throw lastError;
                }
                attemptTimeoutMs = Math.min(timeoutMs, Math.max(1000, Math.floor(usableRetryMs)));
            }
            const extraBody = buildExtraBody(retryStep);
            const numericBudget = (extraBody as any)?.reasoning_budget;
            const effort = (extraBody as any)?.reasoning_effort;
            const usedBudget = numericBudget !== undefined
                ? numericBudget
                : (retryStep >= 1 ? 0 : getNvidiaThinkingBudget(maxTokens, retryStep));
            if (!isBillingPreflight) {
                const control = numericBudget !== undefined
                    ? `control=reasoning_budget reasoningBudget=${numericBudget}`
                    : (effort !== undefined
                        ? `control=reasoning_effort reasoningEffort=${effort} reasoningBudget=${usedBudget}`
                        : 'control=none');
                console.warn(
                    `[nvidia-thinking] seat=${seatLabel} model=${options.modelName || 'unknown'} attempt=${retryStep + 1} ${control} maxTokens=${maxTokens} timeoutMs=${attemptTimeoutMs} reason=${retryReason}`
                );
            }
            try {
                return await executeOpenAiCompatibleChat(options, {
                    providerName: this.providerName,
                    providerLabel: 'NVIDIA',
                    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
                    apiKey: key,
                    modelName: options.modelName,
                    messages,
                    maxTokens,
                    temperature: 0.2,
                    isJson,
                    timeoutMs: attemptTimeoutMs,
                    extraBody,
                    // Retry a timeout once on the first attempt for quant/non-quant NVIDIA calls and slow
                    // models; keep the Super analyst fallback and billing preflight single-attempt, except
                    // quant a1 keeps its bounded retry on a Super fallback too. A stalled healthy model gets
                    // one bounded retry with the same timeout instead of an immediate failover.
                    // MAX_TOKENS/EMPTY_COMPLETION fail over. An empty-reasoning stop retries below
                    // with a reduced thinking budget before failover, only when it fits the seat deadline.
                    retryOnTimeout: retryStep === 0 && !isBillingPreflight && !isQuantLightningFallback && (!isSuperFallbackSeat || isProposer),
                    format429Error: (_status, errorText) => `[RATE_LIMIT_429] NVIDIA rate limit: ${errorText}`,
                    format500Error: (status, errorText) => `[SERVER_ERROR_${status}] NVIDIA: ${errorText}`
                });
            } catch (err: any) {
                lastError = err;
                const reasoningExhausted = err?.reason === 'reasoning_exhausted' || /\[EMPTY_REASONING\]/i.test(String(err?.message || ''));
                if (!reasoningExhausted || !isReasoning || isBillingPreflight || retryStep >= thinkingRetrySteps) {
                    throw err;
                }
            }
        }
        throw lastError;
    }
}
