# Swarm Reasoning Architecture Map

Current map of the `/api/swarm/analyze` and `/api/swarm/stream` reasoning path on `main` after Stages A-C (`b5c189ff`, `905bab8a`, `3c0e9f76`).

Scope: documentation only. Paths are relative to the repository root. The runtime path is unchanged by Stage D.

## End-to-end path

```
routes/analyze.ts
  -> executeSwarmWorkflow (engine/index.ts)
      -> dossier build + pre-gate (unifiedDossier.ts, analystExecution.ts)
      -> prompt fit / page planning (promptFitPolicy.ts)
      -> proposer seats a1/a2 (analystExecution.ts + scorecard.ts)
      -> scorecard v2 + code edge/EV/Kelly + 3-leg combos (scorecard.ts)
      -> critic, leg-scoped (scorecardCritic.ts + criticLegScope.ts)
      -> manager, scoped board + hydration (scorecardManager.ts, synthesisPipeline.ts, parser/managerGuards.ts)
      -> verdict / parse / final reconcile (tools/criticAudit.ts, verificationPipeline.ts)
      -> response + persistence (routes/analyze.ts, routes/helpers.ts, runDebugPersist.ts, seatFeedback.ts)
```

## 1. Request entry

**File:** `src/swarm/server/routes/analyze.ts`

**Key functions and routes**

- `registerAnalyzeRoutes(app, ctx)` registers:
  - `POST /api/swarm/analyze` (sync JSON or async job with `Prefer: respond-async`; poll at `GET /api/swarm/analyze/status/:workflowId`).
  - `ALL /api/swarm/stream` (SSE through `handleSwarmSse` in `src/swarm/server/streaming.ts`).
- Internal helpers in the same file: `finalizeAnalyzeResult(...)`, `mergeAfternoonMorningBaseData(...)`.

**Consumes**

- HTTP `task`, `data`, optional `settings`, app/tenant auth, slim payload or seed manifest, retrieval scope, optional preloaded game-context rows, registry tools, caller scorecards.
- For slim/seed/context-store requests: resolves and validates the authoritative scope before building workflow params.

**Produces**

- Sanitized `SwarmWorkflowParams` (including `context`, `originApp`, `profile`, `tools`, `eventIds`, optional `afternoonSeatScope`, optional `afternoonCriticLegScope`, optional live board data).
- Calls `executeSwarmWorkflow(workflowParams)` from `src/swarm/engine/index.ts`.
- Post-run: `finalizeAnalyzeResult(...)` verifies/attaches provenance when single-event context is present and stamps seed fields; `serializeSwarmResult(c, result)` in `src/swarm/server/routes/helpers.ts` writes the JSON/SSE response.

**Parallel / merge note:** Async mode runs `executeSwarmWorkflow` in `globalAsyncJobs`; sync mode awaits it. Both paths use the same finalization and serialization.

---

## 2. Workflow orchestration

**File:** `src/swarm/engine/index.ts`

**Key functions**

- `executeSwarmWorkflow(params: SwarmWorkflowParams): Promise<SwarmWorkflowResult>` — main engine entry.
- Imports and invokes `runClusterPipeline` (`engine/clusterPipeline.ts`), `executeScorecardSynthesis` (`engine/scorecardManager.ts`), `executeManagerSynthesis` (`engine/synthesisPipeline.ts`), `runDeepAnalysisVerification` (`engine/verificationPipeline.ts`), `reconcileFinalVerdictAndPicks` and `syncVerdictV1WithFinalAnalysis` (`tools/criticAudit.ts`).

**Consumes**

- `SwarmWorkflowParams` from the route: task/data, settings, profile, tools, memory cortex, optional caller scorecards, optional seed manifest/slim payload, optional afternoon live board data.

**Produces**

- `SwarmWorkflowResult`: `workflowId`, `status`, `partial`, `degraded`, `tools_called`, `diagnostics`, `seat_models`, `providerReport`, `hop1Plan`, `curatedDossier`, `seat_visibility`, `events`, `finalAnalysis`, `metrics`, plus optional `blackboard` and other telemetry.

**Main flow inside the engine**

1. Sets up context, learning policy, memory cortex, tools, and shared run budgets.
2. Handles a two-hop compact slate: plans active events and calls `fetchTwoHopSlateDossier(...)`.
3. Short-circuits an empty pregame slate (`0 upcoming games`) with `wageringPass: true` and no LLM calls.
4. Calls `runClusterPipeline(...)` with the unified dossier.
5. Runs scorecard synthesis (critic + scoped manager), deep verification, or manager synthesis depending on the path.
6. Applies final guards, reconciliation, and `syncVerdictV1WithFinalAnalysis(finalAnalysis)`.
7. Returns the workflow result; optional run-debug persistence runs in `finally`.

**Parallel / merge note:** Dossier build and cluster pipeline are the main fan-out stages. The engine joins the cluster result, selects the synthesis path, and merges critic/manager state into one `finalAnalysis`.

---

## 3. Dossier build, vig-free market metrics, and pre-gate

**Files:** `src/swarm/engine/unifiedDossier.ts`, `src/swarm/engine/analystExecution.ts`

### Dossier build

**Key exported functions**

- `fetchTwoHopSlateDossier(activeHeaders, toolRegistry, cache, context?, options?)` — executes the Hop 1 tools per active game: `get_matchup_fundamentals`, `get_injury_and_roster_delta`, `get_market_movement`, plus outdoor-only weather when registered.
- `formatUnifiedPerGameDossier(entries, maxChars, options?)` / `formatCompactDossierRows(header)` — compact per-game dossier text and R# row blocks.
- `toSerializableCuratedDossier(dossier, seatVisibility?)` — serializable dossier summary placed in the workflow result/SSE.
- `summarizeDossierCoverage(entries)` — `coveredEventIds`, `gapEventIds`, data-gap lists.

**Consumes:** parsed slate headers, active event IDs, tool registry, query cache, optional env/timeout settings.
**Produces:** `UnifiedSlateDossier` with `entries` (`UnifiedGameDossierEntry[]`), `sections`, tool traces, evidence items, coverage/gap fields, `tokenEstimate`, `totalDurationMs`.

**Parallel / merge note:** `fetchTwoHopSlateDossier` builds all game/tool calls first, then runs them through `runWithConcurrencyLimit` (Hop 1 max concurrency `6` by default). It merges tool results into one entry per game and returns one `UnifiedSlateDossier`.

### Vig-free `mkt=XX.X%`

**Key exported functions**

- `computeVigFreePctByRowId(...)` (internal), `getVigFreeMarketProbabilitiesByRow(header)`, `annotateRowsWithVigFreeMarketProbability(rowsText)`.
- `buildMarketMetricsByRow(headers, entries?)` returns per-row `fairProbability` (vig-free), `impliedProbability`, `americanOdds`, and `decimalOdds` for code math.
- `formatCompactDossierRows(header)` emits each priced row with `mkt=XX.X%`.

**Consumes:** American odds parsed from row option text; row market groups (moneyline, spread line, total line).
**Produces:** vig-free probability annotations in dossier rows and the market map used by scorecard code math.

### Pre-gate and disqualified games

**Key exported functions**

- `evaluateGamePreGate(header, entry?, options?)` — returns a disqualification reason (`no_priced_rows`, `stale_only_lines`, `all_rows_blocked_or_taxed`) or `null` for playable.
- `partitionSlatePreGate(headers, entries?, options?)` — splits a slate into `playableHeaders`, `disqualified`, `excludedEventIds`, and one-line `footer`.

**Consumes:** parsed game headers, dossier entries, optional blocked/trap text from caller scorecards.
**Produces:** playable headers only for model prompts; a single read-only line such as `Pre-gate footer (read-only): N disqualified game(s) not analyzed: <eventId> (<reason>), ...`.

**In `analystExecution.ts`:** before a non-critic seat calls a model, `createAnalystExecutor` runs `partitionSlatePreGate(...)`, replaces `parsedHeaders` with `playableHeaders`, removes excluded events from `dossier.entries`, and appends only `preGateFooter` to the prompt. It records an event `Pre-Gate Disqualified Games` with `output: { seat, disqualified, excludedEventIds, playableGames }`. If every game is disqualified, the seat produces a deterministic `no_play` scorecard without a model call (`key_risk`/`toolEvidence` contain the footer).

---

## 4. Prompt fit and page planning

**File:** `src/swarm/promptFitPolicy.ts`

**Key exports/constants**

- `MAX_REASONING_GAMES_PER_CALL = 8` (target shard size).
- `MAX_REASONING_GAMES_HARD_CAP = 10` (hard per-call cap).
- `FULL_SLATE_PAGE_MAX_CALLS = Math.ceil(MAX_SLATE_EVENTS / 7)`.
- `planFullSlatePages(input: FullSlatePlanInput): FullSlatePlanResult | null` — packs headers + full per-game dossier into page prompts fitting provider char/token/TPM bounds.
- `mergeScorecardSeatPages(input)` — merges per-page scorecard results into one seat scorecard.
- `mergeCriticScorecardPages(input)` — critic variant of the merge.
- `mergeClassicSeatPages(input)` / `mergeClassicCriticPages(input)` — non-scorecard merge variants.
- `mergeManagerResponses(responses, options?)` — picks one page's manager decision (preferring an exact `targetLegs` ticket) instead of unioning all page picks.
- `rowsWithBoardPrices(...)` and dossier compact formatters used by page packing.

**Consumes:** playable headers, unified dossier entries, system instruction, provider `maxPromptChars`/input-token/TPM limits, reserved scorecard suffix, tool-schema reserve.
**Produces:** `FullSlatePagePlan[]`; each page has `eventIds`, `headersText`, `dossierText`, `prompt`, coverage/gap fields, and `rIdCount`, plus a `FullSlatePlanResult` with `allEventIds`, `coveredEventIds`, `gapEventIds`, and merged data gaps.

**Planning rules:** `planFullSlatePages` uses `maxGamesPerPage` (set to `MAX_REASONING_GAMES_HARD_CAP = 10` by the seat executor), searches page ranges at the provider budget, and returns `null` when no valid plan fits. In `analystExecution.ts`, a reasoning shard plan is required when playable games exceed `MAX_REASONING_GAMES_HARD_CAP` (more than 10); the executor sets `maxPages = max(FULL_SLATE_PAGE_MAX_CALLS, ceil(parsedHeaders.length / MAX_REASONING_GAMES_PER_CALL))`, so boards above 10 split into pages targeting 8 games and never above 10. A board of 10 or fewer still pages when the single prompt cannot fit all games/rows/tokens without loss.

**Parallel / merge note:** each page is planned once, then sent concurrently by the seat executor (see step 5). The merge functions join page scorecards after all page calls resolve. Manager page outputs are merged by selecting one page decision, not by concatenating picks.

---

## 5. Proposer seats a1/a2

**Files:** `src/swarm/engine/analystExecution.ts`, `src/swarm/engine/scorecard.ts`, `src/swarm/engine/clusterPipeline.ts`

### Seat orchestration

- `runClusterPipeline(p: ClusterPipelineParams)` (`clusterPipeline.ts`) creates `createAnalystExecutor(...)` and runs the analyst roster, collecting `allAnalystReports`, `clusterDigests`, and scheduling results.
- `createAnalystExecutor(config)` (`analystExecution.ts`) returns the seat executor used for each analyst chunk.

**Consumes:** task, chunk/slate, dossier (`UnifiedSlateDossier`), historical context, settings, scorecard mode, tool registry/memory cortex, active variant, optional caller scorecards.
**Produces:** per-seat analyst reports (`scorecard`, `picks`, `summary`, `insights`, `codeMetrics`, `candidateCombos`, coverage, tool evidence) and scorecard stage events.

### Proposer output contract (v2 default)

- `scorecardV2(env?)` in `scorecard.ts` defaults to `true`; it is off only when `JUDGMENT_SCHEMA_V2` is explicitly `0`, `false`, `off`, or `no`.
- `renderScorecardInstruction(seat, v2)` asks a v2 proposer for one JSON object with picks of `{ row, win_probability, note }` and says not to emit edge, EV, or Kelly.
- `buildScorecardResponseSchema(...)` lists every property key in `required` on every object node so the schema is valid for strict providers; the property shape is unchanged.
- `validateScorecard(raw, seat, schema, v2)` parses strict JSON, normalizes win-probability aliases/percentages, drops `edge` in v2, and caps note/risk lengths. Invalid replies get one repair attempt in `runScorecardSeat(...)`, then failover/degraded/unstructured handling.

### Parallel shards and per-seat merge

- For a paged seat, `analystExecution.ts` runs `Promise.all(pagedSlatePlans.map(...))`. Each page gets a page-local `Agent` clone (`pageAgentFor(pageSystem)`) so parallel calls cannot race the shared system instruction.
- Each page invokes `runScorecardSeat(...)` with `AnalystScorecardSchema` (or the critic schema for a critic seat); page results include `coveredEventIds`.
- After all page calls settle, one seat result is produced with `mergeScorecardSeatPages(...)` (or `mergeCriticScorecardPages(...)` for the critic), bounded to at most 8 picks and deduplicated by row.
- `scorecardToAnalystReport(merged, role, codeEdge?, v2, options)` converts the merged scorecard to the analyst report consumed by the rest of the engine.

### Code-computed edge, EV, Kelly, and 3-leg combos

**Exports in `scorecard.ts`**

- `computeCodeEdgeMetrics({ winProbability, fairProbability?, impliedProbability?, americanOdds?, decimalOdds? })` returns `{ winProbability, fairProbability, edgePct, decimalOdds, evPct, kellyFraction }`.
  - `edgePct = (winProbability - fairProbability) * 100` (rounded to 0.1).
  - `evPct = (winProbability * decimalOdds - 1) * 100`.
  - `kellyFraction = max(0, min(1, (winProbability * decimalOdds - 1) / (decimalOdds - 1)))`.
- `computeCandidateThreeLegCombos(picks, limit=5)` builds up to `limit` 3-pick combinations from picks carrying `win_probability`; enforces distinct event IDs when present, multiplies win probabilities and decimal odds, computes combo EV, and sorts by EV descending.
- `scorecardToAnalystReport(...)` uses `buildMarketMetricsByRow(...)` in `unifiedDossier.ts` to derive `codeMetrics`, attaches `codeEdge` from `codeMetrics.edgePct`, and attaches `candidateCombos` under v2.

**Consumes:** proposer `win_probability` per pick + per-row market metrics (vig-free fair probability and odds).
**Produces:** report fields `codeEdge`, `codeMetrics`, `candidateCombos`, and the normalized proposer scorecard. Edge/EV/Kelly are computed in code, not requested from the model.

---

## 6. Critic, leg-scoped

**Files:** `src/swarm/engine/scorecardCritic.ts`, `src/swarm/engine/criticLegScope.ts`

**Key exported functions**

- `selectScorecardCritic(managerAgent, analysts, dedicatedCriticAgent)` — chooses dedicated critic, then cross-provider analyst, then first analyst.
- `renderCriticPrompt(bb, v2, opts?)` — builds the critic JSON prompt; with `opts.legScope`, uses only scoped legs/cited rows/board section instead of the full board.
- `runScorecardCritic(p)` — sets critic system instruction, constructs `CriticLegScopeData`, runs one critic scorecard (with page plan only if needed), validates/repairs, applies side-signal guard, writes `blackboard.critic`, and emits `critic_scorecard`.
- `buildCriticLegScope(bb, headers?, entries?, options?)` in `criticLegScope.ts` — collects rows proposed by non-critic structured scorecards (`isProposerScorecard`), filters scorecards/cited rows to those rows, and includes their dossier/price/analyst reasons.
- `scopeCriticScorecard(scorecard, scope)` — removes critic picks outside the scope.
- `selectTopPassAuditEventIds(entries, fallbackHeaders, limit=4)` in `unifiedDossier.ts` — deterministic top-4 pass-audit games.

**Consumes:** blackboard (`brief`, scorecards, cited rows, board headers/entries), critic agent, scorecard mode, optional `criticPromptScope`.
**Produces:** `CriticBlackboardEntry` (structured critic scorecard with picks, `row_risks`, `key_risk`, status) or unstructured/degraded entry.

**Leg scoping and fallback**

- `runScorecardCritic` builds a leg scope by default. It uses the full board only when `criticPromptScope === 'full_board'`.
- The leg scope uses only proposed rows from a1/a2/non-critic seats. When both proposers emit no picks, `buildCriticLegScope(..., { useTopPassAuditFallback: true })` calls `selectTopPassAuditEventIds(..., 4)` and audits the top 4 pass-audit games' rows instead.
- Successful scoping records an event `Critic Prompt Scoped to Proposed Legs` with `{ promptCharsBefore, promptCharsAfter, proposedLegs, proposedRows, boardGames }`.
- Critic pagination uses `planFullBoardPages` and `mergeCriticScorecardPages`; critic page calls in this function run sequentially in a loop. Proposer shard calls are the parallel fan-out point.

---

## 7. Manager, scoped board and deterministic component hydration

**Files:** `src/swarm/engine/scorecardManager.ts`, `src/swarm/engine/synthesisPipeline.ts`, `src/swarm/engine/verificationPipeline.ts`, `src/swarm/parser/managerGuards.ts`

### Scoping and execution

**Key exported functions**

- `scopeManagerBlackboardToProposedGames(blackboard)` (`scorecardManager.ts`) — calls `buildCriticLegScope(..., { useTopPassAuditFallback: true })`, restricts board headers/entries, analyst scorecards, critic card, cited rows, and coverage to games with proposed rows (or top-4 pass-audit games on double no_play). Returns `{ blackboard, scoped, scopedGameCount, boardGameCount, scopedEventIds, proposedRows }`.
- `renderScorecardManagerSharedFrame(bb, options?)`, `renderScorecardManagerBoardPage(page, options?)`, `renderScorecardManagerPrompt(bb, options?)` — compile the manager prompt from brief, scorecards, critic card, cited rows, overlap/consensus, and the scoped board.
- `executeScorecardSynthesis(p)` — optionally runs `runScorecardCritic(...)`, scopes the blackboard, compiles the manager prompt (paging only when needed via `planManagerFullBoardPages`), then calls `executeManagerSynthesis(...)`.
- `executeManagerSynthesis(...)` (`synthesisPipeline.ts`) — executes the manager agent, parses/guards the response, applies deterministic guards, and returns `finalAnalysis`.
- `runDeepAnalysisVerification(...)` (`verificationPipeline.ts`) — deep path: verification lifecycle then `guardManagerResponse(finalProposal, ...)` and final reconcile.

**Consumes:** scoped blackboard, manager agent, critic result/approved rows/vetoes, optional specialist picks, task/constraints.
**Produces:** manager `finalAnalysis` with `picks`, `wageringPass`, `winProbability`, `criticApproved`, `scorecards`, `summary`/`analysis`, and hydrated `components`; stage event `manager_synthesis` is emitted by `executeScorecardSynthesis`.

**Scope logging:** when scoping changes the board, `executeScorecardSynthesis` records `Manager Prompt Scoped to Proposed Games` with `{ scopedGames, boardGames, scopedEventIds, proposedRows }`.

### Deterministic hydration

**File:** `src/swarm/parser/managerGuards.ts`

- `hydrateManagerComponents(raw)` builds `InsightList` components from data fields when the model omits components:
  - `manager-picks` from `picks` (row, side/pick/selection, reason);
  - `manager-summary` from `summary`/`analysis`;
  - `manager-scorecards` from `scorecards`;
  - `default-insight-list` fallback when no other content exists.
- `guardManagerResponse(input, defaultTitle?)` parses/repairs the manager JSON, normalizes scorecards and verdict aliases, calls `hydrateManagerComponents(raw)` when `components` is missing/empty, validates with `ManagerResponseSchema`, and returns a `ManagerResponse`. It is called from both `synthesisPipeline.ts` and `verificationPipeline.ts`.
- `isUsableManagerOutput`, `isMalformedManagerSynthesisOutput`, `readVerdict`, `guardVerificationResult` provide shared guard/parse helpers.

---

## 8. Verdict, parse, and final reconcile

**Files:** `src/swarm/tools/criticAudit.ts`, `src/swarm/engine/index.ts`, `src/swarm/engine/verificationPipeline.ts`, `src/swarm/engine/guardedZeroPickShortCircuit.ts`

**Key exported functions**

- `syncVerdictV1WithFinalAnalysis(finalAnalysis, options?)` — builds/refreshes `finalAnalysis.verdict_v1` from the reconciled final analysis. Envelope fields: `picks` (`row`, `eventId`, `side`, `market`, `line`, optional ensemble signals), `vetoedLegs`, `criticApproved`, `wageringPass`, `contractVersion`, optional `outcome` (`critic_unavailable`, `critic_veto`) and `reasons`.
- `reconcileFinalVerdictAndPicks(finalAnalysis, options?)` — reconciles manager picks/pass/critic state against deterministic vetoes, critic audits, row maps, coverage, and verification outcomes; recomputes components/scorecards when picks change or vetoes apply; rehydrates pick rows; normalizes stakes; syncs `verdict_v1`.
- `warnManagerReconcileMismatch(finalAnalysis, options?, meta?)` — emits `[ManagerReconcile] WARN manager disagreement before rewrite ...` when reconcile would change the manager result.
- `isCriticUnavailablePass(finalAnalysis)` — preserves an honest `critic_unavailable` pass.
- `assertScorecardVerdictConsistency(finalAnalysis)` — checks scorecard/verdict consistency.
- `isGuardedZeroPickShortCircuit(...)` and `buildGuardedZeroPickFinalAnalysis()` (`guardedZeroPickShortCircuit.ts`) — when verdict_v1 is enabled, a1/a2 are healthy and every proposer report has zero picks, skips critic/manager and returns a fail-closed `wageringPass: true` result. This is distinct from the all-disqualified pre-gate zero-call path.

**Terminal shape:** the final path normalizes stakes, attaches structured pass data, and runs `syncVerdictV1WithFinalAnalysis` once more before returning. A live parlay result is expected to be a verified pick ticket (for a 3-leg request, three unique legs with `wageringPass: false`, `criticApproved: true`, `verified: true` on deep runs); a no-play result is `picks: []`, `wageringPass: true`, `pass: true`, `status: 'no_play'`, with `verdict_v1.picks: []` and `verdict_v1.wageringPass: true`. Fail-closed critic outcomes carry `finalOutcome`/`verdict_v1.outcome` (`critic_veto` or `critic_unavailable`).

---

## 9. Persistence and serialization

**Files:** `src/swarm/server/routes/analyze.ts`, `src/swarm/server/routes/helpers.ts`, `src/swarm/engine/runDebugRecord.ts`, `src/swarm/engine/runDebugPersist.ts`, `src/swarm/engine/seatFeedback.ts`, `src/swarm/server/routes/feedback.ts`

1. **HTTP result serialization**
   - `finalizeAnalyzeResult(result, ...)` runs for sync and async analyze runs.
   - `serializeSwarmResult(c, result)` (`routes/helpers.ts`) normalizes `workflowId`, `status`, `degraded`, `tools_called`, safely serializes bigint/circular values, sets `X-Swarm-Contract` from `finalAnalysis.verdict_v1.contractVersion`, and returns JSON.
   - SSE path emits `swarm_stage` frames and a final `swarm_complete` event through `handleSwarmSse` (`streaming.ts`).

2. **In-memory run debug**
   - `recordRunDebugSeat`, `recordRunDebugOutcome`, `recordRunDebugRunToolResults`, `recordRunDebugManifest`, `recordRunDebugLearning` populate `RunDebugRecord` in `runDebugRecord.ts` when `SWARM_RUN_DEBUG=1`.
   - `recordSeatFeedback` / `recordSeatFeedbackOnChange` (`seatFeedback.ts`) write idempotent graded-lesson payloads through `memoryCortex.upsertGradedLesson(...)` when a cortex is present (Qdrant lesson path), with console line `[SeatFeedback] seat=<seat> game=<game> reason=<reason> kind=<kind> source=<source>`.

3. **Optional Supabase debug persistence**
   - In `executeSwarmWorkflow`'s `finally`, `persistRunDebugRecord(workflowId)` runs when `SWARM_RUN_DEBUG=1` and `SWARM_RUN_DEBUG_PERSIST=1`.
   - It scrubs/caps the `RunDebugRecord` (200 KB cap) and POSTs `{ workflow_id, created_at, payload }` to Supabase REST `swarm_run_debug` with upsert merge; it also deletes rows older than 7 days. It is fire-and-forget and never throws.

4. **Delayed outcome feedback**
   - Later grading calls `POST /api/swarm/feedback` (`routes/feedback.ts`), which updates the repository via `repository.persistOutcome(...)` or `repository.recordOutcome(...)` and updates seat/outcome ledgers. This is outside the analyze request path.

---

## Parallel execution and merge points (quick reference)

| Stage | Parallel fan-out | Merge point |
|---|---|---|
| Hop 1 dossier | All game/tool calls via `runWithConcurrencyLimit` (`fetchTwoHopSlateDossier`) | One `UnifiedSlateDossier` entry per game |
| Analyst seats | `runClusterPipeline` executes seats; within a paged seat, `Promise.all` over `pagedSlatePlans` with page-local agents | `mergeScorecardSeatPages` / `mergeCriticScorecardPages` per seat; cluster collects `allAnalystReports` and `clusterDigests` |
| Critic pages | Sequential page loop in `runScorecardCritic` | `mergeCriticScorecardPages` |
| Manager pages | Page planning; manager execution handles pages | `mergeManagerResponses` selects one page decision (exact target-leg preference) |
| Final verdict | Deterministic guards/reconcile | `reconcileFinalVerdictAndPicks` -> `syncVerdictV1WithFinalAnalysis` -> serialized result |
