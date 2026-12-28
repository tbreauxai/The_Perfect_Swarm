import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { DEFAULT_THINKING_LEVEL, isOutputProbeRole, resolveVisibleAnswerCap } from '../seatOutputBudget.ts';
import { LimiterSkipError } from './limiter.ts';
import { applyReasoningOutputReserve, getModelCapabilities, getModelOutputProfile, getProviderProfile } from './profiles/registry.ts';
import { capGroqPrompt, groqPromptCharCap, pruneInputHistory } from '../promptFitPolicy.ts';

const GROQ_CAPABILITIES = getModelCapabilities('groq', 'openai/gpt-oss-120b');

/**
 * PS2 Groq budget modes (passed explicitly by callers via config.groqMode):
 * - 'chat':    prompt capped at 18,000 chars; max_tokens = min(real model max, 4,608, 7,000 - ceil(promptChars/4)).
 * - scorecard (chat + config.maxTokensCap): max_tokens = min(caller cap + reasoning reserve, real max, 4,608, 7,000 - prompt tokens).
 * - 'morning': prompt capped at 6,000 chars + the same 7,000 TPM floor remainder bound.
 * The 7,000-token TPM remainder is our tested safety floor (published free tier is 8,000 TPM), never an invented low cap.
 */
export type GroqMode = 'chat' | 'morning';
export const GROQ_CHAT_PROMPT_CHARS = GROQ_CAPABILITIES.chatPromptChars!;
export const GROQ_MORNING_PROMPT_CHARS = GROQ_CAPABILITIES.morningPromptChars!;
export const GROQ_CHAT_TPM_BUDGET = GROQ_CAPABILITIES.chatTpmBudget!;
/** Groq per-call output ceiling from the plan: min(4,608, 7,000 TPM floor - T_prompt). */
export const GROQ_OUTPUT_CAP_TOKENS = getProviderProfile('groq').seatOutput.outputCapTokens!;
/** Below this many viable output tokens a Groq call is skipped with LimiterSkipError. */
export const GROQ_MIN_VIABLE_OUTPUT_TOKENS = getProviderProfile('groq').seatOutput.minViableOutputTokens!;

/** Chat mode: min(real model max, 4608, 7,000 TPM floor - ceil(promptChars/4)). promptChars = system instruction + capped prompt. */
export function computeGroqChatMaxTokens(promptChars: number, modelName?: string): number {
    const realMax = getModelOutputProfile('groq', modelName || 'openai/gpt-oss-120b').realMaxOutputTokens;
    const remainder = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4);
    return Math.max(0, Math.min(realMax, GROQ_OUTPUT_CAP_TOKENS, remainder));
}

/**
 * Explicit scorecard cap path (only when a caller still sets a cap):
 * min(cap, real model max, 4,608, 7,000 TPM floor - ceil(promptChars/4)).
 * Prunes input history only when the 7,000 TPM floor remainder is already exhausted.
 */
export function computeGroqScorecardMaxTokens(
    cap: number,
    promptCharsOrText: number | string,
    promptText?: string,
    modelName?: string
): number {
    let promptChars: number;
    const textToPrune = typeof promptCharsOrText === 'string' ? promptCharsOrText : promptText;

    if (typeof promptCharsOrText === 'number') {
        promptChars = promptCharsOrText;
    } else {
        promptChars = promptCharsOrText.length;
    }

    let remainder = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4);

    if (remainder < Math.floor(cap) && textToPrune) {
        const pruned = pruneInputHistory(textToPrune);
        if (pruned.length < textToPrune.length) {
            promptChars = typeof promptCharsOrText === 'number'
                ? promptChars - (textToPrune.length - pruned.length)
                : pruned.length;
            remainder = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4);
        }
    }

    const realMax = getModelOutputProfile('groq', modelName || 'openai/gpt-oss-120b').realMaxOutputTokens;
    return Math.max(0, Math.min(Math.floor(cap), realMax, GROQ_OUTPUT_CAP_TOKENS, remainder));
}

export function computeGroqMaxTokens(options: ProviderCallOptions, estimatedPromptTokens: number): number {
    const realMax = getModelOutputProfile('groq', options.modelName).realMaxOutputTokens;
    const remainder = GROQ_CHAT_TPM_BUDGET - Math.max(0, estimatedPromptTokens);
    const requested = options.config?.maxTokens;
    const desired = requested && Number.isFinite(requested) && requested > 0
        ? applyReasoningOutputReserve('groq', options.modelName, requested)
        : realMax;
    return Math.max(0, Math.min(desired, realMax, GROQ_OUTPUT_CAP_TOKENS, remainder));
}

export function isGroqGptOss120b(modelName?: string): boolean {
    return String(modelName || '').trim().toLowerCase().replace(/^groq\//, '') === 'openai/gpt-oss-120b';
}

export function isManagerSeatRole(role?: string, agentId?: string): boolean {
    const r = String(role || '').trim().toLowerCase();
    const id = String(agentId || '').trim().toLowerCase();
    return (
        id === 'manager' ||
        r.includes('manager') ||
        r.includes('compiler') ||
        r.includes('judge')
    );
}

export function resolveGroqGptOss120bReasoningEffort(options: {
    role?: string;
    agentId?: string;
    config?: Record<string, any>;
}): string {
    const explicitEffort = String(
        options.config?.reasoning_effort ||
        options.config?.reasoningEffort ||
        options.config?.reasoning?.effort ||
        (options.config as any)?.thinkingLevel ||
        (options.config as any)?.thinking_level ||
        ''
    ).trim();
    if (explicitEffort) return explicitEffort;
    return DEFAULT_THINKING_LEVEL;
}

export class GroqAdapter implements ProviderAdapter {
    readonly providerName = 'groq';

    async preflightBilling(options: ProviderCallOptions): Promise<ProviderBillingPreflightResult> {
        await this.call(buildBillingPreflightCallOptions(options));
        return { ok: true, status: 200 };
    }

    async call(options: ProviderCallOptions): Promise<string> {
        const key = cleanToken(options.apiKey);
        if (!key) {
            throw new Error('Missing Groq API Key.');
        }

        // PS2: explicit mode. Chat caps at 18k chars; morning (and callers with no mode) keep the 6k cap.
        const mode: GroqMode = options.config?.groqMode === 'chat' ? 'chat' : 'morning';
        let promptText = capGroqPrompt(options.prompt, groqPromptCharCap(mode));

        // Estimate prompt tokens (~4 chars per token)
        let totalPromptLength = (options.systemInstruction?.length || 0) + promptText.length;
        const estimatedPromptTokens = Math.ceil(totalPromptLength / 4);
        const rawCap = Number(options.config?.maxTokensCap);
        const maxTokensCap = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : 0;
        const rawRequested = Number(options.config?.maxTokens);
        const requestedMaxTokens = Number.isFinite(rawRequested) && rawRequested > 0 ? Math.floor(rawRequested) : 0;
        const appliedWireCap = (options.config as any)?.__seatOutputCapApplied === true;
        let maxTokens: number;
        if (mode === 'chat') {
            maxTokens = computeGroqChatMaxTokens(totalPromptLength, options.modelName);
            if (maxTokens < 1) {
                // Free TPM only when the tested 7,000-token floor remainder is exhausted.
                const pruned = pruneInputHistory(promptText);
                if (pruned.length < promptText.length) {
                    promptText = pruned;
                    totalPromptLength = (options.systemInstruction?.length || 0) + promptText.length;
                    maxTokens = computeGroqChatMaxTokens(totalPromptLength, options.modelName);
                }
            }
            if (maxTokensCap) {
                const reservedCap = appliedWireCap
                    ? maxTokensCap
                    : applyReasoningOutputReserve('groq', options.modelName, maxTokensCap);
                const remainderBefore = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, totalPromptLength) / 4);
                if (remainderBefore < Math.floor(reservedCap)) {
                    const pruned = pruneInputHistory(promptText);
                    if (pruned.length < promptText.length) {
                        promptText = pruned;
                        totalPromptLength = (options.systemInstruction?.length || 0) + promptText.length;
                    }
                }
                maxTokens = computeGroqScorecardMaxTokens(reservedCap, totalPromptLength, promptText, options.modelName);
            } else if (requestedMaxTokens) {
                const reserved = appliedWireCap
                    ? requestedMaxTokens
                    : applyReasoningOutputReserve('groq', options.modelName, requestedMaxTokens);
                maxTokens = Math.min(maxTokens, reserved);
            }
            if (maxTokens < 1) {
                throw new LimiterSkipError('groq', options.modelName, 'chat TPM remainder is exhausted; skipping Groq');
            }
            if (!isOutputProbeRole(options.role) && maxTokens < GROQ_MIN_VIABLE_OUTPUT_TOKENS) {
                throw new LimiterSkipError(
                    'groq',
                    options.modelName,
                    `chat TPM remainder leaves ${maxTokens} tokens (<${GROQ_MIN_VIABLE_OUTPUT_TOKENS} minimum viable); skipping Groq`
                );
            }
        } else {
            maxTokens = computeGroqMaxTokens({ ...options, prompt: promptText }, estimatedPromptTokens);
            if (maxTokensCap) {
                const reservedCap = appliedWireCap
                    ? maxTokensCap
                    : applyReasoningOutputReserve('groq', options.modelName, maxTokensCap);
                maxTokens = Math.min(maxTokens, reservedCap);
            }
            if (requestedMaxTokens && appliedWireCap) {
                maxTokens = Math.min(maxTokens, requestedMaxTokens);
            }
            if (maxTokens < 1) {
                throw new LimiterSkipError('groq', options.modelName, 'TPM remainder is exhausted; skipping Groq');
            }
            if (!isOutputProbeRole(options.role) && maxTokens < GROQ_MIN_VIABLE_OUTPUT_TOKENS) {
                throw new LimiterSkipError(
                    'groq',
                    options.modelName,
                    `TPM remainder leaves ${maxTokens} tokens (<${GROQ_MIN_VIABLE_OUTPUT_TOKENS} minimum viable); skipping Groq`
                );
            }
        }

        // Build messages from the final prompt after any pruneInputHistory step.
        const messages = buildStandardMessages({ ...options, prompt: promptText });
        const isJson = options.config?.responseMimeType === 'application/json';
        const strictJsonSchema = isJson && options.config?.strictJsonSchema === true;
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || getProviderProfile('groq').requestPolicy.defaultTimeoutMs;

        let extraBody: Record<string, any> | undefined;
        if (isGroqGptOss120b(options.modelName)) {
            const reasoningEffort = resolveGroqGptOss120bReasoningEffort({
                role: options.role,
                agentId: options.agentId,
                config: options.config as Record<string, any> | undefined
            });
            extraBody = {
                reasoning_effort: reasoningEffort,
                max_completion_tokens: maxTokens
            };
        }

        return executeOpenAiCompatibleChat(options, {
            providerName: this.providerName,
            providerLabel: 'Groq',
            endpoint: 'https://api.groq.com/openai/v1/chat/completions',
            apiKey: key,
            modelName: options.modelName,
            messages,
            maxTokens,
            visibleAnswerCap: resolveVisibleAnswerCap(options.config as any),
            isJson,
            timeoutMs,
            ...(strictJsonSchema ? { stream: false } : {}),
            ...(extraBody ? { extraBody } : {})
        });
    }
}
