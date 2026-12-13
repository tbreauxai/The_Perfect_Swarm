import {
    genericBuiltinTools,
    dueloddsBuiltinTools
} from './tools/builtin.ts';
import { ToolRegistry } from './tools/registry.ts';

/**
 * One profile per calling app. A profile is server-side only: it replaces the
 * process-wide defaults so two apps can share one runtime without sharing
 * tools, memory scope, caches, or learning state.
 */
export interface AppProfile {
    version: 1;
    appId: string;
    displayName: string;
    domain?: string;
    agents?: any[];
    critic?: any;
    memory: {
        includeShared: boolean;
        publicLessons: boolean;
        collectionMode: 'shared' | 'dedicated';
    };
    tools: {
        allow: string[];
        deny: string[];
        duelodds: boolean;
    };
    capabilities: {
        analyze: boolean;
        stream: boolean;
        morning: boolean;
        debugTrace: boolean;
        ingest: boolean;
        deleteLesson: boolean;
        sharedWrite: boolean;
        dueloddsContext: boolean;
    };
    cache: {
        semantic: boolean;
        tiered: boolean;
    };
    learning: {
        calibrate: boolean;
        applyPolicy: boolean;
    };
    limits: {
        maxConcurrentRuns: number;
    };
    updatedAt: string;
}

/** Tool names are derived from the tool objects, never retyped. */
export const GENERIC_TOOL_NAMES: string[] = genericBuiltinTools.map((t) => t.name);
export const DUELODDS_TOOL_NAMES: string[] = dueloddsBuiltinTools.map((t) => t.name);

const SPORTS_TOOL_ALIASES: Record<string, string> = {
    get_matchup_fundamentals: 'get_matchup_fundamentals_v1',
    get_injury_and_roster_delta: 'get_injury_and_roster_delta_v1',
    get_environment_and_weather: 'get_environment_and_weather_v1',
    get_market_movement: 'get_market_movement_v1',
    get_player_prop_splits: 'get_player_prop_splits_v1'
};

function withAliases(names: string[]): string[] {
    const out = new Set<string>();
    for (const name of names) {
        out.add(name);
        const alias = SPORTS_TOOL_ALIASES[name];
        if (alias) out.add(alias);
    }
    return Array.from(out);
}

const DUELODDS_TOOL_SET = new Set(DUELODDS_TOOL_NAMES);

export const DUELODDS_APP_ID = 'duelodds';
export const DEFAULT_APP_ID = 'perfect-swarm';

function baseProfile(appId: string, displayName: string): AppProfile {
    return {
        version: 1,
        appId,
        displayName,
        memory: { includeShared: false, publicLessons: false, collectionMode: 'shared' },
        tools: { allow: withAliases(GENERIC_TOOL_NAMES), deny: [], duelodds: false },
        capabilities: {
            analyze: true,
            stream: true,
            morning: false,
            debugTrace: false,
            ingest: true,
            deleteLesson: true,
            sharedWrite: false,
            dueloddsContext: false
        },
        cache: { semantic: false, tiered: true },
        learning: { calibrate: false, applyPolicy: false },
        limits: { maxConcurrentRuns: 4 },
        updatedAt: '2026-12-13T00:00:00.000Z'
    };
}

function builtinProfiles(): Record<string, AppProfile> {
    const duelodds = baseProfile(DUELODDS_APP_ID, 'DuelOdds');
    duelodds.domain = 'sports-betting';
    duelodds.memory = { includeShared: true, publicLessons: true, collectionMode: 'shared' };
    duelodds.tools = { allow: withAliases([...GENERIC_TOOL_NAMES, ...DUELODDS_TOOL_NAMES]), deny: [], duelodds: true };
    duelodds.capabilities = {
        analyze: true,
        stream: true,
        morning: true,
        debugTrace: true,
        ingest: true,
        deleteLesson: true,
        sharedWrite: false,
        dueloddsContext: true
    };
    duelodds.cache = { semantic: true, tiered: true };
    // DuelOdds keeps its operator calibration path. Only an admin can apply the
    // resulting process-global policy.
    duelodds.learning = { calibrate: true, applyPolicy: false };
    duelodds.limits = { maxConcurrentRuns: 8 };

    const ainvestor = baseProfile('ainvestor', 'AInvestor');
    ainvestor.domain = 'investment-analytics';
    ainvestor.capabilities = {
        analyze: true,
        stream: true,
        morning: false,
        debugTrace: true,
        ingest: true,
        deleteLesson: true,
        sharedWrite: false,
        dueloddsContext: false
    };
    ainvestor.learning = { calibrate: true, applyPolicy: false };

    const perfectSwarm = baseProfile(DEFAULT_APP_ID, 'Perfect Swarm');
    return {
        [DUELODDS_APP_ID]: duelodds,
        ainvestor,
        [DEFAULT_APP_ID]: perfectSwarm
    };
}

const PROFILES = builtinProfiles();

/** A saved-profile source. The server registers the JSON store at boot. */
export interface AppProfileSource {
    get(appId: string): AppProfile | undefined;
}

const profileSources: AppProfileSource[] = [];

/** Register a saved-profile source. A later source wins over an earlier one. */
export function registerAppProfileSource(source: AppProfileSource): void {
    if (!profileSources.includes(source)) profileSources.push(source);
}

export function resetAppProfileSources(): void {
    profileSources.length = 0;
}

function normalizeAppId(appId: string | undefined | null): string {
    return (appId || DEFAULT_APP_ID).trim() || DEFAULT_APP_ID;
}

/** The built-in profile, or undefined for an app the server does not know. */
export function getBuiltinAppProfile(appId: string | undefined | null): AppProfile | undefined {
    return PROFILES[normalizeAppId(appId)];
}

/** Safe generic default for an unknown app. Not saved anywhere. */
export function createSafeDefaultProfile(appId: string | undefined | null): AppProfile {
    const id = normalizeAppId(appId);
    return baseProfile(id, id);
}

/** Resolve the profile for an app. A saved profile beats the built-in one. */
export function getAppProfile(appId: string | undefined | null): AppProfile {
    const id = normalizeAppId(appId);
    for (let i = profileSources.length - 1; i >= 0; i--) {
        const saved = profileSources[i]?.get(id);
        if (saved) return saved;
    }
    const found = PROFILES[id];
    if (found) return found;
    const generic = baseProfile(id, id);
    PROFILES[id] = generic;
    return generic;
}

export function listBuiltinProfiles(): AppProfile[] {
    return Object.values(PROFILES);
}

/**
 * A registry that holds only the tools the profile allows. DuelOdds tools need
 * `tools.duelodds`; nothing falls back to the global registry.
 */
export function createToolRegistryForApp(profile: AppProfile, requested?: unknown): ToolRegistry {
    const allow = new Set(profile.tools.allow);
    const deny = new Set(profile.tools.deny);
    // Request tool names may narrow the set, never widen it. Tool objects from
    // JSON are ignored: a caller cannot supply an executable definition.
    const requestedNames = new Set<string>();
    if (Array.isArray(requested)) {
        for (const item of requested) {
            if (typeof item === 'string' && item.trim()) requestedNames.add(item.trim());
        }
    }
    const narrow = requestedNames.size > 0;
    const tools = [...genericBuiltinTools, ...dueloddsBuiltinTools].filter((tool) => {
        if (!allow.has(tool.name)) return false;
        if (deny.has(tool.name)) return false;
        if (DUELODDS_TOOL_SET.has(tool.name) && !profile.tools.duelodds) return false;
        if (narrow && !requestedNames.has(tool.name)) return false;
        return true;
    });
    return new ToolRegistry(tools);
}

/** Server-side settings a profile contributes before the request is merged. */
export function profileSettings(profile: AppProfile): Record<string, any> {
    return {
        appId: profile.appId,
        ...(profile.domain ? { domain: profile.domain } : {}),
        ...(Array.isArray(profile.agents) && profile.agents.length > 0 ? { agents: profile.agents } : {}),
        ...(profile.critic ? { critic: profile.critic } : {}),
        includeSharedMemory: profile.memory.includeShared,
        profileCache: { semantic: profile.cache.semantic, tiered: profile.cache.tiered }
    };
}
