import { buildBillingPreflightCallOptions, cleanToken, buildStandardMessages, type ProviderAdapter, type ProviderCallOptions } from './adapter.ts';
import type { ProviderBillingPreflightResult } from '../types.ts';
import { executeOpenAiCompatibleChat } from './baseOpenAi.ts';
import { LimiterSkipError } from './limiter.ts';
import { GROQ_REQUEST_POLICY, getModelCapabilities } from '../capabilityRegistry.ts';

const GROQ_CAPABILITIES = getModelCapabilities('groq', 'openai/gpt-oss-120b');

/**
 * PS2 Groq budget modes (passed explicitly by callers via config.groqMode):
 * - 'chat':    prompt capped at 18,000 chars; max_tokens = min(2000, 7000 - ceil(promptChars/4)); < 800 => skip Groq (next fallback).
 * - scorecard (chat + config.maxTokensCap, R2): max_tokens = min(cap, 7000 - ceil(promptChars/4)); the same < 800 => skip rule applies first.
 * - 'morning': unchanged legacy behavior (6,000-char cap + computeGroqMaxTokens 6k-total clamp).
 * A call with no groqMode (critic, verification, other callers) keeps the legacy/morning behavior.
 */
export type GroqMode = 'chat' | 'morning';
export const GROQ_CHAT_PROMPT_CHARS = GROQ_CAPABILITIES.chatPromptChars ?? 18_000;
export const GROQ_MORNING_PROMPT_CHARS = GROQ_CAPABILITIES.morningPromptChars ?? 6_000;
export const GROQ_CHAT_MAX_TOKENS = GROQ_CAPABILITIES.chatMaxOutputTokens ?? 2_000;
export const GROQ_CHAT_TPM_BUDGET = GROQ_CAPABILITIES.chatTpmBudget ?? 7_000;
export const GROQ_CHAT_MIN_TOKENS = GROQ_CAPABILITIES.minOutputTokens ?? 800;

export function groqPromptCharCap(mode?: unknown): number {
    return mode === 'chat' ? GROQ_CHAT_PROMPT_CHARS : GROQ_MORNING_PROMPT_CHARS;
}

/** Chat mode: min(2000, 7000 - ceil(promptChars/4)). promptChars = system instruction + capped prompt. */
export function computeGroqChatMaxTokens(promptChars: number): number {
    return Math.min(GROQ_CHAT_MAX_TOKENS, GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4));
}

export function pruneInputHistory(text: string): string {
    if (!text) return text;
    return text
        .replace(/(?:Historical Baselines|Historical Context|History|Conversation History|Historical Notes|Prior Observations|Recent News|Old News):\s*[\s\S]*?(?=(?:\n\n[A-Z]|\n\n###?|Data Chunk|Metadata|$))/gi, '')
        .replace(/(?:###?\s*(?:Historical Baselines|Historical Context|History|Conversation History|Historical Notes|Prior Rounds|Recent News|Old News)[\s\S]*?)(?=(?:###?|\n\n[A-Z]|Data Chunk|Metadata|$))/gi, '')
        .trim();
}

/**
 * R2-S1 scorecard analysts (chat mode + config.maxTokensCap): min(cap, 7000 - ceil(promptChars/4)).
 * Same ceil(chars/4) estimate and 7000 TPM budget as computeGroqChatMaxTokens; the cap (default 800, or
 * settings.scorecardAnalystMaxTokens) takes the place of the 2000 chat ceiling.
 * Prunes input history before rejecting requests under the 7,000 TPM limit.
 */
export function computeGroqScorecardMaxTokens(
    cap: number,
    promptCharsOrText: number | string,
    promptText?: string
): number {
    let promptChars: number;
    const textToPrune = typeof promptCharsOrText === 'string' ? promptCharsOrText : promptText;

    if (typeof promptCharsOrText === 'number') {
        promptChars = promptCharsOrText;
    } else {
        promptChars = promptCharsOrText.length;
    }

    let remainder = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4);

    if (remainder < GROQ_CHAT_MIN_TOKENS && textToPrune) {
        const pruned = pruneInputHistory(textToPrune);
        if (pruned.length < textToPrune.length) {
            promptChars = typeof promptCharsOrText === 'number'
                ? promptChars - (textToPrune.length - pruned.length)
                : pruned.length;
            remainder = GROQ_CHAT_TPM_BUDGET - Math.ceil(Math.max(0, promptChars) / 4);
        }
    }

    return Math.min(Math.floor(cap), remainder);
}

export function capGroqPrompt(prompt: string, maxChars: number = GROQ_MORNING_PROMPT_CHARS): string {
    if (!prompt || prompt.length <= maxChars) return prompt;

    // 1. Cut alternate markets, old news, and non-essential commentary first
    let pruned = prompt
        .replace(/(?:###?\s*(?:Alternate Markets|Other Markets|Props|Historical Notes|Recent News|Old News)[\s\S]*?)(?=(?:###?|\n\n[A-Z]|$))/gi, '')
        .replace(/(?:Alternate Markets|Other Lines|Recent News|Old News):\s*[\s\S]*?(?=(?:\n\n|$))/gi, '');

    if (pruned.length <= maxChars) return pruned;

    // 2. If still over maxChars, truncate cleanly to maxChars
    return pruned.slice(0, maxChars);
}

export function computeGroqMaxTokens(options: ProviderCallOptions, estimatedPromptTokens: number): number {
    const isManager = Boolean(
        options.role?.toLowerCase().includes('manager') ||
        options.role?.toLowerCase().includes('compiler') ||
        options.role?.toLowerCase().includes('judge') ||
        options.systemInstruction?.toLowerCase().includes('manager') ||
        options.systemInstruction?.toLowerCase().includes('godview compiler')
    );

    // Default: 1024 for analyst/critic calls, 2048 for manager
    const defaultMaxTokens = isManager
        ? GROQ_REQUEST_POLICY.legacyManagerOutputTokens
        : GROQ_REQUEST_POLICY.legacyDefaultOutputTokens;
    let maxTokens = options.config?.maxTokens || defaultMaxTokens;

    // If caller passes higher maxTokens or if prompt is large, clamp so estimatedPromptTokens + maxTokens stays under the legacy total
    if (estimatedPromptTokens + maxTokens > GROQ_REQUEST_POLICY.legacyTokenClamp) {
        maxTokens = Math.max(GROQ_REQUEST_POLICY.legacyMinOutputTokens, GROQ_REQUEST_POLICY.legacyTokenClamp - estimatedPromptTokens);
    }

    return maxTokens;
}

export const GROQ_GPT_OSS_120B_MAX_COMPLETION_TOKENS = GROQ_CAPABILITIES.maxCompletionTokens ?? 1_500;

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
}): 'low' | 'medium' | 'high' {
    const explicitEffort = String(
        options.config?.reasoning_effort ||
        options.config?.reasoningEffort ||
        options.config?.reasoning?.effort ||
        ''
    ).toLowerCase().trim();
    if (isManagerSeatRole(options.role, options.agentId)) {
        // Manager / GodView Compiler on Groq gpt-oss-120b: cap unset or "high" at "low"
        // so compilation stays fast (~2-5s instead of ~55s); preserve explicit "medium" if requested.
        return explicitEffort === 'medium' ? 'medium' : 'low';
    }
    return (explicitEffort === 'low' || explicitEffort === 'medium' || explicitEffort === 'high')
        ? explicitEffort
        : 'low';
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
        const optionsWithCappedPrompt = { ...options, prompt: promptText };
        const messages = buildStandardMessages(optionsWithCappedPrompt);

        // Estimate prompt tokens (~4 chars per token)
        let totalPromptLength = (options.systemInstruction?.length || 0) + promptText.length;
        const estimatedPromptTokens = Math.ceil(totalPromptLength / 4);
        // R2-S1: scorecard analysts send config.maxTokensCap (default 800, or settings.scorecardAnalystMaxTokens).
        const rawCap = Number(options.config?.maxTokensCap);
        const maxTokensCap = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : 0;
        let maxTokens: number;
        if (mode === 'chat') {
            maxTokens = computeGroqChatMaxTokens(totalPromptLength);
            if (maxTokens < GROQ_CHAT_MIN_TOKENS) {
                // Prune input history before rejecting requests under the 7,000 TPM limit
                const pruned = pruneInputHistory(promptText);
                if (pruned.length < promptText.length) {
                    promptText = pruned;
                    totalPromptLength = (options.systemInstruction?.length || 0) + promptText.length;
                    maxTokens = computeGroqChatMaxTokens(totalPromptLength);
                }
            }
            if (maxTokens < GROQ_CHAT_MIN_TOKENS) {
                // No harder truncation: skip Groq so Agent.run moves to the next fallback immediately.
                // Scorecard calls hit the same rule: if 7000 - prompt tokens < 800, Groq is skipped (never a smaller cap).
                throw new LimiterSkipError('groq', options.modelName, `chat max_tokens budget ${maxTokens} < ${GROQ_CHAT_MIN_TOKENS}; skipping Groq`);
            }
            if (maxTokensCap) {
                // R2-S1 scorecard: min(cap, 7000 - prompt tokens). The remainder is >= 800 here.
                maxTokens = computeGroqScorecardMaxTokens(maxTokensCap, totalPromptLength, promptText);
            }
        } else {
            maxTokens = computeGroqMaxTokens(options, estimatedPromptTokens);
            // Morning/legacy mode never runs scorecards; a cap there only lowers max_tokens.
            if (maxTokensCap) maxTokens = Math.min(maxTokens, maxTokensCap);
        }

        const isJson = options.config?.responseMimeType === 'application/json';
        const timeoutMs = options.timeoutMs || options.config?.timeoutMs || 30000;
        const roleLower = String(options.role || '').toLowerCase();
        const isCriticOrVerifier = roleLower.includes('critic') || roleLower.includes('verif') || roleLower.includes('risk');

        let extraBody: Record<string, any> | undefined;
        if (isGroqGptOss120b(options.modelName)) {
            const reasoningEffort = resolveGroqGptOss120bReasoningEffort({
                role: options.role,
                agentId: options.agentId,
                config: options.config as Record<string, any> | undefined
            });
            const cappedCompletionTokens = Math.min(maxTokens, GROQ_GPT_OSS_120B_MAX_COMPLETION_TOKENS);
            if (isJson || isCriticOrVerifier) {
                maxTokens = cappedCompletionTokens;
            }
            extraBody = {
                reasoning_effort: reasoningEffort,
                max_completion_tokens: cappedCompletionTokens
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
            isJson,
            timeoutMs,
            ...(extraBody ? { extraBody } : {})
        });
    }
}
