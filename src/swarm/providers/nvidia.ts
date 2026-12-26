import { BILLING_PREFLIGHT_ROLE, BILLING_PREFLIGHT_TIMEOUT_MS, buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, isKnownReasoningModel, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { NVIDIA_REQUEST_POLICY, NVIDIA_REASONING_SEAT_TIMEOUT_MS, getModelOutputProfile, getSeatOutputTokenCap, isNvidiaLongThinkingProposerSeat, isNvidiaMarketProposerSeat, isNvidiaQuantSeat } from '../capabilityRegistry.ts';
import { getPracticalMaxOutputTokens, getSeatOutputCap, resolveSeatThinkingLevel, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';
import { getSignalDeadlineAt } from '../utils/abort.ts';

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
// a1's lightning fallback keeps one attempt, but that attempt gets the full reasoning-seat window.
export const NVIDIA_QUANT_LIGHTNING_FALLBACK_TIMEOUT_MS = NVIDIA_REASONING_SEAT_TIMEOUT_MS;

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
        const seatThinkingLevel = resolveSeatThinkingLevel(options.config ?? {}, {
            provider: this.providerName,
            model: options.modelName,
            seat: options.agentId,
            role: options.role
        });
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
        // a1's NVIDIA lightning fallback is a single attempt with the full seat window.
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
        // Quant a1 and Market a2 get the 240s reasoning-seat window (bounded by the run deadline),
        // including a Super fallback; other Super analyst fallbacks stay capped at 45s.
        // Billing preflight always gets the small bounded probe timeout, never the slow-model budget.
        const slowModelMaxTimeoutMs = isNvidiaCriticSeat(options.role, options.agentId)
            ? NVIDIA_CRITIC_MAX_TIMEOUT_MS
            : NVIDIA_ULTRA_MAX_TIMEOUT_MS;
        const runDeadlineAt = getSignalDeadlineAt(options.signal);
        const runRemainingMs = runDeadlineAt !== undefined
            ? Math.max(1, Math.floor(runDeadlineAt - Date.now()))
            : undefined;
        const lightningWindowMs = isQuantLightningFallback
            ? Math.min(
                NVIDIA_REASONING_SEAT_TIMEOUT_MS,
                ...(runRemainingMs !== undefined ? [runRemainingMs] : [])
            )
            : undefined;
        const timeoutMs = isBillingPreflight
            ? Math.min(requestedTimeout, BILLING_PREFLIGHT_TIMEOUT_MS)
            : (isQuantLightningFallback
                ? lightningWindowMs!
                : (isProposer
                    ? Math.min(requestedTimeout, proposerTimeoutMs)
                    : (isSlowModel
                    ? Math.min(Math.max(requestedTimeout, NVIDIA_ULTRA_MIN_TIMEOUT_MS), slowModelMaxTimeoutMs)
                        : (isSuperFallbackSeat
                            ? Math.min(requestedTimeout, NVIDIA_SUPER_FALLBACK_TIMEOUT_MS)
                            : requestedTimeout))));
        const modelProfile = getModelOutputProfile('nvidia', options.modelName);
        const practicalMax = getPracticalMaxOutputTokens('nvidia', options.modelName, options.role, options.agentId);
        const seatMaxTokens = getSeatOutputTokenCap('nvidia', options.modelName, options.agentId, options.role);
        let maxTokens: number;
        let thinkingTokensForBudget = 0;
        if (isBillingPreflight) {
            const probeTokens = Math.min(options.config?.maxTokens || seatMaxTokens, seatMaxTokens);
            maxTokens = Math.max(1, Math.min(probeTokens, modelProfile.realMaxOutputTokens));
        } else {
            const appliedWire = (options.config as any)?.__seatOutputCapApplied === true;
            const seatCap = getSeatOutputCap('nvidia', options.modelName, options.role, options.agentId, {
                visibleAnswerCap: options.config?.maxTokens,
                thinkingLevel: seatThinkingLevel
            });
            thinkingTokensForBudget = seatCap.thinkingTokens;
            const proposedTokens = appliedWire
                ? Math.max(1, Math.floor(Number(options.config?.maxTokens) || 0))
                : seatCap.cap;
            maxTokens = Math.max(
                1,
                Math.min(proposedTokens, modelProfile.realMaxOutputTokens, practicalMax)
            );
        }
        if (isQuantLightningFallback && !isBillingPreflight) {
            console.warn(
                `[NVIDIA] a1 lightning fallback uses a single attempt with the ${timeoutMs}ms seat window (no timeout retry).`
            );
        }
        if (!isBillingPreflight && (isQuantLightningFallback || timeoutMs < NVIDIA_REASONING_SEAT_TIMEOUT_MS)) {
            const promptChars = String(options.systemInstruction || '').length + String(options.prompt || '').length;
            console.warn(
                `[seat-budget] seat=${options.agentId || options.role || 'unknown'} timeoutMs=${timeoutMs} windowMs=${timeoutMs} promptChars=${promptChars} thinkingLevel=${seatThinkingLevel} visibleCap=${resolveVisibleAnswerCap(options.config as any) ?? 0} wireCap=${maxTokens}`
            );
        }

        const isLightning30b = /lightning-30b/i.test(String(options.modelName || ''));
        const sendLightningReasoningBudget = isLightning30b && !isBillingPreflight && thinkingTokensForBudget > 0;
        const buildExtraBody = () => {
            if (!isReasoning) return undefined;
            if (isBillingPreflight) {
                return { chat_template_kwargs: { enable_thinking: false } };
            }
            // reasoning_effort controls thinking on every seat. Do not also send
            // chat_template_kwargs: vLLM lets that override reasoning_effort, which bypasses
            // the model's medium/high branch and runs full-depth thinking.
            return {
                reasoning_effort: seatThinkingLevel,
                ...(sendLightningReasoningBudget ? { reasoning_budget: thinkingTokensForBudget } : {})
            };
        };

        try {
            return await executeOpenAiCompatibleChat(options, {
                providerName: this.providerName,
                providerLabel: 'NVIDIA',
                endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
                apiKey: key,
                modelName: options.modelName,
                messages,
                maxTokens,
                visibleAnswerCap: resolveVisibleAnswerCap(options.config as any),
                temperature: 0.2,
                isJson,
                timeoutMs,
                extraBody: buildExtraBody(),
                ...(sendLightningReasoningBudget ? { extraBodyOn400Fallback: { reasoning_budget: undefined } } : {}),
                // Retry a timeout once for quant/non-quant NVIDIA calls and slow models; keep the Super
                // analyst fallback and billing preflight single-attempt, except quant a1 keeps its
                // bounded retry on a Super fallback too. A stalled healthy model gets one bounded
                // retry with the same timeout instead of an immediate failover.
                // MAX_TOKENS/EMPTY_COMPLETION/EMPTY_REASONING fail over, never retry.
                retryOnTimeout: !isBillingPreflight && !isQuantLightningFallback && (!isSuperFallbackSeat || isProposer),
                format429Error: (_status, errorText) => `[RATE_LIMIT_429] NVIDIA rate limit: ${errorText}`,
                format500Error: (status, errorText) => `[SERVER_ERROR_${status}] NVIDIA: ${errorText}`
            });
        } catch (err: any) {
            const reasoningExhausted =
                err?.reason === 'reasoning_exhausted' || /\[EMPTY_REASONING\]/i.test(String(err?.message || ''));
            if (reasoningExhausted && isReasoning && !isBillingPreflight) {
                console.warn(
                    `[nvidia-thinking] seat=${options.agentId || options.role || 'unknown'} model=${options.modelName || 'unknown'} reason=empty_reasoning_failover maxTokens=${maxTokens} timeoutMs=${timeoutMs}`
                );
            }
            throw err;
        }
    }
}
