export const VALID_DOMAINS = ['odds', 'injury', 'lineup', 'fantasy', 'general'] as const;
export type SwarmDomain = typeof VALID_DOMAINS[number];

export const VALID_MEMORY_TYPES = ['fact', 'judgment', 'semantic_cache', 'golden_exemplar', 'reflexion_rule', 'graded_lesson'] as const;
export type MemoryType = typeof VALID_MEMORY_TYPES[number];

/** L72: minimum cosine similarity for a dense Cortex hit to count as relevant. */
export const MIN_DENSE_SIMILARITY_SCORE = 0.35;
export const MIN_DENSE_SIMILARITY_ENV_VAR = 'CORTEX_MIN_SIMILARITY_SCORE';
const MIN_DENSE_SIMILARITY_ENV_ALIASES = [
    MIN_DENSE_SIMILARITY_ENV_VAR,
    'MEMORY_MIN_SIMILARITY_SCORE'
];

/**
 * Resolves the dense relevance floor from an explicit override, then env, then
 * the built-in default. Values are clamped to the cosine range [0, 1].
 */
export function resolveMinDenseSimilarityScore(
    override?: number,
    env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {}
): number {
    if (typeof override === 'number' && Number.isFinite(override)) {
        return Math.max(0, Math.min(1, override));
    }
    for (const key of MIN_DENSE_SIMILARITY_ENV_ALIASES) {
        const raw = env?.[key];
        if (typeof raw !== 'string' || raw.trim() === '') continue;
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return Math.max(0, Math.min(1, parsed));
        }
    }
    return MIN_DENSE_SIMILARITY_SCORE;
}

/**
 * One domain vocabulary for sports. The odds-API sport key is the stored
 * value; short names are read and mapped on the way in. `multi` is stored as
 * `multi-sport`. Non-sport domains pass through unchanged.
 */
export const SPORT_DOMAIN_ALIASES: Record<string, string> = {
    americanfootball_nfl: 'americanfootball_nfl',
    nfl: 'americanfootball_nfl',
    basketball_nba: 'basketball_nba',
    nba: 'basketball_nba',
    baseball_mlb: 'baseball_mlb',
    mlb: 'baseball_mlb',
    icehockey_nhl: 'icehockey_nhl',
    nhl: 'icehockey_nhl',
    hockey: 'icehockey_nhl',
    americanfootball_ncaaf: 'americanfootball_ncaaf',
    ncaaf: 'americanfootball_ncaaf',
    college_football: 'americanfootball_ncaaf',
    cfb: 'americanfootball_ncaaf',
    basketball_ncaab: 'basketball_ncaab',
    ncaab: 'basketball_ncaab',
    ncaam: 'basketball_ncaab',
    cbb: 'basketball_ncaab',
    basketball_wnba: 'basketball_wnba',
    wnba: 'basketball_wnba',
    multi: 'multi-sport',
    multi_sport: 'multi-sport',
    multisport: 'multi-sport',
    'multi-sport': 'multi-sport'
};

export function normalizeDomain(domain?: string | null, fallbackText?: string): string {
    if (domain && typeof domain === 'string') {
        const d = domain.trim().toLowerCase();
        if (SPORT_DOMAIN_ALIASES[d]) {
            return SPORT_DOMAIN_ALIASES[d];
        }
        if ((VALID_DOMAINS as readonly string[]).includes(d)) {
            return d;
        }
        return d;
    }
    if (fallbackText && typeof fallbackText === 'string') {
        const lower = fallbackText.toLowerCase();
        for (const vd of ['odds', 'injury', 'lineup', 'fantasy']) {
            if (lower.includes(vd)) return vd;
        }
    }
    return 'general';
}

export function normalizeMemoryType(type?: string | null, meta?: any): MemoryType {
    if (type && (VALID_MEMORY_TYPES as readonly string[]).includes(type as any)) return type as MemoryType;
    if (meta?.memoryType && (VALID_MEMORY_TYPES as readonly string[]).includes(meta.memoryType)) return meta.memoryType as MemoryType;
    if (meta?.memory_type && (VALID_MEMORY_TYPES as readonly string[]).includes(meta.memory_type)) return meta.memory_type as MemoryType;
    if (meta?.type && (VALID_MEMORY_TYPES as readonly string[]).includes(meta.type)) return meta.type as MemoryType;
    if (meta?.verified === true || meta?.graded === true || meta?.outcome !== undefined || (typeof meta?.qualityRating === 'number' && meta.qualityRating >= 0.8)) {
        return 'fact';
    }
    return 'judgment';
}

export function extractEntityIds(text?: string | null, explicitIds?: (string | undefined)[]): string[] {
    const ids = new Set<string>();
    if (Array.isArray(explicitIds)) {
        for (const id of explicitIds) {
            if (typeof id === 'string' && id.trim()) {
                ids.add(id.trim().toLowerCase());
            }
        }
    }
    if (text && typeof text === 'string') {
        const directMatches = text.matchAll(/\b((?:team|player|game|entity)-[a-zA-Z0-9_]+)\b/gi);
        for (const m of directMatches) {
            if (m[1]) ids.add(m[1].toLowerCase());
        }
        const entityMarkerMatches = text.matchAll(/\bentity[:\s]+([a-zA-Z0-9_-]+)\b/gi);
        for (const m of entityMarkerMatches) {
            if (m[1]) ids.add(m[1].toLowerCase());
        }
    }
    return Array.from(ids);
}

export interface NormalizedMemoryTags {
    originApp: string;
    appId: string;
    domain: string;
    memoryType: MemoryType;
    entityIds: string[];
}

/**
 * Normalizes memory payload tags.
 * Legacy points without tags are treated as:
 * originApp = payload.appId || 'default'
 * domain = 'general'
 * memoryType = 'judgment'
 * entityIds = []
 */
export function normalizeMemoryPayload(payload: any, defaultAppId: string = 'default'): NormalizedMemoryTags {
    const rawApp = payload?.originApp || payload?.appId || payload?.app_id || defaultAppId;
    const originApp = String(rawApp).trim() || defaultAppId;
    const rawDomainOrSport = payload?.domain || payload?.sport || payload?.sportKey || payload?.sport_key;
    const domain = rawDomainOrSport ? normalizeDomain(rawDomainOrSport) : 'general';
    const memoryType = (payload?.memoryType && (VALID_MEMORY_TYPES as readonly string[]).includes(payload.memoryType))
        ? payload.memoryType
        : normalizeMemoryType(payload?.memoryType, payload);
    const entityIds = Array.isArray(payload?.entityIds)
        ? payload.entityIds.map((id: any) => String(id).trim().toLowerCase()).filter(Boolean)
        : [];

    return {
        originApp,
        appId: originApp,
        domain,
        memoryType,
        entityIds
    };
}

export interface ScoredMemoryCandidate {
    id: string;
    payload: any;
    vectorScore: number;
    /** Distinguishes dense cosine scores from hybrid RRF and local fallback scores. */
    retrievalMode?: 'dense' | 'hybrid' | 'local';
}

/**
 * Computes retrieval blend weight according to swarm policy:
 * - Same originApp and same domain: weight 1.0
 * - Different originApp, same domain, and at least one shared entityId: weight 0.45
 * - Everything else: weight 0 (excluded)
 * - includeShared=false limits to same originApp only
 */
export function computeBlendWeight(
    pointTags: NormalizedMemoryTags,
    readerApp: string,
    requestedDomain: string | undefined,
    queryEntityIds: string[],
    includeShared: boolean = true,
    requestedDomains?: string[],
    allowParlay?: boolean
): number {
    const isSameOriginApp = pointTags.originApp.toLowerCase() === readerApp.toLowerCase();
    const effectiveReaderDomain = requestedDomain ? normalizeDomain(requestedDomain) : 'general';
    const pointDomain = normalizeDomain(pointTags.domain);
    const isSportsReaderDomain = ['nfl', 'nba', 'mlb', 'nhl', 'ncaaf', 'ncaab', 'wnba', 'multi-sport', 'multi', 'parlay'].includes(effectiveReaderDomain);
    const domainSet =
        Array.isArray(requestedDomains) && requestedDomains.length > 0
            ? new Set([
                  ...requestedDomains.map((d) => normalizeDomain(d)),
                  'multi',
                  'multi-sport',
                  'parlay',
                  'odds',
                  'general'
              ])
            : ((allowParlay === true || isSportsReaderDomain)
                ? new Set([effectiveReaderDomain, 'multi', 'multi-sport', 'parlay', 'odds', 'general'])
                : null);
    const isSameDomain = domainSet
        ? domainSet.has(pointDomain)
        : (effectiveReaderDomain === 'multi-sport' || effectiveReaderDomain === 'multi')
            ? true
            : requestedDomain
                ? (pointDomain === effectiveReaderDomain)
                : (isSameOriginApp ? true : pointDomain === effectiveReaderDomain);

    if (isSameOriginApp && isSameDomain) {
        return 1.0;
    }

    if (!isSameOriginApp && includeShared) {
        if (pointTags.originApp.toLowerCase() === 'global' || pointTags.originApp.toLowerCase() === 'shared') {
            return 0.45;
        }
        if (isSameDomain && queryEntityIds.length > 0 && pointTags.entityIds.length > 0) {
            const hasShared = pointTags.entityIds.some(id =>
                queryEntityIds.some(qid => qid.toLowerCase() === id.toLowerCase())
            );
            if (hasShared) {
                return 0.45;
            }
        }
    }

    return 0;
}

export interface CandidateRankingOptions {
    appId?: string;
    originApp?: string;
    domain?: string;
    domains?: string[];
    entityIds?: string[];
    entityId?: string;
    limit?: number;
    minRating?: number;
    verifiedOnly?: boolean;
    agentRole?: string;
    includeShared?: boolean;
    halfLifeDays?: number;
    referenceTime?: number;
    minSimilarityScore?: number;
    [key: string]: any;
}

/**
 * Filters and ranks candidate memories using the blended retrieval policy:
 * 1. Filter out weight 0 candidates.
 * 2. Calculate weighted score = vectorScore * weight.
 * 3. Sort where facts outrank judgments at the same weight, then by weighted score.
 * 4. Slice to limit.
 */
export function rankAndFilterCandidates(
    candidates: ScoredMemoryCandidate[],
    options: CandidateRankingOptions,
    query: string,
    defaultAppId: string = 'default'
): any[] {
    const readerApp = options.appId || options.originApp || defaultAppId;
    const requestedDomain = options.domain ? normalizeDomain(options.domain) : undefined;
    const includeShared = options.includeShared !== false;
    const explicitEntities = options.entityIds || (options.entityId ? [options.entityId] : []);
    const queryEntities = extractEntityIds(query, explicitEntities);

    const scored: {
        id: string;
        payload: any;
        vectorScore: number;
        weight: number; recency?: number;
        finalScore: number;
        memoryType: MemoryType;
    }[] = [];

    const halfLifeDays = options.halfLifeDays ?? 30;
    const now = options.referenceTime ?? Date.now();
    const minSimilarityScore = resolveMinDenseSimilarityScore(options.minSimilarityScore);
    let relevanceCandidates = 0;
    let relevanceDropped = 0;

    for (const c of candidates) {
        const tags = normalizeMemoryPayload(c.payload, defaultAppId);
        const weight = computeBlendWeight(
            tags,
            readerApp,
            requestedDomain,
            queryEntities,
            includeShared,
            options.domains,
            options.allowParlay === true
        );
        if (weight <= 0) continue;

        if (options.minRating !== undefined && (c.payload.qualityRating ?? 0) < options.minRating) continue;
        if (options.verifiedOnly && tags.memoryType !== 'fact') continue;
        if (options.agentRole && c.payload.agentRole !== options.agentRole) continue;

        const rawScore = typeof c.vectorScore === 'number' && Number.isFinite(c.vectorScore) ? c.vectorScore : 0;
        // Hybrid storage scores are RRF ranks, not cosine similarities; sparse
        // lexical hits are already gated by Qdrant prefetch/local vector mode.
        const denseFloorApplies = c.retrievalMode !== 'hybrid' && c.retrievalMode !== 'local';
        if (denseFloorApplies) {
            relevanceCandidates++;
            if (rawScore < minSimilarityScore) {
                relevanceDropped++;
                continue;
            }
        }

        // Recency decay:
        // Facts (graded outcomes, baseline axioms) retain stable weight (recency = 1.0).
        // Judgments, insights, and transient observations decay exponentially with age: recency = 0.5^(daysOld / halfLifeDays).
        let recency = 1.0;
        if (tags.memoryType !== 'fact' && halfLifeDays > 0) {
            const rawTime = c.payload.timestamp || c.payload.created_at || c.payload.gradedAt;
            if (rawTime) {
                const itemTime = typeof rawTime === 'number' ? rawTime : new Date(rawTime).getTime();
                if (!Number.isNaN(itemTime) && itemTime > 0) {
                    const daysOld = Math.max(0, (now - itemTime) / (1000 * 60 * 60 * 24));
                    recency = Math.pow(0.5, daysOld / halfLifeDays);
                }
            }
        }

        const finalScore = rawScore * weight * recency;
        scored.push({
            id: c.id,
            payload: {
                ...c.payload,
                originApp: tags.originApp,
                appId: tags.originApp,
                domain: tags.domain,
                memoryType: tags.memoryType,
                entityIds: tags.entityIds,
                retrievalWeight: weight,
                retrievalScore: finalScore,
                recencyFactor: recency,
                rawSimilarity: rawScore
            },
            vectorScore: rawScore,
            weight,
            recency,
            finalScore,
            memoryType: tags.memoryType
        });
    }

    if (relevanceCandidates > 0) {
        console.debug(
            `[CortexRanking] Dense relevance floor: retrieved=${relevanceCandidates} dropped=${relevanceDropped} floor=${minSimilarityScore}`
        );
    }

    scored.sort((a, b) => {
        // At the same blend weight (e.g. both same-app 1.0 or both sibling 0.45):
        if (Math.abs(a.weight - b.weight) < 1e-4) {
            // 1. Facts outrank judgments at the same weight.
            // Graded outcomes are facts, so placeholder 0.85 judgments do NOT outrank a graded loss.
            if (a.memoryType !== b.memoryType) {
                return a.memoryType === 'fact' ? -1 : 1;
            }

            // 2. For the same domain and entity (or between graded outcomes), retrieval uses the outcome score:
            // win (1.0) ranks above push (0.5), which ranks above loss (0.0).
            const sameDomain = a.payload.domain === b.payload.domain;
            const sharedEntity = (a.payload.entityIds || []).some((id: string) => (b.payload.entityIds || []).includes(id)) ||
                (queryEntities.length > 0 &&
                    (a.payload.entityIds || []).some((id: string) => queryEntities.includes(id)) &&
                    (b.payload.entityIds || []).some((id: string) => queryEntities.includes(id)));

            if (sameDomain && (sharedEntity || (a.payload.outcome && b.payload.outcome))) {
                const aRating = typeof a.payload.qualityRating === 'number' ? a.payload.qualityRating : 0.5;
                const bRating = typeof b.payload.qualityRating === 'number' ? b.payload.qualityRating : 0.5;
                if (Math.abs(bRating - aRating) > 1e-4) {
                    return bRating - aRating;
                }
            }

            // 3. Otherwise rank by vector similarity / finalScore
            const diff = b.finalScore - a.finalScore;
            if (Math.abs(diff) > 1e-6) {
                return diff;
            }
            return b.vectorScore - a.vectorScore;
        }

        // When blend weights differ (e.g. same-app 1.0 vs sibling 0.45):
        // 1. Sibling weight 0.45 scales finalScore (vectorScore * weight), so same-app outranks sibling for similar relevance.
        const diff = b.finalScore - a.finalScore;
        if (Math.abs(diff) > 1e-4) {
            return diff;
        }

        // 2. Fact outranks judgment if finalScores are tied across apps
        if (a.memoryType !== b.memoryType) {
            return a.memoryType === 'fact' ? -1 : 1;
        }

        return b.vectorScore - a.vectorScore;
    });

    const limit = options.limit || 3;
    return scored.slice(0, limit).map(s => s.payload);
}

