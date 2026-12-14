import type {
    PerformanceMetricsSnapshot,
    RewardSignal,
    RewardWeights,
    TunableParameters,
    DriftAlert,
    AnalysisOutcomeRecord,
    GradedOutcomeObservation,
    CalibrationResult
} from './types.ts';
import { PolicyOptimizer, type PolicyOptimizerSnapshot } from './policyOptimizer.ts';
import { ConceptDriftDetector } from './conceptDriftDetector.ts';
import { SwarmKnowledgeRepository } from './knowledgeRepository.ts';
import { QdrantLearningStore } from '../learning-persistence.ts';
export class ContinuousFeedbackEngine {
    private static instance: ContinuousFeedbackEngine;
    private policyOptimizer: PolicyOptimizer;
    private driftDetector: ConceptDriftDetector;
    private appDriftDetectors = new Map<string, ConceptDriftDetector>();
    private repository: SwarmKnowledgeRepository;

    public constructor(options?: {
        initialParameters?: Partial<TunableParameters>;
        rewardWeights?: Partial<RewardWeights>;
    }) {
        this.policyOptimizer = new PolicyOptimizer(options?.initialParameters, options?.rewardWeights);
        this.driftDetector = new ConceptDriftDetector();
        this.repository = new SwarmKnowledgeRepository();
    }

    public static getInstance(): ContinuousFeedbackEngine {
        if (!ContinuousFeedbackEngine.instance) {
            ContinuousFeedbackEngine.instance = new ContinuousFeedbackEngine();
        }
        return ContinuousFeedbackEngine.instance;
    }

    public async processFeedback(params: {
        workflowId: string;
        task: string;
        appId?: string;
        durationMs: number;
        targetTier: 'instant' | 'complex' | 'hierarchical';
        tokenSavings?: number;
        tokensConsumed?: number;
        qualityScore?: number;
        accuracyScore?: number;
        errorCount?: number;
        hardErrorCount?: number;
        failoverCount?: number;
        anomalyCount?: number;
        finalInsightSnippet?: string;
        embedding?: number[];
        inputData?: any;
        agentRoles?: string[];
        parametersUsed?: TunableParameters;
        /** The set chosen before the run; accepted only when it matches parametersUsed. */
        proposedParameters?: TunableParameters;
        /** False in shadow mode: measure the proposal without changing live policy. */
        promotionEnabled?: boolean;
        outcome?: 'win' | 'loss' | 'push';
        /** Feedback grading already has an outcome row; skip a duplicate record. */
        recordOutcome?: boolean;
    }): Promise<{
        reward: RewardSignal;
        tunedParameters: TunableParameters;
        driftAlerts: DriftAlert[];
        outcomeId: string;
        policyUpdated: boolean;
    }> {
        const appId = params.appId || 'perfect-swarm';
        const failoverCount = params.failoverCount ?? 0;
        const hardErrorCount = params.hardErrorCount !== undefined
            ? params.hardErrorCount
            : (params.errorCount !== undefined ? Math.max(0, params.errorCount - failoverCount) : 0);

        const metrics: PerformanceMetricsSnapshot = {
            workflowId: params.workflowId,
            task: params.task,
            appId,
            durationMs: params.durationMs,
            targetTier: params.targetTier,
            tokenSavings: params.tokenSavings ?? 0,
            tokensConsumed: params.tokensConsumed ?? 0,
            qualityScore: params.qualityScore,
            accuracyScore: params.accuracyScore,
            errorCount: params.errorCount ?? hardErrorCount,
            hardErrorCount,
            failoverCount,
            anomalyCount: params.anomalyCount ?? 0,
            timestamp: Date.now()
        };

        // 1. Calculate Reward Signal
        const reward = this.policyOptimizer.calculateReward(metrics);

        // 2. Evaluate Concept Drift. P1: drift is per app; one tenant's shift
        // cannot raise alerts for another.
        const driftDetector = this.getDriftDetector(appId);
        const activeAlerts: DriftAlert[] = [];
        const latAlert = driftDetector.recordLatencyObservation(metrics.durationMs);
        if (latAlert) activeAlerts.push(latAlert);

        if (metrics.qualityScore !== undefined) {
            const isPush = Boolean(params.outcome === 'push' || (metrics as any).isPush || (metrics as any).outcome === 'push');
            const qualAlert = driftDetector.recordQualityObservation(metrics.qualityScore, { isPush });
            if (qualAlert) activeAlerts.push(qualAlert);
        }

        if (params.embedding) {
            const embAlert = driftDetector.recordEmbeddingObservation(params.embedding);
            if (embAlert) activeAlerts.push(embAlert);
        }

        if (params.inputData) {
            const valRes = driftDetector.validateDataPayload(params.inputData);
            if (!valRes.valid) {
                activeAlerts.push({
                    id: crypto.randomUUID(),
                    driftType: 'schema-validation-failure',
                    severity: 'warning',
                    metric: 'inputData',
                    currentValue: 0,
                    baselineValue: 1,
                    threshold: 1,
                    recommendedAction: 'tighten-thresholds',
                    timestamp: Date.now(),
                    message: `Data validation failure: ${valRes.issues.join(', ')}`
                });
            }
        }

        // 3. Update the policy with the exact set the run used. The candidate was
        // chosen before the run; this method never guesses a new one afterwards.
        const optimizer = this.getPolicyOptimizer(appId);
        const parametersUsed = params.parametersUsed
            ? { ...params.parametersUsed }
            : optimizer.getCurrentPolicy();
        const proposed = params.proposedParameters;
        const promotionEnabled = params.promotionEnabled !== false;
        const updateResult = optimizer.updateWithFeedback(reward, parametersUsed, proposed, {
            allowPromotion: promotionEnabled,
            workflowId: params.workflowId
        });

        if (updateResult.updated) {
            this.repository.recordPolicyEvolution(updateResult.generation, updateResult.currentPolicy, reward.compositeReward);
        }
        this.persistOptimizerSnapshot(appId);

        // 4. Log to Shared Knowledge Repository
        const outcomeId = `outcome-${Date.now()}-${crypto.randomUUID()}`;
        const record: AnalysisOutcomeRecord = {
            id: outcomeId,
            workflowId: params.workflowId,
            task: params.task,
            appId,
            finalInsightSnippet: params.finalInsightSnippet || '',
            metrics,
            reward,
            parametersUsed,
            driftAlerts: activeAlerts,
            agentRoles: params.agentRoles || [],
            timestamp: Date.now()
        };

        if (params.recordOutcome !== false) {
            await this.repository.recordOutcome(record);
        }

        return {
            reward,
            tunedParameters: updateResult.currentPolicy,
            driftAlerts: activeAlerts,
            outcomeId,
            policyUpdated: updateResult.updated
        };
    }

    private appPolicyOptimizers = new Map<string, PolicyOptimizer>();

    /**
     * P1: one optimizer per app. A new app starts from the shared best policy.
     * No app id, or the default app, keeps the process-wide optimizer.
     */
    public getPolicyOptimizer(appId?: string | null): PolicyOptimizer {
        const id = String(appId || '').trim();
        if (!id || id === 'perfect-swarm') {
            this.policyOptimizer.setAppId('perfect-swarm');
            return this.policyOptimizer;
        }
        let optimizer = this.appPolicyOptimizers.get(id);
        if (!optimizer) {
            optimizer = new PolicyOptimizer(this.policyOptimizer.getBestPolicy());
            optimizer.setAppId(id);
            this.appPolicyOptimizers.set(id, optimizer);
        }
        return optimizer;
    }

    /** Newest persisted shadow proposals for one app. Never throws. */
    public async getRecentShadowProposals(options: { appId?: string; limit?: number } = {}): Promise<Array<{
        appId: string;
        workflowId: string;
        createdAt: number;
        reward?: number;
        parameters: Record<string, number>;
    }>> {
        const appId = String(options.appId || '').trim() || 'perfect-swarm';
        const store = this.repository.getLearningStore();
        if (!store || typeof (store as any).listShadowProposals !== 'function') return [];
        try {
            return await (store as any).listShadowProposals({ appId, limit: options.limit });
        } catch {
            return [];
        }
    }

    /** One drift detector per app; the default app keeps the process-wide one. */
    public getDriftDetector(appId?: string | null): ConceptDriftDetector {
        const id = String(appId || '').trim();
        if (!id || id === 'perfect-swarm') return this.driftDetector;
        let detector = this.appDriftDetectors.get(id);
        if (!detector) {
            detector = new ConceptDriftDetector();
            this.appDriftDetectors.set(id, detector);
        }
        return detector;
    }

    public getKnowledgeRepository(): SwarmKnowledgeRepository {
        return this.repository;
    }

    /** One optimizer snapshot per app, including the default app. */
    public snapshotOptimizers(): Record<string, PolicyOptimizerSnapshot> {
        const snapshots: Record<string, PolicyOptimizerSnapshot> = {
            'perfect-swarm': this.policyOptimizer.snapshot()
        };
        for (const [appId, optimizer] of this.appPolicyOptimizers) {
            snapshots[appId] = optimizer.snapshot();
        }
        return snapshots;
    }

    public restoreOptimizers(snapshots: Record<string, PolicyOptimizerSnapshot> | undefined | null): number {
        if (!snapshots || typeof snapshots !== 'object') return 0;
        let restored = 0;
        for (const [appId, snapshot] of Object.entries(snapshots)) {
            if (!snapshot) continue;
            const optimizer = this.getPolicyOptimizer(appId);
            optimizer.restore(snapshot);
            restored++;
        }
        return restored;
    }

    public persistOptimizerSnapshot(appId: string): void {
        const store = this.repository.getLearningStore();
        if (!store || typeof (store as any).saveOptimizerSnapshot !== 'function') return;
        const optimizer = this.getPolicyOptimizer(appId);
        (store as any).saveOptimizerSnapshot(appId || 'perfect-swarm', optimizer.snapshot())
            .catch((err: any) => console.warn('[SwarmFeedback] Optimizer snapshot persist failed:', err?.message || err));
    }

    public getRewardWeights(appId?: string | null): RewardWeights {
        return this.getPolicyOptimizer(appId).getWeights();
    }

    public setRewardWeights(weights: Partial<RewardWeights>, appId?: string | null): void {
        this.getPolicyOptimizer(appId).setWeights(weights);
    }

    public calibrateRewardWeights(
        observations: GradedOutcomeObservation[],
        options?: { iterations?: number; autoApply?: boolean; appId?: string }
    ): CalibrationResult {
        return this.getPolicyOptimizer(options?.appId).calibrateRewardWeights(observations, options);
    }

    public calibrateFromKnowledgeRepository(options?: {
        appId?: string;
        minSamples?: number;
        iterations?: number;
        autoApply?: boolean;
    }): CalibrationResult | null {
        const minSamples = options?.minSamples ?? 5;
        const allOutcomes = this.repository.queryOutcomes({ appId: options?.appId, limit: 1000 });
        const graded = allOutcomes.filter((o: any) => o.feedbackProcessed && o.metrics?.accuracyScore !== undefined);
        if (graded.length < minSamples) {
            return null;
        }

        const observations: GradedOutcomeObservation[] = graded.flatMap((o) => {
            const accuracyScore = o.metrics?.accuracyScore;
            return accuracyScore !== undefined
                ? [{ metrics: o.metrics, outcome: accuracyScore }]
                : [];
        });

        return this.getPolicyOptimizer(options?.appId).calibrateRewardWeights(observations, {
            iterations: options?.iterations,
            autoApply: options?.autoApply
        });
    }

    public reset(): void {
        this.policyOptimizer.reset();
        this.appPolicyOptimizers.clear();
        this.driftDetector.reset();
        for (const detector of this.appDriftDetectors.values()) detector.reset();
        this.appDriftDetectors.clear();
        this.repository.clear();
    }
}

export const globalFeedbackEngine = ContinuousFeedbackEngine.getInstance();
