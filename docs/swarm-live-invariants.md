# Swarm Live-Run Invariants Checklist

Use this checklist to verify one live run from its logs and returned payload. It describes the path on `main` after Stages A-C (`b5c189ff`, `905bab8a`, `3c0e9f76`). The checklist is documentation only and changes no runtime behavior.

Notation for event fields: `events[]` is the run event array on `SwarmWorkflowResult`; `finalAnalysis` is the returned final object; `seat_visibility[]` is the returned per-seat telemetry; `runDebug` is the optional in-memory/Supabase run-debug record when `SWARM_RUN_DEBUG=1`.

## Checklist

- [ ] **1. Every `[seat-shape]` line shows medium or higher thinking.**
  - **Proof in logs/fields:** every provider attempt line matches `[seat-shape] seat=<seat> provider=<provider> model=<model> thinkingLevel=<level> ...`, where `<level>` is `medium`, `high`, or `xhigh`. No `[seat-shape]` or `[seat-budget]` line has `thinkingLevel=low`, `minimal`, or `off`.
  - **Owner files:** `src/swarm/providers/adapter.ts` (`formatSeatShapeLog`), `src/swarm/seatOutputBudget.ts` (`DEFAULT_THINKING_LEVEL = 'medium'`, `resolveSeatThinkingLevel`, `getSeatOutputCap`). Provider callers read the resolved level through `resolveSeatThinkingLevel`.
  - **Pass condition:** scan every `[seat-shape]` line in the run; fail the run if any level is missing, `low`, `minimal`, or `off`. An explicit low override would appear in the line and is a failure.

- [ ] **2. `mkt=XX.X%` is vig-free and two-way pairs sum to 100%.**
  - **Proof in logs/fields:** dossier rows in the `Rows:` field (and the compact dossier in the prompt / `curatedDossier` / run-debug seat text) carry `mkt=XX.X%` on priced R# rows; the percentage comes from `computeVigFreePctByRowId`, not the raw implied price. For each two-way market group (moneyline, spread line, total line), the two opposing `mkt` values sum to `100.0` within rounding (accept e.g. `100.0 ± 0.2`).
  - **Owner files:** `src/swarm/engine/unifiedDossier.ts` (`computeVigFreePctByRowId`, `getVigFreeMarketProbabilitiesByRow`, `annotateRowsWithVigFreeMarketProbability`, `formatCompactDossierRows`, `buildMarketMetricsByRow`).
  - **Pass condition:** every priced row has `mkt`; no pair sums to the taxed overround (e.g. ~104–108%); unpriced rows carry no invented `mkt`.

- [ ] **3. Disqualified games never enter a model prompt; they appear only in the read-only footer.**
  - **Proof in logs/fields:** `events[]` contains an entry with `action: "Pre-Gate Disqualified Games"` and fields `output.disqualified[]`, `output.excludedEventIds[]`, `output.playableGames`. The prompt shows only playable event headers/rows under `Game Slate:` and `Curated Matchup Dossier:`; disqualified event IDs appear only in the single line `Pre-gate footer (read-only): ... not analyzed: <eventId> (<reason>), ...`. If all games are disqualified, the seat result has `status: "no_play"`, zero model calls, and the footer is in `key_risk`/`toolEvidence` (and applied `finalAnalysis.reason`).
  - **Owner files:** `src/swarm/engine/unifiedDossier.ts` (`evaluateGamePreGate`, `partitionSlatePreGate`), `src/swarm/engine/analystExecution.ts` (`createAnalystExecutor` pre-gate filtering and `preGateFooterSection`).
  - **Pass condition:** every ID in `output.excludedEventIds` is absent from the playable `Game Slate:`/dossier sections and present only in the footer; `output.playableGames` equals the number of modeled events.

- [ ] **4. A board with more than 10 playable games shards in parallel, with 10 games or fewer per call.**
  - **Proof in logs/fields:** `seat_visibility[]` for the proposer seat has `fullSlateGames` > 10 and `fullSlateParts` > 1 (planned by `planFullSlatePages`). Provider logs show repeated `[seat-shape] seat=a1` / `seat=a2` lines for the pages; page prompts contain `Full Slate Part i/n`; each page carries at most 10 event IDs (`MAX_REASONING_GAMES_HARD_CAP`). Parallel execution is `Promise.all` over page plans, so page calls overlap in time and complete without one seat’s parallel calls changing another page’s system instruction.
  - **Owner files:** `src/swarm/engine/analystExecution.ts` (`reasoningShardingRequired`, `planFullSlatePages` call, `pageAgentFor`, `Promise.all(pagedSlatePlans.map(...))`), `src/swarm/promptFitPolicy.ts` (`MAX_REASONING_GAMES_PER_CALL = 8`, `MAX_REASONING_GAMES_HARD_CAP = 10`, `planFullSlatePages`, `mergeScorecardSeatPages`), `src/swarm/engine/scorecard.ts` (`runScorecardSeat`).
  - **Pass condition:** for every shard page, count distinct `event_id=` headers ≤ 10; the union of page event IDs equals `output.playableGames`; page results merge into one seat scorecard (`finalAnalysis.scorecards` / analyst report) with no dropped page unless explicitly degraded and surfaced in `degraded[]`.

- [ ] **5. Proposer output needs only `{ row, win_probability, note }`; edge, EV, and Kelly come from code.**
  - **Proof in logs/fields:** raw proposer scorecard JSON (provider output / run-debug `seats.a1.outputDigest`, `seats.a2.outputDigest`) has picks shaped as `{"row":"R#","win_probability":0.xx,"note":"..."}` and does not require `edge`, `ev`, or `kelly`. The resulting analyst report/scorecard carries code-derived fields: `codeEdge`, `codeMetrics.edgePct`, `codeMetrics.evPct`, `codeMetrics.kellyFraction`, and `candidateCombos[].rows` (3-leg combos) from `scorecardToAnalystReport`.
  - **Owner files:** `src/swarm/engine/scorecard.ts` (`scorecardV2`, `renderScorecardInstruction`, `buildScorecardResponseSchema`, `validateScorecard`, `computeCodeEdgeMetrics`, `computeCandidateThreeLegCombos`, `scorecardToAnalystReport`), `src/swarm/engine/unifiedDossier.ts` (`buildMarketMetricsByRow`).
  - **Pass condition:** if a proposer omits `edge` (normal v2), `codeMetrics` is still populated when `win_probability` and row market metrics exist; no prompt asks the model to emit edge/EV/Kelly in v2.

- [ ] **6. Critic and manager are leg-scoped, with the top-4 pass-audit fallback on double `no_play`.**
  - **Proof in logs/fields:** `events[]` contains `action: "Critic Prompt Scoped to Proposed Legs"` with `output: { promptCharsBefore, promptCharsAfter, proposedLegs, proposedRows, boardGames }`, and `action: "Manager Prompt Scoped to Proposed Games"` with `output: { scopedGames, boardGames, scopedEventIds, proposedRows }`. Critic prompts contain only proposed legs, their rows, dossiers, prices, and reasons; critic picks are filtered to `proposedRows`. Manager prompts contain only the scoped board for games with proposed rows (all rows in those scoped games are board context), and manager picks are constrained to Critic-approved rows. On double `no_play` (a1/a2 emit no picks), `proposedRows` / `scopedEventIds` come from the top-4 pass-audit games (`selectTopPassAuditEventIds`, limit 4); critic/manager scope is at most 4 games and their rows.
  - **Owner files:** `src/swarm/engine/criticLegScope.ts` (`buildCriticLegScope`, `isProposerScorecard`, `scopeCriticScorecard`), `src/swarm/engine/scorecardCritic.ts` (`runScorecardCritic` default proposed-leg scope and `useTopPassAuditFallback: true`), `src/swarm/engine/scorecardManager.ts` (`scopeManagerBlackboardToProposedGames`), `src/swarm/engine/unifiedDossier.ts` (`selectTopPassAuditEventIds`).
  - **Pass condition:** critic output rows are a subset of `proposedRows`; manager scorecards/board are limited to `scopedEventIds`; `boardGames` may be larger than `scopedGames`; no non-scoped game reaches the critic/manager prompt except the top-4 fallback when no proposer rows exist. The critic uses the full board only if `criticPromptScope === 'full_board'` is explicitly passed.

- [ ] **7. Manager components are hydrated in code.**
  - **Proof in logs/fields:** raw manager JSON may omit `components` (or return empty `components`); `finalAnalysis.components` is a non-empty array built deterministically by `hydrateManagerComponents`. Typical component IDs are `manager-picks`, `manager-summary`, `manager-scorecards`, or `default-insight-list`; each is an `InsightList` with messages containing the manager’s rows/summary/scorecards.
  - **Owner files:** `src/swarm/parser/managerGuards.ts` (`hydrateManagerComponents`, called by `guardManagerResponse`), invoked from `src/swarm/engine/synthesisPipeline.ts` (`executeManagerSynthesis`) and `src/swarm/engine/verificationPipeline.ts` (`runDeepAnalysisVerification`).
  - **Pass condition:** the final payload has valid `components` even when the manager model returned data fields only; no model call is needed to produce them.

- [ ] **8. A run ends in a verified 3-leg parlay or a verified `wageringPass` `no_play`.**
  - **Proof in logs/fields:** for a 3-leg parlay request, `finalAnalysis` has exactly 3 unique legs in `picks` and `verdict_v1.picks` (three distinct `event_id`s), `wageringPass: false`, `criticApproved: true`, and `verified: true` when deep verification ran; `verdict_v1.contractVersion` is present and serialized as `X-Swarm-Contract`. For a pass, `picks: []`, `pass: true`, `wageringPass: true`, `status: "no_play"`, `verdict_v1.picks: []`, `verdict_v1.wageringPass: true`; fail-closed critic outcomes show `finalOutcome` and/or `verdict_v1.outcome` as `critic_veto` or `critic_unavailable` (and `criticApproved: false`). If the engine rewrote the manager, logs contain `[ManagerReconcile] WARN manager disagreement before rewrite` with `reasonCode=...`, `managerVerdict=...`, `expectedVerdict=...`, `managerPickRows=...`, `expectedPickRows=...`, and `runDebug.finalOutcome`.
  - **Owner files:** `src/swarm/engine/index.ts` (final guard, `syncVerdictV1WithFinalAnalysis`), `src/swarm/engine/verificationPipeline.ts` (`finalAnalysis.verified = true/false`), `src/swarm/tools/criticAudit.ts` (`reconcileFinalVerdictAndPicks`, `warnManagerReconcileMismatch`, `syncVerdictV1WithFinalAnalysis`, `buildVerdictV1FromReconciled`), `src/swarm/engine/guardedZeroPickShortCircuit.ts` (`buildGuardedZeroPickFinalAnalysis`), `src/swarm/server/routes/helpers.ts` (`serializeSwarmResult`).
  - **Pass condition:** reject any terminal result that mixes picks with `wageringPass: true`, leaves stale `verdict_v1.picks` on a pass, returns a 3-leg request without 3 unique verified legs, or has `verified: false` without an explicit pass/fail-closed outcome.

- [ ] **9. No run ends with zero model calls unless pre-gate disqualified every game.**
  - **Proof in logs/fields:** if a run has any playable game, there must be at least one `[seat-shape]` provider line (normally a1 and a2 proposer lines). Zero `[seat-shape]` lines are allowed only when `events[]` has `Pre-Gate Disqualified Games` with `output.playableGames: 0` and all slate games in `output.excludedEventIds`, followed by a deterministic `wageringPass: true` pass (and the guarded zero-pick short-circuit event `Zero-Pick Short-Circuit — Critic and Manager Skipped` appears when that gate applies). A separate empty-pregame-slate short-circuit (`Empty Slate Short-Circuit`, 0 upcoming games) is not a played slate.
  - **Owner files:** `src/swarm/engine/analystExecution.ts` (all-disqualified seat result with zero LLM call), `src/swarm/engine/index.ts` (empty-slate and guarded zero-pick handling), `src/swarm/engine/guardedZeroPickShortCircuit.ts` (`isGuardedZeroPickShortCircuit` requires real a1/a2 model reports).
  - **Pass condition:** zero `[seat-shape]` lines with `playableGames > 0` is a failure; `guardedZeroPickShortCircuit` skipping critic/manager after a1/a2 calls is allowed (those proposer calls are the model calls).

- [ ] **10. Pre-gate zero-call and guarded zero-pick outcomes are fail-closed and labeled.**
  - **Proof in logs/fields:** all-disqualified seat: scorecard `status: "no_play"`, `picks: []`, `key_risk`/`toolEvidence` containing `Pre-gate footer (read-only):`; final pass has `wageringPass: true`, `picks: []`, `status: "no_play"`. Guarded a1/a2 zero-pick: event `Zero-Pick Short-Circuit — Critic and Manager Skipped` with `output: { verdictV1: true, analystSeats: ["a1","a2"], picks: 0, criticCalled: false, managerCalled: false }`.
  - **Owner files:** `src/swarm/engine/analystExecution.ts`, `src/swarm/engine/guardedZeroPickShortCircuit.ts`, `src/swarm/engine/index.ts`.
  - **Pass condition:** every zero-pick run is explicitly marked as a pass (or critic fail-closed outcome), never as a successful empty wager; stale picks never survive in `finalAnalysis.picks` or `verdict_v1.picks`.

## Quick log-to-owner lookup

| Log line, event, or field | Meaning | Owner |
|---|---|---|
| `[seat-shape] seat=... thinkingLevel=<level> ...` | Per-attempt thinking/cap shape | `src/swarm/providers/adapter.ts`, `src/swarm/seatOutputBudget.ts` |
| `[seat-budget] ... thinkingLevel=<level> ...` | Seat budget shape before call | providers (`nvidia.ts`, others) + `seatOutputBudget.ts` |
| `Rows: ... mkt=XX.X%` | Vig-free market probability per priced row | `src/swarm/engine/unifiedDossier.ts` |
| `events[].action = "Pre-Gate Disqualified Games"` | Pre-gate exclusion record | `src/swarm/engine/analystExecution.ts`, `unifiedDossier.ts` |
| `Pre-gate footer (read-only): ...` | Read-only footer for disqualified games | `src/swarm/engine/unifiedDossier.ts` |
| `seat_visibility[].fullSlateParts` / `fullSlateGames` | Page count and total playable games for a seat | `src/swarm/engine/analystExecution.ts` |
| `events[].action = "Critic Prompt Scoped to Proposed Legs"` | Critic leg-scope metrics | `src/swarm/engine/scorecardCritic.ts`, `criticLegScope.ts` |
| `events[].action = "Manager Prompt Scoped to Proposed Games"` | Manager board-scope metrics | `src/swarm/engine/scorecardManager.ts`, `criticLegScope.ts` |
| `finalAnalysis.components[].id = "manager-picks"` etc. | Deterministic manager component hydration | `src/swarm/parser/managerGuards.ts` |
| `finalAnalysis.codeMetrics`, `candidateCombos`, `codeEdge` | Code-computed edge/EV/Kelly and 3-leg combos | `src/swarm/engine/scorecard.ts` |
| `finalAnalysis.verdict_v1` / `X-Swarm-Contract` | Final verdict contract envelope and version header | `src/swarm/tools/criticAudit.ts`, `routes/helpers.ts` |
| `[ManagerReconcile] WARN manager disagreement before rewrite ...` | Manager result changed by deterministic reconcile | `src/swarm/tools/criticAudit.ts` |
| `events[].action = "Zero-Pick Short-Circuit — Critic and Manager Skipped"` | Guarded a1/a2 zero-pick short-circuit | `src/swarm/engine/index.ts`, `guardedZeroPickShortCircuit.ts` |
| `[RunDebugPersist] POST swarm_run_debug status=...` | Optional Supabase debug persistence warning | `src/swarm/engine/runDebugPersist.ts` |
| `[SeatFeedback] seat=... reason=... kind=... source=...` | Graded seat-feedback lesson write | `src/swarm/engine/seatFeedback.ts` |
