import type { MemoryCortex } from '../memory/cortex.ts';
import type { Provider, ProviderCredential } from '../types.ts';
import { Agent, DEFAULT_PROVIDER_MODELS } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { resolveProvider } from '../engine/utils.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { isModelDead } from '../server/modelsProvider.ts';
import { parseJsonSafe } from '../parser/parseJsonSafe.ts';
import { sanitizeMemoryRecallFields, sanitizeStaleRowReferences } from '../memory/memorySanitizer.ts';
import { normalizeDomain } from '../memory/tags.ts';

export interface OfflineReflectionInput {
    workflowId?: string;
    originApp?: string;
    outcome: string;
    domain?: string;
    rubricScore?: number;
    numericActual?: number;
    numericPredicted?: number;
    correctionText?: string;
    task?: string;
    reason?: string;
    predictionSummary?: string;
    workflowRecord?: any;
    cortex: MemoryCortex;
    agent?: Agent | { run: (prompt: string, context?: any, config?: any) => Promise<any> };
}

export interface DistilledDomainGuardrail {
    id: string;
    appId: string;
    domain: string;
    rule: string;
    triggerCondition: string;
    verificationCheck: string;
    severity: 'high' | 'medium';
    createdAt: string;
    rubricScore?: number;
    numericErrorRatio?: number;
}

export interface OfflineReflectionResult {
    rule: string;
    reason: string;
    category: 'failure_reflection';
    lessonId: string;
    storedId?: string | null;
    distilledGuardrail: DistilledDomainGuardrail;
    /** Named outcome when no reflection provider remains (for example after provider removal). */
    providerOutcome?: 'no_remaining_provider';
}

const MAX_DISTILLED_GUARDRAILS = 200;
const distilledGuardrailsStore: DistilledDomainGuardrail[] = [];

function sanitizeGuardrail(guardrail: DistilledDomainGuardrail): DistilledDomainGuardrail {
    return {
        ...guardrail,
        rule: sanitizeStaleRowReferences(guardrail.rule),
        triggerCondition: sanitizeStaleRowReferences(guardrail.triggerCondition),
        verificationCheck: sanitizeStaleRowReferences(guardrail.verificationCheck)
    };
}

export function recordDistilledGuardrail(guardrail: DistilledDomainGuardrail): void {
    const safeGuardrail = sanitizeGuardrail(guardrail);
    const duplicate = distilledGuardrailsStore.find(
        g => g.appId === safeGuardrail.appId && g.domain === safeGuardrail.domain && g.rule === safeGuardrail.rule
    );
    if (duplicate) return;
    distilledGuardrailsStore.unshift(safeGuardrail);
    if (distilledGuardrailsStore.length > MAX_DISTILLED_GUARDRAILS) {
        distilledGuardrailsStore.length = MAX_DISTILLED_GUARDRAILS;
    }
}

export function clearDistilledGuardrails(): void {
    distilledGuardrailsStore.length = 0;
}

const GENERIC_GUARDRAIL_DOMAINS = new Set(['general', 'general_tabular', 'sports_analytics', 'sports-betting', 'sports_betting']);

/** Maps a stored or requested guardrail domain to its canonical key. */
export function guardrailDomainKey(value: unknown): string {
    const raw = String(value ?? '').trim();
    return normalizeDomain(raw || undefined);
}

/** Generic persona profiles cover every guardrail for the app. */
export function isGenericGuardrailRequest(domainKey: string): boolean {
    return !domainKey || GENERIC_GUARDRAIL_DOMAINS.has(domainKey);
}

/** Specific requests match the same domain or a generic guardrail. */
export function matchesGuardrailDomain(itemDomain: unknown, requestedDomainKey: string, genericRequest: boolean): boolean {
    if (genericRequest) return true;
    const itemKey = guardrailDomainKey(itemDomain);
    if (!itemKey || itemKey === 'general' || itemKey === 'general_tabular') return true;
    return itemKey === requestedDomainKey;
}

export async function getDistilledDomainGuardrails(options: {
    appId: string;
    domain?: string;
    cortex?: MemoryCortex;
    limit?: number;
    /** S4a: morning slate keeps Qdrant lesson retrieval off. */
    disableMemoryRetrieval?: boolean;
    /** S4a: shared slate/run lesson budget for Qdrant guardrail reads. */
    runBudget?: { lessonLimit: number; usedLessons: number };
}): Promise<DistilledDomainGuardrail[]> {
    const limit = Math.max(1, Math.min(10, options.limit ?? 4));
    const normApp = String(options.appId || 'swarm').trim().toLowerCase();
    const requestedDomainRaw = typeof options.domain === 'string' ? options.domain.trim() : '';
    const requestedDomainKey = guardrailDomainKey(requestedDomainRaw);
    const genericDomainRequest = isGenericGuardrailRequest(requestedDomainKey);

    const matches = distilledGuardrailsStore.filter(g => {
        const sameApp = g.appId.toLowerCase() === normApp || g.appId.toLowerCase() === 'global';
        if (!sameApp) return false;
        return matchesGuardrailDomain(g.domain, requestedDomainKey, genericDomainRequest);
    });

    if (
        !options.disableMemoryRetrieval &&
        matches.length < limit &&
        options.cortex &&
        typeof options.cortex.retrieve === 'function'
    ) {
        const budget = options.runBudget;
        const remainingBudget = budget
            ? Math.max(
                  0,
                  Math.floor(
                      (Number.isFinite(budget.lessonLimit) ? budget.lessonLimit : 0) -
                          (Number.isFinite(budget.usedLessons) ? budget.usedLessons : 0)
                  )
              )
            : undefined;
        if (remainingBudget !== 0) {
            try {
                const queryLimit = remainingBudget === undefined
                    ? limit * 2
                    : Math.max(1, Math.min(limit * 2, remainingBudget));
                const retrievalOptions = {
                    appId: options.appId,
                    ...(genericDomainRequest
                        ? {}
                        : { domains: [requestedDomainRaw, 'general', 'general_tabular'] }),
                    includeShared: false,
                    limit: queryLimit
                };
                const retrieved = await options.cortex.retrieve(
                    `failure_reflection guardrail ${requestedDomainKey}`,
                    retrievalOptions,
                    queryLimit
                );
                if (Array.isArray(retrieved)) {
                    for (const item of retrieved) {
                        if (matches.length >= limit) break;
                        if (budget) {
                            const used = Number.isFinite(budget.usedLessons) ? Math.floor(budget.usedLessons) : 0;
                            const cap = Number.isFinite(budget.lessonLimit) ? Math.floor(budget.lessonLimit) : 0;
                            if (used >= cap) break;
                        }
                        if (!item || typeof item !== 'object') continue;
                        const category = String(item.category || '').trim().toLowerCase();
                        const memoryTypes = [item.memoryType, item.memory_type, item.type].map(value =>
                            String(value || '').trim().toLowerCase()
                        );
                        const isGuardrailLesson =
                            category === 'failure_reflection' ||
                            memoryTypes.includes('failure_reflection') ||
                            memoryTypes.includes('graded_lesson');
                        if (!isGuardrailLesson) continue;
                        const rule = sanitizeStaleRowReferences(String(item.rule || '').trim());
                        if (!rule) continue;
                        if (matches.some(m => m.rule === rule)) continue;
                        const itemApp = String(item.appId || item.originApp || item.app_id || options.appId).trim();
                        const itemAppKey = itemApp.toLowerCase();
                        if (itemAppKey !== normApp && itemAppKey !== 'global') continue;
                        const itemDomain = String(
                            item.domain ||
                            item.sport ||
                            item.sportKey ||
                            item.sport_key ||
                            requestedDomainRaw ||
                            requestedDomainKey
                        ).trim();
                        if (!matchesGuardrailDomain(itemDomain, requestedDomainKey, genericDomainRequest)) continue;
                        matches.push({
                            id: String(item.lessonId || item.id || crypto.randomUUID()),
                            appId: itemApp,
                            domain: itemDomain || requestedDomainKey || 'general',
                            rule,
                            triggerCondition: sanitizeStaleRowReferences(String(item.triggerCondition || item.trigger_condition || `domain=${requestedDomainKey || 'general'}`)),
                            verificationCheck: sanitizeStaleRowReferences(String(item.verificationCheck || item.verification_check || item.reason || 'Verify prior guardrail condition before finalizing output.')),
                            severity: item.severity === 'high' ? 'high' : 'medium',
                            createdAt: String(item.date || item.gradedAt || item.timestamp || item.createdAt || new Date().toISOString())
                        });
                        if (budget) {
                            budget.usedLessons = Math.max(0, Math.floor(budget.usedLessons || 0)) + 1;
                        }
                    }
                }
            } catch {
                // Fail closed to the in-memory guardrail store when the cortex read fails.
            }
        }
    }

    return matches.slice(0, limit).map(sanitizeGuardrail);
}

export function formatDistilledGuardrailsBlock(guardrails: DistilledDomainGuardrail[]): string {
    if (!Array.isArray(guardrails) || guardrails.length === 0) return '';
    const lines = ['=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ==='];
    for (const g of guardrails.slice(0, 4)) {
        lines.push(`- [${g.domain} | ${g.severity.toUpperCase()}] ${sanitizeStaleRowReferences(g.rule)}`);
        if (g.verificationCheck) {
            lines.push(`  Check: ${sanitizeStaleRowReferences(g.verificationCheck)}`);
        }
    }
    return lines.join('\n');
}

function computeNumericErrorRatio(actual?: number, predicted?: number): number | undefined {
    if (typeof actual !== 'number' || typeof predicted !== 'number') return undefined;
    if (!Number.isFinite(actual) || !Number.isFinite(predicted)) return undefined;
    return Number((Math.abs(actual - predicted) / Math.max(Math.abs(actual), 1)).toFixed(4));
}

const REFLECTION_PROVIDER_PRIORITY: readonly Provider[] = ['gemini', 'groq'];

type ReflectionTarget = ProviderCredential & { modelName: string };

function buildDefaultReflectionAgent(): Agent | undefined {
    const configuredTargets: ReflectionTarget[] = [];
    for (const provider of REFLECTION_PROVIDER_PRIORITY) {
        const modelName = DEFAULT_PROVIDER_MODELS[provider];
        if (!modelName || modelName.toLowerCase() === 'default') continue;
        const { key, client } = resolveProvider(provider, {} as any);
        if (!key) continue;
        if (isModelDead(provider, modelName)) continue;
        configuredTargets.push({ provider, modelName, apiKey: key, aiClient: client });
    }

    const healthyTargets = configuredTargets.filter(
        (target) => !globalProviderLimiter.getSkipReason(String(target.provider), target.modelName)
    );
    const [primary, ...fallbacks] = healthyTargets;
    if (!primary) return undefined;

    const agent = new Agent(
        'Meta-Learning Reflection Agent',
        primary.modelName,
        primary.provider,
        primary.apiKey,
        primary.aiClient,
        fallbacks
    );
    agent.preserveFallbackOrder = true;
    return agent;
}

/**
 * Meta-Learning Failure Reflection (offline):
 * When an outcome is graded as 'loss', low rubric score, high numeric error, or receives correction text,
 * triggers an asynchronous reflection job. Formulates a preventative rule + structured domain guardrail
 * and stores the lesson into Memory Cortex via upsertGradedLesson.
 */
export async function triggerOfflineFailureReflection(
    input: OfflineReflectionInput
): Promise<OfflineReflectionResult> {
    const task = sanitizeStaleRowReferences(input.task || input.workflowRecord?.task || 'Predictive analysis');
    const domain = (input.domain || input.workflowRecord?.domain || 'general_tabular').trim();
    const numericErrorRatio = computeNumericErrorRatio(input.numericActual, input.numericPredicted);
    const correctionNote = input.correctionText?.trim()
        ? ` Correction: ${sanitizeStaleRowReferences(input.correctionText.trim())}`
        : '';
    const numericNote = numericErrorRatio !== undefined
        ? ` Numeric Deviation: predicted=${input.numericPredicted}, actual=${input.numericActual} (error_ratio=${numericErrorRatio}).`
        : '';
    const rubricNote = typeof input.rubricScore === 'number' && Number.isFinite(input.rubricScore)
        ? ` Rubric Score: ${input.rubricScore}.`
        : '';

    const reason = sanitizeStaleRowReferences((input.reason || input.workflowRecord?.reason || 'Prediction deviated from actual outcome') + correctionNote + numericNote);
    const summary = sanitizeStaleRowReferences(input.predictionSummary || input.workflowRecord?.finalAnalysis?.summary || 'N/A');

    const reflectionPrompt = `You are an expert Swarm Meta-Learning Reflection Agent.
A previous swarm analysis/prediction failed (Outcome: ${input.outcome}, Domain: ${domain}).${rubricNote}${numericNote}

Context:
Task: ${task}
Observed Failure Reason: ${reason}
Previous Summary: ${summary}

Analyze this failure deeply:
1. What unstated assumption or missed anomaly caused this prediction to fail?
2. Formulate 1 concise, preventative, actionable rule that the swarm must follow in the future to avoid repeating this exact error.

Output strictly valid JSON matching this schema:
{
  "rule": "Concise preventative rule (max 2 sentences)",
  "reason": "Detailed explanation of the missed anomaly or unstated assumption",
  "triggerCondition": "When this guardrail applies (e.g. domain/pattern)",
  "verificationCheck": "Concrete check Critic/Verifier must run",
  "category": "failure_reflection"
}`;

    let parsed: {
        rule?: string;
        reason?: string;
        triggerCondition?: string;
        verificationCheck?: string;
        category?: string;
    } | null = null;

    // 1. Attempt LLM execution with provided agent or available provider
    const reflectionAgent = input.agent || buildDefaultReflectionAgent();
    const providerOutcome: 'no_remaining_provider' | undefined = !reflectionAgent
        ? 'no_remaining_provider'
        : undefined;
    if (!reflectionAgent) {
        console.warn('[offlineReflection] no_remaining_provider: no reflection provider key remains; using heuristic guardrail');
    }

    if (reflectionAgent && typeof reflectionAgent.run === 'function') {
        try {
            const raw = await reflectionAgent.run(reflectionPrompt, new SwarmContext(), {
                responseMimeType: 'application/json',
                maxTokens: 450
            });
            parsed = parseJsonSafe(raw);
        } catch {
            // LLM reflection failed or threw, fall back to heuristic
        }
    }

    // 2. Heuristic fallback if LLM was unavailable or output was invalid
    const fallbackRuleBase = input.correctionText?.trim()
        ? `Enforce caller correction for "${task.slice(0, 80)}": ${sanitizeStaleRowReferences(input.correctionText.trim()).slice(0, 140)}.`
        : `Preventative Rule: Re-verify unstated assumptions and anomalies for "${task.slice(0, 100)}" before concluding conviction under ${reason.slice(0, 100)}.`;

    const rule = sanitizeStaleRowReferences((typeof parsed?.rule === 'string' && parsed.rule.trim().length > 0)
        ? parsed.rule.trim()
        : fallbackRuleBase);

    const finalReason = sanitizeStaleRowReferences((typeof parsed?.reason === 'string' && parsed.reason.trim().length > 0)
        ? parsed.reason.trim()
        : `Unstated assumption or missed anomaly observed in failed outcome: ${reason}`);

    const triggerCondition = sanitizeStaleRowReferences((typeof parsed?.triggerCondition === 'string' && parsed.triggerCondition.trim().length > 0)
        ? parsed.triggerCondition.trim()
        : `domain=${domain}; task~${task.slice(0, 60)}`);

    const verificationCheck = sanitizeStaleRowReferences((typeof parsed?.verificationCheck === 'string' && parsed.verificationCheck.trim().length > 0)
        ? parsed.verificationCheck.trim()
        : `Cross-check [ROW_#] evidence and deterministic rollups against: ${rule.slice(0, 120)}`);

    const severity: 'high' | 'medium' =
        input.outcome === 'loss' ||
        (typeof input.rubricScore === 'number' && input.rubricScore < 0.4) ||
        (numericErrorRatio !== undefined && numericErrorRatio >= 0.25)
            ? 'high'
            : 'medium';

    const nowIso = new Date().toISOString();
    const lessonId = `lesson:failure_reflection:${input.workflowId || Date.now()}:${crypto.randomUUID().slice(0, 8)}`;

    const distilledGuardrail: DistilledDomainGuardrail = {
        id: lessonId,
        appId: input.originApp || 'swarm',
        domain,
        rule,
        triggerCondition,
        verificationCheck,
        severity,
        createdAt: nowIso,
        ...(typeof input.rubricScore === 'number' ? { rubricScore: input.rubricScore } : {}),
        ...(numericErrorRatio !== undefined ? { numericErrorRatio } : {})
    };
    recordDistilledGuardrail(distilledGuardrail);

    // 3. Store in Memory Cortex
    const pointPayload = sanitizeMemoryRecallFields({
        id: lessonId,
        lessonId,
        workflowId: input.workflowId,
        appId: input.originApp || 'swarm',
        originApp: input.originApp || 'swarm',
        domain,
        rule,
        reason: finalReason,
        triggerCondition,
        verificationCheck,
        severity,
        ...(typeof input.rubricScore === 'number' ? { rubricScore: input.rubricScore } : {}),
        ...(numericErrorRatio !== undefined ? { numericErrorRatio } : {}),
        category: 'failure_reflection' as const,
        outcome: input.outcome,
        type: 'graded_lesson',
        memoryType: 'graded_lesson',
        gradedAt: nowIso,
        feedbackProcessed: true,
        date: nowIso
    });

    let storedId: string | null = null;
    if (input.cortex && typeof input.cortex.upsertGradedLesson === 'function') {
        storedId = await input.cortex.upsertGradedLesson(lessonId, pointPayload);
    }

    return {
        rule,
        reason: finalReason,
        category: 'failure_reflection',
        lessonId,
        storedId,
        distilledGuardrail,
        ...(providerOutcome ? { providerOutcome } : {})
    };
}
