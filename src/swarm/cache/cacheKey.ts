import { PayloadCache } from './payloadCache.ts';

export interface SwarmCacheKeyAgent {
    id?: string;
    role?: string;
    provider?: string;
    model?: string;
}

export interface SwarmCacheKeyContextRow {
    event_id?: string;
    content_hash?: string | null;
}

export interface SwarmCacheKeyContext {
    status?: string;
    results?: SwarmCacheKeyContextRow[];
}

export interface SwarmCacheKeyInput {
    task: string;
    data?: string;
    appId: string;
    deepAnalysis: boolean;
    complexity?: string;
    agents?: SwarmCacheKeyAgent[];
    scorecardMode?: boolean;
    preloadedGameContext?: SwarmCacheKeyContext;
}

/**
 * Hashes the model seats plus any scorecard/context scope that changes the
 * answer. The engine and the regression tests must use this one function.
 */
export function computeAgentConfigVersion(
    input: Pick<SwarmCacheKeyInput, 'agents' | 'scorecardMode' | 'preloadedGameContext'>
): string {
    return PayloadCache.hashString(
        (input.agents || [])
            .map((agent) => `${agent.id || agent.role}:${agent.provider}/${agent.model || ''}`)
            .join('|')
        + (input.scorecardMode ? '|scorecardMode' : '')
        + (input.preloadedGameContext?.status === 'ok'
            ? `|context:${(input.preloadedGameContext.results || [])
                .map((row) => `${row.event_id}:${row.content_hash || 'none'}`)
                .join('|')}`
            : '')
    ).substring(0, 16);
}

/**
 * Builds the deterministic payload-cache key from every input that can change
 * the workflow answer: the full request task, the board data, and the run
 * settings. Conversation history lives in the task, so two threads with the
 * same user text do not share a cache entry. The Force switch is deliberately
 * excluded: it changes the read path, not the cache identity, so a fresh Force
 * run can seed the key a normal repeat reads.
 */
export function buildSwarmCacheKey(
    input: SwarmCacheKeyInput
): { agentConfigVersion: string; cacheKey: string } {
    const agentConfigVersion = computeAgentConfigVersion(input);
    const cacheKey = PayloadCache.computeFingerprint(input.task, input.data || '', {
        appId: input.appId,
        deepAnalysis: input.deepAnalysis,
        complexity: input.complexity,
        agentConfigVersion,
    });
    return { agentConfigVersion, cacheKey };
}
