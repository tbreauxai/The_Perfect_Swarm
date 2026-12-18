import { parseRetryAfterMs } from '../utils/httpTimeouts.ts';
export { parseRetryAfterMs };
import type { Provider, ProviderCredential } from '../types.ts';
import { QdrantLearningStore } from '../learning-persistence.ts';
import { globalTokenBudgetManager } from './tokenBudgetManager.ts';
import { isBadOutputError } from '../providers/limiter.ts';
export type ProviderHealthStatus = 'healthy' | 'degraded' | 'cooldown';

export interface ProviderTelemetry {
    provider: Provider;
    status: ProviderHealthStatus;
    inFlightRequests: number;
    latencyEmaMs: number;
    lastLatencyMs: number;
    totalRequests: number;
    successCount: number;
    failureCount: number;
    rateLimitCount: number;
    rewardScore?: number;
    rollingTokensUsed?: number;
    tokenUtilization?: number;
    lastError?: string;
    lastErrorTimestamp?: number;
    cooldownUntil?: number;
}

export interface LoadBalancerConfig {
    emaAlpha?: number;               // Smoothing factor for latency EMA (default 0.25)
    inFlightPenaltyMs?: number;      // Penalty added to perceived latency per in-flight request (default 500ms)
    rateLimitCooldownMs?: number;    // Time to back off after 429 (default 15,000ms)
    degradedThresholdErrors?: number;// Number of consecutive errors before marking degraded (default 2)
}



/**
 * Real-time Adaptive Load Balancer for multi-provider free-tier swarms.
 * Routes agent operations dynamically away from rate-limited or high-latency providers
 * toward the fastest, healthiest available provider.
 */
export class AdaptiveLoadBalancer {
    private telemetry: Map<string, ProviderTelemetry> = new Map();
    private emaAlpha: number;
    private inFlightPenaltyMs: number;
    private rateLimitCooldownMs: number;
    private degradedThresholdErrors: number;

    constructor(config?: LoadBalancerConfig) {
        this.emaAlpha = config?.emaAlpha ?? 0.25;
        this.inFlightPenaltyMs = config?.inFlightPenaltyMs ?? 500;
        this.rateLimitCooldownMs = config?.rateLimitCooldownMs ?? 15000;
        this.degradedThresholdErrors = config?.degradedThresholdErrors ?? 2;
    }

    private getOrCreateTelemetry(provider: Provider): ProviderTelemetry {
        const key = String(provider).toLowerCase();
        let t = this.telemetry.get(key);
        if (!t) {
            t = {
                provider: key,
                status: 'healthy',
                inFlightRequests: 0,
                latencyEmaMs: 400, // baseline estimated response time
                lastLatencyMs: 400,
                totalRequests: 0,
                successCount: 0,
                failureCount: 0,
                rateLimitCount: 0,
                rewardScore: 0.85
            };
            this.telemetry.set(key, t);
        }
        return t;
    }

    /**
     * Records reinforcement learning reward signal for a provider.
     * Higher reward boosts provider priority during failover cascades.
     */
    recordReward(provider: Provider, reward: number): void {
        const t = this.getOrCreateTelemetry(provider);
        const clamped = Math.max(0.0, Math.min(1.0, reward));
        t.rewardScore = t.rewardScore !== undefined
            ? Math.round(((t.rewardScore * 0.70) + (clamped * 0.30)) * 1000) / 1000
            : clamped;
    }

    getReward(provider: Provider): number {
        const t = this.getOrCreateTelemetry(provider);
        return t.rewardScore ?? 0.85;
    }

    /**
     * Calculates multi-objective reinforcement learning reward:
     * R = w_success * R_success - w_latency * Latency - w_cost * Cost
     */
    calculateReward(params: {
        success: boolean;
        latencyMs: number;
        costUnits?: number;
        wSuccess?: number;
        wLatency?: number;
        wCost?: number;
    }): number {
        const wSuccess = params.wSuccess ?? 1.0;
        const wLatency = params.wLatency ?? 0.0005;
        const wCost = params.wCost ?? 0.05;
        const cost = params.costUnits ?? 0;

        const rSuccess = params.success ? 1.0 : -1.0;
        const rawReward = (wSuccess * rSuccess) - (wLatency * params.latencyMs) - (wCost * cost);

        // Normalize linearly to 0.0 - 1.0 bounds
        const normalized = (rawReward + 1.0) / 2.0;
        return Math.max(0.0, Math.min(1.0, Math.round(normalized * 1000) / 1000));
    }

    /**
     * Records token usage into the rolling window for predictive pacing.
     */
    recordTokenUsage(provider: Provider, tokens: number): void {
        globalTokenBudgetManager.recordUsage(provider, tokens);
    }

    /**
     * Gets current rolling 60-second token utilization ratio (0.0 to 1.0).
     */
    getTokenUtilization(provider: Provider): number {
        return globalTokenBudgetManager.getUtilizationRatio(provider);
    }

    /**
     * Calculates soft pacing delay in ms when provider utilization exceeds 80% (0.80).
     * Prevents harsh 429 lockouts.
     */
    getPacingDelayMs(provider: Provider): number {
        const util = this.getTokenUtilization(provider);
        if (util < 0.80) return 0;
        // Scale soft delay from 100ms at 80% to 2000ms at 100%
        const excess = Math.min(0.20, util - 0.80);
        return Math.round((excess / 0.20) * 1900) + 100;
    }

    /**
     * Inspects telemetry metrics for a provider.
     */
    getTelemetry(provider: Provider): ProviderTelemetry {
        const t = this.getOrCreateTelemetry(provider);
        return {
            ...t,
            rollingTokensUsed: globalTokenBudgetManager.getTokensUsedInWindow(provider),
            tokenUtilization: globalTokenBudgetManager.getUtilizationRatio(provider)
        };
    }

    /**
     * Inspects all active provider telemetry.
     */
    getAllTelemetry(): Record<string, ProviderTelemetry> {
        const result: Record<string, ProviderTelemetry> = {};
        for (const [key, val] of this.telemetry.entries()) {
            result[key] = {
                ...val,
                rollingTokensUsed: globalTokenBudgetManager.getTokensUsedInWindow(key as Provider),
                tokenUtilization: globalTokenBudgetManager.getUtilizationRatio(key as Provider)
            };
        }
        return result;
    }

    /**
     * Calculates the dynamic health score of a provider candidate.
     * Higher score = higher preference.
     */
    calculateScore(provider: Provider): number {
        const t = this.getOrCreateTelemetry(provider);
        const now = Date.now();

        // Check if provider is in active 429 rate limit cooldown
        if (t.cooldownUntil && now < t.cooldownUntil) {
            return -1000 + (t.cooldownUntil - now) * -0.1; // heavily penalized
        }

        // Perceived latency = latencyEma + inFlight * penalty
        const effectiveLatency = Math.max(50, t.latencyEmaMs + (t.inFlightRequests * this.inFlightPenaltyMs));

        // Base score inverted from effective latency
        let score = 100000 / effectiveLatency;

        if (t.status === 'degraded') {
            score *= 0.3;
        }

        // Higher RL reward elevates provider priority during failover cascades
        const rewardMultiplier = t.rewardScore !== undefined ? 0.5 + (t.rewardScore * 0.5) : 0.925;
        score *= rewardMultiplier;

        // Penalize in-flight concurrency to prevent burst rate limits
        score -= t.inFlightRequests * 50;

        // Predictive token accounting & proactive backpressure at 80% rate limit threshold
        const tokenUtil = this.getTokenUtilization(provider);
        if (tokenUtil >= 0.80) {
            const penalty = Math.max(0.05, 1.0 - ((tokenUtil - 0.80) / 0.20) * 0.95);
            score *= penalty;
        }

        return Math.max(1, score);
    }

    /**
     * Selects the optimal healthy provider from a list of available provider credentials.
     * Falls back to first available if all are in cooldown.
     */
    selectOptimalProvider(candidates: ProviderCredential[]): ProviderCredential {
        if (!candidates || candidates.length === 0) {
            throw new Error('No candidate providers available for load balancing');
        }
        if (candidates.length === 1) {
            const [onlyCandidate] = candidates;
            if (onlyCandidate !== undefined) return onlyCandidate;
        }

        const scored = candidates.map(c => ({
            candidate: c,
            score: this.calculateScore(c.provider)
        }));

        scored.sort((a, b) => b.score - a.score);
        const best = scored[0];
        if (best === undefined) {
            throw new Error('No candidate providers available for load balancing');
        }
        return best.candidate;
    }

    /**
     * Records the start of an execution on a provider.
     */
    recordStart(provider: Provider): void {
        const t = this.getOrCreateTelemetry(provider);
        t.inFlightRequests++;
        t.totalRequests++;
    }

    /**
     * Records successful execution and updates exponential moving average (EMA) latency.
     */
    recordSuccess(provider: Provider, durationMs: number): void {
        const t = this.getOrCreateTelemetry(provider);
        t.inFlightRequests = Math.max(0, t.inFlightRequests - 1);
        t.successCount++;
        t.lastLatencyMs = durationMs;

        // Exponential Moving Average update
        t.latencyEmaMs = Math.round((this.emaAlpha * durationMs) + ((1 - this.emaAlpha) * t.latencyEmaMs));

        // Update RL routing reward for healthy execution
        const reward = this.calculateReward({ success: true, latencyMs: durationMs });
        this.recordReward(provider, reward);

        // Reset error state if previously degraded
        if (t.status !== 'healthy' && (!t.cooldownUntil || Date.now() >= t.cooldownUntil)) {
            t.status = 'healthy';
            t.cooldownUntil = undefined;
        }
    }

    /**
     * Records execution failure, detecting 429 rate limits or timeouts to trigger health degradation.
     */
    recordFailure(provider: Provider, error: any): void {
        const t = this.getOrCreateTelemetry(provider);
        t.inFlightRequests = Math.max(0, t.inFlightRequests - 1);
        if (isBadOutputError(error)) return;
        t.failureCount++;

        const errMsg = String(error?.message || error || '');
        t.lastError = errMsg;
        t.lastErrorTimestamp = Date.now();

        const isDailyLimit = errMsg.toLowerCase().includes('daily') || errMsg.toLowerCase().includes('per day') || errMsg.toLowerCase().includes('day limit') || errMsg.toLowerCase().includes('quota exceeded');
        const isRateLimit = isDailyLimit || errMsg.includes('429') || errMsg.includes('RATE_LIMIT') || errMsg.includes('quota') || errMsg.includes('TPM');
        const isTimeout = errMsg.includes('timeout') || errMsg.includes('TIMEOUT') || errMsg.includes('AbortError');

        // Penalize RL reward upon failure
        const failureReward = this.calculateReward({ success: false, latencyMs: isRateLimit ? 10000 : 5000 });
        this.recordReward(provider, failureReward);

        if (isRateLimit) {
            t.rateLimitCount++;
            t.status = 'cooldown';
            let cooldownDuration = parseRetryAfterMs(error, this.rateLimitCooldownMs);
            if (isDailyLimit) {
                const headerReset = error?.resetTimeMs || (typeof error?.headers?.get === 'function' ? error.headers.get('x-ratelimit-reset-requests') : null);
                if (headerReset && Number.isFinite(Number(headerReset))) {
                    cooldownDuration = Number(headerReset) * 1000;
                } else {
                    cooldownDuration = Math.max(3600000, cooldownDuration);
                }
            }
            t.cooldownUntil = Date.now() + cooldownDuration;
            // Inflate perceived latency to prevent immediate reselection
            t.latencyEmaMs = Math.max(t.latencyEmaMs * 2, 5000);
        } else if (isTimeout) {
            t.status = 'degraded';
            t.latencyEmaMs = Math.max(t.latencyEmaMs * 1.5, 3000);
        } else {
            t.status = 'degraded';
        }
    }

    /**
     * Executes an async provider call with telemetry wrapping, latency tracking, and automatic failure handling.
     */
    async executeWithTelemetry<T>(provider: Provider, fn: () => Promise<T>): Promise<T> {
        this.recordStart(provider);
        const startTime = Date.now();
        try {
            const result = await fn();
            const duration = Date.now() - startTime;
            this.recordSuccess(provider, duration);
            return result;
        } catch (err) {
            if (isBadOutputError(err)) {
                this.recordSuccess(provider, Date.now() - startTime);
                throw err;
            }
            this.recordFailure(provider, err);
            throw err;
        }
    }

    /**
     * Resets telemetry metrics across all providers.
     */
    reset(): void {
        this.telemetry.clear();
    }
}

/**
 * Global shared adaptive load balancer singleton.
 */
export const globalLoadBalancer = new AdaptiveLoadBalancer();
