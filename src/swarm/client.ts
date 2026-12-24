import { parseSseStream } from './utils/sseParser.ts';
import {
    executeSwarmWorkflow,
    type SwarmWorkflowResult,
    type SwarmStagePayload,
    type SwarmWorkflowParams,
    getOrCreateDefaultCortex,
    formatCallerScorecardBlock,
    type CallerScorecardPayload
} from './engine/index.ts';
import { MAX_SLATE_EVENTS, type RetrievalContextEnvelope, type SnapshotRef } from './contract/wireContract.ts';
import {
    planParlayTriggerBatches,
    logParlayTriggerPlan,
    type ParlayTriggerPlan
} from './parlayTrigger.ts';
import { getRunDebugRecord } from './engine/runDebugRecord.ts';
import {
    MemoryCortex,
    type RetrievalOptions,
    type MemorySnapshot,
    type ExportMemoriesOptions,
    type ImportMemoriesOptions,
    type MemoryMetadata
} from './memory.ts';
import { type SwarmEvent, formatActionableError } from './types.ts';
import { runMorningSlate, type MorningBatchResult } from './morning/index.ts';
import {
    globalFeedbackEngine,
    analystLedger,
    isPipelineAccuracyRole,
    triggerOfflineFailureReflection,
    type GradedOutcomeObservation
} from './feedback.ts';
import {
    normalizeGeneralizedOutcome,
    resolveFeedbackPredictionInput,
    resolveFeedbackProbabilityOutcome,
    normalizeSeatOutcomeEntries,
    resolveSeatOutcomesFromPicks,
    type FeedbackSeatOutcome
} from './server/routes/feedback.ts';
import { recordProbabilityObservation, outcomeToScore } from './feedback/probabilityCalibration.ts';
import { globalSpecialistProfiler } from './loadBalancer.ts';
import { recordDistilledGuardrail, type DistilledDomainGuardrail } from './feedback/offlineReflection.ts';
import { globalTelemetryCollector } from './telemetry.ts';
import {
    buildSwarmCapabilitiesManifest,
    buildSwarmOpenApiSpec,
    type SwarmCapabilitiesManifest
} from './server/capabilities.ts';
import { newJobId } from './server/asyncJobs.ts';

export type ClientExecutionMode = 'embedded' | 'remote';

export interface SwarmClientConfig {
    mode?: ClientExecutionMode;
    appId?: string;
    serverUrl?: string;
    endpoint?: string;
    apiKey?: string;
    settings?: any;
    qdrantUrl?: string;
    qdrantApiKey?: string;
    enableDeepAnalysis?: boolean;
    forceFullSwarm?: boolean;
    persistPath?: string;
    autoSave?: boolean;
}

export interface AnalyzeRequest {
    task: string;
    data?: string | Record<string, any>;
    userPrompt?: string;
    settings?: any;
    enableDeepAnalysis?: boolean;
    forceFullSwarm?: boolean;
    triageMode?: 'two-hop' | 'legacy';
    allowParlay?: boolean;
    allowSameGame?: boolean;
    sgpEventIds?: string[];
    eventIds?: string[];
    date?: string;
    sport?: string;
    domain?: string;
    domains?: string[];
    speculativeParallel?: boolean;
    scorecardMode?: boolean;
    bypassCache?: boolean;
    callerScorecards?: CallerScorecardPayload;
    retrievalContext?: RetrievalContextEnvelope;
    snapshotRefs?: SnapshotRef[];
}

export interface AnalyzeResponse {
    workflowId?: string;
    status?: 'complete' | 'partial';
    degraded?: string[];
    tools_called?: string[];
    consensus?: any;
    metrics?: any;
    finalAnalysis: any;
    events: SwarmEvent[];
}

export interface StreamEventPayload {
    type: 'event' | 'stage' | 'complete' | 'error';
    event?: SwarmEvent;
    stagePayload?: SwarmStagePayload;
    finalAnalysis?: any;
    error?: string;
}

export interface AsyncJobSubmission {
    workflowId: string;
    status: 'pending' | 'already_running';
    location?: string;
}

export interface AsyncJobPollResult<T = any> {
    status: 'pending' | 'done' | 'error';
    result?: T;
    error?: string;
}

export interface PollJobOptions {
    intervalMs?: number;
    timeoutMs?: number;
}

export interface MorningRunRequest {
    date?: string;
    /** Resume mode: run only not-run and failed games for the date from the saved board. */
    resume?: boolean;
    /** Optional retry filter: with resume, run only these saved-board event ids. */
    eventIds?: string[];
}

export interface FeedbackRequest {
    workflowId: string;
    outcome?: 'win' | 'loss' | 'push';
    rubricScore?: number;
    numericActual?: number;
    numericPredicted?: number;
    correctionText?: string;
    domain?: string;
    pickId?: string;
    gradedAt?: string;
    predictedProbability?: number;
    closingLineValue?: number;
    sportKey?: string;
    market?: string;
    reason?: string;
    reasonSource?: string;
    oddsBucket?: string;
    lessonId?: string;
    predictionCorrect?: boolean;
    predictionOutcome?: 'win' | 'loss' | 'push';
    probabilityOutcome?: 'win' | 'loss' | 'push';
    homeWin?: boolean;
    homeScore?: number;
    awayScore?: number;
    seatOutcomes?: Array<{ seat: string; outcome: 'win' | 'loss' | 'push' }>;
    seatPicks?: Record<string, string> | Array<{ seat: string; pick: string }>;
}

export interface CalibrateRequest {
    appId?: string;
    observations?: GradedOutcomeObservation[];
    iterations?: number;
    autoApply?: boolean;
    minSamples?: number;
}

interface EmbeddedAsyncJobRecord {
    status: 'pending' | 'done' | 'error';
    createdAt: number;
    result?: any;
    error?: string;
}

const MAX_EMBEDDED_ASYNC_JOBS = 200;

/**
 * Unified Multi-App Swarm Client.
 * Provides a single ergonomic API to run autonomous swarm analysis, stream reasoning events,
 * execute Morning V2 slates, submit outcome feedback, inspect capabilities/OpenAPI schemas,
 * and access the continuous learning cortex across both embedded and remote HTTP/SSE deployments.
 */
export class SwarmClient {
    public readonly mode: ClientExecutionMode;
    public readonly appId: string;
    private readonly serverUrl: string;
    private readonly apiKey?: string;
    private readonly defaultSettings: any;
    private readonly cortex: MemoryCortex;
    private readonly embeddedJobs = new Map<string, EmbeddedAsyncJobRecord>();

    constructor(config: SwarmClientConfig = {}) {
        this.mode = config.mode || 'embedded';
        this.appId = config.appId || 'perfect-swarm';
        this.serverUrl = (config.serverUrl || config.endpoint || 'http://127.0.0.1:3000').replace(/\/+$/, '');
        this.apiKey = config.apiKey;
        this.defaultSettings = {
            appId: this.appId,
            enableDeepAnalysis: config.enableDeepAnalysis,
            forceFullSwarm: config.forceFullSwarm,
            persistPath: config.persistPath,
            autoSave: config.autoSave,
            ...(config.settings || {})
        };

        if (config.persistPath) {
            this.cortex = new MemoryCortex({
                url: config.qdrantUrl,
                apiKey: config.qdrantApiKey,
                defaultAppId: this.appId,
                persistPath: config.persistPath,
                autoSave: config.autoSave
            });
        } else if (config.qdrantUrl) {
            this.cortex = new MemoryCortex({
                url: config.qdrantUrl,
                apiKey: config.qdrantApiKey,
                defaultAppId: this.appId
            });
        } else {
            this.cortex = getOrCreateDefaultCortex(this.appId);
        }
    }

    /**
     * Composes a normalized CallerScorecardPayload object.
     */
    static buildCallerScorecard(payload: CallerScorecardPayload = {}): CallerScorecardPayload {
        return {
            version: payload.version || '1.0',
            confluenceEntries: [...(payload.confluenceEntries || [])],
            archetypeEntries: [...(payload.archetypeEntries || [])],
            coldSpotGuardrails: [...(payload.coldSpotGuardrails || [])]
        };
    }

    /**
     * Renders a CallerScorecardPayload into the canonical 3-section compact prompt block.
     */
    static formatCallerScorecard(payload: CallerScorecardPayload, maxChars?: number): string {
        return formatCallerScorecardBlock(payload, maxChars);
    }

    /**
     * Composes a valid RetrievalContextEnvelope (v1) for scoped history/context retrieval.
     */
    static buildRetrievalEnvelope(
        input: Omit<RetrievalContextEnvelope, 'version'> & { version?: 1 }
    ): RetrievalContextEnvelope {
        return {
            version: 1,
            ...(input.requestId ? { requestId: input.requestId } : {}),
            ...(input.purpose ? { purpose: input.purpose } : {}),
            ...(input.asOf ? { asOf: input.asOf } : {}),
            groups: input.groups,
            ...(input.requiredContext ? { requiredContext: input.requiredContext } : {}),
            ...(input.optionalContext ? { optionalContext: input.optionalContext } : {})
        };
    }

    private buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
        const headers: Record<string, string> = {
            ...(extra || {})
        };
        if (this.apiKey) {
            headers['Authorization'] = `Bearer ${this.apiKey}`;
        }
        return headers;
    }

    private buildWorkflowParams(request: AnalyzeRequest): SwarmWorkflowParams {
        const mergedSettings = {
            ...this.defaultSettings,
            ...(request.settings || {})
        };
        const serializedData =
            typeof request.data === 'string'
                ? request.data
                : request.data !== undefined
                  ? JSON.stringify(request.data)
                  : undefined;

        return {
            task: request.task,
            ...(request.userPrompt ? { userPrompt: request.userPrompt } : {}),
            data: serializedData,
            originApp: this.appId,
            callerAppId: this.appId,
            domain: request.domain || mergedSettings.domain,
            settings: mergedSettings,
            enableDeepAnalysis: request.enableDeepAnalysis ?? this.defaultSettings.enableDeepAnalysis,
            forceFullSwarm: request.forceFullSwarm ?? this.defaultSettings.forceFullSwarm,
            speculativeParallel: request.speculativeParallel,
            triageMode: request.triageMode,
            allowParlay: request.allowParlay,
            allowSameGame: request.allowSameGame,
            sgpEventIds: request.sgpEventIds,
            eventIds: request.eventIds,
            date: request.date,
            sport: request.sport,
            domains: request.domains,
            scorecardMode: request.scorecardMode,
            bypassCache: request.bypassCache,
            ...(request.callerScorecards ? { callerScorecards: request.callerScorecards } : {}),
            ...(request.retrievalContext ? { retrievalContext: request.retrievalContext } : {}),
            ...(request.snapshotRefs ? { snapshotRefs: request.snapshotRefs } : {}),
            cortex: this.cortex
        };
    }

    /**
     * Plans caller-side parlay trigger requests. Slates above MAX_SLATE_EVENTS are
     * filtered to parlay-eligible events with named exclusions, then split into
     * bounded batches where every batch keeps full context for its events.
     */
    private buildRemoteRequestBatches(request: AnalyzeRequest): {
        bodies: Array<Record<string, any>>;
        plan?: ParlayTriggerPlan;
    } {
        const eventIds = Array.isArray(request.eventIds) ? request.eventIds : [];
        const isParlayTrigger = request.allowParlay === true || /\bparlay\b/i.test(request.task || '');
        if (eventIds.length <= MAX_SLATE_EVENTS || !isParlayTrigger) {
            return { bodies: [this.buildRemoteAnalyzeBody(request)] };
        }
        const plan = planParlayTriggerBatches({
            eventIds,
            data: request.data,
            date: request.date
        });
        logParlayTriggerPlan(plan);
        if (plan.batches.length === 0) {
            const rules = Array.from(new Set(plan.excluded.map((entry) => entry.rule))).join(', ');
            throw new Error(
                `No parlay-eligible events to trigger (${plan.excluded.length} excluded; rules: ${rules || 'none'})`
            );
        }
        const bodies = plan.batches.map((batch) =>
            this.buildRemoteAnalyzeBody({
                ...request,
                eventIds: batch.eventIds,
                ...(typeof request.data === 'string' ? { data: batch.data } : {})
            })
        );
        return { bodies, plan };
    }

    private buildRemoteAnalyzeBody(request: AnalyzeRequest): Record<string, any> {
        return {
            task: request.task,
            ...(request.data !== undefined ? { data: request.data } : {}),
            ...(request.userPrompt ? { userPrompt: request.userPrompt } : {}),
            settings: {
                ...this.defaultSettings,
                ...(request.settings || {})
            },
            enableDeepAnalysis: request.enableDeepAnalysis ?? this.defaultSettings.enableDeepAnalysis,
            forceFullSwarm: request.forceFullSwarm ?? this.defaultSettings.forceFullSwarm,
            ...(request.triageMode ? { triageMode: request.triageMode } : {}),
            ...(request.allowParlay !== undefined ? { allowParlay: request.allowParlay } : {}),
            ...(request.allowSameGame !== undefined ? { allowSameGame: request.allowSameGame } : {}),
            ...(Array.isArray(request.sgpEventIds) ? { sgpEventIds: request.sgpEventIds } : {}),
            ...(request.eventIds ? { eventIds: request.eventIds } : {}),
            ...(request.date ? { date: request.date } : {}),
            ...(request.sport ? { sport: request.sport } : {}),
            ...(request.domain ? { domain: request.domain } : {}),
            ...(request.domains ? { domains: request.domains } : {}),
            ...(request.speculativeParallel !== undefined ? { speculativeParallel: request.speculativeParallel } : {}),
            ...(request.scorecardMode !== undefined ? { scorecardMode: request.scorecardMode } : {}),
            ...(request.bypassCache !== undefined ? { bypassCache: request.bypassCache } : {}),
            ...(request.callerScorecards ? { callerScorecards: request.callerScorecards } : {}),
            ...(request.retrievalContext ? { retrievalContext: request.retrievalContext } : {}),
            ...(request.snapshotRefs ? { snapshotRefs: request.snapshotRefs } : {})
        };
    }

    private pruneEmbeddedJobs(): void {
        if (this.embeddedJobs.size < MAX_EMBEDDED_ASYNC_JOBS) return;
        const oldest = [...this.embeddedJobs.entries()]
            .filter(([, j]) => j.status !== 'pending')
            .sort((a, b) => a[1].createdAt - b[1].createdAt);
        for (const [id] of oldest) {
            if (this.embeddedJobs.size < MAX_EMBEDDED_ASYNC_JOBS) break;
            this.embeddedJobs.delete(id);
        }
    }

    /**
     * Executes a swarm analysis task and returns the complete final analysis and event history.
     */
    async analyze(request: AnalyzeRequest): Promise<AnalyzeResponse> {
        if (this.mode === 'remote') {
            return this.analyzeRemote(request);
        }
        return this.analyzeEmbedded(request);
    }

    private async analyzeEmbedded(request: AnalyzeRequest): Promise<AnalyzeResponse> {
        const result: SwarmWorkflowResult = await executeSwarmWorkflow(this.buildWorkflowParams(request));

        return {
            ...(result.workflowId ? { workflowId: String(result.workflowId) } : {}),
            ...(result.status ? { status: result.status } : {}),
            ...(result.degraded ? { degraded: result.degraded } : {}),
            ...(result.tools_called ? { tools_called: result.tools_called } : {}),
            ...(result.consensus ? { consensus: result.consensus } : {}),
            ...(result.metrics ? { metrics: result.metrics } : {}),
            finalAnalysis: result.finalAnalysis,
            events: result.events
        };
    }

    private async analyzeRemote(request: AnalyzeRequest): Promise<AnalyzeResponse> {
        const { bodies, plan } = this.buildRemoteRequestBatches(request);
        const responses: AnalyzeResponse[] = [];
        for (const body of bodies) {
            const res = await fetch(`${this.serverUrl}/api/swarm/analyze`, {
                method: 'POST',
                headers: this.buildAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(body)
            });

            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote Swarm server returned error ${res.status}: ${errText}`);
            }

            const data: any = await res.json();
            responses.push({
                ...(data.workflowId ? { workflowId: String(data.workflowId) } : {}),
                ...(data.status ? { status: data.status } : {}),
                ...(data.degraded ? { degraded: data.degraded } : {}),
                ...(data.tools_called ? { tools_called: data.tools_called } : {}),
                ...(data.consensus ? { consensus: data.consensus } : {}),
                ...(data.metrics ? { metrics: data.metrics } : {}),
                finalAnalysis: data.finalAnalysis,
                events: data.events || []
            });
        }

        if (responses.length === 1) return responses[0]!;
        const last = responses[responses.length - 1];
        const batchSummary = plan
            ? {
                  batchEventIds: plan.batches.map((batch) => batch.eventIds),
                  excluded: plan.excluded,
                  batchResults: responses.map((response) => response.finalAnalysis)
              }
            : undefined;
        return {
            ...(responses[0]?.workflowId ? { workflowId: responses[0].workflowId } : {}),
            status: responses.every((response) => response.status === 'complete') ? 'complete' : 'partial',
            degraded: Array.from(new Set(responses.flatMap((response) => response.degraded || []))),
            tools_called: Array.from(
                new Set(responses.flatMap((response) => response.tools_called || []))
            ),
            ...(responses.find((response) => response.consensus)?.consensus !== undefined
                ? { consensus: responses.find((response) => response.consensus)?.consensus }
                : {}),
            ...(responses.find((response) => response.metrics)?.metrics !== undefined
                ? { metrics: responses.find((response) => response.metrics)?.metrics }
                : {}),
            finalAnalysis:
                last?.finalAnalysis && typeof last.finalAnalysis === 'object'
                    ? { ...last.finalAnalysis, ...(batchSummary ? { parlayTriggerBatches: batchSummary } : {}) }
                    : { ...(batchSummary ? { parlayTriggerBatches: batchSummary } : {}) },
            events: responses.flatMap((response) => response.events || [])
        };
    }

    /**
     * Submits a non-blocking async analysis job (remote sends `Prefer: respond-async`, embedded tracks an async task).
     */
    async analyzeAsync(request: AnalyzeRequest): Promise<AsyncJobSubmission> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/analyze`, {
                method: 'POST',
                headers: this.buildAuthHeaders({
                    'Content-Type': 'application/json',
                    Prefer: 'respond-async'
                }),
                body: JSON.stringify(this.buildRemoteAnalyzeBody(request))
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote Swarm async submit failed ${res.status}: ${errText}`);
            }
            const data: any = await res.json();
            return {
                workflowId: String(data.workflowId),
                status: data.status || 'pending',
                ...(res.headers.get('Location') ? { location: res.headers.get('Location')! } : {})
            };
        }

        this.pruneEmbeddedJobs();
        const workflowId = newJobId('wf', Date.now());
        this.embeddedJobs.set(workflowId, { status: 'pending', createdAt: Date.now() });
        this.analyzeEmbedded(request)
            .then((result) => {
                this.embeddedJobs.set(workflowId, {
                    status: 'done',
                    createdAt: Date.now(),
                    result: { ...result, workflowId }
                });
            })
            .catch((err) => {
                this.embeddedJobs.set(workflowId, {
                    status: 'error',
                    createdAt: Date.now(),
                    error: err?.message || String(err)
                });
            });

        return { workflowId, status: 'pending' };
    }

    /**
     * Queries the current status of an async analyze or morning job.
     */
    async getJobStatus<T = any>(workflowId: string): Promise<AsyncJobPollResult<T>> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/analyze/status/${encodeURIComponent(workflowId)}`, {
                method: 'GET',
                headers: this.buildAuthHeaders()
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote Swarm job status check failed ${res.status}: ${errText}`);
            }
            return (await res.json()) as AsyncJobPollResult<T>;
        }

        const job = this.embeddedJobs.get(workflowId);
        if (!job) {
            throw new Error(`Unknown workflowId: ${workflowId}`);
        }
        return {
            status: job.status,
            ...(job.result !== undefined ? { result: job.result as T } : {}),
            ...(job.error !== undefined ? { error: job.error } : {})
        };
    }

    /**
     * Polls an async job until completion (`status === 'done'`) or failure (`status === 'error'`).
     */
    async pollJob<T = any>(workflowId: string, options: PollJobOptions = {}): Promise<AsyncJobPollResult<T>> {
        const intervalMs = Math.max(50, options.intervalMs ?? 1500);
        const timeoutMs = Math.max(intervalMs, options.timeoutMs ?? 120000);
        const deadline = Date.now() + timeoutMs;

        while (true) {
            const status = await this.getJobStatus<T>(workflowId);
            if (status.status === 'done' || status.status === 'error') {
                return status;
            }
            if (Date.now() >= deadline) {
                throw new Error(`Timed out polling swarm job ${workflowId} after ${timeoutMs}ms`);
            }
            await new Promise((resolve) => setTimeout(resolve, intervalMs));
        }
    }

    /**
     * Executes the Morning V2 daily slate judgment & snapshot pipeline.
     */
    async morning(request: MorningRunRequest = {}): Promise<MorningBatchResult> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/morning`, {
                method: 'POST',
                headers: this.buildAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({
                    ...(request.date ? { date: request.date } : {}),
                    ...(request.resume === true ? { resume: true } : {}),
                    ...(Array.isArray(request.eventIds) ? { eventIds: request.eventIds } : {})
                })
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote Morning pipeline error ${res.status}: ${errText}`);
            }
            return (await res.json()) as MorningBatchResult;
        }

        return runMorningSlate({
            dateInput: request.date,
            ...(request.resume === true ? { resume: true } : {}),
            ...(Array.isArray(request.eventIds) ? { eventIds: request.eventIds } : {}),
            env: typeof process !== 'undefined' ? (process.env as Record<string, string | undefined>) : {}
        });
    }

    /**
     * Triggers the Morning V2 pipeline asynchronously (`Prefer: respond-async` remotely).
     */
    async morningAsync(request: MorningRunRequest = {}): Promise<AsyncJobSubmission> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/morning`, {
                method: 'POST',
                headers: this.buildAuthHeaders({
                    'Content-Type': 'application/json',
                    Prefer: 'respond-async'
                }),
                body: JSON.stringify({
                    ...(request.date ? { date: request.date } : {}),
                    ...(request.resume === true ? { resume: true } : {}),
                    ...(Array.isArray(request.eventIds) ? { eventIds: request.eventIds } : {})
                })
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote Morning async submit failed ${res.status}: ${errText}`);
            }
            const data: any = await res.json();
            return {
                workflowId: String(data.workflowId || ''),
                status: data.status || 'pending',
                ...(res.headers.get('Location') ? { location: res.headers.get('Location')! } : {})
            };
        }

        this.pruneEmbeddedJobs();
        const workflowId = newJobId('morning', Date.now());
        this.embeddedJobs.set(workflowId, { status: 'pending', createdAt: Date.now() });
        this.morning(request)
            .then((result) => {
                this.embeddedJobs.set(workflowId, { status: 'done', createdAt: Date.now(), result });
            })
            .catch((err) => {
                this.embeddedJobs.set(workflowId, {
                    status: 'error',
                    createdAt: Date.now(),
                    error: err?.message || String(err)
                });
            });
        return { workflowId, status: 'pending' };
    }

    /**
     * Submits graded outcome feedback to update Analyst Ledger, probability calibration, and cortex memories.
     */
    async submitFeedback(feedback: FeedbackRequest): Promise<any> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/feedback`, {
                method: 'POST',
                headers: this.buildAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(feedback)
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote feedback submission failed ${res.status}: ${errText}`);
            }
            return await res.json();
        }

        const normalized = normalizeGeneralizedOutcome({
            outcome: resolveFeedbackPredictionInput({
                outcome: feedback.outcome,
                predictionOutcome: feedback.predictionOutcome,
                predictionCorrect: feedback.predictionCorrect
            }),
            rubricScore: feedback.rubricScore,
            numericActual: feedback.numericActual,
            numericPredicted: feedback.numericPredicted,
            correctionText: feedback.correctionText
        });
        if (!normalized.valid || !normalized.effectiveOutcome) {
            throw new Error(normalized.error || 'Invalid feedback payload');
        }
        const effectiveOutcome = normalized.effectiveOutcome;
        const accuracyScore = normalized.accuracyScore ?? 0.5;
        const numericHomeScore = feedback.homeScore !== undefined && Number.isFinite(Number(feedback.homeScore)) ? Number(feedback.homeScore) : undefined;
        const numericAwayScore = feedback.awayScore !== undefined && Number.isFinite(Number(feedback.awayScore)) ? Number(feedback.awayScore) : undefined;
        const calibrationOutcome = resolveFeedbackProbabilityOutcome({
            probabilityOutcome: feedback.probabilityOutcome,
            homeWin: feedback.homeWin,
            homeScore: numericHomeScore,
            awayScore: numericAwayScore
        }) ?? effectiveOutcome;
        const resolvedHomeWin = calibrationOutcome === 'win';
        const predictionCorrectResolved = effectiveOutcome === 'push' ? undefined : effectiveOutcome === 'win';

        const gradeResult = await this.cortex.gradeMemoryByWorkflowId({
            workflowId: feedback.workflowId,
            originApp: this.appId,
            outcome: effectiveOutcome,
            gradedAt: feedback.gradedAt
        });
        const repository = globalFeedbackEngine.getKnowledgeRepository();
        const records = repository
            .queryOutcomes()
            .filter((o: any) => o.workflowId === feedback.workflowId && (o.appId || o.originApp) === this.appId);
        const seatOutcomeMap = new Map<string, 'win' | 'loss' | 'push'>();
        for (const entry of [
            ...normalizeSeatOutcomeEntries((records[0] as any)?.seatOutcomes),
            ...normalizeSeatOutcomeEntries(feedback.seatOutcomes)
        ]) {
            seatOutcomeMap.set(entry.seat, entry.outcome);
        }
        const persistedSeatPicks = (records[0] as any)?.seatPicks;
        for (const entry of resolveSeatOutcomesFromPicks(feedback.seatPicks ?? persistedSeatPicks, {
            isTie: calibrationOutcome === 'push',
            homeWin: resolvedHomeWin
        })) {
            if (!seatOutcomeMap.has(entry.seat)) seatOutcomeMap.set(entry.seat, entry.outcome);
        }
        const seatOutcomesForRecord: FeedbackSeatOutcome[] = [...seatOutcomeMap.entries()]
            .map(([seat, outcome]) => ({ seat, outcome }))
            .filter((entry) => !isPipelineAccuracyRole(entry.seat));
        for (const { seat, outcome } of seatOutcomesForRecord) {
            analystLedger.recordOutcome(this.appId, seat, outcome);
            globalSpecialistProfiler.recordAccuracy(seat, outcome, this.appId);
        }
        const calibrationScore = outcomeToScore(calibrationOutcome);
        const statedProbability = Number(feedback.predictedProbability);
        if (calibrationScore != null && Number.isFinite(statedProbability) && statedProbability > 0 && statedProbability < 1) {
            recordProbabilityObservation({
                workflowId: feedback.workflowId,
                appId: this.appId,
                predictedProbability: statedProbability,
                outcome: calibrationScore,
                sportKey: feedback.sportKey,
                market: feedback.market,
                gradedAt: feedback.gradedAt || new Date().toISOString()
            });
        }
        for (const rec of records) {
            (rec as any).feedbackProcessed = true;
            (rec as any).outcome = effectiveOutcome;
            (rec as any).probabilityOutcome = calibrationOutcome;
            (rec as any).homeWin = resolvedHomeWin;
            (rec as any).predictionCorrect = predictionCorrectResolved;
            if (numericHomeScore !== undefined) (rec as any).homeScore = numericHomeScore;
            if (numericAwayScore !== undefined) (rec as any).awayScore = numericAwayScore;
            if (seatOutcomesForRecord.length > 0) (rec as any).seatOutcomes = seatOutcomesForRecord;
            repository.persistOutcome(rec as any);
        }

        let distilledGuardrail: DistilledDomainGuardrail | undefined;
        if (normalized.shouldReflect) {
            const reflectionResult = await triggerOfflineFailureReflection({
                workflowId: feedback.workflowId,
                originApp: this.appId,
                outcome: effectiveOutcome,
                domain: feedback.domain || feedback.sportKey,
                rubricScore: normalized.rubricScore,
                numericActual: normalized.numericActual,
                numericPredicted: normalized.numericPredicted,
                correctionText: normalized.correctionText,
                reason: feedback.reason,
                workflowRecord: records[0],
                cortex: this.cortex
            });
            distilledGuardrail = reflectionResult.distilledGuardrail;
            recordDistilledGuardrail(distilledGuardrail);
        }

        return {
            ok: gradeResult.found || records.length > 0,
            workflowId: feedback.workflowId,
            outcome: effectiveOutcome,
            probabilityOutcome: calibrationOutcome,
            ...(predictionCorrectResolved !== undefined ? { predictionCorrect: predictionCorrectResolved } : {}),
            accuracyScore,
            ledgerUpdated: seatOutcomesForRecord.length > 0,
            reflectionTriggered: normalized.shouldReflect,
            ...(normalized.rubricScore !== undefined ? { rubricScore: normalized.rubricScore } : {}),
            ...(normalized.numericErrorRatio !== undefined ? { numericErrorRatio: normalized.numericErrorRatio } : {}),
            ...(distilledGuardrail ? { distilledGuardrail } : {})
        };
    }

    /**
     * Triggers reward-weight calibration from repository outcomes or supplied observations.
     */
    async calibrate(request: CalibrateRequest = {}): Promise<any> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/calibrate`, {
                method: 'POST',
                headers: this.buildAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ appId: this.appId, ...request })
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Remote calibrate failed ${res.status}: ${errText}`);
            }
            return await res.json();
        }

        const iterations = request.iterations ?? 400;
        const autoApply = request.autoApply ?? true;
        if (Array.isArray(request.observations) && request.observations.length > 0) {
            return {
                ok: true,
                ...globalFeedbackEngine.calibrateRewardWeights(request.observations, { iterations, autoApply }),
                currentWeights: globalFeedbackEngine.getRewardWeights()
            };
        }
        const cal = globalFeedbackEngine.calibrateFromKnowledgeRepository({
            appId: request.appId || this.appId,
            minSamples: request.minSamples ?? 2,
            iterations,
            autoApply
        });
        return {
            ok: Boolean(cal),
            ...(cal || {}),
            currentWeights: globalFeedbackEngine.getRewardWeights()
        };
    }

    /**
     * Fetches the self-describing Swarm Capabilities Manifest (endpoints, tools, grounding invariants, providers).
     */
    async getCapabilities(): Promise<SwarmCapabilitiesManifest> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/capabilities`, {
                method: 'GET',
                headers: this.buildAuthHeaders()
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Failed to fetch capabilities ${res.status}: ${errText}`);
            }
            return (await res.json()) as SwarmCapabilitiesManifest;
        }
        return buildSwarmCapabilitiesManifest();
    }

    /**
     * Fetches the OpenAPI 3.1.0 specification and JSON Schemas for connected apps.
     */
    async getOpenApiSpec(): Promise<Record<string, any>> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/openapi.json`, {
                method: 'GET',
                headers: this.buildAuthHeaders()
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Failed to fetch OpenAPI spec ${res.status}: ${errText}`);
            }
            return (await res.json()) as Record<string, any>;
        }
        return buildSwarmOpenApiSpec({ serverUrl: this.serverUrl });
    }

    /**
     * Retrieves the Flight Recorder diagnostic trace for a given workflowId.
     */
    async getRunDebug(workflowId: string): Promise<any> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/debug/runs/${encodeURIComponent(workflowId)}`, {
                method: 'GET',
                headers: this.buildAuthHeaders()
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Failed to fetch run debug trace ${res.status}: ${errText}`);
            }
            return await res.json();
        }
        return getRunDebugRecord(workflowId) || null;
    }

    /**
     * Retrieves runtime telemetry, cache metrics, and Analyst Ledger accuracy records.
     */
    async getMetrics(): Promise<any> {
        if (this.mode === 'remote') {
            const res = await fetch(`${this.serverUrl}/api/swarm/metrics`, {
                method: 'GET',
                headers: this.buildAuthHeaders()
            });
            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Failed to fetch swarm metrics ${res.status}: ${errText}`);
            }
            return await res.json();
        }
        return {
            ...globalTelemetryCollector.getSnapshot(),
            analystAccuracy: analystLedger.getMetrics()
        };
    }

    /**
     * Streams live reasoning events and the final generative UI analysis via an AsyncIterable.
     */
    async *stream(request: AnalyzeRequest): AsyncIterable<StreamEventPayload> {
        if (this.mode === 'remote') {
            yield* this.streamRemote(request);
        } else {
            yield* this.streamEmbedded(request);
        }
    }

    private async *streamEmbedded(request: AnalyzeRequest): AsyncIterable<StreamEventPayload> {
        const eventQueue: StreamEventPayload[] = [];
        let isDone = false;
        let resolveNext: (() => void) | null = null;

        const pushItem = (item: StreamEventPayload) => {
            eventQueue.push(item);
            if (resolveNext) {
                resolveNext();
                resolveNext = null;
            }
        };

        const baseParams = this.buildWorkflowParams(request);
        const executionPromise = executeSwarmWorkflow({
            ...baseParams,
            onEvent: (event) => {
                pushItem({ type: 'event', event });
            },
            onStage: (stagePayload) => {
                pushItem({ type: 'stage', stagePayload });
            }
        }).then(result => {
            pushItem({ type: 'complete', finalAnalysis: result.finalAnalysis });
        }).catch(err => {
            const errorMsg = err?.message || String(err);
            pushItem({
                type: 'error',
                error: errorMsg,
                finalAnalysis: { ui_title: 'Execution Error', error: errorMsg }
            });
        }).finally(() => {
            isDone = true;
            if (resolveNext) {
                resolveNext();
                resolveNext = null;
            }
        });

        while (!isDone || eventQueue.length > 0) {
            if (eventQueue.length === 0) {
                await new Promise<void>(resolve => { resolveNext = resolve; });
            }
            while (eventQueue.length > 0) {
                const nextEvent = eventQueue.shift();
                if (nextEvent === undefined) break;
                yield nextEvent;
            }
        }

        await executionPromise;
    }

    private async *streamRemote(request: AnalyzeRequest): AsyncIterable<StreamEventPayload> {
        const { bodies, plan } = this.buildRemoteRequestBatches(request);
        const batchFinals: any[] = [];
        for (const body of bodies) {
            const res = await fetch(`${this.serverUrl}/api/swarm/stream`, {
                method: 'POST',
                headers: this.buildAuthHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify(body)
            });

            if (!res.ok || !res.body) {
                const errText = await res.text();
                throw new Error(`Remote SSE server connection failed ${res.status}: ${errText}`);
            }

            for await (const { event: eventType, data: parsedData } of parseSseStream(res.body)) {
                if (eventType === 'swarm_event') {
                    yield { type: 'event', event: parsedData };
                } else if (eventType === 'swarm_stage') {
                    yield { type: 'stage', stagePayload: parsedData };
                } else if (eventType === 'swarm_complete') {
                    if (bodies.length === 1) {
                        yield { type: 'complete', finalAnalysis: parsedData.finalAnalysis };
                    } else {
                        batchFinals.push(parsedData.finalAnalysis);
                    }
                } else if (eventType === 'swarm_error') {
                    const errMsg = formatActionableError(parsedData.error || 'Swarm remote error');
                    yield {
                        type: 'error',
                        error: errMsg,
                        finalAnalysis: { ui_title: 'Execution Error', error: errMsg }
                    };
                }
            }
        }
        if (bodies.length > 1) {
            const lastFinal = batchFinals[batchFinals.length - 1];
            yield {
                type: 'complete',
                finalAnalysis:
                    lastFinal && typeof lastFinal === 'object'
                        ? {
                              ...lastFinal,
                              ...(plan
                                  ? {
                                        parlayTriggerBatches: {
                                            batchEventIds: plan.batches.map((batch) => batch.eventIds),
                                            excluded: plan.excluded,
                                            batchResults: batchFinals
                                        }
                                    }
                                  : {})
                          }
                        : plan
                          ? { parlayTriggerBatches: { batchEventIds: plan.batches.map((batch) => batch.eventIds), excluded: plan.excluded, batchResults: batchFinals } }
                          : undefined
            };
        }
    }

    /**
     * Memory Cortex access for continuous cross-app knowledge retrieval, few-shot distillation, and portable backups.
     */
    get memory() {
        return {
            store: (content: string, metadata?: MemoryMetadata) => this.cortex.store(content, { originApp: this.appId, appId: this.appId, ...metadata }),
            retrieve: (query: string, options?: RetrievalOptions) => this.cortex.retrieve(query, { appId: this.appId, ...options }),
            retrieveExemplars: (task: string, options?: RetrievalOptions) => this.cortex.retrieveExemplars(task, { appId: this.appId, ...options }),
            exportSnapshot: (options?: ExportMemoriesOptions) => options?.format === 'json' ? this.cortex.exportJson({ appId: this.appId, ...options }) : (options?.format === 'jsonl' ? this.cortex.exportJsonl({ appId: this.appId, ...options }) : this.cortex.exportMemories({ appId: this.appId, ...options })),
            exportJson: (options?: ExportMemoriesOptions) => this.cortex.exportJson({ appId: this.appId, ...options }),
            exportJsonl: (options?: ExportMemoriesOptions) => this.cortex.exportJsonl({ appId: this.appId, ...options }),
            importSnapshot: (snapshot: MemorySnapshot | string, options?: ImportMemoriesOptions) => this.cortex.importMemories(snapshot, { targetAppId: this.appId, ...options }),
            saveToFile: (filePath?: string) => this.cortex.saveToFile(filePath),
            loadFromFile: (filePath?: string, options?: ImportMemoriesOptions) => this.cortex.loadFromFile(filePath, { targetAppId: this.appId, ...options }),
            consolidate: () => this.cortex.consolidateMemories({ appId: this.appId }),
            wipe: () => this.cortex.wipeCollection(this.appId),
            lookupActionPlan: (query: string) => this.cortex.lookupActionPlan(query, this.appId),
            getActionPlanCacheStats: () => this.cortex.getActionPlanCacheStats()
        };
    }

    /**
     * Diagnostic health check for the runtime or remote server.
     */
    async health(): Promise<{ status: string; mode: string; isQdrantAvailable: boolean; uptime?: number }> {
        if (this.mode === 'remote') {
            try {
                const res = await fetch(`${this.serverUrl}/api/health`);
                if (res.ok) {
                    const data: any = await res.json();
                    return { status: 'ok', mode: 'remote', isQdrantAvailable: true, uptime: data.uptime };
                }
            } catch {
                return { status: 'unreachable', mode: 'remote', isQdrantAvailable: false };
            }
        }

        return {
            status: 'ok',
            mode: 'embedded',
            isQdrantAvailable: this.cortex.isQdrantAvailable
        };
    }
}

/**
 * Creates and initializes a portable SwarmClient instance for a target application.
 */
export function createSwarmClient(config: SwarmClientConfig = {}): SwarmClient {
    return new SwarmClient(config);
}
