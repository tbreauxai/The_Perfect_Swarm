import { globalFeedbackEngine } from '../../feedback.ts';
import { hydrateFromOutcomeRecords } from '../../feedback/probabilityCalibration.ts';
import { checkAnalystReadiness } from '../../engine/agentResolution.ts';

export const FORBIDDEN_CLIENT_SECRET_KEYS = [
    'geminiApiKey',
    'openRouterApiKey',
    'groqApiKey',
    'mistralApiKey',
    'cohereApiKey',
    'cloudflareApiToken',
    'nvidiaApiKey',
    'githubToken',
    'qdrantUrl',
    'qdrantApiKey',
    'apiKey'
] as const;

/** Server-only settings. A request value is ignored, never used. */
export const REJECTED_CLIENT_SETTINGS = [
    'persistPath',
    'collectionName',
    'collectionNameTemplate',
    'isolatedStore',
    'autoSave'
] as const;

/** Kept as a named alias for the P0 contract. */
export const STRIPPED_CLIENT_SECRET_KEYS = FORBIDDEN_CLIENT_SECRET_KEYS;

const warnedServerControlledKeys = new Set<string>();

function warnServerControlledSetting(key: string, appId?: string): void {
    if (warnedServerControlledKeys.has(key)) return;
    warnedServerControlledKeys.add(key);
    console.warn(
        `[SwarmSettings] Ignoring server-controlled setting '${key}' from a request${appId ? ` (app=${appId})` : ''}.`
    );
}

export function sanitizeAgent(agent: any): any {
    if (!agent || typeof agent !== 'object') return agent;
    const forbidden = new Set<string>(FORBIDDEN_CLIENT_SECRET_KEYS);
    const cleanAgent: Record<string, any> = {};
    for (const [k, v] of Object.entries(agent)) {
        if (!forbidden.has(k)) {
            cleanAgent[k] = v;
        }
    }
    return cleanAgent;
}

export function resolveEnvironment(c?: any): Record<string, any> {
    return Object.assign({}, typeof process !== 'undefined' ? process.env : {}, c?.env || {}) as Record<string, any>;
}

export function isDebugCorrelationEnabled(env?: Record<string, any>): boolean {
    return (
        (typeof process !== 'undefined' && process.env?.DEBUG_CORRELATION === '1') ||
        env?.DEBUG_CORRELATION === '1'
    );
}

export function buildEdgeSettings(env: Record<string, any>): Record<string, any> {
    return {
        geminiApiKey: env.GEMINI_API_KEY,
        groqApiKey: env.GROQ_API_KEY,
        openRouterApiKey: env.OPENROUTER_API_KEY,
        mistralApiKey: env.MISTRAL_API_KEY,
        cohereApiKey: env.COHERE_API_KEY,
        cloudflareApiToken: env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_WORKERS_AI_TOKEN,
        cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID,
        nvidiaApiKey: env.NVIDIA_API_KEY,
        githubToken: env.GITHUB_TOKEN,
        qdrantUrl: env.QDRANT_URL,
        qdrantApiKey: env.QDRANT_API_KEY
    };
}

export function resolveAppIds(c: any, defaultSettings: Record<string, any> = {}): { callerAppId?: string; originApp: string } {
    const callerAppId = (c as any).get?.('callerAppId') as string | undefined;
    const serverDefaultAppId = defaultSettings.appId || 'perfect-swarm';
    // Trusted identity wins. The request can never move the namespace.
    const originApp = callerAppId || serverDefaultAppId;
    return { callerAppId, originApp };
}

export function hydrateAppOutcomes(originApp: string, limit: number = 500): void {
    hydrateFromOutcomeRecords(
        originApp,
        globalFeedbackEngine.getKnowledgeRepository().queryOutcomes({ appId: originApp, limit }) as any
    );
}

export function buildSafeFallback(result: any, serializationErr: any): Record<string, any> {
    return {
        finalAnalysis: result?.finalAnalysis || 'Analysis completed successfully (fallback serialization)',
        events: Array.isArray(result?.events) ? result.events.slice(-10) : [],
        metrics: result?.metrics || null,
        serializationWarning: serializationErr?.message || String(serializationErr)
    };
}

export function serializeSwarmResult(c: any, result: any): Response {
    try {
        if (result.workflowId) {
            result.workflowId = String(result.workflowId);
        } else {
            delete result.workflowId;
        }
        // PS1: partial runs return 200 with status:'partial' (and keep workflowId); degraded = seat ids with no backup left.
        result.status = result.status || 'complete';
        result.degraded = Array.isArray(result.degraded) ? result.degraded : [];
        result.tools_called = Array.isArray(result.tools_called) ? result.tools_called : [];

        // Track only the current ancestor path. A repeated sibling reference is
        // valid JSON, so it must not be replaced with '[Circular]'.
        const ancestors: any[] = [];
        const safeReplacer = function (this: any, _key: string, value: any) {
            if (typeof value === 'bigint') return value.toString();
            if (typeof value === 'object' && value !== null) {
                while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
                    ancestors.pop();
                }
                if (ancestors.includes(value)) {
                    return '[Circular]';
                }
                ancestors.push(value);
            }
            return value;
        };

        const serialized = JSON.stringify(result, safeReplacer);
        const headers: Record<string, string> = {
            'Content-Type': 'application/json; charset=utf-8'
        };
        if (isDebugCorrelationEnabled(resolveEnvironment(c)) && result?.workflowId) {
            headers['X-Workflow-Id'] = String(result.workflowId);
        }
        const contractVersion = result?.finalAnalysis?.verdict_v1?.contractVersion;
        if (typeof contractVersion === 'number' && Number.isFinite(contractVersion)) {
            headers['X-Swarm-Contract'] = String(contractVersion);
        }
        return c.newResponse(serialized, 200, headers);
    } catch (serializationErr: any) {
        console.error('[SwarmServer Analyze Serialization Error]:', serializationErr);
        const safeFallback = buildSafeFallback(result, serializationErr);
        return c.json(safeFallback, 200);
    }
}

export function handleServerError(context: string, err: any, c: any) {
    console.error(`[SwarmServer ${context} Error]:`, err);
    return c.json({ error: err?.message || 'Internal Server Error' }, 500);
}

/**
 * Refuses a run before it takes a slot when it cannot seat one analyst.
 * Returns a 400 response, or null when the run may start.
 */
export function refuseUnreadyAnalysts(c: any, settings: Record<string, any> | undefined) {
    const readiness = checkAnalystReadiness(settings as any);
    if (readiness.ok) return null;
    return c.json(
        {
            error: readiness.message,
            reason: readiness.reason,
            missingAnalysts: readiness.missing
        },
        400
    );
}

export function sanitizeClientSettings(
    rawSettings: any,
    edgeSettings: Record<string, any> = {},
    defaultSettings: Record<string, any> = {}
): Record<string, any> {
    const forbidden = new Set<string>(FORBIDDEN_CLIENT_SECRET_KEYS);
    // TEN-06: path/collection settings and qdrant targets are server or profile
    // only. A temporary strip keeps an older client payload working; hard
    // rejection lands after the consumer ships the change.
    const serverControlled = new Set<string>([...REJECTED_CLIENT_SETTINGS, 'qdrantCollectionName', 'qdrantUrl', 'qdrantApiKey']);
    const cleanSettings: Record<string, any> = {};

    if (rawSettings && typeof rawSettings === 'object') {
        for (const [key, value] of Object.entries(rawSettings)) {
            if (serverControlled.has(key)) {
                warnServerControlledSetting(key, defaultSettings?.appId);
                continue;
            }
            if (!forbidden.has(key) && value !== "" && value !== null && value !== undefined) {
                cleanSettings[key] = value;
            }
        }
    }

    if (Array.isArray(cleanSettings.agents)) {
        cleanSettings.agents = cleanSettings.agents.map(sanitizeAgent);
    }
    if (cleanSettings.critic && typeof cleanSettings.critic === 'object') {
        cleanSettings.critic = sanitizeAgent(cleanSettings.critic);
    }

    const merged = {
        ...defaultSettings,
        ...cleanSettings,
        ...edgeSettings
    };

    for (const key of FORBIDDEN_CLIENT_SECRET_KEYS) {
        if (edgeSettings[key] !== undefined && edgeSettings[key] !== '') {
            merged[key] = edgeSettings[key];
        } else {
            delete merged[key];
        }
    }

    return merged;
}
