-- Snapshot upsert
DELETE FROM repo_architecture_snapshots WHERE repo_name = 'The_Perfect_Swarm' AND git_sha = '6874451';
INSERT INTO repo_architecture_snapshots (repo_name, git_sha, summary_markdown, topology_json, contracts_json, invariants_json) VALUES ('The_Perfect_Swarm', '6874451', $arch$# The_Perfect_Swarm — Architecture Map

> **Auto-generated** by `node scripts/generate-architecture-map.mjs` (git-excluded via `.git/info/exclude`).
> Do not edit manually; re-run the generator after adding, removing, or modifying modules, routes, tools, providers, or validators.

## 1. Repository & Runtime Overview

- **Root Entrypoints & Config**: `server.ts`, `swarm.ts`, `package.json`, `render.yaml`, `tsconfig.json`
- **Source Footprint**: 317 non-test source files under `src/` (21 server, 41 engine, 20 tools, 12 providers, 21 memory, 34 swarm facades, 38 UI/client).
- **Runtime Targets**: Node.js (`@hono/node-server` via `server.ts`, built to `dist/server.mjs`) and Edge-compatible Hono app (`src/swarm/server/app.ts`).

## 2. Service Topology & Request Flow

```mermaid
flowchart LR
  Client["Caller / DuelOdds / UI"] --> Auth["CORS + AppAuth + 10MB BodyLimit"]
  Auth --> Routes["/api/swarm/analyze & /api/swarm/stream (SSE)"]
  Routes --> Scope["Envelope & Scope Validation (historyScope + slimPayload)"]
  Scope --> Planner["Two-Hop Tool Planner (triagePlanner / seatToolLoop)"]
  Planner --> Tools["Read-Only Tools (DuelOdds RPC + GameContext + Math/Stats)"]
  Tools --> Seats["3 Specialist Seats (Analyst Execution)"]
  Seats --> Compiler["GodView Compiler (synthesisPipeline)"]
  Compiler --> Verifier["Deterministic Verifier (verificationPipeline)"]
  Verifier --> Cortex["Qdrant Cortex Memory (MemoryCortex + RRF)"]
```

### End-to-End Request Stages

1. **Ingress & Middleware (`server.ts`, `src/swarm/server/app.ts`)**: Security headers, CORS (`createCorsMiddleware`), app token auth (`createAppAuthMiddleware`), telemetry (`createTelemetryMiddleware`), and `10 MB` body limit (`swarmBodyLimit`) on analyze/stream/backtest routes.
2. **Route Dispatch (`src/swarm/server/routes/analyze.ts`)**: `POST /api/swarm/analyze` (sync or async job via `globalAsyncJobs`) and `ALL /api/swarm/stream` (SSE via `handleSwarmSse`).
3. **Envelope & Scope Validation (`src/swarm/engine/historyScope.ts`, `src/swarm/server/slimPayload.ts`)**: Validates `RetrievalContextEnvelope` (`version: 1`), `snapshotRefs`, `slim-v1` payloads, and `v2-seed` manifests; hydrates context from Supabase read-only store (`readGameContextFromStore`) or fails closed with HTTP `400`/`422`.
4. **Two-Hop Tool Planner & Read-Only Tools (`src/swarm/engine/triagePlanner.ts`, `src/swarm/engine/seatToolLoop.ts`)**: Round 1 issues role-scoped read-only tool calls (parallelized with timeout/cache via `triageExecutor.ts`); Round 2 synthesizes with capped tool evidence (max 2 rounds, prefetch fallback on provider tool-use 400).
5. **3 Specialist Seats + GodView Compiler (`src/swarm/engine/analystExecution.ts`, `src/swarm/engine/synthesisPipeline.ts`)**: Parallel specialist seats produce structured/guarded `AnalystResponse` outputs; `executeManagerSynthesis` compiles the unified GodView `ManagerResponse` within provider token ceilings.
6. **Deterministic Verifier (`src/swarm/engine/verificationPipeline.ts`)**: Enforces `claimGrounding`, `criticAudit`, `marketRowBinding`, `injuryAttribution`, `pullBeforePass`, and `compilerProseSync` invariants before finalizing `picks`, `wageringPass`, and `criticApproved`.
7. **Qdrant Cortex Memory (`src/swarm/memory/cortex.ts`, `src/swarm/memory/storage/qdrantStorage.ts`)**: Retrieves and consolidates lessons/episodes using 768-dim Gemini embeddings (with deterministic local fallback) + sparse vectors + RRF ranking (`rrfRanker.ts`).

### HTTP & SSE Endpoints

| Method | Path | Defined In |
| :--- | :--- | :--- |
| `GET` | `*` | `server.ts` |
| `GET` | `/` | `server.ts` |
| `ALL` | `/api/*` | `server.ts` |
| `ALL` | `/api/*` | `src/swarm/server/app.ts` |
| `GET` | `/api/config/status` | `server.ts` |
| `POST` | `/api/cortex/ingest` | `src/swarm/server/routes/models.ts` |
| `GET` | `/api/debug/runs/:workflowId` | `src/swarm/server/app.ts` |
| `GET` | `/api/health` | `src/swarm/server/app.ts` |
| `GET` | `/api/models/live` | `src/swarm/server/routes/models.ts` |
| `POST` | `/api/swarm/analyze` | `src/swarm/server/routes/analyze.ts` |
| `GET` | `/api/swarm/analyze/status/:workflowId` | `src/swarm/server/routes/analyze.ts` |
| `POST` | `/api/swarm/backtest` | `src/swarm/server/routes/analyze.ts` |
| `GET` | `/api/swarm/calibrate` | `src/swarm/server/routes/feedback.ts` |
| `POST` | `/api/swarm/calibrate` | `src/swarm/server/routes/feedback.ts` |
| `GET` | `/api/swarm/config` | `src/swarm/server/routes/models.ts` |
| `GET` | `/api/swarm/cortex/diagnostics` | `src/swarm/server/routes/models.ts` |
| `POST` | `/api/swarm/cortex/ingest` | `src/swarm/server/routes/models.ts` |
| `POST` | `/api/swarm/feedback` | `src/swarm/server/routes/feedback.ts` |
| `GET` | `/api/swarm/metrics` | `src/swarm/server/routes/models.ts` |
| `GET` | `/api/swarm/models` | `src/swarm/server/routes/models.ts` |
| `GET` | `/api/swarm/models/live` | `src/swarm/server/routes/models.ts` |
| `POST` | `/api/swarm/morning` | `src/swarm/server/routes/morning.ts` |
| `ALL` | `/api/swarm/stream` | `src/swarm/server/routes/analyze.ts` |
| `GET` | `/index.html` | `server.ts` |

## 3. Module & Exported Function Inventory

### Server & Routes (`src/swarm/server/`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/server/app.ts` | `chicagoParts()`, `createSwarmServer()`, `scheduledChicagoProbeDateKey()` |
| `src/swarm/server/appAuth.ts` | `createAppAuthMiddleware()`, `parseAppTokens()`, `readAuthEnv()`, `resolveCaller()`, `tokensEqual()` |
| `src/swarm/server/asyncJobs.ts` | `class AsyncJobStore`, `newJobId()`, `wantsAsync()`, `ASYNC_JOB_MAX_ENTRIES`, `ASYNC_JOB_TTL_MS`, `globalAsyncJobs` |
| `src/swarm/server/cors.ts` | `createCorsMiddleware()`, `DEFAULT_ALLOWED_ORIGINS`, `getAllowedOrigins` |
| `src/swarm/server/cortexDiagnostics.ts` | `buildCortexDiagnostics()` |
| `src/swarm/server/feedbackDedupe.ts` | `_resetFeedbackDedupe()`, `generateDedupeKey()`, `hashString()`, `initFeedbackDedupe()`, `isFeedbackInFlight()`, `isFeedbackProcessed()`, `markFeedbackProcessed()`, `removeFeedbackInFlight()`, `setFeedbackInFlight()` |
| `src/swarm/server/index.ts` | re-exports: `./app.ts`, `./cortexDiagnostics.ts`, `./learningState.ts`, `./liveModels.ts`, `./modelsProvider.ts`, `./streaming.ts`, `./types.ts`, `./utils.ts` |
| `src/swarm/server/learningState.ts` | `restoreLearningState()` |
| `src/swarm/server/liveModels.ts` | `class LiveModelsError`, `clearLiveModelsCache()`, `discoverLiveModels()`, `parseGeminiPricingMdFreeModels()`, `redactSecretValues()`, `LIVE_MODEL_CACHE_TTL_MS`, `LIVE_MODEL_PROVIDERS` |
| `src/swarm/server/modelsProvider.ts` | `applyDailyProbe()`, `capabilityScore()`, `clearCatalogCache()`, `ensureCatalogProbeFresh()`, `fetchGeminiModelsZeroQuota()`, `fetchProviderModels()`, `isAllowedFreeTierGeminiModel()`, `isChatModel()`, `isModelDead()`, `probeAllProviders()`, _(+6 more)_ |
| `src/swarm/server/routes/analyze.ts` | `registerAnalyzeRoutes()` |
| `src/swarm/server/routes/feedback.ts` | `registerFeedbackRoutes()` |
| `src/swarm/server/routes/helpers.ts` | `buildEdgeSettings()`, `buildSafeFallback()`, `handleServerError()`, `hydrateAppOutcomes()`, `isDebugCorrelationEnabled()`, `resolveAppIds()`, `resolveEnvironment()`, `sanitizeAgent()`, `sanitizeClientSettings()`, `serializeSwarmResult()`, _(+1 more)_ |
| `src/swarm/server/routes/index.ts` | re-exports: `./analyze.ts`, `./feedback.ts`, `./helpers.ts`, `./models.ts`, `./morning.ts`, `./types.ts` |
| `src/swarm/server/routes/models.ts` | `registerModelsRoutes()` |
| `src/swarm/server/routes/morning.ts` | `registerMorningRoutes()` |
| `src/swarm/server/routes/types.ts` | `type ServerRouteContext` |
| `src/swarm/server/slimPayload.ts` | `isSeedManifestRequest()`, `isSlimSwarmRequest()`, `seedManifestStubData()`, `slimIdsStubData()`, `validateSeedManifestRequest()`, `validateSlimSwarmRequest()` |
| `src/swarm/server/streaming.ts` | `handleSwarmSse()`, `parseEventProviderModel()` |
| `src/swarm/server/types.ts` | `type SwarmServerApp`, `type SwarmServerOptions` |
| `src/swarm/server/utils.ts` | `parseJsonBody()` |

### Swarm Engine (`src/swarm/engine/`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/engine/agentResolution.ts` | `resolveExperimentVariant()`, `resolveSwarmAgents()` |
| `src/swarm/engine/analystExecution.ts` | `createAnalystExecutor()`, `fitChunkToProvider()`, `formatUserTaskSection()`, `getProviderChunkLimits()`, `partitionTaskAndContract()`, `proposerHeaderBudget()`, `rankGameIdsBySupabaseEdge()`, `sanitizePickOutputContractPlaceholders()`, _(+1 more)_ |
| `src/swarm/engine/blackboard.ts` | `boardTable()`, `buildBlackboard()`, `buildCitedRows()`, `collectCitedRowIds()`, `indexTableRows()`, `renderCitedRows()`, `renderScorecardLines()` |
| `src/swarm/engine/cachingPipeline.ts` | `checkSemanticCacheMatch()`, `checkSubComputationCache()`, `checkTieredCacheLookup()`, `resolveEarlyCacheHit()` |
| `src/swarm/engine/clusterPipeline.ts` | `partitionChunkForProvider()`, `runClusterPipeline()` |
| `src/swarm/engine/clusterTopology.ts` | `setupClusterTopology()` |
| `src/swarm/engine/consensusPipeline.ts` | `detectOpposingSeatConflicts()`, `extractAnalystConsensus()`, `extractAnalystInsights()`, `findingMentionsSeatConflict()`, `renderPromptConsensusBlock()`, `renderSeatConflictPromptBlock()` |
| `src/swarm/engine/constants.ts` | `getCriticEmptyHealthRule()`, `ANALYST_SYSTEM_INSTRUCTION`, `COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION`, `CRITIC_EMPTY_HEALTH_RULE`, `CRITIC_VERDICT_SYSTEM_INSTRUCTION`, `MANAGER_SYSTEM_INSTRUCTION`, `NO_ROUNDED_PPG_RULE`, `RED_TEAM_ANALYST_ROLE`, _(+2 more)_ |
| `src/swarm/engine/coordinationPipeline.ts` | `arbitrateAndPropagateCoordination()`, `compileDebateDigest()`, `publishInteragentCoordination()` |
| `src/swarm/engine/cortex.ts` | `getOrCreateDefaultCortex()`, `defaultCortexRegistry` |
| `src/swarm/engine/cortexBinding.ts` | `bindCortexAndTools()` |
| `src/swarm/engine/earlyExit.ts` | `evaluateEarlyExit()` |
| `src/swarm/engine/fastPath.ts` | `executeFastPath()` |
| `src/swarm/engine/historyScope.ts` | `isValidCalendarDate()`, `parseAndValidateAsOf()`, `resolveTrustedRetrievalScope()`, `utf8ByteLength()` |
| `src/swarm/engine/index.ts` | `executeSwarmWorkflow()` |
| `src/swarm/engine/learningPipeline.ts` | `formatLearnedVerdictContent()`, `runLearningPipeline()` |
| `src/swarm/engine/legRepair.ts` | `planDeterministicLegRepair()` |
| `src/swarm/engine/managerChain.ts` | `buildAnalystPool()`, `buildManagerChain()`, `mergeFallbacks()`, `MANAGER_CHAIN` |
| `src/swarm/engine/mathGrounding.ts` | `runDeterministicMathGrounding()` |
| `src/swarm/engine/memoryGrounding.ts` | `buildEnrichedCortexQuery()`, `resolveMemoryGrounding()`, `MAX_LESSON_RULE_CHARS`, `MAX_PUBLIC_LESSONS_PER_EVENT` |
| `src/swarm/engine/morningProviders.ts` | `applyMorningProviderPolicy()`, `getMorningPoolProviders()`, `MORNING_GROQ_JUDGE_MODEL`, `MORNING_NO_GROQ_JUDGE_REPLACEMENTS`, `MORNING_NO_GROQ_SEAT_REPLACEMENTS`, `MORNING_POOL_PROVIDERS` |
| `src/swarm/engine/partialResult.ts` | `buildPartialFinalAnalysis()`, `countAnalystOutputs()`, `executeEmergencySynthesis()`, `getDegraded()`, `pickBestAnalystOutput()`, `recordDegraded()` |
| `src/swarm/engine/predictionEnsemble.ts` | `computeCalibratedEnsemble()`, `countVerifiedCitations()` |
| `src/swarm/engine/profilingPipeline.ts` | `extractCalibrationPrefix()`, `runDataProfilingPipeline()` |
| `src/swarm/engine/runDebugPersist.ts` | `isRunDebugPersistEnabled()`, `persistRunDebugRecord()` |
| `src/swarm/engine/runDebugRecord.ts` | `clearRunDebugRecords()`, `formatRunDebugOutputDigest()`, `getRunDebugRecord()`, `getRunDebugRingIds()`, `isRunDebugEnabled()`, `recordRunDebugAgreement()`, `recordRunDebugDrop()`, `recordRunDebugEdit()`, _(+2 more)_ |
| `src/swarm/engine/runDiagnostics.ts` | `buildCompactRunDiagnostics()`, `canonicalizeSeatId()`, `MAX_DIAGNOSTICS_BYTES` |
| `src/swarm/engine/scorecard.ts` | `codeEdgeForPick()`, `isScorecardMode()`, `renderAnomalyScorecardInstruction()`, `renderScorecardInstruction()`, `runScorecardSeat()`, `scorecardAnalystMaxTokens()`, `scorecardToAnalystReport()`, `scorecardV2()`, _(+5 more)_ |
| `src/swarm/engine/scorecardCritic.ts` | `renderCriticPrompt()`, `runScorecardCritic()`, `selectScorecardCritic()`, `CRITIC_SEAT`, `SCORECARD_CRITIC_MAX_TOKENS`, `SCORECARD_CRITIC_SYSTEM_INSTRUCTION` |
| `src/swarm/engine/scorecardManager.ts` | `emptySynthesisResult()`, `executeScorecardSynthesis()`, `renderScorecardManagerPrompt()` |
| `src/swarm/engine/seatToolLoop.ts` | `getProviderCallDeadlineMs()`, `getRoleToolNames()`, `getSeatCallDeadlineMs()`, `isCriticSeatName()`, `isMarketSeatName()`, `isQuantSeatName()`, `resolvePrefetchMarketType()`, `runSeatWithTools()`, _(+3 more)_ |
| `src/swarm/engine/SwarmEngine.ts` | `class SwarmEngine` |
| `src/swarm/engine/synthesisPipeline.ts` | `compileSynthesisPrompt()`, `executeManagerSynthesis()`, `fitManagerPromptToProviderCeiling()`, `getManagerContextTokenCeiling()`, `sanitizeDivergentSeatAgreement()`, `MANAGER_MAX_PROMPT_CHARS` |
| `src/swarm/engine/toolExecutionHelper.ts` | `processAndRecordToolCalls()` |
| `src/swarm/engine/triageExecutor.ts` | `executeToolWithCacheAndTimeout()`, `executeTriage()`, `TOOL_EXECUTION_TIMEOUT_MS` |
| `src/swarm/engine/triagePlanner.ts` | `buildDeterministicTriagePlan()`, `extractMandatedTools()`, `planTriage()` |
| `src/swarm/engine/types.ts` | `type SwarmFeedbackReport`, `type SwarmStagePayload`, `type SwarmWorkflowParams`, `type SwarmWorkflowResult` |
| `src/swarm/engine/unifiedDossier.ts` | `buildScopedUnifiedDossier()`, `compressDossierPillarSummary()`, `computeOutCountDiff()`, `evaluateQualitativePillars()`, `fetchTwoHopSlateDossier()`, `formatCompactDossierRows()`, `formatUnifiedPerGameDossier()`, `selectTopPassAuditEventIds()`, _(+3 more)_ |
| `src/swarm/engine/utils.ts` | `resolveProvider()`, `sanitizeApiKey()`, `validateProviderKey()` |
| `src/swarm/engine/verificationPipeline.ts` | `extractRejectedLegTargetsFromFeedback()`, `normalizeRepairedFallbackOutput()`, `pickMatchesVetoedTarget()`, `runDeepAnalysisVerification()`, `selectDecoupledVerifierAgent()` |
| `src/swarm/engine/verifierEvidence.ts` | `buildVerifierEvidence()`, `compactInjurySummary()`, `compactMarketSummary()`, `compactToolLine()` |

### Read-Only & Built-in Tools (`src/swarm/tools/`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/tools/builtin.ts` | `standardBuiltinTools` |
| `src/swarm/tools/claimGrounding.ts` | `auditClaimGrounding()`, `auditCriticPremiseContradictions()`, `canonicalizeVetoCore()`, `dedupePicksByDistinctEventId()`, `dedupeVetoMessages()`, `detectIntraSeatDuplicateLegs()`, `enforceSteamAndPriceGuards()`, `ensureRiskCriticVetoScorecard()`, `extractQuotedVetoedClaims()`, `extractSuccessfulEvidenceText()`, _(+13 more)_ |
| `src/swarm/tools/compilerProseSync.ts` | `syncCompilerProseWithFinalPicks()` |
| `src/swarm/tools/criticAudit.ts` | `assertScorecardVerdictConsistency()`, `auditMissingPicksSchemaViolation()`, `buildCriticAuditReprompt()`, `criticTextMentionsLeg()`, `detectUncitedBlanketCriticVeto()`, `enforceCriticAuditOnFinalAnalysis()`, `evaluateCriticAuditCoverage()`, `evaluateCriticEmptyHealthFlags()`, `extractProposedPickSummaries()`, `extractSpecialistPicksFromSources()`, _(+13 more)_ |
| `src/swarm/tools/criticEvidence.ts` | `collectSuccessfulEvidenceItems()`, `isFalseHallucinationCritique()`, `mergeScopedToolEvidence()`, `parseVerifierEvidenceBlocks()`, `resolveDiscussedGameIds()`, `CRITIC_EVIDENCE_RULE` |
| `src/swarm/tools/dataTools.ts` | `extractJsonPath()`, `dataFilterTool`, `jsonExtractTool` |
| `src/swarm/tools/dateTools.ts` | `dateMathTool` |
| `src/swarm/tools/dueloddsRpcTools.ts` | `callSupabaseRpc()`, `classifyInjuryHealthBalance()`, `isCanonicalOrHexId()`, `isIndoorLeagueGame()`, `isOptionCitationId()`, `isRpcEmptyResult()`, `normalizeSportTeamAbbr()`, `resolveSupabaseRpcConfig()`, `scoreInjuryStarterTier()`, `scorePlayerGameLogStarterRow()`, _(+9 more)_ |
| `src/swarm/tools/forecastingTools.ts` | `autocorrelationRegimeTool`, `holtWintersForecastTool`, `kellyEdgeSizerTool`, `monteCarloBootstrapTool` |
| `src/swarm/tools/gameContextTool.ts` | `getGameContextTool` |
| `src/swarm/tools/index.ts` | re-exports: `./builtin.ts`, `./registry.ts`, `./types.ts` |
| `src/swarm/tools/injuryAttribution.ts` | `auditInjuryAttribution()`, `extractAuthoritativeInjuries()`, `findClauseInjuryMisattribution()`, `isExplicitNonProSportHint()`, `isUnclearTeamLabel()`, `matchTeamByLabel()`, `normalizeSportHint()`, `resolveEspnTeam()`, `resolveInjuryTeam()`, `sanitizeMisattributedPicksAndText()`, _(+2 more)_ |
| `src/swarm/tools/marketRowBinding.ts` | `auditMarketCoverageAndRowBinding()`, `auditProposerRowLock()`, `checkNhlPucklinePriceBand()`, `checkPickRowSideBinding()`, `checkRowSideBinding()`, `extractAuthoritativeTeamSpreads()`, `extractMarketCoverageByGame()`, `extractRowAmericanOdds()`, `extractRowOptions()`, `extractRowPriceTiers()`, _(+13 more)_ |
| `src/swarm/tools/mathTools.ts` | `safeEvaluateMath()`, `calculatorTool` |
| `src/swarm/tools/pullBeforePass.ts` | `auditPullBeforePass()`, `buildToolCoverageSummaryLine()`, `buildToolPullLedger()`, `isBoardRowId()`, `isEmptyToolSummary()`, `isValidCanonicalGameId()`, `looksLikePassOrMissingDataClaim()`, `mergeToolCallTraceEntries()`, `sanitizePullBeforePassClaims()`, `PULL_BEFORE_PASS_RULE` |
| `src/swarm/tools/registry.ts` | `class ToolRegistry`, `getSportsToolAlias()`, `isBlockedBuiltinTool()`, `toCanonicalOpenAiToolName()`, `BLOCKED_BUILTIN_TOOL_NAMES`, `globalToolRegistry` |
| `src/swarm/tools/statsTools.ts` | `probabilityTool`, `standardDeviationTool`, `statsSummaryTool`, `trendSlopeTool`, `varianceTool` |
| `src/swarm/tools/stringTools.ts` | `computeLevenshteinDistance()`, `regexMatchTool`, `stringSimilarityTool` |
| `src/swarm/tools/supabaseTools.ts` | `dueloddsSupabaseLookupTool` |
| `src/swarm/tools/types.ts` | `type SwarmTool`, `type ToolCallRequest`, `type ToolExecutionResult`, `type ToolParameterSchema` |

### LLM Providers & Rate Limiter (`src/swarm/providers/`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/providers/adapter.ts` | `buildStandardMessages()`, `cleanToken()`, `extractLargestValidJson()`, `isKnownReasoningModel()`, `parseStandardResponse()`, `sanitizeModelOutput()`, `KNOWN_REASONING_MODELS` |
| `src/swarm/providers/baseOpenAi.ts` | `class BaseOpenAiAdapter`, `executeOpenAiCompatibleChat()`, `sanitizeOpenAiTools()` |
| `src/swarm/providers/cloudflare.ts` | `class CloudflareAdapter`, `resolveCloudflareCredentials()` |
| `src/swarm/providers/gemini.ts` | `class GeminiAdapter`, `buildGeminiRequestConfig()`, `isGemini36PlusOr4Model()`, `isGemini3Or4Model()`, `isGemini4Model()` |
| `src/swarm/providers/github.ts` | `class GitHubAdapter`, `setGithubModelsRetiredForTest()`, `GITHUB_MODELS_RETIRED`, `GITHUB_MODELS_RETIRED_MESSAGE` |
| `src/swarm/providers/groq.ts` | `class GroqAdapter`, `capGroqPrompt()`, `computeGroqChatMaxTokens()`, `computeGroqMaxTokens()`, `computeGroqScorecardMaxTokens()`, `groqPromptCharCap()`, `isGroqGptOss120b()`, `isManagerSeatRole()`, `pruneInputHistory()`, `resolveGroqGptOss120bReasoningEffort()`, _(+6 more)_ |
| `src/swarm/providers/limiter.ts` | `class LimiterSkipError`, `class ProviderLimiter`, `classifyProviderError()`, `computeGemini503JitterMs()`, `estimateTokens()`, `is503()`, `isBillingOrAuthError()`, `isExplicitDailyRpdError()`, `isFreeTierZeroLimitError()`, `isGeminiProjectWideFailure()`, _(+22 more)_ |
| `src/swarm/providers/mistral.ts` | `class MistralAdapter`, `resetMistralMutex()` |
| `src/swarm/providers/nvidia.ts` | `class NvidiaAdapter`, `QUANT_NVIDIA_TIMEOUT_MS` |
| `src/swarm/providers/openrouter.ts` | `class OpenRouterAdapter` |
| `src/swarm/providers/registry.ts` | `class ProviderRegistry` |
| `src/swarm/providers/simulated.ts` | `class SimulatedAdapter` |

### Qdrant Cortex Memory (`src/swarm/memory/`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/memory/consolidation.ts` | `executeMemoryConsolidation()` |
| `src/swarm/memory/consolidation/cortexConsolidator.ts` | `class CortexConsolidator` |
| `src/swarm/memory/consolidation/index.ts` | re-exports: `./cortexConsolidator.ts` |
| `src/swarm/memory/cortex.ts` | `class MemoryCortex` |
| `src/swarm/memory/diagnostics.ts` | `collectCortexDiagnostics()` |
| `src/swarm/memory/embeddings.ts` | `class DeterministicLocalEmbeddingProvider`, `class GeminiEmbeddingProvider`, `resolveGeminiEmbeddingModel()`, `DEFAULT_GEMINI_EMBEDDING_MODEL` |
| `src/swarm/memory/index.ts` | re-exports: `./consolidation.ts`, `./cortex.ts`, `./diagnostics.ts`, `./embeddings.ts`, `./memorySanitizer.ts`, `./snapshotPipeline.ts`, `./tokenizer.ts`, `./types.ts`, `./vectorMath.ts` |
| `src/swarm/memory/memorySanitizer.ts` | `capCortexMemoryBlock()`, `containsLegacyContractBoilerplate()`, `extractCleanUserPrompt()`, `isGradedWagerLoss()`, `isGradedWagerWin()`, `isSafeExemplarRecord()`, `isSafeRetrievedBaseline()`, `isZeroBetPassAnalysis()`, _(+15 more)_ |
| `src/swarm/memory/persistence/cortexPersistence.ts` | `class CortexPersistenceManager` |
| `src/swarm/memory/persistence/index.ts` | re-exports: `./cortexPersistence.ts` |
| `src/swarm/memory/ranking/index.ts` | re-exports: `./rrfRanker.ts` |
| `src/swarm/memory/ranking/rrfRanker.ts` | `class RrfRanker` |
| `src/swarm/memory/snapshotPipeline.ts` | `exportMemoriesSnapshot()`, `importMemoriesSnapshot()`, `loadMemoriesFromFile()`, `saveMemoriesToFile()` |
| `src/swarm/memory/storage/index.ts` | re-exports: `./inMemoryStorage.ts`, `./qdrantStorage.ts`, `./types.ts` |
| `src/swarm/memory/storage/inMemoryStorage.ts` | `class InMemoryStorageAdapter` |
| `src/swarm/memory/storage/qdrantStorage.ts` | `class QdrantStorageAdapter`, `formatQdrantError()`, `isQdrantNotFoundError()`, `toValidQdrantId()` |
| `src/swarm/memory/storage/types.ts` | `matchesScopedMemoryFilter()`, `normalizeMemorySportToken()` |
| `src/swarm/memory/tags.ts` | `computeBlendWeight()`, `extractEntityIds()`, `normalizeDomain()`, `normalizeMemoryPayload()`, `normalizeMemoryType()`, `rankAndFilterCandidates()`, `SPORT_DOMAIN_ALIASES`, `VALID_DOMAINS`, _(+1 more)_ |
| `src/swarm/memory/tokenizer.ts` | `class SparseTokenizer` |
| `src/swarm/memory/types.ts` | `RRF_PRESETS` |
| `src/swarm/memory/vectorMath.ts` | `cosineSimilarity()`, `sparseDotProduct()` |

### Top-Level Swarm Facades (`src/swarm/*.ts`)

| Module | Exported Symbols |
| :--- | :--- |
| `src/swarm/actionPlanCache.ts` | `class ActionPlanCacheInterceptor`, `globalActionPlanCache` |
| `src/swarm/agent.ts` | `class Agent`, `extractHttpStatus()`, `redactErrorSnippet()` |
| `src/swarm/benchmark.ts` | `class SwarmBenchmarker`, `buildBenchmarkTargets()`, `initBenchmarker()`, `isRateLimitError()`, `isStartupBenchmarkEnabled()`, `STARTUP_BENCHMARK_ENV`, `globalBenchmarker` |
| `src/swarm/cache.ts` | re-exports: `./cache/index.ts` |
| `src/swarm/client.ts` | `class SwarmClient`, `createSwarmClient()` |
| `src/swarm/communication.ts` | re-exports: `./communication/index.ts` |
| `src/swarm/compression.ts` | re-exports: `./compression/index.ts` |
| `src/swarm/context.ts` | `class SwarmContext` |
| `src/swarm/coordination.ts` | re-exports: `./coordination/index.ts` |
| `src/swarm/experiment.ts` | re-exports: `./experiment/index.ts` |
| `src/swarm/feedback.ts` | re-exports: `./feedback/index.ts` |
| `src/swarm/health.ts` | re-exports: `./health/index.ts` |
| `src/swarm/hierarchy.ts` | re-exports: `./hierarchy/index.ts` |
| `src/swarm/index.ts` | re-exports: `./actionPlanCache.ts`, `./agent.ts`, `./cache.ts`, `./client.ts`, `./communication.ts`, `./compression.ts`, `./context.ts`, `./coordination.ts`, `./engine/index.ts`, `./experiment.ts`, `./feedback.ts`, `./health.ts`, `./hierarchy.ts`, `./knowledgeGraph.ts`, `./lifecycle.ts`, `./loadBalancer.ts`, `./math/index.ts`, `./memory.ts`, `./morning/index.ts`, `./optimization.ts`, `./orchestrator.ts`, `./parser.ts`, `./profiler.ts`, `./providers/adapter.ts`, `./providers/baseOpenAi.ts`, `./providers/gemini.ts`, `./providers/github.ts`, `./providers/groq.ts`, `./providers/mistral.ts`, `./providers/openrouter.ts`, `./providers/registry.ts`, `./router.ts`, `./scheduler.ts`, `./schemas.ts`, `./server.ts`, `./speculative.ts`, `./state.ts`, `./tieredCache.ts`, `./tools/index.ts`, `./types.ts`, `./utils/index.ts`, `./vectorIndex.ts` |
| `src/swarm/knowledgeGraph.ts` | `class SharedKnowledgeGraph`, `globalKnowledgeGraph` |
| `src/swarm/learning-persistence.ts` | `class QdrantLearningStore`, `dummyVector()`, `ensureUuid()`, `getDefaultLearningStore()`, `toUuidV5()`, `LEARNING_COLLECTION`, `LEARNING_NAMESPACE`, `MODEL_CATALOG_KEY`, _(+1 more)_ |
| `src/swarm/lifecycle.ts` | `class AnalysisLifecycle` |
| `src/swarm/loadBalancer.ts` | re-exports: `./loadBalancer/index.ts` |
| `src/swarm/memory.ts` | re-exports: `./memory/index.ts` |
| `src/swarm/optimization.ts` | re-exports: `./optimization/index.ts` |
| `src/swarm/orchestrator.ts` | `class OrchestratorAgent` |
| `src/swarm/parser.ts` | re-exports: `./parser/index.ts` |
| `src/swarm/profiler.ts` | re-exports: `./profiler/index.ts` |
| `src/swarm/router.ts` | `class ModelRouter` |
| `src/swarm/scheduler.ts` | re-exports: `./scheduler/index.ts` |
| `src/swarm/schemas.ts` | `normalizeInsightType()`, `normalizeTrend()`, `AnalystResponseSchema`, `GenericAnalysisResponseSchema`, `ManagerResponseSchema` |
| `src/swarm/semanticCacheInterceptor.ts` | `class SemanticCacheInterceptor` |
| `src/swarm/server.ts` | re-exports: `./server/index.ts` |
| `src/swarm/speculative.ts` | re-exports: `./speculative/index.ts` |
| `src/swarm/state.ts` | `class CentralState`, `class DraftFolder` |
| `src/swarm/telemetry.ts` | `class TelemetryMetricsCollector`, `createTelemetryMiddleware()`, `estimateTokens()`, `extractTokenUsage()`, `globalTelemetryCollector` |
| `src/swarm/tieredCache.ts` | re-exports: `./tieredCache/index.ts` |
| `src/swarm/types.ts` | `formatActionableError()`, `AnalystScorecardSchema`, `AnalystScorecardSchemaV2`, `CriticScorecardSchema`, `CriticScorecardSchemaV2`, `KNOWN_PROVIDERS`, `ScorecardRowIdSchema` |
| `src/swarm/vectorIndex.ts` | re-exports: `./vectorIndex/index.ts` |


## 4. External Contracts & Validation Invariants

### Envelope Byte Caps & Retrieval Scope (`src/swarm/engine/historyScope.ts`, `src/swarm/server/app.ts`)

- **HTTP Payload Cap**: `swarmBodyLimit` = `10 * 1024 * 1024` bytes (10 MB) on `/api/swarm/analyze`, `/api/swarm/stream`, `/api/swarm/backtest`.
- **Envelope Metadata Cap**: `MAX_ENVELOPE_METADATA_BYTES` = `4096` bytes.
- **Scope Cardinality Caps**: `MAX_RETRIEVAL_GROUPS` = `4`, `MAX_UNIQUE_EVENTS` = `20`, `MAX_UNIQUE_ENTITIES` = `40`.
- **Identifier Length Caps**: `MAX_REQUEST_ID_LENGTH` = `128`, `MAX_ID_BYTE_LENGTH` = `128`, `MAX_SPORT_BYTE_LENGTH` = `64`.
- **Allowed Purposes**: .
- **Required/Optional Context Sections**:  (optional: ).
- **Payload Versions**: `SLIM_PAYLOAD_VERSION` = `''slim-v1''`, `SEED_MANIFEST_VERSION` = `''v2-seed''`.

### `snapshotRef` Schema Rules (`src/swarm/engine/historyScope.ts`)

- **Required Exact Keys**: `event_id`, `game_date`, `sport`, `snapshot_id`, `content_hash` (strict allowlist `ALLOWED_SNAPSHOT_REF_KEYS`; extra keys rejected with HTTP `400`).
- **Field Formats**: `game_date` must match `YYYY-MM-DD`; `event_id`, `snapshot_id`, `content_hash` must be non-empty ASCII tokens (`<= 128` bytes); `sport` `<= 64` bytes.
- **Store Enforcement**: Requests with `snapshotRefs`, `requiredContext`, `purpose` in `parlay | bet-chat`, or explicit retrieval context require `readGameContextFromStore` readiness; missing/ineligible context returns HTTP `422` (`slim_pull_failed`).

### Read-Only Tool Signatures (`src/swarm/tools/`)

| Tool Name | Module | Role / Purpose |
| :--- | :--- | :--- |
| `get_matchup_fundamentals` | `src/swarm/tools/dueloddsRpcTools.ts` | Team/matchup fundamentals via Supabase read-only RPC |
| `get_injury_and_roster_delta` | `src/swarm/tools/dueloddsRpcTools.ts` | Injury & roster availability deltas via Supabase RPC |
| `get_player_prop_splits` | `src/swarm/tools/dueloddsRpcTools.ts` | Player prop splits by `player_id` & `stat_category` |
| `get_environment_and_weather` | `src/swarm/tools/dueloddsRpcTools.ts` | Venue/weather data (short-circuits for indoor/dome leagues) |
| `get_market_movement` | `src/swarm/tools/dueloddsRpcTools.ts` | Odds/line movement & steam signals |
| `get_historical_lessons` | `src/swarm/tools/dueloddsRpcTools.ts` | Scoped historical lessons from Qdrant Cortex |
| `get_game_context` | `src/swarm/tools/gameContextTool.ts` | Deterministic game context store lookup |
| `duelodds_supabase_lookup` | `src/swarm/tools/supabaseTools.ts` | Publishable/anon-key read-only Supabase lookup |
| `calculator`, `stats_summary`, `probability`, `kelly_edge_sizer`, `monte_carlo_bootstrap` | `src/swarm/tools/mathTools.ts`, `statsTools.ts`, `forecastingTools.ts` | Deterministic local math, statistics, and Kelly/Monte Carlo sizing |

### Free-Tier Provider/Model Routing & Circuit-Breaker Fallbacks (`src/swarm/providers/`)

- **Registered Adapters (8)**: `CloudflareAdapter`, `GeminiAdapter`, `GitHubAdapter`, `GroqAdapter`, `MistralAdapter`, `NvidiaAdapter`, `OpenRouterAdapter`, `SimulatedAdapter`.
- **Provider Rate & Input Floors (`PROVIDER_LIMITS`)**:
  - `groq`: concurrency `1`, `7,000` TPM floor (`llama-3.3-70b-versatile`: `12,000` TPM; `openai/gpt-oss-120b`/`20b`: `8,000` TPM), `maxInputTokens: 1500`.
  - `mistral`: concurrency `1`, `minSpacingMs: 30000` (2 RPM free tier), `maxInputTokens: 2000`.
  - `gemini`: concurrency `2`, `maxInputTokens: 8000` (retries transient 503 with `1200–2000ms` jitter).
  - `openrouter`: concurrency `1`, `maxInputTokens: 6000`.
  - `nvidia`: concurrency `2`, `maxInputTokens: 8000`.
  - `cloudflare`: concurrency `2`, `maxInputTokens: 6000`.
- **Circuit Breaker & Cooldowns**: `BREAKER_FAILURE_THRESHOLD` = `3`, `BREAKER_OPEN_MS` = `5 * 60 * 1000` (5 min), `MODEL_COOLDOWN_MS` = `60_000` (60s), `MODEL_TIMEOUT_COOLDOWN_MS` = `10 * 60 * 1000` (10 min), `BILLING_COOLDOWN_MS` = `30 * 60 * 1000` (30 min), `PROVIDER_CALL_TIMEOUT_MS` = `25_000` (25s).
- **Model Policy**: User-configured models in settings are preserved without silent substitution or blacklisting (`MEMORY.md` / `.omg/rules/model-configuration-policy.md`).

### Qdrant Collection Config (`src/swarm/memory/`)

- **Default Collection**: `''pwa_swarm_dev_cortex_v4''` (legacy collections  auto-remap to default via `resolveCortexCollectionName`).
- **Vector Spec**: Dense `768`-dim (`gemini-embedding-2` / `deterministic-local-768` fallback), distance `Cosine`, `on_disk: true`; sparse vector index `on_disk: true`; `on_disk_payload: true`.
- **Required Payload Indexes (27)**: `originApp` (keyword), `domain` (keyword), `memoryType` (keyword), `entityIds` (keyword), `workflowId` (keyword), `appId` (keyword), `app_id` (keyword), `visibility` (keyword), `targetApps` (keyword), `agentRole` (keyword), `qualityRating` (float), `verified` (bool), `outcome` (keyword), `gradedAt` (keyword), `feedbackProcessed` (bool), `rule_type` (keyword), `sport` (keyword), `sportKey` (keyword), `sport_key` (keyword), `eventId` (keyword), `eventIds` (keyword), `market` (keyword), `market_type` (keyword), `clv` (float), `vetoFlag` (bool), `lessonId` (keyword), `embedModel` (keyword).
$arch$, '{"generated_at":"2026-12-03T01:12:29.401Z","source_footprint":317,"root_files":["server.ts","swarm.ts","package.json","render.yaml","tsconfig.json"],"module_count":322,"categories":{"config":3,"server":214,"contract":1,"engine":41,"memory":21,"morning":10,"providers":12,"tools":20}}'::jsonb, '{}'::jsonb, '{}'::jsonb);

-- Module upsert: delete stale rows for this repo/git_sha
DELETE FROM repo_architecture_modules WHERE repo_name = 'The_Perfect_Swarm' AND git_sha = '6874451';

-- Insert 322 modules
INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'package.json', 'config', '[]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'render.yaml', 'config', '[]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'server.ts', 'server', '["createMainApp","mountStaticHandlers"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/App.tsx', 'server', '[]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/cache.ts', 'server', '["./swarm/cache.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/AgentConfigurator.tsx', 'server', '["AgentConfig","AgentConfigurator","AgentConfiguratorProps","getApiKeyForProvider"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/AnalysisViewer.tsx', 'server', '["AnalysisViewer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/cortex/CalibrationPanel.tsx', 'server', '["CalibrationPanel","CalibrationPanelProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/cortex/CortexOverviewCards.tsx', 'server', '["CortexOverviewCards","CortexOverviewCardsProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/cortex/RoleRecommendationsList.tsx', 'server', '["RoleRecommendationsList","RoleRecommendationsListProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/cortex/SeatAccuracyTable.tsx', 'server', '["SeatAccuracyTable","SeatAccuracyTableProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/cortex/types.ts', 'server', '["CortexDiagnostics","LearningTelemetry","RoleRecommendation","SeatAccuracyEntry"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/CortexDiagnosticsViewer.tsx', 'server', '["CortexDiagnosticsViewer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/generative/ComponentRegistry.tsx', 'server', '["ComponentRegistry","ComponentType","GenerativeComponent"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/generative/DataTable.tsx', 'server', '["DataTable"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/generative/InsightList.tsx', 'server', '["InsightList"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/generative/MetricCard.tsx', 'server', '["MetricCard"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationAgentCard.tsx', 'server', '["OptimizationAgentCard","OptimizationAgentCardProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/optimizationCaches.ts', 'server', '["GRADER_CACHE","GRADER_CACHE_STORAGE_KEY","GRADER_CACHE_TTL_MS","GraderCacheEntry","IN_FLIGHT_ANALYZE_CALLS","PROMPT_GEN_CACHE","PROMPT_GEN_CACHE_STORAGE_KEY","PROVIDER_BACKOFFS","ProviderBackoffState","TIER2_CACHE_KEY","TIER2_TTL","WORKING_MODELS","calculateBackoffMs","ensureTier2Health","fetchAnalyze","getGraderCacheKey","getNextGraderCursor","getNextPromptGenCursor","getPromptGenCacheKey","getProviderBackoff","graderCursor","loadGraderCache","loadPromptGenCache","parseRetryAfterMs","promptGenCursor","recordProvider429","recordProviderSuccess","saveGraderCache","savePromptGenCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationCombinationsTable.tsx', 'server', '["OptimizationCombinationsTable","OptimizationCombinationsTableProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationDurationBadge.tsx', 'server', '["OptimizationDurationBadge","OptimizationDurationBadgeProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationErrorLog.tsx', 'server', '["ModelErrorRecord","OptimizationErrorLog","OptimizationErrorLogProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/optimizationGrading.ts', 'server', '["autoGradeOutput","generateTestPrompt"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationHistoryTable.tsx', 'server', '["OptimizationHistoryTable","OptimizationHistoryTableProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationRunner.tsx', 'server', '["OptimizationRunner"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/components/optimization/OptimizationScoreCells.tsx', 'server', '["OptimizationScoreCells","OptimizationScoreCellsProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/optimizationScoring.ts', 'server', '["ModelExecutionStatus","calculateConsensusScore","calculateSpeedScore","extractGradingScores","getModelExecutionStatus","isModelResponseValid","scoreOf"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/types.ts', 'server', '["OptimizationResult","OptimizationRunnerProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/optimization/useOptimizationRunner.ts', 'server', '["useOptimizationRunner"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/SettingsModal.tsx', 'server', '["AppSettings","SettingsModal"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/SwarmEventTimeline.tsx', 'server', '["SwarmEventTimeline","SwarmEventTimelineProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/timeline/TimelineItem.tsx', 'server', '["TimelineItem","TimelineItemProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/timeline/TimelineMathView.tsx', 'server', '["TimelineMathView","TimelineMathViewProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/timeline/TimelineSketchView.tsx', 'server', '["TimelineSketchView","TimelineSketchViewProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/timeline/TimelineStageTabs.tsx', 'server', '["TimelineStageTabs","TimelineStageTabsProps"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/components/timeline/types.ts', 'server', '["StageFilter","SwarmTimelineEvent"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/engine.ts', 'server', '["./swarm/engine/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/hooks/useSwarmExecution.ts', 'server', '["useSwarmExecution"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/hooks/useSwarmSettings.ts', 'server', '["DEFAULT_SWARM_SETTINGS","cleanSavedSettings","sanitizeSettingsForStorage","useSwarmSettings"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/lifecycle.ts', 'server', '["./swarm/lifecycle.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/loadBalancer.ts', 'server', '["./swarm/loadBalancer.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/main.tsx', 'server', '[]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/memory.ts', 'server', '["./swarm/memory.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/orchestrator.ts', 'server', '["./swarm/orchestrator.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/router.ts', 'server', '["./swarm/router.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/schemas.ts', 'server', '["./swarm/schemas.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/services/appAuthHeaders.ts', 'server', '["authHeaders","getAppToken","setAppToken"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/services/httpError.ts', 'server', '["HttpError","HttpErrorKind","ParsedHttpError","parseHttpError"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/services/profilerService.ts', 'server', '["../swarm/profiler.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/services/providerService.ts', 'server', '["MODEL_404_STRIKES_STORAGE_KEY","ModelOption","QUARANTINED_MODELS_STORAGE_KEY","checkProviderModelsHealth","clearAllQuarantinedModels","clearModel404Strikes","fetchAvailableModels","getModelCircuitState","getModelHealth","getQuarantinedModels","isModelQuarantined","recordModel404"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/services/swarmEngine.ts', 'server', '["../swarm/engine/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/state.ts', 'server', '["./swarm/state.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/actionPlanCache.ts', 'server', '["ActionExecutionStep","ActionPlan","ActionPlanCacheConfig","ActionPlanCacheInterceptor","ActionPlanCacheLookupResult","ActionPlanCacheStats","ActionPlanInput","globalActionPlanCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/agent.ts', 'server', '["Agent","extractHttpStatus","redactErrorSnippet"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/benchmark.ts', 'server', '["BenchmarkResult","BenchmarkTarget","STARTUP_BENCHMARK_ENV","SwarmBenchmarker","buildBenchmarkTargets","globalBenchmarker","initBenchmarker","isRateLimitError","isStartupBenchmarkEnabled"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache.ts', 'server', '["./cache/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/gameQueryCache.ts', 'server', '["GameQueryCache","GameQueryCacheEntry","GameQueryCacheOptions","GameQueryCacheStats","buildGameQueryCacheKey","canonicalizeParams","globalGameQueryCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/index.ts', 'server', '["./gameQueryCache.ts","./payloadCache.ts","./semanticBaselineCache.ts","./semanticSimilarityEngine.ts","./types.ts","globalPayloadCache","globalSemanticCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/payloadCache.ts', 'server', '["PayloadCache","hashString"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/semanticBaselineCache.ts', 'server', '["SemanticBaselineCache","isSemanticCacheEnabled"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/semanticSimilarityEngine.ts', 'server', '["SemanticSimilarityEngine"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/semanticVectorCache.ts', 'server', '["BaseCacheEntry","SemanticVectorCache","SemanticVectorCacheConfig","SemanticVectorCacheStats"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/cache/types.ts', 'server', '["CacheEntry","CacheStats","FingerprintOptions","PayloadCacheConfig","SemanticCacheConfig","SemanticCacheEntry","SemanticCacheStats","SemanticMatchResult"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/client.ts', 'server', '["AnalyzeRequest","AnalyzeResponse","ClientExecutionMode","StreamEventPayload","SwarmClient","SwarmClientConfig","createSwarmClient"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/communication.ts', 'server', '["./communication/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/communication/index.ts', 'server', '["./messageBus.ts","./topologyManager.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/communication/messageBus.ts', 'server', '["HierarchicalMessageBus","globalHierarchicalMessageBus"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/communication/topologyManager.ts', 'server', '["ClusterTopologyManager","DOMAIN_KEYWORD_PATTERNS","globalClusterTopologyManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/communication/types.ts', 'server', '["ClusterDigest","ClusterNode","ClusterPodDefinition","CommunicationLayer","DiscoverTopologyParams","HierarchicalBusConfig","HierarchicalMessage","MessageBusMetrics","MessageDeliveryResult","MessageListener","MessageScope","SpecialistNodeInput","SpecialistReportInput","SwarmTopology"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression.ts', 'server', '["./compression/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression/index.ts', 'server', '["./promptCompressor.ts","./semanticDeduplicator.ts","./tokenEstimator.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression/promptCompressor.ts', 'server', '["TokenAwarePromptCompressor","globalPromptCompressor"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression/semanticDeduplicator.ts', 'server', '["SemanticDeduplicator"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression/tokenEstimator.ts', 'server', '["TokenEstimator"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/compression/types.ts', 'server', '["CompressedPromptResult","CompressionOptions","PromptSegment","PromptSegmentPriority"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/context.ts', 'server', '["SwarmContext","SwarmEventListener"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/context/gameHeaders.ts', 'server', '["GameHeader","GameHeaderOption","filterPicksByCoverage","getEventIdForPick","parseGameHeaders","renderHeaders"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/context/headerAliases.ts', 'server', '["buildHeaderAliasMap","escapeRegex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/context/promptBudget.ts', 'server', '["PromptParts","SeatBudget","assemblePrompt","assertPromptFits","seatBudget"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/context/selectedGames.ts', 'server', '["filterHeadersByEventIds","resolveProposedPickEventIds","resolveSelectedGameIds"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/contract/wireContract.ts', 'contract', '["ALLOWED_ENVELOPE_KEYS","ALLOWED_GROUP_KEYS","ALLOWED_SNAPSHOT_REF_KEYS","CONTRACT_VERSION","HISTORY_CONTEXT_SECTIONS","HISTORY_OPTIONAL_CONTEXT","HISTORY_PURPOSES","HistoryContextSectionKey","HistoryOptionalContextKey","HistoryPurpose","MAX_ENVELOPE_METADATA_BYTES","MAX_ID_BYTE_LENGTH","MAX_REQUEST_ID_LENGTH","MAX_RETRIEVAL_GROUPS","MAX_SPORT_BYTE_LENGTH","MAX_UNIQUE_ENTITIES","MAX_UNIQUE_EVENTS","PUBLIC_DUELODDS_APP_ID","RetrievalContextEnvelope","RetrievalContextGroup","RetrievalScopeValidationResult","SCORECARD_ROW_ID","SEED_MANIFEST_VERSION","SLIM_PAYLOAD_VERSION","SeedManifest","SeedManifestFlags","SeedManifestPricing","SlimSwarmRequest","SnapshotRef","TrustedRetrievalScope","VerdictV1","VerdictV1Pick","VerdictV1VetoedLeg","WIRE_CONTRACT_DRIFT","WIRE_CONTRACT_V1_DESCRIPTOR"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/conversation/slidingWindow.ts', 'server', '["ConversationRole","ConversationTurn","SlidingWindowConfig","SlidingWindowContext"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination.ts', 'server', '["./coordination/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/hypothesisLayer.ts', 'server', '["HypothesisValidationLayer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/index.ts', 'server', '["./hypothesisLayer.ts","./learningRateManager.ts","./messageChannel.ts","./shapedReward.ts","./taskDecomposer.ts","./types.ts","globalHypothesisLayer","globalLearningRateManager","globalMessageChannel","globalShapedRewardPolicy","globalTaskDecomposer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/learningRateManager.ts', 'server', '["AgentAdaptiveLearningRateManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/messageChannel.ts', 'server', '["HighBandwidthMessageChannel"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/shapedReward.ts', 'server', '["ShapedRewardPolicy"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/taskDecomposer.ts', 'server', '["HierarchicalTaskDecomposer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/coordination/types.ts', 'server', '["AdaptiveLearningRateConfig","AgentLearningState","Hypothesis","HypothesisStatus","InteragentMessage","ShapedRewardParams","StrategicSubtask","TaskDecompositionPlan"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/agentResolution.ts', 'engine', '["ExperimentResolutionResult","ResolvedSwarmAgents","resolveExperimentVariant","resolveSwarmAgents"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/analystExecution.ts', 'engine', '["AnalystExecutorConfig","ProposedPicksAuditContext","USER_TASK_GUARDRAIL","createAnalystExecutor","fitChunkToProvider","formatUserTaskSection","getProviderChunkLimits","partitionTaskAndContract","proposerHeaderBudget","rankGameIdsBySupabaseEdge","sanitizePickOutputContractPlaceholders"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/blackboard.ts', 'engine', '["Blackboard","BlackboardScorecard","CitedRow","boardTable","buildBlackboard","buildCitedRows","collectCitedRowIds","indexTableRows","renderCitedRows","renderScorecardLines"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/cachingPipeline.ts', 'engine', '["EarlyCacheResolutionParams","SemanticCacheCheckParams","SubComputationCheckParams","TieredCacheCheckParams","checkSemanticCacheMatch","checkSubComputationCache","checkTieredCacheLookup","resolveEarlyCacheHit"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/clusterPipeline.ts', 'engine', '["ClusterPipelineParams","ClusterPipelineResult","partitionChunkForProvider","runClusterPipeline"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/clusterTopology.ts', 'engine', '["ClusterTopologySetupResult","setupClusterTopology"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/consensusPipeline.ts', 'engine', '["AnalystConsensusDigest","SeatConflictEntry","SeatConflictProposal","detectOpposingSeatConflicts","extractAnalystConsensus","extractAnalystInsights","findingMentionsSeatConflict","renderPromptConsensusBlock","renderSeatConflictPromptBlock"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/constants.ts', 'engine', '["ANALYST_SYSTEM_INSTRUCTION","COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION","CRITIC_EMPTY_HEALTH_RULE","CRITIC_VERDICT_SYSTEM_INSTRUCTION","MANAGER_SYSTEM_INSTRUCTION","NO_ROUNDED_PPG_RULE","RED_TEAM_ANALYST_ROLE","RED_TEAM_ANALYST_SYSTEM_INSTRUCTION","UNCERTAIN_QUESTIONABLE_RULE","getCriticEmptyHealthRule"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/coordinationPipeline.ts', 'engine', '["ArbitrateCoordinationParams","InteragentPublishParams","arbitrateAndPropagateCoordination","compileDebateDigest","publishInteragentCoordination"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/cortex.ts', 'engine', '["defaultCortexRegistry","getOrCreateDefaultCortex"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/engine/cortexBinding.ts', 'engine', '["CortexBindingResult","bindCortexAndTools"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/earlyExit.ts', 'engine', '["EarlyExitEvaluationResult","evaluateEarlyExit"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/fastPath.ts', 'engine', '["executeFastPath"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/historyScope.ts', 'engine', '["ResolveRetrievalScopeInput","isValidCalendarDate","parseAndValidateAsOf","resolveTrustedRetrievalScope","utf8ByteLength"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/index.ts', 'engine', '["./toolExecutionHelper.ts","executeSwarmWorkflow"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/learningPipeline.ts', 'engine', '["LearningPipelineParams","LearningPipelineResult","formatLearnedVerdictContent","runLearningPipeline"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/legRepair.ts', 'engine', '["DeterministicLegRepairPlan","LegRepairOutcome","planDeterministicLegRepair"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/managerChain.ts', 'engine', '["MANAGER_CHAIN","buildAnalystPool","buildManagerChain","mergeFallbacks"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/mathGrounding.ts', 'engine', '["OddsGroundingAnchor","QuantitativeGroundingReport","SeriesGroundingAnchor","runDeterministicMathGrounding"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/memoryGrounding.ts', 'engine', '["MAX_LESSON_RULE_CHARS","MAX_PUBLIC_LESSONS_PER_EVENT","MemoryGroundingParams","MemoryGroundingResult","buildEnrichedCortexQuery","resolveMemoryGrounding"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/morningProviders.ts', 'engine', '["MORNING_GROQ_JUDGE_MODEL","MORNING_NO_GROQ_JUDGE_REPLACEMENTS","MORNING_NO_GROQ_SEAT_REPLACEMENTS","MORNING_POOL_PROVIDERS","applyMorningProviderPolicy","getMorningPoolProviders"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/partialResult.ts', 'engine', '["BestAnalystOutput","EmergencySynthesisParams","PartialFallbackCriticContext","SwarmRunStatus","buildPartialFinalAnalysis","countAnalystOutputs","executeEmergencySynthesis","getDegraded","pickBestAnalystOutput","recordDegraded"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/predictionEnsemble.ts', 'engine', '["CalibratedEnsembleDigest","SeatCalibrationWeight","computeCalibratedEnsemble","countVerifiedCitations"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/profilingPipeline.ts', 'engine', '["ProfilingPipelineParams","ProfilingPipelineResult","extractCalibrationPrefix","runDataProfilingPipeline"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/runDebugPersist.ts', 'engine', '["isRunDebugPersistEnabled","persistRunDebugRecord"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/runDebugRecord.ts', 'engine', '["RunDebugEdit","RunDebugRecord","RunDebugSeatRecord","RunDebugVerdict","clearRunDebugRecords","formatRunDebugOutputDigest","getRunDebugRecord","getRunDebugRingIds","isRunDebugEnabled","recordRunDebugAgreement","recordRunDebugDrop","recordRunDebugEdit","recordRunDebugFailover","recordRunDebugSeat"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/runDiagnostics.ts', 'engine', '["CompactRunDiagnostics","FailoverDiagnostic","InFlightSeatSnapshot","MAX_DIAGNOSTICS_BYTES","SeatTimingDiagnostic","buildCompactRunDiagnostics","canonicalizeSeatId"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/scorecard.ts', 'engine', '["AnomalyScorecard","AnomalyScorecardSchema","SCORECARD_ANALYST_MAX_TOKENS","SCORECARD_UNSTRUCTURED_MAX_CHARS","ScorecardSeatResult","ScorecardValidation","codeEdgeForPick","isScorecardMode","renderAnomalyScorecardInstruction","renderScorecardInstruction","runScorecardSeat","scorecardAnalystMaxTokens","scorecardToAnalystReport","scorecardV2","shouldDispatchFullAnalysis","validateScorecard"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/scorecardCritic.ts', 'engine', '["CRITIC_SEAT","CriticBlackboardEntry","SCORECARD_CRITIC_MAX_TOKENS","SCORECARD_CRITIC_SYSTEM_INSTRUCTION","renderCriticPrompt","runScorecardCritic","selectScorecardCritic"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/scorecardManager.ts', 'engine', '["emptySynthesisResult","executeScorecardSynthesis","renderScorecardManagerPrompt"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/seatToolLoop.ts', 'engine', '["CRITIC_CALL_DEADLINE_MS","MarketEvidenceRecord","PROVIDER_CALL_DEADLINES","RunSeatWithToolsParams","SEAT_DEADLINE_MS","SeatToolLoopResult","ToolEvidenceItem","getProviderCallDeadlineMs","getRoleToolNames","getSeatCallDeadlineMs","isCriticSeatName","isMarketSeatName","isQuantSeatName","resolvePrefetchMarketType","runSeatWithTools"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/SwarmEngine.ts', 'engine', '["SwarmEngine"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/synthesisPipeline.ts', 'engine', '["MANAGER_MAX_PROMPT_CHARS","SynthesisPipelineParams","SynthesisPipelineResult","compileSynthesisPrompt","executeManagerSynthesis","fitManagerPromptToProviderCeiling","getManagerContextTokenCeiling","sanitizeDivergentSeatAgreement"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/toolExecutionHelper.ts', 'engine', '["ProcessToolCallsOptions","ProcessToolCallsResult","processAndRecordToolCalls"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/triageExecutor.ts', 'engine', '["CuratedDossier","DossierSection","TOOL_EXECUTION_TIMEOUT_MS","TriageExecutorOptions","executeToolWithCacheAndTimeout","executeTriage"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/engine/triagePlanner.ts', 'engine', '["TriagePlan","TriagePlannerOptions","TriageToolCall","buildDeterministicTriagePlan","extractMandatedTools","planTriage"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/types.ts', 'engine', '["SwarmFeedbackReport","SwarmStagePayload","SwarmWorkflowParams","SwarmWorkflowResult"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/unifiedDossier.ts', 'engine', '["FormatUnifiedDossierOptions","FormattedUnifiedDossier","HOP1_MAX_CONCURRENCY","HOP1_TOOL_EXECUTION_TIMEOUT_MS","QualitativePillarEvaluation","UnifiedDossierSection","UnifiedDossierTraceEntry","UnifiedGameDossierEntry","UnifiedSlateDossier","buildScopedUnifiedDossier","compressDossierPillarSummary","computeOutCountDiff","evaluateQualitativePillars","fetchTwoHopSlateDossier","formatCompactDossierRows","formatUnifiedPerGameDossier","selectTopPassAuditEventIds","toSerializableCuratedDossier"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/utils.ts', 'engine', '["ProviderResolution","resolveProvider","sanitizeApiKey","validateProviderKey"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/verificationPipeline.ts', 'engine', '["VerificationPipelineParams","VerificationPipelineResult","extractRejectedLegTargetsFromFeedback","normalizeRepairedFallbackOutput","pickMatchesVetoedTarget","runDeepAnalysisVerification","selectDecoupledVerifierAgent"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/engine/verifierEvidence.ts', 'engine', '["buildVerifierEvidence","compactInjurySummary","compactMarketSummary","compactToolLine"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment.ts', 'server', '["./experiment/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment/agentExperiment.ts', 'server', '["AgentExperiment"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment/agentExperimentManager.ts', 'server', '["AgentExperimentManager","globalAgentExperimentManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment/index.ts', 'server', '["./agentExperiment.ts","./agentExperimentManager.ts","./statisticalAnalyzer.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment/statisticalAnalyzer.ts', 'server', '["StatisticalAnalyzer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/experiment/types.ts', 'server', '["AgentVariantConfig","AllocationStrategy","CircuitBreakerConfig","CompositeScoreWeights","ExecutionMetrics","ExperimentConfig","ExperimentDecision","ExperimentStatus","PromotionCriteria","StatisticalComparison","VariantPerformance"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback.ts', 'server', '["./feedback/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/analystLedger.ts', 'server', '["AnalystLedger","analystLedger"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/conceptDriftDetector.ts', 'server', '["ConceptDriftDetector"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/feedbackEngine.ts', 'server', '["ContinuousFeedbackEngine","globalFeedbackEngine"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/index.ts', 'server', '["./analystLedger.ts","./conceptDriftDetector.ts","./feedbackEngine.ts","./knowledgeRepository.ts","./offlineReflection.ts","./policyOptimizer.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/knowledgeRepository.ts', 'server', '["SwarmKnowledgeRepository"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/offlineReflection.ts', 'server', '["OfflineReflectionInput","OfflineReflectionResult","triggerOfflineFailureReflection"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/policyOptimizer.ts', 'server', '["PolicyOptimizer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/probabilityCalibration.ts', 'server', '["BrierTrendPoint","CalibrationFit","ProbabilityObservation","buildBrierTrendSeries","calibrateProbability","calibrationBriefForApp","fitCalibration","fitLogitBias","formatCalibrationBrief","hydrateFromOutcomeRecords","observationsForApp","outcomeToScore","prependCalibrationToData","recordProbabilityObservation","restoreProbabilityObservations"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/feedback/types.ts', 'server', '["AnalysisOutcomeRecord","AnalystLedgerRecord","CalibrationResult","DEFAULT_TUNABLE_PARAMETERS","DriftAlert","DriftType","GradedOutcomeObservation","PARAMETER_BOUNDS","ParameterBounds","PerformanceMetricsSnapshot","RewardSignal","RewardWeights","TunableParameters"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/health.ts', 'server', '["./health/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/health/circuitBreaker.ts', 'server', '["ModelCircuitBreaker"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/health/healthCache.ts', 'server', '["ModelHealthCache"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/health/index.ts', 'server', '["./circuitBreaker.ts","./healthCache.ts","./modelChecker.ts","./types.ts","globalModelHealthChecker"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/health/modelChecker.ts', 'server', '["TwoTierModelHealthChecker"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/health/types.ts', 'server', '["CircuitState","HealthCheckOptions","ModelCircuitBreakerConfig","ModelCircuitBreakerStats","ModelHealthStatus","ModelTarget"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy.ts', 'server', '["./hierarchy/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy/hierarchicalRouter.ts', 'server', '["HierarchicalRouter","globalHierarchicalRouter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy/index.ts', 'server', '["./hierarchicalRouter.ts","./specialistTree.ts","./taxonomy.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy/specialistTree.ts', 'server', '["HierarchicalSpecialistTree"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy/taxonomy.ts', 'server', '["DOMAIN_TAXONOMY","classifyAgentTier","identifyPrimaryDomain"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/hierarchy/types.ts', 'server', '["AgentTier","AgentTierRole","DelegationRecord","DomainTaxonomyNode","EscalationRecord","HierarchicalRouteDecision","HierarchicalTaskComplexity","HierarchyMetrics","SpecialistNode"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/index.ts', 'server', '["./actionPlanCache.ts","./agent.ts","./cache.ts","./client.ts","./communication.ts","./compression.ts","./context.ts","./coordination.ts","./engine/index.ts","./experiment.ts","./feedback.ts","./health.ts","./hierarchy.ts","./knowledgeGraph.ts","./lifecycle.ts","./loadBalancer.ts","./math/index.ts","./memory.ts","./morning/index.ts","./optimization.ts","./orchestrator.ts","./parser.ts","./profiler.ts","./providers/adapter.ts","./providers/baseOpenAi.ts","./providers/gemini.ts","./providers/github.ts","./providers/groq.ts","./providers/mistral.ts","./providers/openrouter.ts","./providers/registry.ts","./router.ts","./scheduler.ts","./schemas.ts","./server.ts","./speculative.ts","./state.ts","./tieredCache.ts","./tools/index.ts","./types.ts","./utils/index.ts","./vectorIndex.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/knowledgeGraph.ts', 'server', '["GraphDelta","KnowledgeEdgeRelation","KnowledgeGraphEdge","KnowledgeGraphNode","KnowledgeNodeType","SharedKnowledgeGraph","globalKnowledgeGraph"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/learning-persistence.ts', 'server', '["LEARNING_COLLECTION","LEARNING_NAMESPACE","LearningStoreConfig","MODEL_CATALOG_KEY","QdrantLearningStore","RestoredLearningState","dummyVector","ensureUuid","getDefaultLearningStore","toDeterministicUuid","toUuidV5"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/lifecycle.ts', 'server', '["AnalysisLifecycle","AnalysisLifecycleOptions","LifecycleExecutionResult"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer.ts', 'server', '["./loadBalancer/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/adaptiveLoadBalancer.ts', 'server', '["AdaptiveLoadBalancer","LoadBalancerConfig","ProviderHealthStatus","ProviderTelemetry","globalLoadBalancer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/index.ts', 'server', '["./adaptiveLoadBalancer.ts","./nodeCapacityManager.ts","./specialistAffinityRouter.ts","./specialistCapabilityProfiler.ts","./tokenBudgetManager.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/nodeCapacityManager.ts', 'server', '["CapacitySlot","NodeCapacityConfig","NodeCapacityManager","NodeCapacityMetrics","globalNodeCapacityManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/specialistAffinityRouter.ts', 'server', '["ChunkAssignment","SpecialistAffinityRouter","SpecialistCandidate","SpecialistDomainRule","SpecialistRoutingPlan","globalSpecialistRouter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/specialistCapabilityProfiler.ts', 'server', '["CapabilityProfilerConfig","DomainCapabilityStats","SpecialistCapabilityProfile","SpecialistCapabilityProfiler","SpecialistOutcomeFeedback","globalSpecialistProfiler"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/loadBalancer/tokenBudgetManager.ts', 'server', '["GROQ_MODEL_TPM_DEFAULTS","TokenBudgetConfig","TokenBudgetManager","TokenBudgetMetrics","TokenUsageRecord","globalTokenBudgetManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/math/index.ts', 'server', '["./probabilityMath.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/math/probabilityMath.ts', 'server', '["clampProbability","invLogit","logit","sigmoid"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory.ts', 'server', '["./memory/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/consolidation.ts', 'memory', '["ConsolidationContext","executeMemoryConsolidation"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/consolidation/cortexConsolidator.ts', 'memory', '["CortexConsolidator","CortexConsolidatorConfig"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/memory/consolidation/index.ts', 'memory', '["./cortexConsolidator.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/cortex.ts', 'memory', '["MemoryCortex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/diagnostics.ts', 'memory', '["DiagnosticsContext","collectCortexDiagnostics"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/embeddings.ts', 'memory', '["DEFAULT_GEMINI_EMBEDDING_MODEL","DeterministicLocalEmbeddingProvider","GeminiEmbeddingProvider","resolveGeminiEmbeddingModel"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/index.ts', 'memory', '["./consolidation.ts","./cortex.ts","./diagnostics.ts","./embeddings.ts","./memorySanitizer.ts","./snapshotPipeline.ts","./tokenizer.ts","./types.ts","./vectorMath.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/memorySanitizer.ts', 'memory', '["DEFAULT_CORTEX_COLLECTION","LEGACY_CONTRACT_MARKER_RE","LEGACY_CORTEX_COLLECTIONS","MAX_CORTEX_MEMORY_BLOCK_CHARS","MAX_LESSON_FEEDBACK_CHARS","MAX_MEMORY_SNIPPET_CHARS","MAX_RESULT_SUMMARY_CHARS","MAX_USER_PROMPT_CHARS","STRATEGIC_PASS_RESULT_RE","capCortexMemoryBlock","containsLegacyContractBoilerplate","extractCleanUserPrompt","isGradedWagerLoss","isGradedWagerWin","isSafeExemplarRecord","isSafeRetrievedBaseline","isZeroBetPassAnalysis","isZeroBetPassRecord","resolveCortexCollectionName","sanitizeMemoryWrite","stripContractBoilerplate","truncateCleanText","truncateMemorySnippet"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/persistence/cortexPersistence.ts', 'memory', '["CortexPersistenceConfig","CortexPersistenceManager"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/persistence/index.ts', 'memory', '["./cortexPersistence.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/ranking/index.ts', 'memory', '["./rrfRanker.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/ranking/rrfRanker.ts', 'memory', '["FusedCandidate","FusionOptions","RrfRanker","RrfRankerConfig"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/snapshotPipeline.ts', 'memory', '["SnapshotContext","exportMemoriesSnapshot","importMemoriesSnapshot","loadMemoriesFromFile","saveMemoriesToFile"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/storage/index.ts', 'memory', '["./inMemoryStorage.ts","./qdrantStorage.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/storage/inMemoryStorage.ts', 'memory', '["InMemoryStorageAdapter","InMemoryStorageConfig"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/storage/qdrantStorage.ts', 'memory', '["QdrantStorageAdapter","QdrantStorageConfig","formatQdrantError","isQdrantNotFoundError","toValidQdrantId"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/storage/types.ts', 'memory', '["StorageBackend","StorageFilterOptions","StorageQueryOptions","StorageQueryResult","matchesScopedMemoryFilter","normalizeMemorySportToken"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/tags.ts', 'memory', '["CandidateRankingOptions","MemoryType","NormalizedMemoryTags","SPORT_DOMAIN_ALIASES","ScoredMemoryCandidate","SwarmDomain","VALID_DOMAINS","VALID_MEMORY_TYPES","computeBlendWeight","extractEntityIds","normalizeDomain","normalizeMemoryPayload","normalizeMemoryType","rankAndFilterCandidates"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/tokenizer.ts', 'memory', '["SparseTokenizer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/types.ts', 'memory', '["./tags.ts","ConsolidationOptions","ConsolidationResult","DiagnosticsOptions","EmbeddingProvider","ExportMemoriesOptions","ImportMemoriesOptions","ImportMemoriesResult","MemoryCortexConfig","MemoryCortexDiagnostics","MemoryMetadata","MemorySnapshot","MemorySnapshotPoint","RRF_PRESETS","RetrievalOptions","RrfProfile","RrfWeights","SparseVector","StoredMemoryPoint"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/memory/vectorMath.ts', 'memory', '["cosineSimilarity","sparseDotProduct"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/espnSlate.ts', 'morning', '["ESPN_LEAGUES","NEXT_DAY_SLATE_HOUR_CT","fetchDaySlate","fetchLeagueScoreboard","getDefaultSlateDate","sanitizeDateStrings"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/factorIds.ts', 'morning', '["FACTOR_CAP","FACTOR_DEFAULT_WEIGHTS","FACTOR_EVIDENCE_KINDS","FACTOR_MAX_PER_JUDGMENT","FACTOR_SPORTS","FACTOR_TOTAL_CAP","FACTOR_URL_HOSTS","FactorId","REGISTRY_IDS","REGISTRY_VERSION","isAllowedEvidenceUrl","isJudgmentFactors"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/feedback.ts', 'morning', '["DEFAULT_MORNING_SWARM_SEATS","FinalGameOutcome","gradeAndRecordFinalGames","isSwarmFinalGradeReadOnly"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/gameContext.ts', 'morning', '["FRESHNESS_WINDOW_MS","FormItemData","FormatPromptContextOptions","GameContextSections","GameContextStoreReadResult","GameSectionData","H2HItemData","InjuryItemData","MAX_PROMPT_CHARS_PER_EVENT","MAX_PROMPT_HISTORY_BYTES","MAX_SECTION_STRING_BYTES","MAX_SNAPSHOT_ROW_BYTES","MAX_SOURCE_REF_BYTES","MAX_SOURCE_STATUS_BYTES","OddsItemData","SectionSourceStatusEntry","SectionSourceStatusMap","SectionSourceStatusValue","SupabaseReadOnlyConfig","UnavailableContextReason","ValidatedEventContextRow","VenueSectionData","WeatherSectionData","adaptContextEnvelope","formatGameContextForPrompt","getSupabaseReadOnlyConfig","readGameContextFromStore","validateRpcResultRow","verifyAndAttachJudgmentProvenance"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/index.ts', 'morning', '["./espnSlate.ts","./feedback.ts","./judgePrompt.ts","./judgment.ts","./singleFlight.ts","./supabase.ts","./types.ts","MorningAgentConfig","MorningSlateOptions","buildDefaultAgents","runMorningSlate"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/judgePrompt.ts', 'morning', '["JUDGE_MANAGER_INSTRUCTION","JUDGE_MANAGER_INSTRUCTION_V2","JUDGE_MANAGER_INSTRUCTION_V2_FACTORS","JUDGE_MARKET_CAPS","JUDGE_TOTAL_RANGES","JudgeMarketLines","areTeamsEqual","buildJudgePrompt","buildProposerPrompt","buildProposerPromptV2","computeModelSnapshot","computeModelSnapshotV2","crossCheckJudgeOutput","formatGameToColumnar","normalizeTeamName","parseAndValidateJudgeOutput","parseAndValidateJudgeOutputV2"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/morning/judgment.ts', 'morning', '["EvColumn","JUDGMENT_DEAD_BAND","JUDGMENT_LEAN_THRESHOLDS","JUDGMENT_MARGIN_LIMITS","JUDGMENT_MARKET_CAPS","JUDGMENT_TOTAL_RANGES","JudgmentMarket","JudgmentV2","JudgmentV2Correction","JudgmentV2Failure","JudgmentV2Result","JudgmentV2Schema","deriveJudgmentV2Picks","extractJudgmentV2Candidate","isJudgmentSchemaV2","judgmentLeanBand","parseAndValidateJudgmentV2","parseDeriveAndValidateJudgmentV2","parseJudgmentV2","sideEvColumn","validateJudgmentV2"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/singleFlight.ts', 'morning', '["MORNING_CLAIM_TTL_MS","MorningClaimStore","createMorningClaimStore","isMorningRunInFlight","morningClaimKey","morningClaims","releaseMorningLock","resetMorningSingleFlight","tryAcquireMorningLock"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/supabase.ts', 'morning', '["JUDGMENT_V2_MAX_FAILURES","OnDemandPullErrorCode","OnDemandSupabaseContext","OnDemandSupabaseQueryParams","PregameLearningContext","SupabaseConfig","fetchOnDemandReadOnlySupabaseContext","fetchOnDemandSupabaseContext","fetchPregameLearningContext","getSupabaseConfig","hydrateCalibrationFromSupabase","insertBaselineLineSnapshots","isSwarmMarketDataReadOnly","partitionSlateGames","querySupabase","recordRejectedJudgmentV2","upsertGameJudgment","upsertGameJudgmentV2"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/morning/types.ts', 'morning', '["EspnLeagueConfig","LineSnapshotInsert","MorningArgument","MorningBatchResult","MorningJudgeOutput","SlateGame"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization.ts', 'server', '["./optimization/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/domainCache.ts', 'server', '["DomainSubComputationCache","globalDomainSubComputationCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/domainPreFilter.ts', 'server', '["DomainPreFilter","globalDomainPreFilter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/earlyExitEvaluator.ts', 'server', '["ConfidenceEarlyExitEvaluator","globalConfidenceEarlyExitEvaluator"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/index.ts', 'server', '["./domainCache.ts","./domainPreFilter.ts","./earlyExitEvaluator.ts","./tieredEngine.ts","./tokenWeightProfiler.ts","./types.ts","./workerPool.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/tieredEngine.ts', 'server', '["TieredPredictionEngine","globalTieredPredictionEngine"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/tokenWeightProfiler.ts', 'server', '["TokenWeightProfiler","globalTokenWeightProfiler"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/types.ts', 'server', '["BaselineDifference","EarlyExitDecision","EarlyExitOptions","PartialPrediction","PoolTask","PreFilterOptions","PreFilterResult","PredictionTaskPriority","PredictionWorkerPoolConfig","SubComputationCacheConfig","SubComputationCacheEntry","SubComputationCacheMetrics","SubComputationDomain","TieredPredictionInput","TieredPredictionResult","TokenWeightReport","WorkerPoolMetrics"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/optimization/workerPool.ts', 'server', '["PredictionWorkerPool","globalPredictionWorkerPool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/orchestrator.ts', 'server', '["OrchestratorAgent"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser.ts', 'server', '["./parser/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser/index.ts', 'server', '["./parseJsonSafe.ts","./repairJson.ts","./responseGuards.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser/parseJsonSafe.ts', 'server', '["ParseJsonSafeResult","parseJsonSafe","parseJsonSafeWithStatus","repairAndValidate"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser/repairJson.ts', 'server', '["extractFuzzyFields","extractReasoningTraces","repairJson","repairJsonWithTraces"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser/responseGuards.ts', 'server', '["extractFirstSentenceSafe","guardAnalystResponse","guardManagerResponse","guardVerificationResult","isDataRequest","normalizeScorecardEntry","normalizeScorecardsArray","readVerdict","redactForLog","sanitizeCompilerProposalOddsAndSummary","sanitizeMoneylinePriceMoves","splitSentencesSafe","stripApproximateOdds"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/parser/types.ts', 'server', '["ValidationOutcome"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler.ts', 'server', '["./profiler/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/anomalyDetector.ts', 'server', '["PerformanceAnomalyDetector"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/columnarSketcher.ts', 'server', '["AdaptiveShardPlan","AnomalyRowExtract","ColumnCorrelation","ColumnSketch","DatasetSketch","SeatShardAllocation","planAdaptiveProviderShards","sketchDataset"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/dataProfiler.ts', 'server', '["DEFAULT_MAX_CHARS","DEFAULT_MAX_CHUNKS","DEFAULT_MAX_TOKENS_PER_CHUNK","createTokenChunks","profileData"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/index.ts', 'server', '["./anomalyDetector.ts","./columnarSketcher.ts","./dataProfiler.ts","./metricsCollector.ts","./types.ts","./unifiedProfiler.ts"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/profiler/metricsCollector.ts', 'server', '["SwarmMetricsCollector","SwarmTracer","calculateLatencyDistribution","globalMetricsCollector"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/types.ts', 'server', '["BenchmarkOptions","BenchmarkResult","CacheMetricsBaseline","ChunkingResult","CompressionMetricsBaseline","DataProfile","EntityMetricsBaseline","HierarchyMetricsBaseline","LatencyDistribution","PerformanceAnomaly","ResourceUtilizationBaseline","SchedulerMetricsBaseline","SpeculativeMetricsBaseline","SwarmBaselineReport","TraceEvent","UnifiedSwarmBaselineReport","VectorIndexMetricsBaseline"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/profiler/unifiedProfiler.ts', 'server', '["UnifiedSwarmProfiler","globalUnifiedProfiler","runSwarmBenchmark"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/adapter.ts', 'providers', '["KNOWN_REASONING_MODELS","buildStandardMessages","cleanToken","extractLargestValidJson","isKnownReasoningModel","parseStandardResponse","sanitizeModelOutput"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/baseOpenAi.ts', 'providers', '["BaseOpenAiAdapter","OpenAiCompatibleConfig","executeOpenAiCompatibleChat","sanitizeOpenAiTools"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/cloudflare.ts', 'providers', '["CloudflareAdapter","resolveCloudflareCredentials"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/gemini.ts', 'providers', '["GeminiAdapter","buildGeminiRequestConfig","isGemini36PlusOr4Model","isGemini3Or4Model","isGemini4Model"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/github.ts', 'providers', '["GITHUB_MODELS_RETIRED","GITHUB_MODELS_RETIRED_MESSAGE","GitHubAdapter","setGithubModelsRetiredForTest"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/groq.ts', 'providers', '["GROQ_CHAT_MAX_TOKENS","GROQ_CHAT_MIN_TOKENS","GROQ_CHAT_PROMPT_CHARS","GROQ_CHAT_TPM_BUDGET","GROQ_GPT_OSS_120B_MAX_COMPLETION_TOKENS","GROQ_MORNING_PROMPT_CHARS","GroqAdapter","GroqMode","capGroqPrompt","computeGroqChatMaxTokens","computeGroqMaxTokens","computeGroqScorecardMaxTokens","groqPromptCharCap","isGroqGptOss120b","isManagerSeatRole","pruneInputHistory","resolveGroqGptOss120bReasoningEffort"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/limiter.ts', 'providers', '["BILLING_COOLDOWN_MS","BREAKER_FAILURE_THRESHOLD","BREAKER_OPEN_MS","BillingOrAuthErrorInfo","DEAD_MODEL_MS","DEFAULT_STRICT_BUDGET_WAIT_MS","FAILOVER_MAX_TPM_WAIT_MS","GEMINI_503_RETRY_MAX_MS","GEMINI_503_RETRY_MIN_MS","GROQ_MODEL_TPM_LIMITS","HEAVY_SLATE_TIMEOUT_TOKENS","INTERACTIVE_MAX_BUDGET_WAIT_MS","LimiterRunRequest","LimiterSkipError","MAX_BUDGET_WAIT_MS","MODEL_COOLDOWN_MS","MODEL_TIMEOUT_COOLDOWN_MS","PROMPT_EXCEEDS_LIMIT_REASON","PROVIDER_CALL_TIMEOUT_MS","PROVIDER_LIMITS","ProviderFailureKind","ProviderLimitConfig","ProviderLimiter","RETRY_503_BACKOFF_MS","UNSATISFIABLE_BUDGET_WAIT_MS","classifyProviderError","computeGemini503JitterMs","estimateTokens","globalProviderLimiter","is503","isBillingOrAuthError","isExplicitDailyRpdError","isFreeTierZeroLimitError","isGeminiProjectWideFailure","isTransientGeminiRetryable","nextUtcMidnight"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/mistral.ts', 'providers', '["MistralAdapter","resetMistralMutex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/nvidia.ts', 'providers', '["NvidiaAdapter","QUANT_NVIDIA_TIMEOUT_MS"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/openrouter.ts', 'providers', '["OpenRouterAdapter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/registry.ts', 'providers', '["ProviderRegistry"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/providers/simulated.ts', 'providers', '["SimulatedAdapter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/router.ts', 'server', '["FastPathDecision","ModelRouter","RouteConfig","TaskComplexity"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler.ts', 'server', '["./scheduler/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/index.ts', 'server', '["./latencyModel.ts","./priorityQueue.ts","./rateLimiter.ts","./taskScheduler.ts","./types.ts","./workStealingPool.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/latencyModel.ts', 'server', '["PredictiveLatencyModel"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/priorityQueue.ts', 'server', '["PRIORITY_SCORES","PriorityTaskQueue"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/rateLimiter.ts', 'server', '["TokenBucketRateLimiter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/taskScheduler.ts', 'server', '["AdaptiveTaskScheduler","globalTaskScheduler"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/types.ts', 'server', '["ProviderRateLimitProfile","ScheduledTask","SchedulerConfig","SchedulerExecutionResult","SchedulerTelemetryEvent","SchedulingStrategy","TaskExecutionSummary","TaskPriority"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/scheduler/workStealingPool.ts', 'server', '["WorkStealingPool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/schemas.ts', 'server', '["AnalystResponse","AnalystResponseSchema","GenericAnalysisResponse","GenericAnalysisResponseSchema","ManagerResponse","ManagerResponseSchema","normalizeInsightType","normalizeTrend"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/semanticCacheInterceptor.ts', 'server', '["SemanticCacheEntry","SemanticCacheInterceptor","SemanticCacheInterceptorConfig","SemanticCacheStats"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server.ts', 'server', '["./server/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/app.ts', 'server', '["./routes/helpers.ts","./routes/types.ts","chicagoParts","createSwarmServer","scheduledChicagoProbeDateKey"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/appAuth.ts', 'server', '["AppCaller","createAppAuthMiddleware","parseAppTokens","readAuthEnv","resolveCaller","tokensEqual"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/asyncJobs.ts', 'server', '["ASYNC_JOB_MAX_ENTRIES","ASYNC_JOB_TTL_MS","AsyncJobRecord","AsyncJobStatus","AsyncJobStore","globalAsyncJobs","newJobId","wantsAsync"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/cors.ts', 'server', '["DEFAULT_ALLOWED_ORIGINS","createCorsMiddleware","getAllowedOrigins"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/cortexDiagnostics.ts', 'server', '["buildCortexDiagnostics"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/feedbackDedupe.ts', 'server', '["_resetFeedbackDedupe","generateDedupeKey","hashString","initFeedbackDedupe","isFeedbackInFlight","isFeedbackProcessed","markFeedbackProcessed","removeFeedbackInFlight","setFeedbackInFlight"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/index.ts', 'server', '["./app.ts","./cortexDiagnostics.ts","./learningState.ts","./liveModels.ts","./modelsProvider.ts","./streaming.ts","./types.ts","./utils.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/learningState.ts', 'server', '["restoreLearningState"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/liveModels.ts', 'server', '["LIVE_MODEL_CACHE_TTL_MS","LIVE_MODEL_PROVIDERS","LiveModelEntry","LiveModelProvider","LiveModelsError","LiveModelsResponse","ParsedGeminiPricingMd","clearLiveModelsCache","discoverLiveModels","parseGeminiPricingMdFreeModels","redactSecretValues"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/modelsProvider.ts', 'server', '["DEFAULT_PROVIDER_MODELS","GEMINI_FREE_TIER_CATALOG","GEMINI_FREE_TIER_MODELS","ModelCatalogState","ProviderCatalogState","applyDailyProbe","capabilityScore","clearCatalogCache","ensureCatalogProbeFresh","fetchGeminiModelsZeroQuota","fetchProviderModels","isAllowedFreeTierGeminiModel","isChatModel","isModelDead","probeAllProviders","rankModelsForAccount","remapDeprecatedGeminiModel","warnUnknownConfiguredModels"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/analyze.ts', 'server', '["registerAnalyzeRoutes"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/feedback.ts', 'server', '["registerFeedbackRoutes"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/helpers.ts', 'server', '["FORBIDDEN_CLIENT_SECRET_KEYS","buildEdgeSettings","buildSafeFallback","handleServerError","hydrateAppOutcomes","isDebugCorrelationEnabled","resolveAppIds","resolveEnvironment","sanitizeAgent","sanitizeClientSettings","serializeSwarmResult"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/index.ts', 'server', '["./analyze.ts","./feedback.ts","./helpers.ts","./models.ts","./morning.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/models.ts', 'server', '["registerModelsRoutes"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/morning.ts', 'server', '["registerMorningRoutes"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/routes/types.ts', 'server', '["ServerRouteContext"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/slimPayload.ts', 'server', '["isSeedManifestRequest","isSlimSwarmRequest","seedManifestStubData","slimIdsStubData","validateSeedManifestRequest","validateSlimSwarmRequest"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/streaming.ts', 'server', '["handleSwarmSse","parseEventProviderModel"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/types.ts', 'server', '["SwarmServerApp","SwarmServerOptions"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/server/utils.ts', 'server', '["parseJsonBody"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/speculative.ts', 'server', '["./speculative/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/speculative/conflictResolver.ts', 'server', '["ConflictResolver"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/speculative/dependencyGraph.ts', 'server', '["DependencyGraph"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/speculative/executionCoordinator.ts', 'server', '["SpeculativeExecutionCoordinator"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/speculative/index.ts', 'server', '["./conflictResolver.ts","./dependencyGraph.ts","./executionCoordinator.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/speculative/types.ts', 'server', '["ConflictResolutionOptions","ConflictResolutionStrategy","ConflictType","ConflictingAssertion","ReconciledReportResult","ResolvedAssertion","SpeculativeExecutionResult","SpeculativeOptions","SpeculativeTask","SubtaskNode","SubtaskStatus"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/state.ts', 'server', '["CentralState","DraftFolder"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/telemetry.ts', 'server', '["RequestLatencySample","TelemetryMetricsCollector","TelemetrySnapshot","TokenUsage","createTelemetryMiddleware","estimateTokens","extractTokenUsage","globalTelemetryCollector"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache.ts', 'server', '["./tieredCache/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache/index.ts', 'server', '["./selectiveSnapshotter.ts","./tieredCache.ts","./types.ts","./vectorQuantizer.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache/selectiveSnapshotter.ts', 'server', '["SelectiveSnapshotter"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache/tieredCache.ts', 'server', '["TieredCache","globalTieredCache"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache/types.ts', 'server', '["BaseStateSnapshot","BinaryVector","CompressedPayload","L1Item","L2Item","L3Item","SQ8Vector","StateDeltaSnapshot","TieredCacheConfig","TieredCacheMetrics","TieredLookupResult"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tieredCache/vectorQuantizer.ts', 'server', '["VectorQuantizer"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/builtin.ts', 'tools', '["./dataTools.ts","./dateTools.ts","./dueloddsRpcTools.ts","./forecastingTools.ts","./mathTools.ts","./statsTools.ts","./stringTools.ts","./supabaseTools.ts","standardBuiltinTools"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/claimGrounding.ts', 'tools', '["FORM_GROUNDING_BULLETS","FORM_GROUNDING_RULE","GROUNDING_RULE","GroundingAuditResult","IntraSeatDuplicateLegViolation","IntraSeatDuplicateLegsResult","ParsedModelSignal","SteamAndPriceEnforcementResult","VETO_STICKS_RULE","VetoedLegTarget","auditClaimGrounding","auditCriticPremiseContradictions","canonicalizeVetoCore","dedupePicksByDistinctEventId","dedupeVetoMessages","detectIntraSeatDuplicateLegs","enforceSteamAndPriceGuards","ensureRiskCriticVetoScorecard","extractQuotedVetoedClaims","extractSuccessfulEvidenceText","extractVetoedLegTargets","mergeVetoedClaims","mergeVetoedLegTargets","normalizePassIfAllLegsVetoed","parseCompactSlateModelSignals","pickMatchesVetoedTarget","sanitizeContradictedStreakClaims","sanitizeUngroundedClaims","stripVetoedLegsFromParlayText"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/compilerProseSync.ts', 'tools', '["syncCompilerProseWithFinalPicks"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/criticAudit.ts', 'tools', '["CRITIC_AUDIT_RULE","CriticAuditState","MissingPicksSchemaAuditResult","ProposedPickSummary","ReconcileFinalVerdictOptions","UncitedBlanketVetoResult","assertScorecardVerdictConsistency","auditMissingPicksSchemaViolation","buildCriticAuditReprompt","criticTextMentionsLeg","detectUncitedBlanketCriticVeto","enforceCriticAuditOnFinalAnalysis","evaluateCriticAuditCoverage","evaluateCriticEmptyHealthFlags","extractProposedPickSummaries","extractSpecialistPicksFromSources","formatProposedLegsForPrompt","hydrateMissingPicksFromSpecialists","isHealthOnlyPickReason","isMissingPicksSchemaViolationFeedback","isNoPicksToEvaluateText","isNonPositiveEvSlate","isSwarmVerdictV1Enabled","proposedLegToUnauditedTarget","reconcileFinalVerdictAndPicks","resolveFinalCriticApproved","scrubNoPicksToEvaluateText","stripContradictoryWagerProseOnPass"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/criticEvidence.ts', 'tools', '["CRITIC_EVIDENCE_RULE","collectSuccessfulEvidenceItems","isFalseHallucinationCritique","mergeScopedToolEvidence","parseVerifierEvidenceBlocks","resolveDiscussedGameIds"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/dataTools.ts', 'tools', '["dataFilterTool","extractJsonPath","jsonExtractTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/dateTools.ts', 'tools', '["dateMathTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/dueloddsRpcTools.ts', 'tools', '["ALLOWED_FILTERED_SPORTS_TOOLS_V1","FILTERED_SPORTS_TOOL_CANONICAL_NAMES","HealthBalanceClassification","InjuryHealthSummaryResult","InjuryStarterTierScore","PlayerGameLogRow","PlayerGameLogStarterRow","SupabaseRpcCallResult","SupabaseRpcConfig","callSupabaseRpc","classifyInjuryHealthBalance","dueloddsRpcTools","getEnvironmentAndWeatherTool","getHistoricalLessonsTool","getInjuryAndRosterDeltaTool","getMarketMovementTool","getMatchupFundamentalsTool","getPlayerPropSplitsTool","isCanonicalOrHexId","isIndoorLeagueGame","isOptionCitationId","isRpcEmptyResult","normalizeSportTeamAbbr","resolveSupabaseRpcConfig","scoreInjuryStarterTier","scorePlayerGameLogStarterRow"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/forecastingTools.ts', 'tools', '["autocorrelationRegimeTool","holtWintersForecastTool","kellyEdgeSizerTool","monteCarloBootstrapTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/gameContextTool.ts', 'tools', '["getGameContextTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/index.ts', 'tools', '["./builtin.ts","./registry.ts","./types.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/injuryAttribution.ts', 'tools', '["AuthoritativeInjury","ESPN_TEAMS","EspnTeamEntry","INJURY_ATTRIBUTION_RULE","InjuryVetoLegTarget","ResolvedInjuryTeam","auditInjuryAttribution","extractAuthoritativeInjuries","findClauseInjuryMisattribution","isExplicitNonProSportHint","isUnclearTeamLabel","matchTeamByLabel","normalizeSportHint","resolveEspnTeam","resolveInjuryTeam","sanitizeMisattributedPicksAndText"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/marketRowBinding.ts', 'tools', '["AuthoritativeTeamSpread","GameMarketCoverage","MARKET_AND_ROW_RULES","MarketRowAuditResult","MarketToolRecord","MarketVetoLegTarget","ProposerRowLockAuditResult","ProposerRowLockOptions","RowOptionEntry","RowPriceTier","SPREAD_SIDE_RULE","SanitizeMarketRowOptions","UnvetoedProposerRowsResult","auditMarketCoverageAndRowBinding","auditProposerRowLock","checkNhlPucklinePriceBand","checkPickRowSideBinding","checkRowSideBinding","extractAuthoritativeTeamSpreads","extractMarketCoverageByGame","extractRowAmericanOdds","extractRowOptions","extractRowPriceTiers","extractUnvetoedProposerRowSet","formatAllowedProposerRowsDirective","isFalseMissingMarketCritique","isFalseMissingMoneylineCritique","isProposerRowLockFeedback","isolatePickSideLabel","resolveTeamFromText","sanitizeRowMismatchedPicks","scrubFalseMissingMarketClause","stripAllowedProposerRowsDirective","validatePickReasonSource"]'::jsonb, '', '6874451');

INSERT INTO repo_architecture_modules (repo_name, module_path, domain, exported_symbols, responsibilities, git_sha) VALUES
  ('The_Perfect_Swarm', 'src/swarm/tools/mathTools.ts', 'tools', '["calculatorTool","safeEvaluateMath"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/pullBeforePass.ts', 'tools', '["PULL_BEFORE_PASS_RULE","PullBeforePassAuditOptions","PullBeforePassAuditResult","ToolCallStatus","ToolCallTraceEntry","ToolPullLedger","auditPullBeforePass","buildToolCoverageSummaryLine","buildToolPullLedger","isBoardRowId","isEmptyToolSummary","isValidCanonicalGameId","looksLikePassOrMissingDataClaim","mergeToolCallTraceEntries","sanitizePullBeforePassClaims"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/registry.ts', 'tools', '["BLOCKED_BUILTIN_TOOL_NAMES","ToolRegistry","getSportsToolAlias","globalToolRegistry","isBlockedBuiltinTool","toCanonicalOpenAiToolName"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/statsTools.ts', 'tools', '["probabilityTool","standardDeviationTool","statsSummaryTool","trendSlopeTool","varianceTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/stringTools.ts', 'tools', '["computeLevenshteinDistance","regexMatchTool","stringSimilarityTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/supabaseTools.ts', 'tools', '["dueloddsSupabaseLookupTool"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/tools/types.ts', 'tools', '["SwarmTool","ToolCallRequest","ToolExecutionResult","ToolParameterSchema"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/types.ts', 'server', '["AgentConfig","AgentRunConfig","AnalystScorecard","AnalystScorecardSchema","AnalystScorecardSchemaV2","CriticScorecard","CriticScorecardSchema","CriticScorecardSchemaV2","KNOWN_PROVIDERS","LearnedMemoryEvent","NativeToolChoice","NativeToolDefinition","Provider","ProviderAdapter","ProviderCallOptions","ProviderCredential","ScorecardRowIdSchema","SwarmCompressionSettings","SwarmCoordinationSettings","SwarmEngineSettings","SwarmEvent","SwarmExperimentSettings","SwarmFeedbackSettings","SwarmHierarchySettings","SwarmOptimizationSettings","SwarmProfilingSettings","SwarmSchedulingSettings","SwarmTieredCacheSettings","VerificationResult","formatActionableError"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/utils/hash.ts', 'server', '["djb2Hash","djb2Index"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/utils/httpTimeouts.ts', 'server', '["parseRetryAfterHeader","parseRetryAfterMs"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/utils/index.ts', 'server', '["./hash.ts","./httpTimeouts.ts","./sseParser.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/utils/sseParser.ts', 'server', '["ParsedSseBlock","parseSseBlock"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex.ts', 'server', '["./vectorIndex/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/baseIndex.ts', 'server', '["BaseVectorIndex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/factory.ts', 'server', '["createVectorIndex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/hnswIndex.ts', 'server', '["HnswVectorIndex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/index.ts', 'server', '["./baseIndex.ts","./factory.ts","./hnswIndex.ts","./metricMath.ts","./types.ts","./vpTreeIndex.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/metricMath.ts', 'server', '["MetricMath"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/types.ts', 'server', '["HnswConfig","VectorDistanceMetric","VectorIndex","VectorIndexItem","VectorIndexMetrics","VectorSearchOptions","VectorSearchResult","VpTreeConfig"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'src/swarm/vectorIndex/vpTreeIndex.ts', 'server', '["VpTreeIndex"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'swarm.ts', 'server', '["./src/swarm/index.ts"]'::jsonb, '', '6874451'),
  ('The_Perfect_Swarm', 'tsconfig.json', 'config', '[]'::jsonb, '', '6874451');
