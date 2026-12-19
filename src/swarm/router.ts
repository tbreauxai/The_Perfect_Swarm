import type { GoogleGenAI } from '@google/genai';
import { Agent, DEFAULT_PROVIDER_MODELS } from './agent.ts';
import type { Provider } from './types.ts';

export type TaskComplexity = 'instant' | 'simple' | 'formatting' | 'complex';

export interface RouteConfig {
    complexity: TaskComplexity;
    role: string;
    systemInstruction?: string;
    apiKey: string;
    provider?: Provider;
    modelName?: string;
    aiClient?: GoogleGenAI;
}

export interface FastPathDecision {
    eligible: boolean;
    reason: string;
    targetTier: TaskComplexity;
    estimatedTokens: number;
}

const DEEP_KEYWORDS_REGEX = /\b(audit|deep|verify|verification|critique|root\s+cause|red\s+team|investigate|investigation|cross-reference|security|benchmark|correlate|correlation|vulnerability|vulnerabilities|synthesize|synthesis)\b/i;
const FORMAT_KEYWORDS_REGEX = /\b(format|table|csv|clean|structure|json|reformat)\b/i;

// Current free-tier defaults verified against live provider APIs/docs (L88).
export const ROUTER_GEMINI_INSTANT_MODEL = DEFAULT_PROVIDER_MODELS.gemini || 'gemini-3.5-flash-lite';
export const ROUTER_GEMINI_STANDARD_MODEL = 'gemini-3.8-flash';
export const ROUTER_GROQ_INSTANT_MODEL = 'openai/gpt-oss-20b';
export const ROUTER_OPENROUTER_FREE_MODEL = DEFAULT_PROVIDER_MODELS.openrouter || 'nvidia/nemotron-3.5-lightning:free';

export class ModelRouter {
    /**
     * Evaluates whether an incoming task and payload should be short-circuited via the fast-path.
     * Prevents low-complexity intents (< 60 tokens, e.g. quick summaries, greetings, direct questions)
     * from triggering heavy multi-agent profiling, chunk partitioning, Qdrant vector retrieval, and critic loops.
     */
    static evaluateFastPath(
        task: string,
        data: string = "",
        deepAnalysisRequested: boolean = false,
        forceFullSwarm: boolean = false
    ): FastPathDecision {
        const taskClean = (task || '').trim();
        const dataClean = (data || '').trim();
        const estimatedTokens = Math.ceil((taskClean.length + dataClean.length) / 4);

        if (forceFullSwarm) {
            return {
                eligible: false,
                reason: 'Full swarm execution explicitly requested via settings override; fast-path short-circuit bypassed.',
                targetTier: 'simple',
                estimatedTokens
            };
        }

        if (deepAnalysisRequested) {
            return {
                eligible: false,
                reason: 'Deep analysis explicitly requested; full swarm verification required.',
                targetTier: 'complex',
                estimatedTokens
            };
        }

        if (DEEP_KEYWORDS_REGEX.test(taskClean)) {
            return {
                eligible: false,
                reason: 'Task contains deep analysis or verification keywords.',
                targetTier: 'complex',
                estimatedTokens
            };
        }

        if (FORMAT_KEYWORDS_REGEX.test(taskClean)) {
            return {
                eligible: false,
                reason: 'Formatting task requires standard schema processing.',
                targetTier: 'formatting',
                estimatedTokens
            };
        }

        // Fast-path condition: task + data under 60 tokens AND data payload under 512 characters.
        // Simple factual Q&A ("which planet is hottest?", "name the third tallest mountain")
        // typically lands at 30-50 tokens — route it to a single fast analyst instead of the
        // full multi-agent swarm.
        if (estimatedTokens < 60 && dataClean.length < 512) {
            return {
                eligible: true,
                reason: `Low-complexity intent (${estimatedTokens} est. tokens) qualifies for fast-path short-circuiting.`,
                targetTier: 'instant',
                estimatedTokens
            };
        }

        return {
            eligible: false,
            reason: `Task complexity (${estimatedTokens} est. tokens, ${dataClean.length} bytes data) requires standard swarm orchestration.`,
            targetTier: estimatedTokens > 3000 ? 'complex' : 'simple',
            estimatedTokens
        };
    }

    /**
     * Quick boolean check for fast-path short-circuiting.
     */
    static isFastPathEligible(
        task: string,
        dataLength: number = 0,
        deepAnalysisRequested: boolean = false,
        forceFullSwarm: boolean = false
    ): boolean {
        if (forceFullSwarm || deepAnalysisRequested || dataLength >= 512) return false;
        const taskClean = (task || '').trim();
        const estTokens = Math.ceil((taskClean.length + dataLength) / 4);
        if (estTokens >= 60) return false;

        return !DEEP_KEYWORDS_REGEX.test(taskClean) && !FORMAT_KEYWORDS_REGEX.test(taskClean);
    }

    /**
     * Infers task complexity based on task description, data payload size, and chunk count.
     */
    static inferComplexity(
        task: string,
        dataLength: number = 0,
        chunkCount: number = 1,
        forceFullSwarm: boolean = false,
        options?: { userQuestion?: string; deepAnalysis?: boolean }
    ): TaskComplexity {
        const deepAnalysis = Boolean(options?.deepAnalysis);
        if (!forceFullSwarm && !deepAnalysis && this.isFastPathEligible(task, dataLength, false, forceFullSwarm)) {
            return 'instant';
        }
        const taskClean = (task || '').trim();
        if (DEEP_KEYWORDS_REGEX.test(taskClean) || chunkCount > 2 || dataLength > 15000) {
            return 'complex';
        }
        const skipFormatCheck = forceFullSwarm || deepAnalysis;
        const formatTarget = (options?.userQuestion ?? taskClean).trim();
        if (!skipFormatCheck && FORMAT_KEYWORDS_REGEX.test(formatTarget)) {
            return 'formatting';
        }
        return 'simple';
    }

    /**
     * Resolves the default recommended model for a given provider and complexity tier.
     */
    static getRecommendedModel(provider: Provider, complexity: TaskComplexity): string {
        const p = (provider || 'gemini').toLowerCase();
        switch (p) {
            case 'gemini':
                return complexity === 'instant' ? ROUTER_GEMINI_INSTANT_MODEL : ROUTER_GEMINI_STANDARD_MODEL;
            case 'groq':
                return complexity === 'instant' ? ROUTER_GROQ_INSTANT_MODEL : 'openai/gpt-oss-120b';
            case 'openrouter':
                return ROUTER_OPENROUTER_FREE_MODEL;
            case 'mistral':
                // mistral-small-latest is available on Mistral free API tier
                return 'mistral-small-latest';
            case 'cohere':
                return 'command-a-03-2025';
            case 'nvidia':
                return DEFAULT_PROVIDER_MODELS.nvidia || 'nvidia/nemotron-3.5-lightning-30b-a3b';
            case 'cloudflare':
                return DEFAULT_PROVIDER_MODELS.cloudflare || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
            // 'github' removed: GitHub Models was retired on 2026-07-30, so it falls through to the default.
            default:
                return ROUTER_GEMINI_STANDARD_MODEL;
        }
    }

    /**
     * Tiered model offloading by task complexity heuristic.
     * Routes deterministic verification, fast-path checks, and scorecards strictly to low-latency models,
     * reserving large context models strictly for high-entropy synthesis.
     */
    static classifyTieredModelOffload(
        task: string,
        provider: Provider,
        options?: { isScorecard?: boolean; isHeuristic?: boolean; dataLength?: number; chunkCount?: number }
    ): { modelName: string; tier: TaskComplexity; isOffloadedToFastTier: boolean } {
        const isScorecard = options?.isScorecard ?? /\b(scorecard|triage|anomaly check|health check)\b/i.test(task);
        const isHeuristic = options?.isHeuristic ?? /\b(math check|deterministic|verify row|validate syntax)\b/i.test(task);

        let tier: TaskComplexity = 'simple';
        if (isScorecard || isHeuristic || this.isFastPathEligible(task, options?.dataLength ?? 0)) {
            tier = 'instant';
        } else {
            tier = this.inferComplexity(task, options?.dataLength ?? 0, options?.chunkCount ?? 1);
        }

        let modelName = this.getRecommendedModel(provider, tier);
        // Offload deterministic checks / fast path strictly to low-latency fast models
        if (tier === 'instant' || isScorecard || isHeuristic) {
            if (provider === 'groq') modelName = ROUTER_GROQ_INSTANT_MODEL;
            else if (provider === 'gemini') modelName = ROUTER_GEMINI_INSTANT_MODEL;
            else if (provider === 'openrouter') modelName = ROUTER_OPENROUTER_FREE_MODEL;
        }

        const isOffloadedToFastTier = tier === 'instant' || tier === 'simple';
        return {
            modelName,
            tier,
            isOffloadedToFastTier
        };
    }

    static isValidModel(model: string): boolean {
        return typeof model === 'string' && model.length > 0;
    }

    /**
     * Dynamically routes the task to the most efficient model based on complexity.
     */
    static createRoutedAgent(config: RouteConfig): Agent {
        const provider = config.provider || 'gemini';
        let modelName = config.modelName;

        if (!modelName || !this.isValidModel(modelName)) {
            modelName = this.getRecommendedModel(provider, config.complexity);
        }

        const agent = new Agent(
            config.role,
            modelName,
            provider,
            config.apiKey,
            config.aiClient
        );
        
        if (config.systemInstruction) {
            agent.setSystemInstruction(config.systemInstruction);
        }

        return agent;
    }
}


export { SpecialistAffinityRouter, globalSpecialistRouter } from './loadBalancer/specialistAffinityRouter.ts';
export type {
    SpecialistCandidate,
    SpecialistRoutingPlan,
    ChunkAssignment,
    SpecialistDomainRule
} from './loadBalancer/specialistAffinityRouter.ts';
