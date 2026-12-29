# Seat Wall Clock Budget

Branch `fix/seat-wall-clock-budget` from main `aa2bd415` (#528). Plain constant change only; no model, thinking, output cap, provider timeout, page packing, prompt, retry, env, flag, migration, parlay, or gate change.

- Raise `SEAT_WALL_CLOCK_BUDGET_MS` in `src/swarm/engine/analystExecution.ts` from `300_000` to `380_000` to match the Nvidia per-seat deadlines.
- Regression test in `src/swarm/engine/a2PagePackingAndSeatWallClock.test.ts`: budget equals the Nvidia deadlines, and a seat with a 138,712 ms first page has more than 230,000 ms remaining for its next call.

---

# NVIDIA Lightning Fallback Timeout (B3)

Branch `fix/nvidia-lightning-timeout` from main `05d04ac1` (#524). Plain bug fix only; no flags, roster, thinking, provider profile values, board, pick lists, shortlist, schema, migrations, Qdrant, deploy, or merge.

- B3: a1 NVIDIA Lightning fallback request timeout must use the timeout the caller asked for (seat budget, page window, or run request timeout), bounded by the run deadline, instead of hardcoding 360s.
- a2 Super-VL high thinking reserve audit value: current value is 21,504 (super-vl 6,144 × high 3.5); report only, no reserve or thinking change.
- One regression test in `nvidia.test.ts`; docs updated.

---

# Paging Fit + Failover Schema Fixes (B1, B5)

Branch `fix/paging-fit-failover-schema` from merged main `00e45703` (#523). Plain audit bug fixes only; no change to board context, pick lists, shortlist filters, gate thresholds, roster, thinking levels, provider profile values, schema, migrations, Qdrant writes, deploy, or merge.

- B1 paging fit: `resolveSeatChainFitBounds` takes the fit floor from the primary seat's own profile; `fitSeatContent` uses the target provider's own bounds (chain only when provider is blank), so a smaller fallback never shrinks primary pages and only constrains pages it actually serves.
- B5 failover schema/prompt: build scorecard response schema and prompt limits per target provider on failover via `AgentRunConfig.responseJsonSchemaForProvider`; critic repair prompt omits limits for fallbacks without them; Cohere adapter strips `maxLength`/`maxItems` recursively.
- B5 Gemini truncation: classify truncation before format rejection with its own reason (`max_tokens` / `incomplete_stream`), retry/failover path, and `classifyCallFailure` `max_tokens`; only real status 400 format errors count as format rejection.
- B5 Manager array: wrap a bare JSON array `[...]` as `{ui_title, picks, components, _repaired: true}` before validation.

One branch/PR; regressions cover each fix; docs updated.

---

# Gemini Cross-Repo Audit Fixes (B6, B9, B10)

Branch `fix/gemini-audit-b6-b9-b10` from main `af0b56aa`. Small correctness fixes only; no change to board context, pick lists, shortlist filters, gate thresholds, roster, thinking, schema, migrations, Qdrant writes, deploy, or merge. All fixes keep swarm inputs semantically unchanged except correcting stale-date classification, zero-crossing movement direction, and single-row market percentage.

- B6: route every timestamp-to-slate-date conversion in shadow line freshness through America/Chicago (`chicagoSlateDateFromMs`) and add an evening-CT regression.
- B9: keep explicit same-side spread moves that cross zero in row perspective; mirror only explicit opposite-side or bare one-sided home quotes; add a known move each direction with Critic and engine-veto assertions.
- B10: compute compact vig-free value for a single-row pool from raw implied probability; fix DuelOdds `resolveCitedRow` to return a row only when the token maps to exactly one event, with a regression test, in a separate DuelOdds PR.

---

# Remove Invented Completion-Token Caps

Branch: `freebuff/remove-invented-token-caps` from main `f2f2febec69a6b2c314ed767ae4b487536e565de` (rebased over PRs #442–#446; original base `dce07e6`). Scope: remove swarm-invented completion-token caps; keep real provider limits (Groq prompt chars/TPM, Gemini window, input caps); keep reasoning reserve only where a cap binds; trim lessons then low-priority blocks on real-limit overflow instead of failing seats; add regressions. No merge, deploy, flag, env, migration, or odds pull.

Plan: default completion budget = provider real model max (`getProviderMaxOutputTokens`); explicit caps bounded only by real max; reserve added only when explicit cap binds below real max (clamped); remove `SCORECARD_ANALYST_MAX_TOKENS`, `SCORECARD_CRITIC_MAX_TOKENS`, `getSeatOutputCap` answer/margin budgets, capability `maxOutputTokens`/min/chat/maxCompletion fields, `practicalMaxOutputTokens`, request-policy output defaults/floors, Groq chat/min/gpt-oss caps and <800 skip, NVIDIA super fallback cap, emergency 200, offline reflection 450, shadow scorecard caps. Groq uses real 7,000 TPM remainder. Keep main's `fitLessonSectionToBudget` lesson-first order (`Retrieved N of M`) and replace remaining zero-lesson refusals with low-priority trimming + dropped-block records; no duplicate helper. Audit table and checks in `walkthrough.md` / `task.md`.

## Status
- [x] Audited and implemented on branch; audit table in `walkthrough.md`.
- [x] Regression tests added; lint, build, portable suites pass; full unit has only pre-existing baseline failures.

---

# Complexity Cut 5 — Gate Fixes Implementation Plan

## Base / Branch / Status
- Base: latest merged main `dce07e617ffe953f462a09254662dd899bea83e2` (cut 4 #439 on `e2de9ef`, morning per-game #440, and #441 seat-scope key numbers/reasoning reserve/afternoon base merge). Remote main advanced from `e2de9ef` to `dce07e6` while this plan was open; all gate expressions are unchanged and line references below are from `dce07e6`.
- Plan branch: `plan/cut-5-gate-fixes`; this PR is docs only (`implementation_plan.md`, `task.md`, `walkthrough.md`).
- Implementation: one later code PR from merged main; one commit per gate for independent revert. No flags, env, migrations, deploy, odds pull, persistent writes, or merge.
- Intentional behavior changes that need approval: **Gate 1** (run-deadline budget change) and **Gate 2** (backtest scorecard resolution). Gate 3 is behavior-preserving and needs no approval.

## Cut 5 scope from the audit and cut-plan history
- Audit Section 3 #1 (`AFTERNOON_SEAT_SCOPE` skipped the cluster critic when scoped synthesis could not run) and Section 3 #2 (HTTP routes forced the `scorecardMode` boolean, hiding settings/task defaults) were fixed by #433 (`f969226`): `/stream` and `/analyze` pass `scorecardMode` only when it is a boolean; the cluster critic skip checks `isScorecardMode`; regression tests were added in `scorecardMode.server.test.ts` and `seatScopeCriticFailover.test.ts`.
- Cut 1 already removed `SeatBudget.maxOutTokens` and `getSeatTimeoutBudget`; audit Section 3 #4 and #5 are closed. Cut plan history left cut 5 as the gate cleanup ("remaining seat-scope dead branches").
- Still open on `e2de9ef` and `dce07e6`: the downstream full-board deadline gate, the backtest route's forced boolean, and the duplicated/inert seat-scope gate. One audit residue (`params.anomalyDetection` / `params.workflow` auto-enable) is dropped from cut 5 below.

## Ordered gate items (by real impact on live runs)

### Gate 1 — `isFullBoardPagedRun` ignores resolved scorecard mode (live impact: medium-high)
- **File / function:** `src/swarm/server/runLimits.ts:26-32`, `isFullBoardPagedRun`. Callers: `registerAnalyzeRoutes` in `src/swarm/server/routes/analyze.ts:1115` (`POST /api/swarm/analyze`) and `handleSwarmSse` in `src/swarm/server/streaming.ts:71` (`POST /api/swarm/stream`).
- **Current behavior:** `const scorecard = params?.scorecardMode === true || params?.settings?.scorecardMode === true; return scorecard && count > FULL_BOARD_MANAGER_MAX_GAMES_PER_PAGE;` (board > 7 games). The result is passed to `createRunAbort` (`fullBoard`) -> `readRunDeadlineMs`: 480s `FULL_BOARD_RUN_DEADLINE_MS` instead of 240s `DEFAULT_RUN_DEADLINE_MS`.
- **What is wrong:** #433 made `/analyze` and `/stream` omit `scorecardMode` unless explicitly provided, so `isScorecardMode(params, settings)` can now auto-enable scorecard mode from task/workflow text or anomaly inputs. `isFullBoardPagedRun` still reads only the raw flags, so a >7-game board whose scorecard mode comes from a task such as "Routine batch anomaly detection health check" (or `settings.workflow`) misses the 480s full-board deadline and can hit the 240s default during paged manager synthesis. It also returns true for explicit `scorecardMode: false` plus `settings.scorecardMode: true`, and for `responseSchema: 'morning_judge'` plus settings true, where `isScorecardMode` returns false.
- **Why this order:** only open gate item that can change a live run's outcome (a timeout on large auto-scorecard boards); Gate 2 is offline and Gate 3 is behavior-preserving.
- **Smallest fix:** in `src/swarm/server/runLimits.ts`, import `isScorecardMode` from `../engine/scorecard.ts`; widen the `isFullBoardPagedRun` input type to include the fields `isScorecardMode` reads plus `eventIds` (`task`, `workflow`, `anomalyDetection`, `scorecardMode`, and `settings` including `responseSchema`/`workflow`); replace the raw OR with `const scorecard = isScorecardMode(params, params?.settings);`. Keep the 7-game threshold, deadline constants, and both callers unchanged. No fields added to `SwarmWorkflowParams` or the HTTP contract. No logic moves; lint/build/tests confirm the import graph.
- **Behavior change / approval:** **intentional budget change; needs approval.**
  - 240s -> 480s when scorecard mode is inferred from task/workflow/anomaly inputs on a >7-game board.
  - 480s -> 240s when explicit `scorecardMode: false` overrides `settings.scorecardMode: true`, or when `responseSchema: 'morning_judge'` overrides settings true.
  - All explicit boolean cases without conflicts and all boards <= 7 games are unchanged. Seat order, prompts, and API contracts are unchanged; only the run deadline option changes. This needs approval because cut 5 was restricted to fixes that do not change budgets. If approval is denied, drop Gate 1 and leave the gap documented; do not ship a partial budget change.
- **Tests:** `src/swarm/server/runLimits.test.ts`, existing `classifies only multi-page scorecard boards as full-board paged runs` plus cases: 8 events + anomaly task => true; 8 events + `settings.workflow: 'anomaly'` => true; 7 events + anomaly task => false; 8 events + `scorecardMode: false` + settings true => false; 8 events + `settings: { scorecardMode: true, responseSchema: 'morning_judge' }` => false; existing five cases unchanged. Add one `readRunDeadlineMs({}, { fullBoard: isFullBoardPagedRun({ eventIds: events(8), task: 'Routine batch anomaly detection health check' }) }) === FULL_BOARD_RUN_DEADLINE_MS` assertion to lock the live consequence.

### Gate 2 — Backtest route still forces `scorecardMode` to a boolean (live impact: low)
- **File / function:** `src/swarm/server/routes/analyze.ts:1291`, `registerAnalyzeRoutes`, inline `POST /api/swarm/backtest` handler (per-item `engine.execute` call).
- **Current behavior:** `scorecardMode: (item.scorecardMode ?? body.scorecardMode) === true`. An omitted flag becomes explicit `false`; any non-boolean value also becomes `false`.
- **What is wrong:** same forced-boolean gate #433 fixed in `/stream` and `/analyze`. An explicit `false` (even a synthesized one) reaches `isScorecardMode` at `src/swarm/engine/scorecard.ts:53-65` and blocks `settings.scorecardMode`, task/workflow defaults, and anomaly mode. A backtest with no `scorecardMode` and `settings.scorecardMode: true`, or a task like "Routine batch anomaly detection health check", runs classic instead of scorecard; backtests disagree with live routes after #433.
- **Why this order:** affects only the operator backtest endpoint (`POST /api/swarm/backtest`, sandboxed in-memory cortex), not afternoon/morning live runs or production user traffic. It is still a confirmed open gate item.
- **Smallest fix:** inside the per-item loop, compute `const scorecardMode = item.scorecardMode ?? body.scorecardMode;` and pass `...(typeof scorecardMode === 'boolean' ? { scorecardMode } : {})` instead of line 1291. Keep item-over-body precedence and all other request fields unchanged. No HTTP schema or contract change.
- **Behavior change / approval:** **intentional mode-resolution change for backtests; needs approval.** Explicit boolean (true or false) backtests and classic task/settings cases stay identical. Backtests with an omitted flag (or non-boolean) whose task/settings resolve to scorecard mode now use the scorecard path and prompts instead of classic; this changes backtest prompts/results only. No live route, seat order, budget, or contract changes. Needs approval because it changes behavior on purpose.
- **Tests:** `src/swarm/server/backtest.test.ts`, with local registered mock providers and captured prompts: (1) omitted flag + anomaly task + `settings.scorecardMode` unset => analyst prompt contains `OUTPUT FORMAT (scorecard mode` (fails on `e2de9ef` and `dce07e6`); (2) omitted flag + classic task + `settings.scorecardMode: true` => scorecard prompt; (3) explicit `scorecardMode: false` + `settings.scorecardMode: true` => classic prompt (precedence); (4) explicit `scorecardMode: true` + classic task => scorecard prompt; (5) body false + item true => scorecard, body true + item false => classic; (6) existing 2-game backtest unchanged. Use isolated mocks only; no network, odds, DB, or row writes.

### Gate 3 — Remaining `AFTERNOON_SEAT_SCOPE` dead branches and duplicate gate (live impact: none; gate logic unchanged from `e2de9ef`)
- **Files / functions:**
  - `src/swarm/server/routes/analyze.ts:692` (`/stream` handler) and `:1091` (`/analyze` handler in `registerAnalyzeRoutes`): when `AFTERNOON_SEAT_SCOPE` is on and the run is not morning/seed, routes add `afternoonSeatScope: true` regardless of resolved scorecard mode.
  - `src/swarm/engine/clusterPipeline.ts:730-731`, `runClusterPipeline`: `const seatScopeSkipCritic = Boolean((params as any).afternoonSeatScope) && isScorecardMode(params, settings);` defers the critic (`:737`, deferred event `:844-850`).
  - `src/swarm/engine/index.ts:269` computes `scorecardMode`; `:1483` in `executeSwarmWorkflow` guards scoped synthesis with `blackboard && scorecardMode && params.afternoonSeatScope`; `:1883` deep-analysis guard uses `!(params.afternoonSeatScope && seatScopeCriticSuccess)`.
  - `src/swarm/engine/seatScope.ts:11-16`: only the env flag helper `isAfternoonSeatScopeEnabled`; no shared effective-gate helper. #441 added scoped dossier context in this file and inside the `:1483` branch, but did not change any gate condition.
- **Current behavior:** after #433, critic deferral runs only in scorecard mode, and the scoped synthesis branch needs the scorecard blackboard. On flag-on classic runs the route still sets `afternoonSeatScope: true`, but no scoped pass can run, the critic runs normally, and the raw flag is inert. The effective gate is written with different expressions in the cluster, the scoped branch, and the deep-analysis guard.
- **What is wrong:** audit Section 3 #1 and cut-plan "remaining seat-scope dead branches" residue. The route flag is dead on classic runs, and three gate formulas must stay in sync; a future edit to one can repeat the original critic-skip bug (critic deferred while no scoped pass runs) or skip deep analysis from a raw flag. There is no current wrong live behavior on `dce07e6`; this is a single-owner cleanup, not a live fix.
- **Why this order:** post-#433 behavior is already correct and parity is expected at 0 diffs; no live run changes. Gate 1 and Gate 2 have real observable effects.
- **Smallest fix:** add a behavior-preserving helper to `src/swarm/engine/seatScope.ts`:
  `export function isAfternoonSeatScopeActive(params: { afternoonSeatScope?: boolean } | undefined, scorecardMode: boolean): boolean { return Boolean(params?.afternoonSeatScope) && scorecardMode; }`
  - `clusterPipeline.ts`: import it; replace lines 730-731 with `const seatScopeSkipCritic = isAfternoonSeatScopeActive(params, isScorecardMode(params, settings));`.
  - `engine/index.ts`: import it; after `const scorecardMode = isScorecardMode(params, settings);` compute `const afternoonSeatScopeActive = isAfternoonSeatScopeActive(params, scorecardMode);`; use `else if (blackboard && afternoonSeatScopeActive)` at `:1483` and `!(afternoonSeatScopeActive && seatScopeCriticSuccess)` at `:1883`.
  - Keep route checks at `:692` and `:1091` as the single env/request-intent switch (`AFTERNOON_SEAT_SCOPE` plus morning/seed exclusion). Moving scorecard resolution into routes would duplicate `isScorecardMode` and can drift; request params stay unchanged.
  - No engine prompt, seat order, budget, contract, stage-event, or debug change. `blackboard` exists only in scorecard mode, so removing the duplicate `scorecardMode` test at `:1483` preserves the exact truth table.
- **Behavior change / approval:** **none.** For every combination, `isAfternoonSeatScopeActive(params, scorecardMode)` equals the old effective condition (`Boolean(params.afternoonSeatScope) && scorecardMode`); flag off => false; flag on + scorecard false => false; both true => true. No approval needed.
- **Tests:** `src/swarm/engine/seatScope.test.ts`: add `isAfternoonSeatScopeActive` truth table (flag undefined/false/true x scorecard false/true). `src/swarm/engine/seatScopeCriticFailover.test.ts`: keep existing flag-on explicit-scorecard failover and flag-on no-scorecard normal-critic tests; add flag-on with `scorecardMode` omitted and `settings: { scorecardMode: true }` => critic deferred and scoped synthesis runs (no classic critic call). Existing cluster/engine suites cover the remaining paths.

## Dropped / already closed / elsewhere
- **Already closed by #433 (`f969226`):** primary `AFTERNOON_SEAT_SCOPE` critic-skip bug and forced boolean in `/stream` and `/analyze`; no new changes to those semantics beyond Gate 3 dedupe. **Already removed in cut 1:** `SeatBudget.maxOutTokens` and `getSeatTimeoutBudget`; audit Section 3 #4/#5 closed.
- **Dropped from cut 5 — `params.anomalyDetection` / `params.workflow` auto-enable via HTTP:** `isScorecardMode` (`src/swarm/engine/scorecard.ts:53-65`) reads `params.anomalyDetection === true`, `params.workflow`, and `settings.workflow`. `SwarmWorkflowParams` (`src/swarm/engine/types.ts:33`) declares neither `anomalyDetection` nor `workflow`, and neither HTTP route forwards them; only `settings.workflow` (the sanitizer passes non-secret keys) and task text reach HTTP. The audit's anomaly-detection auto-enable is still unreachable from HTTP. Fixing it means adding request fields to the type and both routes — a contract and behavior change, not gate cleanup. Keep the existing `isScorecardMode` branches for direct engine callers/tests (`src/swarm/engine/scorecard.test.ts:151`); do not delete them. Handle separately only if a new API field is wanted.
- **Elsewhere — retired GitHub active enumerations (audit Section 3 #3):** provider-list cleanup, not a runtime feature gate; not part of cut 5.
- **Dropped — making `AFTERNOON_SEAT_SCOPE` run on classic (non-scorecard) runs:** requires a scoped pass without the scorecard blackboard and changes prompts/seat scope; out of scope and not behavior-preserving. Cut 5 keeps the #433 contract: scoped pass only in scorecard mode.

## Tests and checks (for the implementation PR)
- Changed-path: `npx vitest run src/swarm/server/runLimits.test.ts src/swarm/server/backtest.test.ts src/swarm/server/scorecardMode.server.test.ts src/swarm/engine/seatScope.test.ts src/swarm/engine/seatScopeCriticFailover.test.ts src/swarm/engine/scorecard.test.ts` (new Gate 1/2 cases fail on `e2de9ef` before the fixes and pass after; Gate 3 tests pass before and after).
- Full: `npm test` (record pass/fail against the `dce07e6` baseline; no new failures), `npm run lint`, `npm run build`, `npm run test:portable`, `npm run test:server`; because Gate 1 touches the streaming caller path, also run `npm run test:simulation`, `npm run test:dist`, and `npm run test:cli` as in cut 4.
- Docs-only plan PR: `git diff --check`; no code tests needed for planning.

## Parity plan against `e2de9ef`
- Baseline note: the requested baseline is `e2de9ef`; main has since merged #441 (`dce07e6`), which changes scoped key-number/dossier context and reasoning reserve but leaves every gate condition unchanged. Gate 1 and Gate 2 compare directly against `e2de9ef` because `runLimits.ts` and the backtest gate code are identical in both bases. Gate 3 compares gate truth tables and gate-selection events against `e2de9ef`, and full engine outputs against the direct parent `dce07e6` so #441's already-merged prompt/context changes are not attributed to cut 5. Confirm `git diff e2de9ef..dce07e6` shows no gate-condition changes before implementation.
- Harness: temporary base worktree at `e2de9ef` (`/tmp/cut5-base`) plus branch; local mock providers and isolated in-memory cortex only; no network, DB, odds pull, or persisted rows; fixed scenario IDs/tasks; canonical JSON comparison and SHA-256 for each side; remove worktree and harness before commit.
- Gate 1 parity (`isFullBoardPagedRun` + `readRunDeadlineMs`): cross-product of event counts `{7,8}`, `scorecardMode` `{unset,true,false}`, `settings.scorecardMode` `{unset,true,false}`, tasks `{classic, "Routine batch anomaly detection health check"}`, `settings.workflow` `{unset,"anomaly"}`, `responseSchema` `{unset,"morning_judge"}`. Assert 0 diffs where raw flags and resolved scorecard mode agree; expected intentional diffs only in approved rows: inferred scorecard + 8 events true (old false; 240s -> 480s), explicit false + settings true false (old true; 480s -> 240s), morning_judge + settings true false (old true; 480s -> 240s). Save counts and diff list.
- Gate 2 parity (`POST /api/swarm/backtest` with mock providers): cases explicit true, explicit false, omitted + classic task, omitted + classic task + `settings.scorecardMode: true`, omitted + anomaly task, item override. Compare provider prompt hashes, call order/count, finalAnalysis, events. Expected 0 diffs for explicit booleans/classic; intentional diffs only for omitted/non-boolean cases that newly resolve scorecard true (prompt and finalAnalysis change). Confirm no live endpoint uses the backtest handler.
- Gate 3 parity (`executeSwarmWorkflow` / `runClusterPipeline` stubbed matrix): flag off/on x explicit scorecard `{unset,true,false}` x settings scorecard true x anomaly task x morning_judge responseSchema x morning/seed route gate; compare seat call order, role/model, prompt hashes, events, picks, finalAnalysis, seat_scope_metrics. Expected 0 diffs for all rows; also compare helper truth table to old `Boolean(afternoonSeatScope) && isScorecardMode(...)` on every row (0 mismatches).
- Route contract check (implementation): `/api/swarm/config` and `/api/swarm/capabilities` byte-identical to direct parent `dce07e6` (the requested `e2de9ef` baseline plus #441); model counts equal; health/ready 200; minimal no-odds analyze probe completes and does not enable scorecard unless requested. No flags/env changed.

## Rollback
- Plan PR: close without merge, or revert the docs-only commit if merged; no runtime impact.
- Implementation PR: one commit per gate (Gate 1, Gate 2, Gate 3). Revert only Gate 1 or Gate 2 if its approved behavior is rejected; revert all three to return exactly to `dce07e6`.
- Gate 3 revert restores equivalent logic with identical behavior; Gate 1 revert restores raw-flag deadline selection; Gate 2 revert restores the forced backtest boolean. No migrations, schema, env, flags, or persistent writes; in-memory state resets on restart. Redeploy the reverted commit, then confirm health/ready 200, config/capabilities byte-identical to the prior live capture, model counts equal, and one minimal no-odds probe complete. No merge or deploy in this planning turn.

---

# Complexity Cut 4 — Prompt Fit and Paging Implementation Plan

## Base / Branch / Status
- Base: merged main `20d132b261b86478b5299111b6a49e6a689e9a72` (PR #438, cut 3).
- Plan branch: `plan/cut-4-prompt-fit-paging`; this PR is docs only (this plan plus `task.md` and `walkthrough.md`).
- Implementation: one later code PR (same branch if this plan PR is still open, otherwise a new branch from merged main). No flags, env, migrations, deploy, odds pull, persistent writes, or merge.
- Intentional behavior changes: **none** (see the approval section).

## Goal
Make `src/swarm/promptFitPolicy.ts` the single portable owner of prompt limits, fit checks, trimming, page planning, page prompt composition, and page merging. Existing fit and paging modules and inline copies delegate to it or are deleted. Callers must get the same prompts, pages, fits, drops, errors, and events as `20d132b2`. `src/swarm` must stay free of Node-only APIs.

## New file: `src/swarm/promptFitPolicy.ts`

### 1. Limits, bounds, and prompt-fit checks
Move these APIs and their private helpers with no logic changes unless stated:
- From `src/swarm/context/promptBudget.ts`: `SeatBudget`, `PromptParts`, `seatBudget`, `assemblePrompt`, `assertPromptFits`. Keep `assertPromptFits` exactly as-is: char check only, test throw, production reports-then-toolResults trim.
- From `src/swarm/engine/seatFit.ts`: `SeatFitStrategy`, `SeatFitRecord`, `SeatFitKind`, `SeatContentFitError`, `SeatFitBounds`, `SeatFitPage`, `SeatFitPagingExtras`, `SeatFitRequiredBlock`, `SeatFitPagingInput`, `SeatTrimStep`, `FitSeatContentInput`, `FitSeatContentResult`, `getSeatFitBounds`, `seatContentFits`, `fitSeatContent`; private `classifyPromptBlock`, `fitByTrim`, `unfitBlockDetail`, `fitRequiredBlockPages` (keep required-lesson split and trim order).
- From `src/swarm/agent.ts`: `CriticPromptLimitInfo`, `getCriticPromptLimitInfo`, `resolveCriticPromptLimitCandidates`, `resolveCriticPromptLimitInfo`, `criticPromptFitsProvider`, `CriticPromptFitResult`, `fitCriticPromptToProvider`, `compactCriticPromptForProvider`, `getCompactCriticSystemInstruction`, `fitCriticPayloadToProvider`, and their private markers/chunk classifiers.
- From `src/swarm/engine/fullBoardContext.ts`: `FullBoardLimits`, `resolveCriticBoardLimitCandidates`, `resolveCriticBoardLimits`, `resolveManagerTargetBoardLimits`, `resolveManagerBoardLimits`, `maxBoardOptions`.
- New shared primitives:
  - `promptFitsBounds({ systemInstruction, prompt, bounds, reservedChars })`: the one fit predicate used by `seatContentFits`, manager single-prompt checks, and critic single-prompt checks. It keeps the exact `seatContentFits` formula (system length + prompt length + `reservedChars`, payload token estimate on `system + "\n" + prompt` when token bounds exist). `scorecardManager` passes `reservedChars: 2` on the implementation branch so parity stays exact; `scorecardCritic` passes `0`.
  - `resolveManagerPromptCeiling(provider, modelName, baseMaxChars, systemInstruction)`: moved/replaces `getManagerPromptEffectiveMaxChars`; char ceiling is the minimum of `baseMaxChars`, capability `chatPromptChars`, and capability TPM char room. No standalone `32_000` literal.
  - `resolveManagerTargetBoardLimits` reads only `getModelCapabilities(...).managerPromptChars` and `managerInputTokens`/`tokensPerMinute`.
- Remove `MANAGER_FULL_BOARD_MAX_PROMPT_CHARS` and `MANAGER_FULL_BOARD_GROQ_PROMPT_CHARS`/`INPUT_TOKENS`; their values are already in the capability registry (all current manager prompt caps are 32,000 except Groq 18,000). `resolveManagerTargetBoardLimits` returns registry values directly.

### 2. Trim and seat-fit pipeline
- From `src/swarm/engine/promptTrimmer.ts`: `MemoryClassName`, `PROMPT_TRIM_MARKER`, `MEMORY_CLASS_QUOTA_SHARES`, `MIN_CLUSTER_DIGESTS_KEPT`, `MIN_HISTORICAL_BASELINES_KEPT`, `MEMORY_CLASS_KEEP_MINIMUMS`, `MIN_MEMORY_ITEM_CHARS`, `MIN_DEDUPE_LINE_CHARS`, `MAX_EVIDENCE_LINE_CHARS`, `MIN_ALREADY_CITED_CHARS`, `STALE_LINE_PATTERN`, `MEMORY_CLASS_LABELS`, `PromptSection`, `findPromptSection`, `replacePromptSectionText`, `MemoryClassDrop`, `TrimStep`, `PromptTrimResult`, `PromptTrimOptions`, `trimPromptToLimit` and all private helpers. Preserve line order, markers, scopes, residual logic, memory quota math, and drop log order.
- From `src/swarm/engine/synthesisPipeline.ts`: `TRIM_MARKER` ownership moves to policy; move `trimToolEvidenceToWholeBlocks`, `fitManagerPromptToProviderCeiling`, and the betting prompt trimming body (evidence whole-block trim, `stopBeforeResidual` trim, reports tail trim, final hard cap) into new `fitManagerBettingPromptToCap(input)`. It returns `{ prompt, maxChars, evidenceChars, evidenceDropped, cappedCompiledReports, cappedToolEvidence, toolEvidenceSection }` so the caller updates the same values; `onDropSection` runs at the same points. `getManagerPromptEffectiveMaxChars` becomes `resolveManagerPromptCeiling` in policy.
- From `src/swarm/agent.ts`: make `fitManagerPromptForFallback` and its private evidence-snapshot helpers policy exports (keep private names internal), with the same evidence-loss refusal/error and fit result shape.
- From `src/swarm/lifecycle.ts`: move the inline `trimToBudget` residual callbacks and manager char/token trim loops into new `fitManagerLifecyclePrompt(input)`. It returns fitted `prompt` and `pagePrompts` plus the ordered drop labels/kinds (char ceiling and up to five token loops per prompt/page), preserving `[Previous Verification Critique` and `ALLOWED_PROPOSER_ROWS:` residual handling, `\n[context trimmed]` marker, 300/200/250/30/20/800/1000/0.92 constants, and feedback token target (3800/3600). Lifecycle still calls `recordRunDebugDrop` at the same points.
- From `src/swarm/engine/analystExecution.ts`: move `getProviderChunkLimits` and `fitChunkToProvider` unchanged (keep the existing signature without a model argument and exact budget math).
- From `src/swarm/providers/groq.ts`: move `capGroqPrompt`, `pruneInputHistory`, `groqPromptCharCap` into policy. Default morning cap is derived from capability registry (6,000). Groq output-token math (`computeGroqChatMaxTokens`, `computeGroqScorecardMaxTokens`, `computeGroqMaxTokens`) and request/response handling stay in `groq.ts`, importing policy helpers.
- New critic paging selector: `selectCriticPagePlan(input)` replaces the target/system/relax selection loops in `analystExecution.ts` and `scorecardCritic.ts`. It takes limit candidates in the caller's existing order, system candidates in existing order, and relax flags (`[false, true]` for analyst, `[false]` for scorecard critic), calls the caller's existing page-planning callback, and returns the first non-empty plan with its limits, system, relax flag, and plan. It keeps target skip/filtering, TPM relaxation, single-prompt prefer-fit behavior, and early stop order unchanged.

### 3. Paging and merge pipeline
- Move all of `src/swarm/engine/fullSlatePaging.ts` with private helpers:
  `FULL_SLATE_PAGE_MAX_CALLS`, `FullSlatePagePlan`, `FullSlatePlanInput`, `FullSlatePlanResult`, `countDistinctRowIds`, `rowsWithBoardPrices`, `buildFullBoardEntries`, `TightPageDossierResult`, `formatTightFullSlateDossier`, `planFullSlatePages`, `ScorecardPageMergeInput`, `mergeScorecardSeatPages`, `ClassicPageMergeResult`, `mergeClassicSeatPages`.
- Move all of `src/swarm/engine/fullBoardContext.ts` except the deleted 32k/Groq constants:
  `FullBoardLimits`, `resolveCriticBoardLimitCandidates`, `resolveCriticBoardLimits`, `resolveManagerTargetBoardLimits`, `resolveManagerBoardLimits`, `maxBoardOptions`, `formatFullBoardCompactText`, `pageBoardText`, `FullBoardPagePlanOptions`, `planFullBoardPages`, `CriticScorecardPageMergeInput`, `mergeCriticScorecardPages`, `mergeClassicCriticPages`, `MergeManagerResponsesOptions`, `mergeManagerResponses`, `promptContainsFullBoard`.
- Move manager page planning and composition out of `src/swarm/engine/managerPageDispatch.ts`:
  `ManagerPageBoardSpec`, `ManagerPageComposeInput`, `ManagerPageComposeFn`, `composePagedManagerBoardPrompt`, `buildManagerSystemForTarget`, `ManagerFullBoardPlanRequest`, `ManagerFullBoardPlanResult`, `planManagerFullBoardPages`, new `planManagerFullBoardPageSegment` (from the local `planSegment` in `dispatchManagerPagesByProvider`), plus private `splitHeadersIntoGroups`, `splitTextIntoChunks`, `effectiveManagerLimits`, `managerSystemCandidateOrder`, `systemFitsTarget`, `systemBoardRoomTokens`, `isPlaceholderProvider`, `providerNeedsInlineFrame`.
- Keep `src/swarm/engine/managerPageDispatch.ts` as the provider-aware dispatcher only: `isProviderCapOrTpmFailure`, `isPromptSizeFailure`, `ManagerPageBudgetError`, `ManagerChainExhaustedError`, `MANAGER_PAGE_MAX_DEADLINE_MS`, `MANAGER_PAGE_DEADLINE_RESERVE_MS`, `ManagerPageDispatchInput`, `ManagerPageDispatchResult`, `dispatchManagerPagesByProvider`. It imports page types/planning/composition from policy and uses `planManagerFullBoardPageSegment` for its local re-chunk path. Cut 3 seat-chain resolution, budgets, failover, and event sequence stay unchanged.
- Policy imports must not import `agent.ts`, pipeline modules, or provider adapters. This breaks the current `agent.ts` ↔ `fullBoardContext.ts` and paging-to-agent cycles. Allowed policy dependencies are capability/seat-chain/limiter/model-registry primitives, wire contract constants, and pure/types modules.

## Exact file changes
### New / deleted
- Add `src/swarm/promptFitPolicy.ts`.
- Delete `src/swarm/context/promptBudget.ts`, `src/swarm/engine/promptTrimmer.ts`, `src/swarm/engine/seatFit.ts`, `src/swarm/engine/fullSlatePaging.ts`, `src/swarm/engine/fullBoardContext.ts`. No re-export shims.

### Call-site rewires (production)
- `src/swarm/agent.ts`: remove the moved critic/fallback functions and old imports; import policy. Keep `Agent.run`, seat failover, tool loop, event sequence, and error text unchanged. `resolveCriticPromptLimitCandidates` is no longer exported from `agent.ts`.
- `src/swarm/engine/analystExecution.ts`: import policy for fit/budget/page/selection helpers; replace local `getProviderChunkLimits`/`fitChunkToProvider` and critic target/system/relax loop with policy; keep page calls, tool loops, merges, events, and cut 3 dispatch unchanged.
- `src/swarm/engine/synthesisPipeline.ts`: remove `MANAGER_MAX_PROMPT_CHARS`, `getManagerPromptEffectiveMaxChars`, `trimToolEvidenceToWholeBlocks`, `fitManagerPromptToProviderCeiling`, and inline betting trim/backstop; use policy `resolveManagerPromptCeiling`, `fitManagerBettingPromptToCap`, `planManagerFullBoardPages`, `composePagedManagerBoardPrompt`, `planFullBoardPages`/`promptContainsFullBoard`, and `mergeManagerResponses`. Keep `compileSynthesisPrompt` compression/scoping/memory/header logic and `runManagerSynthesisCall` timeout/abort/execution unchanged.
- `src/swarm/lifecycle.ts`: import policy; replace inline `trimToBudget` and char/token loops with `fitManagerLifecyclePrompt`; structured page dispatch remains in `managerPageDispatch.ts`; page composition/entry building/merges come from policy. Keep retry suffix, events, debug-drop ordering, and verifier budget checks unchanged.
- `src/swarm/engine/scorecardManager.ts`: import policy; replace manual single-manager fit check with `promptFitsBounds` (`reservedChars: 2`) and use policy board limits/paging; remove duplicate page constants/planners; keep render/synthesis/events unchanged.
- `src/swarm/engine/scorecardCritic.ts`: import policy for limits, boards, planning, merges, prompt-fit check; replace its local target × system planning loop with `selectCriticPagePlan`; keep blackboard page filtering, prompt text, system swap, and events unchanged.
- `src/swarm/engine/managerPageDispatch.ts`: import policy; keep dispatch/failover/re-chunk/error classes; replace local planning helpers with policy.
- `src/swarm/engine/blackboard.ts`, `src/swarm/engine/index.ts`, `src/swarm/engine/verificationPipeline.ts`, `src/swarm/engine/seatToolLoop.ts`, `src/swarm/engine/runDebugRecord.ts`: update imports/types to policy (and keep existing behavior).
- `src/swarm/providers/groq.ts`: import `capGroqPrompt`, `pruneInputHistory`, `groqPromptCharCap` from policy; keep token-budget functions and request construction unchanged.

### Importers, scripts, tests, and docs
- Update all direct importers of the deleted modules to `src/swarm/promptFitPolicy.ts` (37 files currently reference them), including:
  - tests: `src/swarm/context/promptBudget.test.ts`, `src/swarm/engine/promptTrimmer.test.ts`, `criticPromptBudget.test.ts`, `dossierCoverageGaps.test.ts`, `fullBoardAllSeats.test.ts`, `l87FullSlatePaging.test.ts`, `leanContext.test.ts`, `managerGuardAndSchemaRegression.test.ts`, `marketFullSlate.test.ts`, `proposerHeaderBudget.test.ts`, `seatChainPolicy.test.ts`, `src/swarm/agent.criticFailover.test.ts`, `src/__repro__/*.repro.test.ts` (the six promptBudget importers plus `wf1795448851648.consolidated.repro.test.ts` and `wf1795898168917.repro.test.ts` for moved manager limit/fit symbols);
  - shadow scripts: `scripts/shadow-swarm/run.ts`, `seatContent.ts`, `seatModelFit.test.ts`, `snapshotContext.test.ts`, `types.ts`; update `scripts/shadow-swarm/README.md` path reference;
  - `scripts/live-verify/checks.ts` and `scripts/live-verify/checks.test.ts`: map the deleted source paths to `src/swarm/promptFitPolicy.ts` in check/path rules so verification still selects prompt-fit checks; keep check expectations equivalent.
- Regenerate the architecture map after the file add/delete (`node scripts/generate-architecture-map.mjs`); update any architecture path references in repo docs.
- Do not change any feature flag, env var, migration, database row, odds call, or deploy config.

## Behavior that must not change
- Every capability-derived limit, budget, bound, char/token threshold, manager 1M context behavior, Groq chat/morning cap, and output-token calculation on `20d132b2`. Current registry values are unchanged (manager char caps 32,000; Groq 18,000/6,000; manager input token caps 8,000 or Groq 5,800; manager total cap 5,800).
- Prompt strings, section headers, markers, line order, dedupe/stale/verbose/cited/memory/residual trim order, memory keep minimums, required-lesson splitting, and manager lifecycle residual block preservation.
- Fit/refit decisions and error types/messages: `SeatContentFitError`, `assertPromptFits` test throw and production report/toolResults truncation, critic compaction refusal/fallback, manager fallback evidence-loss refusal, full-board no-truncation refusal, and page re-chunk behavior.
- Full-board ordering and coverage: every event once in board order, 7 games/page, 64-event cap, 10-page cap, scorecard/classic page merges, round-robin critic picks, manager response merges, `promptContainsFullBoard`, and page prompt envelopes (including placeholder inline frame).
- Critic target/system selection order, dead/limiter skip rules, TPM relax behavior, single-prompt-first/full-board-paging fallback, and cut 3 seat-chain failover/parking/attempt budget in every call path.
- Existing events, output payloads, debug-drop labels, tool loop, and public exports at their new policy path (no shim exports from deleted modules).
- No new global flags, env vars, network calls, or Node-only imports in `src/swarm`.

## Intentional behavior changes for approval
- **None.** Cut 4 is a behavior-preserving consolidation. Removing the two standalone `32_000` manager constants and the Groq cap/prune definitions changes ownership only; the capability registry supplies the same current values. A parity diff outside the explicitly listed `reservedChars: 2` compatibility input is a defect, not an approved change.
- Deliberately excluded from cut 4 (each needs separate approval before implementation if wanted): making `assertPromptFits` token-aware; removing the scorecard-manager `+2` char reserve; passing `model` into `fitChunkToProvider` to change chunk budgets; raising the 1M-context manager full-board cap above the registry's 32,000 chars; changing any seat-chain policy from cut 3.
- Approval needed from Tyler before implementation: confirm **zero intentional behavior changes** (or name any of the excluded changes to include).

## Tests
- New direct unit tests: `src/swarm/promptFitPolicy.test.ts` with moved `promptBudget` cases plus direct `fitSeatContent` coverage (all five strategies, required-lesson paging, trim steps, unfit error) and direct `planFullSlatePages` coverage (full vs compact fields, token cap/relaxation, 7-game pages, multi-page merge, null cases). Add direct tests for `promptFitsBounds` boundaries (`reservedChars` 0 and 2), `resolveManagerPromptCeiling`, `selectCriticPagePlan` order, `fitManagerLifecyclePrompt` residual loops, `fitManagerBettingPromptToCap` whole-block evidence, and `capGroqPrompt`/`pruneInputHistory`.
- Update moved tests to import policy while keeping assertions unchanged: `promptTrimmer.test.ts`, `criticPromptBudget.test.ts`, `criticIntegrity.integration.test.ts` (if it imports moved symbols), `fullBoardAllSeats.test.ts`, `l87FullSlatePaging.test.ts`, `marketFullSlate.test.ts`, `dynamicChunkSizing.test.ts`, `flightRecorder20261204Fixes.test.ts`, `managerFallback.test.ts`, `managerGuardAndSchemaRegression.test.ts`, `dossierCoverageGaps.test.ts`, `proposerHeaderBudget.test.ts`, `leanContext.test.ts`, `seatToolLoop.test.ts`, `seatChainPolicy.test.ts`, `scorecardManager.proposedPicks.test.ts`, `scorecardCritic.test.ts`, `agent.criticFailover.test.ts`, `providers/groq.test.ts`, `providers/groq.resilience.test.ts`, `scripts/shadow-swarm/seatModelFit.test.ts`, `snapshotContext.test.ts`, and the repro files listed above.
- Focused suites during implementation: `npx vitest run src/swarm/promptFitPolicy.test.ts src/swarm/engine/promptTrimmer.test.ts src/swarm/engine/criticPromptBudget.test.ts src/swarm/engine/fullBoardAllSeats.test.ts src/swarm/engine/l87FullSlatePaging.test.ts src/swarm/engine/marketFullSlate.test.ts src/swarm/engine/dynamicChunkSizing.test.ts src/swarm/engine/flightRecorder20261204Fixes.test.ts src/swarm/engine/managerFallback.test.ts src/swarm/engine/managerGuardAndSchemaRegression.test.ts src/swarm/engine/scorecardCritic.test.ts src/swarm/engine/scorecardManager.proposedPicks.test.ts src/swarm/agent.criticFailover.test.ts src/swarm/providers/groq.test.ts src/swarm/providers/groq.resilience.test.ts src/swarm/seatChainPolicy.test.ts scripts/shadow-swarm/seatModelFit.test.ts scripts/shadow-swarm/snapshotContext.test.ts` plus shadow snapshot suites.
- Static/runtime gates: `npm run lint`, `npm run build`, `npm run test:portable`, `npm run test:simulation`, `npm run test:dist`, `npm run test:cli`, `npm run test:server`; run `npm run test:unit` against the cut 3 baseline and report only baseline or load-sensitive failures with reproduction. Confirm `scripts/live-verify/checks.test.ts` passes.
- No new flags/env/migrations; no live deploy in the implementation PR.

## Parity dump against `20d132b2`
- Use a temporary untracked script/fixtures (removed before the implementation commit) with a mode switch: base mode imports the six old modules and old agent/pipeline symbols; new mode imports `promptFitPolicy.ts` and the rewired call sites. Run both on clean worktrees (`20d132b2` and the implementation branch), save canonical sorted JSON to `/tmp/cut4_parity_base.json` and `/tmp/cut4_parity_new.json`, compare by SHA-256 and deep diff, and record scenario counts.
- Scenarios (deterministic seeds; fixed clock/IDs; no network; stub Agent/fetch calls where needed):
  1. **Limits matrix**: every capability profile × seat kind × manager/critic board limit; `SWARM_MANAGER_1M_CONTEXT` off/on; dead/limiter-skipped critic fallbacks; `assertPromptFits` below/at/above char cap in test and production modes (error strings and outputs).
  2. **Trim corpus**: representative manager prompts for every trim stage (duplicate/stale/verbose/cited/memory quota/residual), all scopes, `stopBeforeResidual`, memory minimums, custom log and drop callbacks; compare full prompt, freed chars, steps, drops, kept counts, marker/residual behavior.
  3. **Critic fit**: `fitCriticPromptToProvider`, compact prompt/system swap, and `fitCriticPayloadToProvider` across tight/medium/large providers, structured/legacy/contract prompts and token caps; compare prompts, fit flags, char/token numbers, markers.
  4. **Manager fit**: manager prompt ceiling, whole-block evidence trim, betting trim stages, lifecycle char/token loops with retry suffix and residual blocks, fallback evidence-loss refusal; compare final prompts/pages, drop sequences, debug labels, errors.
  5. **Seat fit**: `fitSeatContent` for all strategies/kinds/bounds, required lesson-block paging, paging extras, trim steps, unfit errors; compare records, pages, dropped blocks, chars.
  6. **Full slate paging**: `planFullSlatePages`, tight dossier formatter, entry builder, row price helper and count helper over 0/1/7/8/20/37/64 events, full/compact fields, token caps, header option limits, scorecard/classic/manager composer callbacks, null/coverage cases; compare every page and result field.
  7. **Full board and manager pages**: `planFullBoardPages`, compact board text, `pageBoardText`, `promptContainsFullBoard`, all three merge families, `buildManagerSystemForTarget`, `planManagerFullBoardPages`, frame-split fallback, compact system order, placeholder inline frame, segment re-chunk planning; compare systems, pages, framed/inline flags, merged picks/degraded fields.
  8. **Critic selection and call paths**: analyst and scorecard critic single-fit vs paging selection across targets/systems/relax/TPM/dead-limiter cases with stub agents; compare selected target/system/plan, calls, prompts, systems, events and results.
  9. **Chunk and Groq**: `getProviderChunkLimits`, `fitChunkToProvider`, `capGroqPrompt`, `pruneInputHistory`, `groqPromptCharCap`, and Groq adapter request/output token computations in chat/scorecard/morning modes with oversized prompts/history; compare exact prompts, caps, token numbers.
  10. **Manager page dispatch**: cut 3 `dispatchManagerPagesByProvider` with stub `runCall`: multi-page compose, prompt-size same-provider re-chunk, provider failover, deadline/error events; compare call sequence, prompts/systems, events, results.
- Expected result: **0 diffs** across all scenarios because no intentional behavior change is approved. Include base/new canonical JSON hashes, scenario/case counts, and exact diff count in the implementation PR. If any diff appears, fix the implementation or stop and request approval before merging; do not waive a baseline difference silently.

## Rollback
- Plan PR: close it or revert the docs commit; no runtime change.
- Implementation PR (if merged or deployed): revert the cut 4 code commit(s) with `git revert`, open/push the revert, and let Render redeploy the prior commit `20d132b2`. No DB migration, flag, env, odds pull, persistent row, or cache cleanup is involved; process restart clears in-memory prompt/paging state. If only one call path regresses, revert the whole cut 4 commit rather than keeping mixed owners.

## Acceptance gates
- Tyler approves zero intentional behavior changes (or names any excluded change to include).
- Implementation files match this plan, deleted modules have no imports, policy has no Node-only or agent/pipeline/adapter imports, and all changed-path tests plus lint/build/required suites pass.
- Parity dump against `20d132b2` has 0 diffs (or only explicitly approved scenarios, documented by name); architecture map and live-verify path rules updated.

---

# Complexity Cut 3 — Seat Chain Policy Implementation Plan

## Base / Branch
- Base: merged main `118c18d075337b2fe18962b36ab3dacf938d6107` (PR #437, cut 2).
- Branch: `plan/cut-3-seat-chain-policy` (plan + implementation in PR #438).
- Implementation: one PR, one branch, with no flags, env, DB migration, deploy, odds pull, persistent writes, or merge. Approved intentional changes: shared 2-failure budget per seat + `provider::model`; consistent Gemini sibling skip in pages/verifier/JSON recovery with `Agent.run` unchanged.

## Goal
One portable module, `src/swarm/seatChainPolicy.ts`, owns seat order, seat attempt/failure budget, run-scoped parking, and sibling skip. Existing chain builders, Agent failover selection, page dispatch, verifier selection, and per-game seats delegate to it. `src/swarm` stays free of Node-only APIs.

## New file and exact functions

### `src/swarm/seatChainPolicy.ts` (new; single owner)
**Policy data (moved, values unchanged)**
- From `engine/managerChain.ts`: `MANAGER_CHAIN`, `DEFAULT_ANALYST_SAFETY_FALLBACKS`.
- From `engine/morningProviders.ts`: `MORNING_POOL_PROVIDERS`, `MORNING_GROQ_JUDGE_MODEL`, `MORNING_NVIDIA_MODEL`, `MORNING_NO_GROQ_SEAT_REPLACEMENTS`, `MORNING_NO_GROQ_JUDGE_REPLACEMENTS`.
- From `engine/seatIndependence.ts`: `SEAT_INDEPENDENCE_ENV`, `MANAGER_1M_CONTEXT_ENV`, `MANAGER_1M_CONTEXT_TOKENS`, `MANAGER_1M_NVIDIA_MODEL`, `MANAGER_1M_FREE_CANDIDATES`, `ROLE_FALLBACK_PROVIDER_PRIORITY`.
- From `morning/perGameBeta.ts`: `PER_GAME_ANALYST_PROVIDER`, `PER_GAME_ANALYST_MODEL`, `PER_GAME_CRITIC_PROVIDER`, `PER_GAME_CRITIC_MODEL`, `PER_GAME_CRITIC_FALLBACK_MODEL`.
- From `engine/analystExecution.ts`: fast JSON recovery backup list (`ANALYST_JSON_BACKUP_CANDIDATES`, including the a1-only Gemini Hydrogen entry rule).
- From `engine/verificationPipeline.ts`: verifier candidate list and deferred `gemini-3.1-flash-lite` rule (`VERIFIER_SEAT_CANDIDATES`).
- New policy constants: `SEAT_CHAIN_FAILURE_BUDGET = 2`, `SEAT_ATTEMPT_BUDGET_DEFAULT = 2`, `SEAT_ATTEMPT_BUDGET_SINGLE = 1`, `SEAT_SIBLING_SKIP_PROVIDERS = ['gemini']` (data, not provider `if` branches).

**Seat order and resolution**
- `spreadContendedFallbacks(list)` (moved).
- `mergeFallbacks(...lists)` (moved).
- `buildManagerChain(defaultAi?, exclude?)` (moved; reads `DEFAULT_PROVIDER_MODELS` from `server/modelsProvider.ts`, never from `agent.ts` to avoid a cycle).
- `buildAnalystPool(providers, settings, rawAgents, defaultAi?, options?)` (moved).
- `getMorningPoolProviders()`, `buildMorningSeatPlan(agents, settings)`, `applyMorningProviderPolicy(agents, settings)` (moved).
- `normalizeProviderModelKey`, `isSeatIndependenceEnabled`, `isManagerLongContextRoutingEnabled`, `isFree1MContextModel`, `getManagerContextTokenCeiling`, `resolveAvailable1MCandidates(settings, defaultAi?, exclude?)`, `classifySeatRole(role?, id?)`, `orderFallbacksForRole(roleKind, fallbacks)`, `applySeatIndependenceGuard(seats)` (moved).
- `resolveSeatTargets(input)`: single entry for `agentResolution.ts`. Inputs include seat/role/kind, primary, explicit/config fallbacks, settings, defaultAi, morning flag, a1/peer flags, flags for 1M and seat independence. It applies morning policy, pool selection, manager/analyst/critic chain assembly, a1 Gemini sibling append order, L42 post-NVIDIA safety, L39b critic Groq 120b preference, peer-model collision filter, a1/a2 diversification, role ordering, seat independence guard, removed/dead/limiter filtering, and returns `{ primary, fallbacks, preserveFallbackOrder, peerPrimaryTargets }`.
- `resolveAgentRuntimeChain(input)`: Agent runtime chain builder. Applies `forceTarget`/`forceTargetChain`, removed-provider tracking, load-balancer score sort when `preserveFallbackOrder` is false, peer-target diversity reorder, and returns `{ targets, removedProviders }` with the same primary-plus-fallbacks shape.
- `resolveAgentTargets(agent, options?)`: primary-plus-fallbacks usable target list for page/seat loops. Replaces local `resolveManagerProviderTargets`; preserves stored order and filters removed/dead/limiter-skipped targets. Used by `managerPageDispatch.ts` and `analystExecution.ts`.
- `resolveAnalystJsonRecoveryTargets(analyst, options)`: ordered JSON-recovery targets using `ANALYST_JSON_BACKUP_CANDIDATES` plus `getFallbacks()`, preserving current peer/dead/limiter/key filters.
- `resolveVerifierSeatTargets(input)`: ordered decoupled-verifier targets using `VERIFIER_SEAT_CANDIDATES`, current pass-1 exclusion, manager-Gemini-503 skip, wait sorting (`zero-wait` then `fast-wait`), base fallback dedupe, and deferred `gemini-3.1-flash-lite` rule.
- `findNextSeatTarget(input)`: scans from an index and returns `{ index, target, model } | null`; checks removed provider, dead model, limiter skip, run-scoped seat parking, optional fit predicate, and optional fast-wait predicate. Replaces the repeated `for (let j = ...)` fallback scans in `agent.ts`, `managerPageDispatch.ts`, and `analystExecution.ts`.
- `selectSeatFailoverTarget(input)`: uses `findNextSeatTarget` plus sibling skip; returns `{ nextIndex, target, model, skipSiblingProviders, skippedCount }`. Agent and page loops use it instead of inline Gemini sibling scans.

**Failure budget, parking, sibling skip, and transition**
- `resolveSeatAttemptBudget({ noRetry, seatKind, role, provider, model })`: returns `1` for `noRetry` or Quant seats on NVIDIA and `2` otherwise (preserves Agent `maxRetries`).
- `createProviderFailureBudget(options?)` (moved from `providers/callExecutor.ts`; default `maxFailures = 2`).
- `getSeatChainState(scope, seat)`, `clearSeatChainState(scope)`: run-scoped WeakMap state per scope and seat; holds the shared failure budget and parked-target map.
- `recordSeatTargetFailure(state, provider, model)`, `parkSeatTarget(scope, seat, provider, model, reason)`, `getSeatTargetParkReason(scope, seat, provider, model)`, `isSeatTargetParked(scope, seat, provider, model)`, `clearSeatTargetParks(scope)`: replaces `seatModelFailures.ts` and manager-page local parking. Keys normalize as `provider::model`.
- `evaluateSeatFailureParking({ seatKind, failure, capOrTpm, failures, maxFailures })`: returns `{ parkNow, reason }`; parks `max_tokens`/`empty_completion` immediately for every seat, `capOrTpm` immediately for manager pages, and other failures when `failures >= maxFailures` (default 2).
- `shouldSkipSiblingTargets({ provider, failure, hasNonSiblingFallback, projectWideSiblingFailure })`: uses `SEAT_SIBLING_SKIP_PROVIDERS`; returns true for Gemini timeout with a usable non-Gemini fallback or project-wide Gemini failure; false for model-specific 503/500/404/per-model 429.
- `decideCallTransition(input)` (moved from `providers/callExecutor.ts` with the same `CallTransitionDecision`/`CallTransitionReason` shape): delegates sibling skip to `shouldSkipSiblingTargets` and park eligibility to the policy; `callExecutor.ts` keeps `resolveCallPolicy`, `executeProviderCall`, `classifyCallFailure`, retry/backoff, and `MAX_CALL_ATTEMPTS`.

## Call sites merged into the policy
- `src/swarm/engine/agentResolution.ts`: `resolveSwarmAgents` and local helpers `normalizeFallbackList`, `appendUniqueFallbacks`, `makeServerSafetyCredential`, `preferRosterGroqCriticFallback`; replace all chain blocks with `resolveSeatTargets`. Keep key validation, Agent construction, experiment routing, and morning switch.
- `src/swarm/engine/managerChain.ts`, `src/swarm/engine/morningProviders.ts`, `src/swarm/engine/seatIndependence.ts`: move definitions, rewrite imports, delete files in the same PR; no compatibility shim.
- `src/swarm/seatModelFailures.ts`: delete after `agent.ts` and `analystThinkingBudget.test.ts` import parking helpers from `seatChainPolicy.ts`.
- `src/swarm/agent.ts`: replace target-chain assembly (removed filter, fallback score sort, peer filter, diversity reorder, forced chain), `hasHealthyFastAlternative` scan, dead-model/precheck/billing/budget/failover next-target loops, skip-Gemini loops, `getSeatModelFailure`/`isSeatModelFailed`/`markSeatModelFailed`, `maxRetries` calculation, and `decideCallTransition` import. Keep the per-call attempt loop, prompt fit, cache, limiter calls/cooldowns, timeout/seat diagnostics, events, and capacity exhaustion reporting.
- `src/swarm/engine/managerPageDispatch.ts`: remove local `resolveManagerProviderTargets`, local `failureBudget`, and manual `capOrTpm` park/record logic; use `resolveAgentTargets`, `getSeatChainState`, `recordSeatTargetFailure`, `evaluateSeatFailureParking`/`parkSeatTarget`, and `findNextSeatTarget`/`selectSeatFailoverTarget`. Keep page planning, per-target re-chunking, shared/page deadlines, event names/outputs, `ManagerPageBudgetError`, and `ManagerChainExhaustedError`.
- `src/swarm/engine/analystExecution.ts`: `callSeatPageWithFailover` uses `resolveAgentTargets`; inline `fastJsonBackups` list uses `resolveAnalystJsonRecoveryTargets`; fallback candidate loops use `findNextSeatTarget`. Keep page loops, scorecard/classic paths, prompt fit, and response parsing.
- `src/swarm/engine/verificationPipeline.ts`: `selectDecoupledVerifierAgent` uses `resolveVerifierSeatTargets`; keep wait checks, pass-1 detection, agent construction, and `Verifier Bucket Decoupled` event.
- `src/swarm/morning/perGameBeta.ts`: import per-game constants/fallback list from policy; `defaultRunSeat` builds the critic fallback chain from policy; keep missing-key, `providerWideBlockFromError`, and per-game report behavior.
- `src/swarm/engine/synthesisPipeline.ts`: import `getManagerContextTokenCeiling`, `isFree1MContextModel`, `isManagerLongContextRoutingEnabled` from `seatChainPolicy.ts`.
- `src/swarm/providers/callExecutor.ts`: remove transition, failure-budget, parking, and sibling-skip exports; keep single-call executor and classifier. Update `agent.ts` and tests to import `decideCallTransition`, `createProviderFailureBudget`, and `CallFailure` types from the policy module as appropriate.
- Update all direct importers/tests: `engine/managerChain.test.ts`, `engine/managerFallback.test.ts`, `engine/morningProviders.test.ts`, `engine/morningNoGroqPrimary.test.ts`, `engine/seatIndependence.test.ts`, `engine/fullBoardAllSeats.test.ts`, `agent.fallbackOrder.test.ts`, `agent.diversity.test.ts`, `l42AnalystDeadlineRecovery.test.ts`, `l88RouterDefaults.test.ts`, `providers/mistralRemoved.test.ts`, `scripts/shadow-swarm/README.md` if referenced, `docs/FREE_PROVIDER_REFERENCE.md`, and the four `src/__repro__` files that import `MANAGER_CHAIN`/`buildManagerChain`.

## Behavior that must stay the same
- Exact tables and order: `MANAGER_CHAIN` order (Cloudflare Llama, Groq 120b, Groq 20b, NVIDIA Lightning, Gemini 3.5 Flash-Lite, Cohere, Groq Qwen), chat analyst pool and safety fallbacks, a1 Gemini sibling append order, a2 Cloudflare-first diversification, L42 post-NVIDIA safety chain, L39b critic Groq 120b preference, morning pool/replacement order (Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Gemini -> Groq), 1M manager candidates, role priorities, per-game analyst/critic models, JSON recovery and verifier candidate order.
- Existing filters: removed providers, dead models, limiter cooldowns/skip reasons, `seat_content_unfit_for_model` stop, manager fallback evidence-loss refusal, prompt fit, explicit fallback priority, `forceTarget`/`forceTargetChain`, peer-model filtering, `preserveFallbackOrder`, load-balancer scoring when not preserved, and `disableFallback`.
- Events and errors unchanged: `Provider Skipped`, `Provider Failover Triggered`, `Seat Attempt`, `Seat Model Skipped for Run`, `Provider Chain Exhausted`, `Failed execution`, `diversity_degraded`, manager page `Manager Page Re-chunk for Next Provider` / `Manager Page Provider Failover` / deadline guard, `no_remaining_provider`, `all_providers_exhausted`, provider failure arrays, and error message shapes.
- Call/retry behavior from cut 2 unchanged: max two HTTP attempts per call in `callExecutor`, validation retries, timeout/429/503/format/alias policy, no model cooldown on timeout, project-wide Gemini cooldown, billing/auth behavior, and seat deadlines/timeouts.
- Per-seat attempt budgets: default 2 logical attempts; 1 for `noRetry` or Quant on NVIDIA; cap failures (`MAX_TOKENS`/`EMPTY_COMPLETION`) park immediately; manager cap/TPM failures still park immediately; manager page shared budget stays 2 per target key.
- Sibling skip rules for existing Agent paths stay identical: Gemini timeout with a usable non-Gemini fallback skips all Gemini siblings in one hop; project-wide Gemini failure skips siblings; model-specific 503/500/404/per-model 429 still tries Gemini siblings; non-Gemini chains unaffected.

## Intentional behavior changes
1. **Shared seat failure budget:** the run-scoped budget (2 failures per seat + `provider::model`) moves into the policy and is shared across repeated seat calls (Agent run, analyst/critic pages, verifier/JSON recovery pages, manager pages). Previously only manager page dispatch shared this budget; Agent only parked `MAX_TOKENS`/`EMPTY_COMPLETION`. A generic target failing twice on the same seat now parks for the rest of that seat run instead of being retried on a later page.
2. **Consistent sibling skip:** every seat-chain caller uses `shouldSkipSiblingTargets`/`selectSeatFailoverTarget`. Manager page dispatch, analyst page failover, and verifier/JSON recovery now skip remaining Gemini siblings after a Gemini timeout (when a usable non-Gemini fallback exists) or project-wide Gemini failure. `Agent.run` behavior is unchanged.
3. **One module/old files removed:** `managerChain.ts`, `morningProviders.ts`, `seatIndependence.ts`, and `seatModelFailures.ts` are deleted after import rewrites; no compatibility shims. Function/constant names are exported from `seatChainPolicy.ts`.
4. **No intended seat-order changes:** every target-order difference in the parity dump is a defect to fix before merge. Expected parity diffs are limited to category 1/2 scenarios (repeated seat failure parking and new sibling-skip call sites).

## Tests
- New `src/swarm/seatChainPolicy.test.ts`: move `decideCallTransition` and `createProviderFailureBudget` coverage from `providers/callExecutor.test.ts`; add exact chain snapshots for manager, chat a1/a2, critic, morning, verifier, JSON recovery, per-game seats, 1M routing, and seat independence; failure budget 2 and per-seat isolation; parking (cap immediate, generic after 2, manager cap/TPM immediate, reset); sibling-skip matrix (Gemini timeout/project-wide vs model-specific 503/500/404/429); `findNextSeatTarget` / `selectSeatFailoverTarget`; attempt budget 2/1 for `noRetry`/Quant NVIDIA.
- Update `src/swarm/providers/callExecutor.test.ts` to keep only single-call retry/classification/executor tests; update imports in all direct chain/parking tests.
- Add regressions: repeated seat call parks target after 2 failures and does not retry a third time; other seat still uses target; sibling skip lands directly on first non-Gemini target; manager page timeout skips Gemini sibling and parks target after 2 page failures; manager page cap/TPM immediate park remains; Agent still makes at most 2 logical attempts per target and 2 HTTP attempts; `noRetry`/Quant NVIDIA remain 1.
- Update affected suites: `engine/managerChain.test.ts`, `engine/managerFallback.test.ts`, `engine/morningProviders.test.ts`, `engine/morningNoGroqPrimary.test.ts`, `engine/seatIndependence.test.ts`, `engine/fullBoardAllSeats.test.ts`, `engine/seatScopeCriticFailover.test.ts`, `agent.fallbackOrder.test.ts`, `agent.diversity.test.ts`, `agent.criticFailover.test.ts`, `l42AnalystDeadlineRecovery.test.ts`, `analystThinkingBudget.test.ts`, `l88RouterDefaults.test.ts`, `providers/mistralRemoved.test.ts`, `providers/providerQuotaDeadRoutes.test.ts`, `morning/perGameBeta.test.ts`, `server/morningScope.test.ts`, and `src/__repro__` files that import chain constants.
- Checks: focused changed-path suites, `npm run test:unit` compared with the `118c18d` baseline, `npm run lint`, `npm run build`, non-unit suites (`test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server`), and `node scripts/generate-architecture-map.mjs` after file deletes/renames.

## Parity Check
- Local pre/post dump in a throwaway worktree at `118c18d` vs the cut 3 branch (stubbed providers/limiter/model catalog; no network, DB, or paid calls):
  1. Chain-resolution matrix for manager/critic/a1/a2, morning, per-game analyst/critic, verifier, JSON recovery, explicit fallbacks, forced targets, peer targets, seat-independence flag on/off, 1M flag on/off, missing keys, dead models, removed providers, and limiter skips/cooldowns. Compare primary, fallback order, preserve flag, and peer targets.
  2. Runtime transition matrix for 429, 503, timeout, project-wide Gemini failure, model-specific Gemini error, fit, MAX_TOKENS, EMPTY_COMPLETION, parse failure, auth/billing, abort, and two-failure sequences across Gemini sibling + non-Gemini chains. Compare chosen next index/target, skip/park decisions, failure counts, events, and final error.
- Exact match required for all order/output/event fields except the two intentional changes above. Record counts and the exact diff list in `walkthrough.md`; remove the scratch script and worktree before commit.
- Live read-only check after implementation (separate turn, when deployed): `/api/health`, `/api/ready`, `/api/swarm/config`, `/api/swarm/capabilities`, six `/api/swarm/models?provider=...`; no POST or row writes.

## Rollback
- One PR, no migrations, flags, env vars, or persistent writes. Revert the cut 3 commit(s) and restart the process so in-memory limiter/seat-chain state resets; no data cleanup needed. Re-deploying `118c18d` restores prior behavior.

---

# Complexity Cut 2 — Single Call Executor Implementation Plan

## Base / Branch
- Base: `main` `b985284f5e480a60d5a587aa2daac3a1a2c59797` (PR #436 merged).
- Plan branch: `plan/cut-2-single-call-executor` (this plan only).
- Implementation: one PR, one branch, no flags, deploy, DB migration, env var, odds pull, or persistent writes.

## Scope
1. New `src/swarm/providers/callExecutor.ts` is the single owner of per-call attempt policy, retry loop, failure classification, and provider transition decisions.
   - `resolveCallPolicy(input)`: returns one policy per call — `maxAttempts` (2; 1 for `noRetry` or billing preflight), timeout-retry flag (Gemini on; NVIDIA from existing `retryOnTimeout`; other OpenAI-compatible off), format-downgrade mode, 429 short retry (`retry-after` > 0 and <= 8000ms + 200–800ms jitter), transient 503/500 retry (1000ms fixed; Gemini `computeGemini503JitterMs()` 1200–2000ms), OpenRouter Nvidia-404 alias (`openrouter/free`), and backoff values.
   - `executeProviderCall<T>({ options, policy, attempt })`: runs at most two HTTP attempts total for one logical call; calls `attempt(directive)` for each attempt, catches the final-shape error, classifies it, decides one retry/backoff/directive, and throws the final error unchanged when exhausted. Timeout reporting uses the existing `reportAdapterTimeoutAttempt` boundary once per timed-out attempt; `onHeaders` still runs per response; abort stops immediately.
   - `classifyCallFailure(error, context)`: one shared failure classifier for retry, timeout, 429/capacity/quota, 503/5xx transient, format rejection, alias eligible, bad output, MAX_TOKENS/EMPTY_COMPLETION, billing/auth, fatal, abort, fit.
   - `decideCallTransition({ failure, attempt, hasNextProvider, backupReady, disableFallback, ... })`: one policy decision for retry same target (validation only), failover to next provider, skip Gemini siblings after timeout, stop, and parking/cooldown eligibility. Agent still emits the existing events/diagnostics and selects the actual fallback target.
   - `createProviderFailureBudget({ maxFailures = 2 })`: shared parked-target budget for manager page dispatch.
2. `src/swarm/providers/baseOpenAi.ts`: keep `executeOpenAiCompatibleChat` public signature. Split the current body into a single-attempt `runOpenAiCompatibleAttempt` and wrap it with `executeProviderCall`. Remove timeout retry from `attemptFetch`, the 400 schema/format downgrade retry branches, and the 429 short retry block; return/throw typed retry hints (`response_format` next mode, alias swap, retry-after metadata) instead. Keep request bodies, headers, tool salvage, empty/MAX_TOKENS parsing, error messages, status fields, telemetry, and `onRequest`/`onHeaders`/`onTimeoutAttempt` hooks unchanged.
3. `src/swarm/providers/gemini.ts`: keep `GeminiAdapter.call` signature. Extract a single-attempt `runGeminiAttempt` (request config, `generateContent` timeout/abort race, MAX_TOKENS parsing) and wrap it with `executeProviderCall`. Remove format rejection retry, timeout retry, and 429 retry blocks; keep Gemini config shaping and error wrapping unchanged. `retryAttempted`/`reason='timeout'`/`adapterTimeoutReported` markers are set by the executor when applicable.
4. `src/swarm/providers/openrouter.ts`: remove the Nvidia-404 try/catch alias retry and `callWith` retry loop; pass `aliasFallbackModel: 'openrouter/free'` and the same 404 + `/nvidia/i` matcher in the call policy. `OpenRouterAdapter.call` keeps key validation and request config.
5. `src/swarm/providers/limiter.ts`: remove the 503/500/Gemini-transient retry loop (`retried503`, `while`, backoff/sleep, `skip503Retry` decision) from `ProviderLimiter.run`. Keep slot acquisition, TPM wait, quota reservation, success/failure/cooldown/breaker recording, and token log. `run` executes `fn()` once; official adapters retry inside `executeProviderCall`. Pure classification helpers/constants stay importable for compatibility.
6. `src/swarm/agent.ts`: keep validation retries (one schema-validation retry, one truncated-JSON retry, up to two logical attempts) but remove transport retry ownership: drop `canRetryGeminiTimeout`/`geminiTimeoutRetryUsed`, drop same-target transport retry/backoff (`2000 * 2^(attempt-1)`), and send every transport failure through `classifyCallFailure` + `decideCallTransition`. Keep failover target selection, timeout no-cooldown rule, Gemini sibling skip, model park events, capacity accounting, Seat Attempt diagnostics, and cache behavior. `noRetry` now limits the whole call to one HTTP attempt.
7. `src/swarm/engine/managerPageDispatch.ts`: replace local `maxFailuresPerProvider = 2` and cap/TPM exclusion classification with `createProviderFailureBudget` + `classifyCallFailure`; keep page planning, per-target re-chunking, `runCall`, and deadline guards. `runManagerSynthesisCall` in `synthesisPipeline.ts` and lifecycle callers stay unchanged.
8. Billing preflight (`providers/billingEligibility.ts`) needs no code change: `adapter.preflightBilling` still calls `adapter.call`, which now routes through `executeProviderCall`; policy sees `role === 'billing-preflight'` and makes one HTTP attempt with no transport retries.

## Call sites merged into one executor
- `baseOpenAi.executeOpenAiCompatibleChat`: timeout retry (`attemptFetch`), 400 schema/format downgrade retries, 429 retry.
- `gemini.GeminiAdapter.call`: format retry, timeout retry, 429 retry.
- `openrouter.OpenRouterAdapter.call`: Nvidia-404 alias retry.
- `limiter.ProviderLimiter.run`: 503/500/Gemini-transient retry loop and backoff.
- `agent.Agent.run`: same-target transport retry loop, Gemini timeout retry branch, timeout/transport backoff, and scattered failover/park/stop conditions.
- `engine/managerPageDispatch.dispatchManagerPagesByProvider`: per-provider failure budget (`maxFailuresPerProvider = 2`).

## Behavior that stays the same
- Capability/timeout/output-cap values from cut 1 `capabilityRegistry.ts` and all provider capability profiles are unchanged.
- Request construction, headers, model IDs, `response_format` initial shapes, Gemini config shaping, tool filtering, tool_use_failed salvage, response sanitization/parsing, token telemetry, and error message/status shapes stay the same for unchanged paths.
- Retry eligibility and timing stay the same where a retry exists: NVIDIA `retryOnTimeout` matrix (Ultra/manager/slow or non-quant non-Super-fallback; quant a1, Super fallback, and billing preflight single attempt), Gemini timeout once with same bounded timeout, 429 `retry-after` <= 8000ms + 200–800ms jitter, Gemini 503 jitter 1200–2000ms, non-Gemini 503 backoff 1000ms, format downgrades strict schema -> `json_object` / `json_object` -> none / Gemini without `responseMimeType`+`responseSchema`, OpenRouter Nvidia-404 -> `openrouter/free`.
- Never retried: bad output/parse failures, MAX_TOKENS/EMPTY_COMPLETION cap failures, billing/auth 401/402/403 and zero-limit 429, aborted runs, fit/limiter skips.
- Limiter slot stays held while the adapter executor retries; breaker/cooldown records after the final outcome; circuit opens after final failure; token log records once on success.
- Seat timeout budgets, page deadlines, timeout diagnostics (`onTimeoutAttempt`, `adapterTimeoutReported`, timeout summary), failover events, Gemini sibling skip after timeout, no model cooldown on timeout, model parking on MAX_TOKENS/EMPTY_COMPLETION, manager failure budget 2, and target ordering stay the same.
- Public adapter signatures, `ProviderAdapter` interface, and `ProviderRegistry` test mocks stay compatible.

## Intentional behavior changes (single retry owner)
- One logical call gets at most two HTTP attempts total. The first retry-eligible failure consumes the only retry; combined failures (for example format rejection then timeout, 503 then timeout, 429 then 503) stop after attempt 2 instead of 3–4. Strict schema -> `json_object` still works in 2 attempts; if both schema and `json_object` are rejected, the second 400 is final instead of a third no-format request.
- Agent no longer retries transport failures or sleeps `2s/4s` on the same target after timeout/429/503/5xx; failover is immediate or the target stops. Schema-validation and truncated-JSON validation retries remain (up to two logical calls).
- 503/500/Gemini-transient retry moves from limiter to the adapter executor. Limiter quota/stats count one logical call per target instead of double-counting the 503 retry (non-503 retries were already inside the adapter); custom/mock adapters bypassing real adapters no longer get limiter 503 retry.
- `noRetry` and billing preflight produce one HTTP attempt for every adapter (previously NVIDIA preflight was single but Gemini timeout/format retries could still run; `noRetry` did not suppress adapter-internal retries).
- When an internal retry itself fails with a different error, the second error is surfaced unchanged rather than falling through to the first response; error messages/fields still match the adapter format.
- Retire `skip503Retry` from limiter's production path (only one test used it; no production caller); transient retry is controlled by the executor policy instead.

## Included mechanical cleanup (second commit in same PR)
- Remove cut 1 re-export shims `src/swarm/modelCapabilities.ts` and `src/swarm/seatOutputBudget.ts`; rewrite imports in `agent.ts`, `engine/{analystExecution,clusterPipeline,fastPath,fullBoardContext,managerChain,seatFit,seatIndependence,seatToolLoop,synthesisPipeline}.ts`, `lifecycle.ts`, `loadBalancer/specialistAffinityRouter.ts`, `profiler/columnarSketcher.ts`, and tests `analystThinkingBudget.test.ts`, `capabilityRegistry.test.ts`, `providerQuotaDeadRoutes.test.ts` to `capabilityRegistry.ts`; drop the two shim-identity assertions and update `scripts/shadow-swarm/README.md` path.
- Out of scope for this PR: credential-resolution switches (`engine/utils.ts:resolveProvider`, `modelsProvider.keyFor`, `liveModels` env reads). Keep that cleanup separate.

## Tests
- New `src/swarm/providers/callExecutor.test.ts`: max two HTTP attempts per logical call; combined failure sequences; timeout eligibility matrix; 429 short/long/billing/zero-limit; 503/500/Gemini delay and no-retry cases; format downgrade paths and final second 400; OpenRouter alias once; timeout hook once per timed-out attempt; abort; `decideCallTransition` failover/park/skip/stop; failure budget 2.
- Update existing suites: `providers/limiter.test.ts` (503 retry moves out of limiter; accounting/circuit), `agent.fallbackOrder.test.ts` (`skip503Retry` limiter test), `l42AnalystDeadlineRecovery.test.ts` (Gemini retry test drives real adapter/executor; remove Agent-only timeout retry expectations; keep failover/sibling-skip/deadline tests), `agent.attemptDiagnostics.test.ts` (2 fetch attempts and 2 Seat Attempt events stay), `providers/gemini.test.ts`, `providers/nvidia.test.ts`, `providers/openrouter.alias.test.ts`, `providers/groq.resilience.test.ts`, `providers/providerBillingEligibility.test.ts` (preflight single attempt/no transient retry), `providers/providerQuotaDeadRoutes.test.ts`, `agent.criticFailover.test.ts`, `engine/seatScopeCriticFailover.test.ts`, `engine/fullBoardAllSeats.test.ts` (manager failure budget/failover), `engine/managerFallback.test.ts`, `engine/toolJsonTimeoutQdrant.test.ts`.
- Add regression that one provider target gets at most two HTTP attempts on a transport failure path (no nested Agent+adapter retry), and a manager page test that a provider is failed over after two page failures.

## Parity Check
- Local pre/post dump against base `b985284` with stubbed fetch/Google SDK (no network, no DB, no paid calls): compare per-attempt request bodies/headers/directives, attempt counts and backoff delays, final error message/status/fields, timeout hook payloads, and transition outputs across all six providers and the failure matrix above. Only the intentional behavior changes above may differ.
- Focused changed-path suites, `npm run lint` (`tsc --noEmit`), `npm run build`, and non-unit suites (`portable`, `simulation`, `dist`, `cli`, `server`); compare `npm run test:unit` against the known 13 baseline files if needed.
- Live read-only parity after deploy (when `SWARM_APP_TOKEN` is available): `GET /api/health`, `/api/ready`, `/api/swarm/config`, `/api/swarm/capabilities`, `/api/swarm/models?provider=...` for gemini, groq, openrouter, cohere, cloudflare, nvidia; compare with cut 1 live values/baseline; no POST, no row writes.

## Rollback
- One PR, no migrations, flags, env vars, or persistent writes. Revert the PR commit(s) (executor + shim cleanup) and restart the process so in-memory limiter/cooldown/breaker state resets; no data cleanup is needed. Re-deploying `b985284` restores the previous behavior.

---

# Complexity Cut 1 — Capability Registry Implementation Plan

## Base / Branch
- Base: `main` `e2a96a8` (PR #435 merged)
- Branch: `refactor/cut-1-capability-registry`
- No flags, deploy, merge, DB migration, env var, or persistent writes.

## Scope
1. `src/swarm/capabilityRegistry.ts` owns provider capability defaults, model overrides, ordered output profiles, daily reset boundaries, seat runtime budgets/deadlines, adapter request policies (default timeout/max output, Gemini proposer/probe/floor, Groq legacy clamp, NVIDIA timeouts/fallbacks), `PROVIDER_CALL_DEADLINES` (mutable for tests), `DEFAULT_PROVIDER_CALL_TIMEOUT_MS`, offline deadlines, and run reserves.
2. `src/swarm/modelCapabilities.ts` and `src/swarm/seatOutputBudget.ts` become re-export shims (old import paths stay for cut 2).
3. Adapters (`gemini`, `groq`, `nvidia`, `cloudflare`, `cohere`, `openrouter`, `github`), `limiter.ts`, `agent.ts`, `promptBudget.ts`, and `seatToolLoop.ts` read numeric policies from the registry. Provider-metadata lists and seat role predicates are unchanged.
4. Removed: `SeatTimeoutBudget`/`getSeatTimeoutBudget` and `SeatBudget.maxOutTokens`. Shadow callers compute page-aware timeout from `seatTimeoutBaseMs`/`seatTimeoutPerPageMs` with the same math.

## Parity Tests
- `src/swarm/capabilityRegistry.test.ts`: provider limits/order, capability defaults and overrides, inert nvidia provider-prefixed override, normalization/fallback, limiter maps, output profile order, seat budgets/classes/caps, request policies, provider/offline/run deadlines, mutable deadline map, daily reset math, shim identity, removed exports.
- Updated `context/promptBudget.test.ts` and `engine/toolJsonTimeoutQdrant.test.ts`; shadow `run.ts` and `seatModelFit.test.ts` timeout helper keeps the same math.

## Rollback
- Single PR; no migrations, flags, env vars, or persistent writes. Revert the PR commit and restart the process so in-memory limiter/registry caches reset; no data cleanup is needed.

---

# PR #432 Follow-up — Implementation Plan

## Base / Branch
- Branch: `fix/morning-resilience-critic-timeouts` (PR #432)
- No new board pull, no odds pulls, no env/flag/DB changes.

## Changes
1. Game-filtered retry: `MorningSlateOptions.eventIds`, route `POST /api/swarm/morning` body `eventIds`, client `morning({ date, resume, eventIds })` / `morningAsync(...)`. `loadSavedBoardResumeGames` filters from `game_board_v2` only, uses saved morning context (no ESPN or odds request), and returns `notRetried` (`not_on_saved_board`, `already_finished`, `no_price`) for skipped targets. Summary exposes `notRetried` and `skippedGames` entries with reason `not_retried` + `detail`.
2. Timeout diagnosis: `RunSeatCallTracker` records in-flight seat calls and earlier successful answers per run; `Seat Attempt` error events and `SeatAttemptDiagnostic` include `httpStatus`, `errorMessage`, `errorBody`, token counts, `earlierProviderOrModelAnswered`, `earlierProviderOrModelAnswer` (provider/model/elapsedMs/gameId), and `inFlightSeatCalls`. `buildTimeoutSummaryLine` adds a per-run timeout summary to diagnostics, engine result `timeout_summary`, engine log event, and morning per-game summary/log.

## Tests
- `perGameBeta.test.ts`: filtered resume runs one eventId only with no ESPN/odds pull and no other row write; missing/finished/unpriced targets listed as `not_retried` with reasons.
- `agent.attemptDiagnostics.test.ts`: timed-out attempt writes all diagnosis fields to event + diagnostics and emits timeout summary naming provider/model and waited ms.

---

# Morning Resilience — Implementation Plan

## Base / Branch
- Base: `main` `802fa005` (PR #431)
- Branch: `fix/morning-resilience-critic-timeouts`
- No database migration: `game_judgments_status_check` already allows `judge_failed`.

## Changes
1. Per-game continuation and provider-wide block (`src/swarm/morning/perGameBeta.ts`, `types.ts`, `supabase.ts`): any single game failure (timeout included) records `judge_failed` and the loop continues. Only a quota cap on every provider in the seat chain or an auth/key failure marks `status='blocked'`; every remaining priced game writes a row (`status='judge_failed'`, `model_snapshot.per_game_beta.status='not_run'`, `stop_reason`) and a report with `status='not_run'` + `stopReason`. Failed/not-run placeholders are retryable by `partitionSlateGames`.
2. Saved-board resume (`src/swarm/morning/resume.ts`, `index.ts`, `server/routes/morning.ts`, `client.ts`): `resume: true` reads `game_board_v2` for the date, selects only priced rows whose saved judgment is not-run/failed, forces the per-game path, sets `paidBoardPulls=0`, and never calls `fetchDaySlate`. Start with `POST /api/swarm/morning` body `{"date":"YYYY-MM-DD","resume":true}` or `runMorningSlate({ dateInput, resume: true })`.
3. Critic time (`src/swarm/seatOutputBudget.ts`, `providers/nvidia.ts`, `agent.ts`): `CRITIC_CALL_DEADLINE_MS` 60_000 -> 150_000; `CRITIC_SEAT_DEADLINE_MS` 180_000 -> 330_000; critic slow-model clamp raised to 150s while manager/other seat limits stay unchanged; fallback on timeout remains.
4. Fallback diagnostics (`agent.ts`, `providers/adapter.ts`, `providers/gemini.ts`, `types.ts`, `engine/runDiagnostics.ts`, `engine/types.ts`, `engine/index.ts`, `engine/fastPath.ts`): every provider attempt emits a `Seat Attempt` event with provider, model, elapsed ms, error type and provider-returned prompt/completion/total tokens; diagnostics stores `seatAttempts` and `fallbackSummary`; run result exposes `fallback_summary` per seat; morning beta summary exposes `fallbackSummary`.

## Tests
- `perGameBeta.test.ts`: critic timeout continues, provider block records every remaining priced game, plain 429 continues, resume only not-run/failed with zero board pulls, fallback summary counts.
- `analystThinkingBudget.test.ts`, `seatToolLoop.test.ts`, `toolCallingCriticTimeout.repro.test.ts`: critic 150s/330s values and 2-attempt stage fit.
- `agent.attemptDiagnostics.test.ts`, `runDiagnostics.seatModels.test.ts`, `agent.criticFailover.test.ts`: per-attempt event/diagnostic fields, error type mapping, token counts, per-seat fallback summary.

---

# Afternoon Live-Run Breaks — Implementation Plan

## Base / Branch
- Base: `main` `c8b78d59`
- Branch: `fix/afternoon-live-breaks`

## Fixes
1. `src/swarm/engine/index.ts`: track seat-scope critic success, skip the later scorecard critic audit failure when the scoped critic answered, and fail closed only on a critic chain failure. Regression: `src/swarm/engine/seatScopeCriticFailover.test.ts`.
2. `src/swarm/agent.ts` + `agentResolution.ts` + `runDiagnostics.ts`: analyst fallback chain reorders around peer active targets; colliding fallback records a `diversity_degraded` event, tracer entry, and diagnostics note while keeping the answer. Regression: `src/swarm/agent.diversity.test.ts`.
3. `scripts/dry-build-afternoon-prompt.ts`: loads env via `loadEnvFiles`, resolves day groups from `game_context_current`, batches to `retrievalContext` limits, merges reads, and outputs `fixtureUsed` / `fixtureWarning` when using fixture data.
4. `src/swarm/morning/supabase.ts`, `perGameBeta.ts`, `types.ts`: failed row status changes from invalid `failed` to allowed `judge_failed`; skipped games after a provider-block stop carry `stopReason`. Constraint unchanged in this PR.

## DB report (no migration applied)
- Database `postgres` in Supabase project `uthqgfryvdyccvhosfpu`.
- `public.game_judgments` constraint `game_judgments_status_check`: `CHECK ((status = ANY (ARRAY['judged'::text, 'awaiting_lines'::text, 'live'::text, 'final'::text, 'void'::text, 'judge_failed'::text])))`.

---

# Afternoon Seat Scope — Implementation Plan

## Goal
Behind default-off flag `AFTERNOON_SEAT_SCOPE`, analysts keep the full board; the afternoon Risk Critic sees only proposed legs (dossier, price, analyst reason) and returns risks only with no veto; the Manager sees both analysts' proposed legs with reasons, critic per-leg risks, requested parlay scope, and constraints (no full board), makes the final call on every leg and parlay, and must state why it accepts any high-risk leg. One second analyst round fills scope gaps only; accepted legs are marked DONE. Before lock every accepted leg is re-checked against the latest price snapshot; moved legs get one quick look or drop, and stale prices are never locked. Flag off leaves the existing afternoon path unchanged.

## Base / Branch
- Base: `main` `9caca40c`
- Branch: `feat/seat-scope`
- Flag: `AFTERNOON_SEAT_SCOPE` (default off; `1`/`true` only)

## Design
1. `src/swarm/engine/seatScope.ts` — flag gate, scoped leg/dossier types, critic and manager prompt builders, risks-only critic parser, manager decision parser with high-risk acceptance guard, gap-fill prompt/brief, price re-check, and `runSeatScopedSynthesis` orchestrator with one-extra-round cap and call log.
2. `src/swarm/engine/clusterPipeline.ts` — when `afternoonSeatScope` is on, proposer seats still get the full board; the early full-board critic pass is skipped because the scoped critic runs after proposals exist.
3. `src/swarm/engine/index.ts` — flag-on scorecard branch extracts proposed legs, runs scoped critic/manager through the existing seat agents (same role/router path), optionally runs one analyst gap-fill round, re-checks prices from the current snapshot, and attaches `seat_scope_metrics`.
4. `src/swarm/server/routes/analyze.ts` + `types.ts` — pass `afternoonSeatScope` only when the flag is on and the run is not morning_judge or a seed manifest.
5. `scripts/dry-build-seat-scope.ts` — fixture dry build reporting before/after prompt sizes and call counts; `src/swarm/engine/seatScope.test.ts` covers the required behaviors.

## Required checks
- Critic prompt only proposed legs.
- Manager prompt contains no unrelated board games.
- Critic output risks only, never a veto.
- Manager states reason for keeping a high-risk leg.
- Second round at most once, marks accepted legs DONE.
- Price re-check drops or rechecks moved leg; missing snapshot never locks.
- Flag defaults off; old path stays when off.

---

# Afternoon Morning-Judgment Base — Implementation Plan

## Goal
Behind default-off flag `AFTERNOON_MORNING_BASE`, the afternoon full swarm reads fixed-schema morning records as its base: one compact line per priced game, delta blocks only for moved games, existing tools for on-demand drill-down, and per-run prompt/drill-down metrics in the run log and summary. Flag off keeps the current afternoon path unchanged.

## Base / Branch
- Base: `main` `a7189c58` (PR #428 merged)
- Branch: `feat/afternoon-morning-base`
- Flag: `AFTERNOON_MORNING_BASE` (default off; `1`/`true` only)

## Design
1. `src/swarm/morning/morningRecord.ts` — fixed-schema `MorningRecord` with schema version, event/game identity, verdict, confidence, short reasons, key numbers (`fanDuelPrice`, spread, total, injuries, ratings, form, weather, publicMoney), and `recordedAt`. Stored beside the judgment in `model_snapshot.morning_record` so no new DB columns/migrations are needed; legacy rows are upgraded on read.
2. Morning writers (`src/swarm/morning/index.ts`, `perGameBeta.ts`, `supabase.ts`) rebuild the record each time a judgment is written or re-run, using the fresh judgment, pregame line movement, and game snapshots.
3. `src/swarm/morning/afternoonBase.ts` — builds one line per priced game (teams, start, morning verdict/confidence, key numbers, `moved` flag), detects line/injury/public-money/weather deltas against the morning record, emits delta blocks only for moved games, and adds the tool guidance. No game is dropped for lack of change.
4. Route integration (`src/swarm/server/routes/analyze.ts`) — when flag on, fetches morning records for the slate date/event IDs, builds the compact prompt from context-store rows, replaces the full feed, and passes prompt-size metrics into the workflow. When off, no behavior change.
5. Engine (`types.ts`, `memoryGrounding.ts`, `index.ts`, `runDiagnostics.ts`) — skips full context-feed injection and on-demand Supabase pull when compact prompt is active; computes per-seat drill-down counts, games with full detail, and fields reached from tool events; writes `afternoon_base_metrics` to result, `finalAnalysis`, diagnostics, and a run-log event.
6. Drill-down tools — `fetchOnDemandSupabaseContext` selects `model_snapshot`, `reasons`, and `arguments`; returns the full morning record in judgments and the formatted summary.

## Tests / Dry Build
- `src/swarm/morning/afternoonBase.test.ts`: fixed schema, re-run timestamp, upsert persistence without new columns, priced slate lines, moved vs unchanged deltas, full-record drill-down via on-demand pull and `get_game_context`, per-seat metrics/fields, route summary, flag-off unchanged path.
- Dry build (requested date 2026-12-23): live Supabase credentials unavailable and live board had no data; fallback `fixtures/duelodds_read_game_context_v1.json` (2 games, data date 2026-11-06): prompt before 5,538 chars -> after 1,290 chars; per-seat drill-down counts a1=0, a2=0, critic=0, manager=0 (dry prompt build only; no seats invoked).

---

# Full Board for Every Slate-Reasoning Seat — Implementation Plan

## Goal
Make every slate-reasoning seat receive the complete slate board (up to 64 games) with all rows, prices, lines, form, injuries, and market movement, using paging within provider limits. Preserve persona/audit behavior, `prompt_exceeds_provider_limit` guards, L40b/L27c protections, and the free-provider/no-schema-change constraints.

## Base / Branch
- Base: `origin/main` `680fd6c`; merged `origin/main` `302bd953` (L28/L29 + shadow parity)
- Branch: `fix/full-board-all-seats`

## Findings on `origin/main`
- Paged analyst prompts placed dossier rows from the dossier entry only, so rows lost the header option line/prices when headers were rendered without options.
- Full-slate paging was capped at `FULL_SLATE_PAGE_MAX_CALLS` (10 calls) instead of the 64-event cap (`MAX_SLATE_EVENTS`).
- Early Risk Critic had no paging; its dossier and tool pulls were scoped to audit targets.
- Scorecard critic/manager prompts used a capped blackboard board (24 rows/24 events) in one prompt; normal manager compile scoped headers/dossiers to proposed games (e.g., 17-game test reduced to 3 games at ≤9,000 chars).
- Verification passed a sliced `rawBoard` (1,600 chars) and scoped headers; lifecycle manager ran a single prompt.

## Design
1. `fullBoardContext.ts` — single source of full-board limits and page orchestration:
   - `resolveCriticBoardLimits` and `resolveManagerBoardLimits` (provider char + input-token limits; Groq 18,000 chars / 5,800 tokens).
   - `planFullBoardPages` wraps `planFullSlatePages` with `maxPages: MAX_SLATE_EVENTS` and page board text.
   - `formatFullBoardCompactText` renders full headers + tight dossier for verification/blackboard.
   - `promptContainsFullBoard` requires every event header and every R# row id.
   - Page mergers preserve picks/verdict coverage across pages; manager merger deduplicates picks and joins summaries.
2. `fullSlatePaging.ts` — `rowsWithBoardPrices(header, fallbackRows)` formats every header option with its id, side, line, and price, and appends dossier-only rows; `buildFullBoardEntries` ensures every header has an enriched entry. Page planner uses 64-page max, full team names, and price-complete rows.
3. `analystExecution.ts` — a1/a2 classic and scorecard paging uses the shared planner and merges pages; early Risk Critic builds full headers/entries/page plans, summarizes proposed picks per page from header options + dossier rows + `resolveSelectedGameIds`, carries prior evidence across pages, scopes only tool pulls to audit target event ids, and uses `Audit all N proposed leg(s)` when picks exist (no-picks review otherwise).
4. `scorecardCritic.ts` / `scorecardManager.ts` / `blackboard.ts` / `index.ts` — blackboard keeps full headers/entries and a full compact board up to 64 events; scorecard critic and manager paginate on provider char/token limits and merge page results; scorecard critic prompt retains full-board wording and the legacy stage2 marker phrase.
5. `synthesisPipeline.ts` — normal manager compile renders full game slate, unified full dossier, and paging when the single prompt does not cover/fit the full board; refuses truncated fallback; oversize tool evidence trims whole EVENT blocks with `[evidence trimmed]` before generic trimming; execute sends all pages and merges responses; single-game prompt uses existing trim path.
6. `verificationPipeline.ts` / `lifecycle.ts` — verification renders full compact board, passes `fullBoard`/`rawBoard`/`dataSample`, `allHeaders`, and `fullBoardPages` to lifecycle; lifecycle applies directives/fit per page, runs every manager page, and merges results.

## Coverage / Prompt Sizes (37-game / 222-row fixture)
| Seat | Before (`680fd6c`) | After |
|---|---|---|
| a1 Quant Proposer | Paged ≤10 calls, but rows lacked header option prices/lines | 37/37 games, 222/222 rows with prices/lines + form/injuries/movement; 6 parts; max 4,805 chars / 1,755 tokens (cap 5,600 chars) |
| a2 Market Proposer | Same price gap on paged rows | 37/37 games, 222/222 rows; 6 parts; max 4,936 chars / 2,004 tokens |
| Early Risk Critic | Scoped to audit target event ids (e.g., 2 of 12, 3 of 5) | 37/37 games; classic 13 parts, max 3,177 chars / 1,250 tokens; scorecard 10 parts, max 3,704 / 1,448; tool pulls remain target-scoped/empty |
| Scorecard Critic | Single prompt over capped board (24 rows/24 events) | 37/37 games, 222/222 rows; 12 parts; max 3,792 chars / 1,493 tokens (critic cap 5,600 chars) |
| Scorecard Manager | Single prompt over capped board (24 rows/24 events) | 37/37 games; 6 parts; max 13,841 combined chars / 5,360 tokens (cap 18,000 chars / 5,800 tokens) |
| Normal Manager Node | Compile scoped headers/dossiers to proposed games (17-game test: 3 games, ≤9,000 chars) | 37/37 games; compile 6 parts max 13,053 / 5,007; execute 6 parts max 13,674 / 5,290 (cap 18,000 / 5,800) |
| Verification / lifecycle | `rawBoard` sliced to 1,600 chars; scoped headers; single manager prompt | Full compact board (37 games, fields, prices) passed to lifecycle; 6 manager pages forwarded/executed; max 5,429 chars / 2,313 tokens per verification page |

## Regression Tests
- `src/swarm/engine/fullBoardAllSeats.test.ts`
  - 37-game/222-row and 64-game/384-row planner: 6 and 10 pages, no dropped/repeated event or row, every page has Fundamentals/Injuries/Market/prices, all pages within caps.
  - All seats above receive every game/field/row price exactly once across prompts, within their seat limits; early critic tool pulls stay scoped/empty; scorecard critic retains `"Audit the analysts' picks against these rows"`; verification rawData carries fullBoard/rawBoard/dataSample and fullBoardPages; lifecycle sends/merges every page.
- Updated obsolete scoping expectations in repro/engine tests and kept L39/L40b/L27c/L87 protections.

## Checks
- [x] `npm run lint` — exit 0
- [x] Focused tests — pass
- [x] `npm run test:unit` — 375 files / 2,896 passed / 6 skipped (merged main)
- [x] `npm test` — exit 0 (unit + portable + simulation + dist + CLI + server)
- [x] `npm run build` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff

---

# Mainline Record (merged from 302bd953)

# L48 Fix 3 — TPS Veto Matcher and Implied-Odds Consolidation Plan

## Goal
Complete structural audit suggested fix 3 for `The_Perfect_Swarm`:
1. L28: consolidate the two `pickMatchesVetoedTarget` copies into one shared function with one behavior.
2. L29: consolidate the two `americanOddsToImpliedPct` copies into one shared helper with strict American-odds validation.

No other behavior changes, new dependencies, or env/migration/flag changes.

## Base / Branch
- Base: `main` `e9219f6` (L47 merged, PR #377)
- Branch: `fix/l48-structural-audit-dedupe`
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/379 (open, not merged)

## Investigation

### L28 — duplicate `pickMatchesVetoedTarget`
Copy A (`src/swarm/engine/verificationPipeline.ts`):
- Builds pick identity from `row`/`id` or raw side, resolves `rowId` from embedded `R#`, looks up optional row text/event, derives team aliases with `matchTeamByLabel` plus stripped text.
- On rowId mismatch with target aliases, falls through to team-alias matching.
- EventId only matched positively; no event-mismatch rejection; ignores `pk.eventId`, `pk.Row`, `pk.rowId`, `pk.ID`; takes only the first truthy side field.
- RowId target comparison uppercases both sides; short alias regex was case-sensitive.

Copy B (`src/swarm/tools/claimGrounding/vetoTargets.ts`):
- Reads `row`/`Row`/`rowId`/`id`/`ID` only when the exact trimmed value is `R#`; returns strict rowId equality and rejects conflicts.
- Rejects a target when `target.eventId` conflicts with `pk.event_id`/`pk.eventId`.
- Joins all side fields (`side`, `pick`, `selection`, `team`, `Side`, `Pick`) and uses case-insensitive bounded alias matching.
- No rowMap enrichment, no team-aware canonical alias resolution, no lowercase target rowId normalization; eventId alone never positively matches.

Chosen unified behavior:
- Strict Copy B guards win: conflicting rowIds reject (no alias fallback); conflicting eventIds reject; eventId alone does not identify a leg; all row field names and all side fields are read; alias matching is case-insensitive across the joined side text.
- Copy A correctness retained: rowId comparisons normalize case/trim; rowId extraction accepts embedded `R#`; optional rowMap supplies row text/event/team enrichment; `matchTeamByLabel` canonical aliases still match shorthand/canonical team names.
- `verificationPipeline.ts` re-exports the shared matcher so both import paths stay working and use the same function.

### L29 — duplicate `americanOddsToImpliedPct`
- `src/swarm/engine/unifiedDossier.ts` accepted any finite non-zero odds, including impossible American odds with `|odds| < 100`.
- `src/swarm/tools/claimGrounding/steamParsing.ts` rejected `|odds| < 100` and returned `undefined`.
- No existing test or real caller needs the loose validation; `unifiedDossier.extractSharpSteamMetrics` already gates arrows on at least one side having `|odds| >= 100`, and valid fixtures all use odds with magnitude >= 100.
- Chosen behavior: shared helper in `src/swarm/math/probabilityMath.ts` returns `undefined` for non-finite, zero, or `|odds| < 100`; returns implied percentage otherwise. Both callers use it.

## Changes
1. `src/swarm/tools/claimGrounding/pickIdentity.ts`: shared pick identifier/alias builder.
2. `src/swarm/tools/claimGrounding/vetoTargets.ts`: one consolidated `pickMatchesVetoedTarget(pk, target, rowMap?)`.
3. `src/swarm/engine/verificationPipeline.ts`: remove duplicate matcher/builder; import and re-export shared matcher; keep feedback extraction behavior.
4. `src/swarm/math/probabilityMath.ts`: add strict `americanOddsToImpliedPct`.
5. `src/swarm/engine/unifiedDossier.ts` and `src/swarm/tools/claimGrounding/steamParsing.ts`: use shared helper; remove local copies.
6. Tests:
   - `src/swarm/tools/pickMatchesVetoedTarget.test.ts`: covers rowId conflict, event mismatch, event-only non-match, rowId field variants/case, side field aggregation, alias case/team resolution, rowMap enrichment, and both import paths.
   - `src/swarm/engine/impliedOddsConsolidation.test.ts`: covers helper validation, `steamParsing` extraction, and dossier contra-steam behavior for impossible vs valid odds.

## Checks
- [x] `npm run lint` (`tsc --noEmit`)
- [x] Focused changed-path tests — 2 files / 16 tests pass; related veto/grounding/dossier tests pass
- [x] Full test suite — unit, portable, simulation, dist, CLI, server all pass
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs` — no tracked diff

---

## Shadow Manager Leg Count & Paged Decision (2026-12-20)

Branch `fix/shadow-manager-leg-count` off `main` `171dc4a`.

- Fix paged Manager merge: select one final decision from page responses, never union every page's picks.
- Prompt Manager (single and paged) to return one final ticket of exactly the target leg count, ordered from Critic-approved rows, each with row, side, odds, and reason.
- Enforce target leg count in shadow Manager contract: trim/dedupe to target approved legs; named `insufficient_approved_legs` with approved count when rows cannot support target; keep odds and reason on selected legs.
- Record approved-row count, selected leg count, target leg count, and leg-count reason in `consensus` and CLI.
- Regressions: 3 approved -> 3 legs; 9 approved -> 3 legs; paged pages do not accumulate; 2 approved -> named reason.

## Shadow Opening/Current Line Movement & Steam (`fix/shadow-line-movement-steam`)
- Add `RowLineMovement` / `RowLineMovementQuote` to `src/swarm/tools/marketRowBinding.ts`: each row carries opening and current quotes with own `asOf`/`source`, named `opening_missing` (null value/as-of/source), delta in market units, direction, current line age copied from `RowLineFreshness`, steam status/reason/threshold/window, steam-for/against leg.
- New `scripts/shadow-swarm/lineMovement.ts` owns all steam constants (`SHADOW_STEAM_MOVE_THRESHOLD_POINTS = 1.0`, `SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE = 20`, `SHADOW_STEAM_WINDOW_MINUTES = 30`), parses open/current/steam text, uses strict `|delta| > threshold` within the window (opening/current as-of when both exist, otherwise freshness age only), and formats prompts.
- `lineFreshness.ts` board builder attaches movement to every row and returns movement maps/counts (`steamRowIds`, `steamForLegRowIds`, `steamAgainstLegRowIds`, `openingMissingRowIds`); current-line as-of parsing stops at `->`/`|` and takes current/last as-of in both `lineFreshness.ts` and `snapshotDossier.ts`.
- Proposer prompt rows show opening, current, delta, direction, steam with compact `[om]` legend for missing openings to hold 7-game Gemini raw fit (`strategy: none`); Critic task rows show the same fields with as-of/source and optional `lineMovement`.
- Critic line check returns named `steam_against_leg` for steam against cited leg; deterministic guard forces approve/risk to veto (`vetoed_steam_against_leg`) and relabels other vetoes (`relabeled_steam_against_leg`); reason bucket `steam_against_leg`.
- Report top-level `steam` summary plus freshness `steamCount`/`missingOpeningLineCount`; daily catalog rows and locked legs carry `lineMovement`.
- Regressions: `lineMovement.test.ts` (unmoved not steam, moved steam + Critic named reason + forced veto, missing opening named, shared constants/boundaries, opening-only as-of, one-sided spread mirror); `shadowSwarm.test.ts` integration steam flag, Critic veto, report counts; keep freshness/line-guard/leg-count/paged-fit tests green.

---

## Provider Quota Accounting & Dead Routes (2026-12-21)

Branch `fix/provider-quota-dead-routes` off `main` `f7fd57bc`.

### Goal
1. Pre-call RPM/RPD counters per provider and `provider::model`, incremented before each call (including 503 retry), so reached caps skip before a 429.
2. Provider-specific daily reset boundaries (Gemini `gemini_pacific_midnight` in America/Los_Angeles; UTC providers named `<provider>_utc_midnight`).
3. Daily cap 429 -> `daily_cap_reached` with cooldown until provider reset and no 5-minute breaker; short 429 -> `rate_limited` with 60s model cooldown.
4. 401/402/403 -> run-scoped route cooldown recorded as `auth_failure`/`billing_failure` with provider name; no timed 30-minute retry.
5. Retired GitHub adapter not registered/selectable at runtime; Mistral and Cohere stay on roster with named `unreliable` status in the report.
6. `getProviderReport()` / `getReport()` records per-provider calls, cap hits, cooldown names, reset boundary, and route status; emitted on shadow-swarm `providerReport` and `SwarmWorkflowResult.providerReport`.

### Changes
- `src/swarm/modelCapabilities.ts`: RPM/RPD caps and daily reset helpers.
- `src/swarm/providers/limiter.ts`: counters, classification, named cooldowns, report; `RATE_LIMIT_COOLDOWN_MS`; removed timed billing cooldown path.
- `src/swarm/providers/registry.ts`: retired GitHub gate (removed registration; explicit error on `get`).
- `src/swarm/agent.ts`, `src/swarm/engine/runDiagnostics.ts`: preserve named skip reasons and `providerFailureReason`; no timed Gemini auth/billing cooldown.
- `src/swarm/engine/types.ts`, `src/swarm/engine/index.ts`, `src/swarm/engine/fastPath.ts`, `scripts/shadow-swarm/{types,run,cli}.ts`: emit/print provider report.
- Tests: new `providerQuotaDeadRoutes.test.ts` plus updated limiter/backpressure/registry/billing repro tests and `seatModelFit.test.ts` (fake clock for Gemini paging replay, `providerReport` assertions).

### Checks
- Changed-path tests: 10 files / 58 tests pass; shadow-swarm: 7 files / 82 tests pass; unit: 381 files / 2969 passed / 6 skipped; lint and architecture map exit 0.

### Rebase onto `9c00ca80` (PR #401 merged)
- Kept both `RowLineMovement` and `ProviderLimiterReport` in `scripts/shadow-swarm/types.ts`; kept both docs sections.
- Report keeps `freshness`, `steam`, and `providerReport` together; prompt/freshness modules remain #401's shared implementation.
- Changed-path: 13 files / 99 tests pass; shadow-swarm: 8 files / 87 tests pass; unit: 382 files / 2974 passed / 6 skipped; lint and architecture map exit 0.

### Regression tests
- Low daily counter stops calls before cap (third call skipped, reset next day works).
- Model daily counter stops at gpt-oss model RPD before provider RPD.
- Daily cap 429 sets `daily_cap_reached` and does not open breaker (still unavailable past 5m, available at reset).
- Gemini reset boundary is Pacific midnight, differs from UTC providers.
- Short 429 sets `rate_limited` with 60s cooldown and frees after it.
- 401/402 set `auth_failure`/`billing_failure` with provider name, run-scoped, still cooled after 31m, zero extra calls.
- GitHub never listed/selectable; Mistral/Cohere named `unreliable` in report; report includes calls/cap hits/cooldowns.

---

# Probability Calibration Wiring Plan (2026-12-21)

## Goal
Wire TPS `calibrateProbability()` into one production owner layer for shadow parlay probability with idempotence and provenance, without changing staking, odds maths, or leg selection.

## Owner layer
`enforceManagerContract` in `scripts/shadow-swarm/contracts.ts` owns the Manager's final parlay win probability (`metadata.winProbability` aliases). Proposers/critics do not own the parlay number; `buildLockedPick` and `writeShadowReport` only carry provenance.

## Design
- `src/swarm/feedback/probabilityCalibration.ts`: `PROBABILITY_CALIBRATION_VERSION = 'tps-logit-bias-v1'`; `applyProbabilityCalibration(input, fit, sportKey)` returns `{ rawProbability, calibratedProbability, calibrationVersion, sampleSize, status }`; an object carrying `calibrationVersion` is returned unchanged; missing state or `<8` samples returns raw + `calibration_unavailable`; `readProbabilityCalibrationMarker` validates metadata markers.
- `enforceManagerContract`: calibrates the Manager probability once after contract filtering, updates the probability field to the calibrated number, stores `metadata.probabilityCalibration`, exposes it on the contract result; repeats are no-ops.
- `runShadowSwarm`: builds fit from restored `observationsForApp(calibrationAppId)` (default `duelodds`) or explicit `calibrationFit`; adds report `probabilityCalibration`.
- `buildLockedPick`: reads the marker only (no calibration in writer) and records pick `probabilityCalibration`; keeps raw value when unavailable.
- `cli.ts`: `run`/`pick` call `restoreLearningState()` and hydrate Qdrant outcomes for the app namespace before running.
- No prompt, staking, odds, or leg-selection changes.

## Checks
- [x] Changed-path tests — 2 files / 30 tests pass
- [x] Shadow-swarm suite — 8 files / 89 tests pass
- [x] `npm run test:unit` — 382 files / 2978 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no map diff

---

# Manager Approved Rows & Record Cleanliness (2026-12-21)

## Goal
Prevent the Manager from inventing a pick row, and keep stored Manager reasoning/summary/components clean after the contract.

## Root cause
`buildManagerSeatPrompt` renders the full board with a cite-these-rows heading; only a later contract filter rejects unapproved row ids. The contract rejects the row and keeps the other picks, while summary/analysis/components still describe the rejected pick. With target 3 and 2 remaining picks, the run can silently continue short and later become a generic NO_PLAY.

## Design
- `runShadowSwarm` computes `criticApprovedRowIds` once (after line guard/side-signal guard/blanket-veto) and passes the exact same list to `buildManagerSeatPrompt`, `fitManagerSeatContent`, and `enforceManagerContract`.
- `renderScorecardManagerSharedFrame` / `renderScorecardManagerPrompt` / `renderScorecardManagerBoardPage` accept an explicit server-enumerated approved list and `boardContextOnly` flag. Shadow Manager prompts list only those rows as pickable and mark the full board `CONTEXT ONLY — NOT PICKABLE`, including paged manager prompts.
- `enforceManagerContract` keeps remaining approved/bound picks, records rejected picks in `rejectedPickIds` (`{row, reason}`) on the result, `metadata.shadowContract`, and report `consensus`. If a rejected unapproved pick leaves fewer legs than `targetLegs`, set named `manager_unapproved_pick` NO_PLAY (`legCountReason`, `reason`, `noPlayCause`) while still recording the remaining legs in `picks`/`managerSelectedRowIds`.
- After filtering, sanitize stored Manager fields: remove rejected row mentions from `summary`, `analysis`, `reason`, pick reasons, scorecards, and metadata reasoning text; filter rejected rows/insights/cards from `components`; fall back to a summary built from the remaining legs when needed. Never write rejected ids into reasoning or components.
- `buildLockedPick` recognizes the named `manager_unapproved_pick` no-play reason and keeps reasoning/legs limited to remaining rows.
- No changes to leg count rules, Critic, calibration, freshness, or steam gates.

## Checks
- [x] Changed-path tests — 4 files / 72 tests pass
- [x] Shadow-swarm suite — 8 files / 90 tests pass
- [x] `npm run test:unit` — 382 files / 2979 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no map diff

---

# Remove Mistral from Provider Roster Plan (2026-12-21)

Base: `main` `011c93b6`; branch `fix/tps-remove-mistral`.

## Goal
Remove Mistral from every selectable code path and model/route map; keep Cohere as morning manager unchanged; end removed-only chains with `no_remaining_provider`; report only registered providers.

## Design
- `src/swarm/providers/registry.ts`: `REMOVED_PROVIDERS = ['mistral']`, `isRemovedProvider()`, `NO_REMAINING_PROVIDER_OUTCOME`; delete Mistral adapter/export; `register/get` reject removed provider.
- `src/swarm/engine/utils.ts`: `resolveProvider` normalizes provider and returns an empty key for removed providers, ignoring legacy `mistralApiKey`/`MISTRAL_API_KEY`.
- Chains: `managerChain.ts` drops Mistral; `agent.ts` filters removed targets, records `Provider Chain Exhausted` event with `outcome: 'no_remaining_provider'` and attaches it to the thrown error; `managerPageDispatch.ts` skips removed targets and throws `ManagerChainExhaustedError(..., outcome)`; `analystExecution.ts` names exhaustion; `offlineReflection.ts` drops Mistral priority and names no-provider fallback; `engine/index.ts` carries manager outcome into partial-result event.
- Morning: `morning/index.ts` manager is Cohere when `COHERE_API_KEY` exists; no Mistral fallback; empty roster returns `outcome: 'no_remaining_provider'`. `morningProviders.ts` pool/replacements drop Mistral; incoming removed seats are replaced when a keyed candidate exists or dropped with a named warning.
- Report/limiter: `limiter.getProviderReport()` emits registered roster providers only (no GitHub/Mistral placeholder); `grading/run` routes reject removed provider with 400; capability/catalog/live-model maps have no Mistral; precheck/shadow/UI/env docs cleaned.

## Regression tests
- Registry does not list/get/register `mistral`.
- No seat, fallback, manager chain, analyst pool, or morning pool resolves to Mistral.
- Legacy only-Mistral chains (Agent, morning manager/analyst, offline reflection) end with named `no_remaining_provider`.
- Cohere still resolves as morning manager when `COHERE_API_KEY` exists.
- Report omits removed/unregistered providers while Cohere remains `unreliable`.

## Checks
- [x] Changed-path tests — 13 files / 124 tests pass
- [x] Shadow-swarm suite — 8 files / 89 tests pass
- [x] `npm run test:unit` — 382 files / 2979 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

# Manager Parlay Win Probability Plan (2026-12-21)

Base: `main` `32ab25c0`; branch `fix/tps-manager-win-probability`.

## Goal
Make the Manager output require one explicit parlay win probability (0 to 1), route it through the #403 calibration owner, and keep the pick with named `calibration_unavailable` provenance when the probability is missing/out of range or calibration state is missing/under-sampled.

## Design
- `src/swarm/schemas.ts`: `ManagerResponseSchema` includes required top-level `winProbability` with description "honest estimate (0 to 1) that the selected parlay wins; not confidence; null when passing". Preprocessing tolerates an omitted key (null) and invalid/out-of-range values reach the contract for named rejection. `guardManagerResponse` preserves it (and normalizes `win_probability`/`parlayWinProbability`/`probability` aliases).
- Prompt contract: shared `MANAGER_WIN_PROBABILITY_INSTRUCTION` appended to `buildManagerTargetLegInstruction` and used as fallback in single/paged shadow Manager prompts (`prompts.ts`, `seatContent.ts`); live Manager prompts (`MANAGER_SYSTEM_INSTRUCTION`, `COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION`, `renderScorecardManagerPrompt`, `renderScorecardManagerBoardPage`) include the same short instruction.
- `src/swarm/feedback/probabilityCalibration.ts`: `ProbabilityCalibrationResult` carries optional `reason`; `rawProbability`/`calibratedProbability` are nullable for omitted/out-of-range values; reasons are `missing_win_probability`, `win_probability_out_of_range`, `calibration_state_missing`, `calibration_sample_too_small`. `readProbabilityCalibrationMarker` accepts null pairs on unavailable markers. Calibration formula unchanged.
- `scripts/shadow-swarm/contracts.ts`: `calibrateManagerProbability` is still the single owner. It returns existing marker on repeat (no-op); valid probability goes through `applyProbabilityCalibration`; missing/out-of-range returns unavailable marker with null raw/calibrated and named reason (invalid field cleared to null); never drops legs or changes staking/odds/leg count.
- `scripts/shadow-swarm/run.ts`, `daily.ts`: report top-level `probabilityCalibration` is set whenever the Manager contract ran (including `calibration_unavailable` with reason); `buildLockedPick` reads the marker and writes the full provenance into `pick.json`, keeping raw probability when under-sampled and null when omitted/out-of-range.

## Regression tests
- Manager reporting top-level `winProbability` gets raw/calibrated/version/sample size in report and pick; prompt includes required instruction.
- Omitted probability records `calibration_unavailable` + `missing_win_probability`, keeps same locked legs/stake/parlay.
- Out-of-range probability rejects with `win_probability_out_of_range`, keeps legs, pick probability null, invalid field cleared.
- Under-sampled calibration records raw probability + sample size + `calibration_sample_too_small`.
- Second calibration call remains a no-op; `ManagerResponseSchema` preserves/defaults `winProbability`; marker round-trips.

## Checks
- [x] Changed-path tests — 4 files / 45 tests pass
- [x] Shadow-swarm suite — 8 files / 93 tests pass
- [x] `npm run test:unit` — 382 files / 2984 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

## Shadow Line Freshness Chain Fix (2026-12-21)

### Base / branch
- Base: `main` `b6be0ebe2772363066719d587365f963615afa72`
- Branch: `fix/tps-line-freshness-chain`

### Design
1. Clock-based reference: `buildRowLineFreshness` defaults to `Date.now()`; `buildBoardFreshness` no longer falls back to max observed `asOf`; `runShadowSwarm` computes one reference from valid `options.now` or `Date.now()` and reports it as `freshness.referenceTime`; CLI passes explicit `now` and slate date for `run`/`pick` and prints the reference; `buildLockedPick` uses its own lock-time clock and ignores the report reference.
2. Named unavailable age: `parseLineIsoMs` and `lineMovement.ts` accept `Z` and ISO-8601 offsets (`+00:00`, `-05:00`, `+0000`); missing/unparseable `asOf` yields `age_unavailable` with `stale: true` and named rejection `stale_line_age_unavailable` in proposal filtering/prompts, Critic line checks, forced veto, lock, and report `staleReasons`.
3. Critic/lock guard: `reviseCriticLineMovementVerdicts` forces veto for any approve whose check is `stale_line_mismatch`, `stale_line_missing`, `stale_line_age_unavailable`, or freshness-stale `stale_line_date`; `buildLockedPick` rejects mismatch/missing/age-unavailable statuses from both snapshot source and reported Critic task. Threshold, leg count, calibration, and roster unchanged.

### Regression tests
- `scripts/shadow-swarm/lineFreshness.test.ts`: reference defaults to now; 6-hour-old board fails freshness at lock; `-05:00`/`+00:00` parse; `age_unavailable` rejected by name at proposal, critic, and lock; approve on mismatch/missing becomes veto.
- `scripts/shadow-swarm/shadowSwarm.test.ts`: run report reference time with explicit and default clock; fixtures use valid dossiers and explicit run clocks.
- Existing shadow-swarm tests updated for clock/dossier contracts: `dailyLoop.test.ts`, `seatModelFit.test.ts`, `lineMovement.test.ts`.

---

## Lesson Whole Text (`fix/tps-lesson-whole-text`)
- Base: `main` `dcaf732`
- Branch: `fix/tps-lesson-whole-text`

### Root cause
- The write path cut first: `MAX_LESSON_FEEDBACK_CHARS = 300` in `src/swarm/memory/memorySanitizer.ts` (`sanitizeMemoryWrite`) and `src/swarm/engine/learningPipeline.ts` capped `lesson`/`feedback`/pass text to 300 chars; `content` was capped at 480 chars (with a 420-char `stripContractBoilerplate` call). Qdrant stored the already-cut prefix.
- The read and prompt paths stacked more cuts: `memoryGrounding.ts` (`MAX_LESSON_RULE_CHARS = 160`, `MAX_MEMORY_SNIPPET_CHARS = 350`, `MAX_CORTEX_MEMORY_BLOCK_CHARS = 1200`, `MAX_PROMPT_HISTORY_BYTES = 6000`), `analystExecution.ts` (450-char lesson room and paged lesson trim), `synthesisPipeline.ts` (silent 3900-token cut), `cortexConsolidator.ts` (100/110/220/260/350-char cuts), `seatFeedback.ts` (140/180-char stored field cuts), `offlineReflection.ts` fallback slices, and `scripts/shadow-swarm/seatContent.ts` (300-char lesson slice with fake dropped block).
- Not the cause: no embedding input character cap exists in the provider call path; Qdrant JSON payload holds whole strings; TPS does not write a Supabase `lessons` table (the DuelOdds-owned table is read-only here). No column widening or migration was required.

### Design
1. Lesson writes store whole text: `memorySanitizer.sanitizeMemoryWrite`, `learningPipeline.runLearningPipeline`, `seatFeedback.recordSeatFeedback`, `offlineReflection` fallback all keep full `lesson`/`feedback`/`reason`/`fix`/`rule`/`produced` fields. Seat-feedback `content` contains the full wrong/fix guidance and leaves the raw `produced` dump in the payload's `produced` field so exemplar prompts are not flooded by raw JSON.
2. Lesson reads inject whole text: `memoryGrounding.formatLessonRule` prefers full `lesson`/`feedback` over short fields; no snippet/block/history byte cuts; `cortexConsolidator` exemplars and contrastive summaries use full text.
3. Prompt assembly keeps lessons whole: `analystExecution` reserves the full `Lessons:` block in single-game and paged budgets, appends it whole, trims only non-lesson head text, and throws `Seat ... prompt exceeds provider char budget ... with full lesson text; refusing to truncate lessons.` if full lessons cannot fit; `synthesisPipeline` no longer applies the silent 3900-token cut; shadow proposer paging composes whole lessons on every page and sizes pages around them.
4. Kept limits are point-of-use and explicit: provider-ceiling trimmers (`promptTrimmer.ts` with `[trimmed for manager context ceiling]`, `lifecycle.ts` `[context trimmed]`), derived short seat-feedback note caps (360 total / 160 line), and retrieval/prompt lesson count caps (`MAX_LESSONS_PER_RETRIEVAL`, `MAX_PROMPT_LESSONS` with omission note).

### Regression tests
- `src/swarm/engine/lessonWholeText.test.ts`: 1306-char lesson survives learning pipeline metadata/content, Cortex store payload, grounding retrieval, manager synthesis prompt, and analyst prompt.
- `scripts/shadow-swarm/seatModelFit.test.ts`: >300-char lesson with tail sentinel stays whole on every paged Groq proposer page.
- `src/__repro__/wf1795321520065.p0_1.repro.test.ts`: updated stale 300/1200-cap expectations to expect whole lesson text.
- Changed-path suites: 7 files (`lessonWholeText`, `memoryGrounding`, `seatFeedback`, `cortexConsolidator`, `seatModelFit`, repro, `compression-engine`) pass; full unit 383 files / 2992 passed / 6 skipped.

### Checks
- [x] `npm run lint` (`tsc --noEmit`) — exit 0
- [x] `npm run build` — exit 0
- [x] Changed-path tests — 7 files pass
- [x] `npm test` — exit 0 (unit 383 files / 2992 passed / 6 skipped; portable, simulation, dist, CLI, server pass)
- [x] `npm run test:portable` — mock-provider swarm pass, exit 0
- [x] `npm run test:simulation` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

## Stale Line Veto Regression (`fix/tps-stale-line-veto`)
- Base: `main` `4966e3c`
- Branch: `fix/tps-stale-line-veto`

### Findings
- The staleness veto logic is already on current `main` from PR #407 (`dcaf732`): proposal filter drops stale rows and marks `STALE_DO_NOT_PROPOSE`; Critic line checks return named `stale_line_*` statuses and force approve to veto; lock refuses stale legs with `stale_leg_line`.
- Local branch `fix/tps-line-freshness-chain` (`49a767d`) is the source commit for #407 and has an identical tree to `dcaf732`; no unpushed staleness commit or separate branch exists in this workspace.
- Rebase result: no code delta and no conflicts; current `main` already contains the change.

### Change
- Added one regression test in `scripts/shadow-swarm/lineFreshness.test.ts`: a line older than `SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES` is rejected at proposal (row dropped from picks/parlay, prompt says `STALE_DO_NOT_PROPOSE`), at Critic (line check `stale_line_date` with `stale_age`; approve forced to `veto` with `action: 'vetoed_stale_line'`), and at lock (`no_play` with `stale_leg_line`).
- No production code changed.

### Checks
- [x] `npx vitest run scripts/shadow-swarm` — 8 files / 101 tests pass
- [x] `npm run test:unit` — 383 files / 2993 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `npm run build` — exit 0

---

# Injury Unknown State (`fix/tps-injury-unknown-state`)

Base: `main` `4966e3c`. Branch: `fix/tps-injury-unknown-state`.

## Root cause
- `src/swarm/engine/unifiedDossier.ts:1149` set a missing/failed injury tool result to `entry.injuries = compact || 'None'`; `compressDossierPillarSummary` at line 225 mapped empty/no-report summaries to `'None'`. `Injuries: None` reads as "no injuries" / healthy.
- Other silence paths: `verifierEvidence.ts:18` returned `'No injuries reported'` for an empty summary; `morning/gameContext.ts:1288-1299` omitted injuries when the list was empty and capped present lists at 8; `snapshotDossier.ts:289` and `fullSlatePaging.ts:196,640` defaulted missing injury data to `'None'`; `evidencePlanner.ts` mapped empty/undefined injury context to `'None'`/undefined; claim grounding counted any `INJ:` line (even unknown/no-report) as injury coverage.

## Change
- New `src/swarm/injuryState.ts`: `InjuryDataState`, `formatInjuryUnknown(reason)`, `normalizeInjurySummary(value, fallbackReason)`; unknown/unavailable text is `Injury status: unknown (reason: ...; injury data unavailable — do not treat as healthy).` Present payloads pass through whole.
- `src/swarm/tools/duelodds/injuryRosterDelta.ts`: feed/RPC error and empty feed set `injury_status: 'unknown'` + `injury_status_reason` and emit the explicit unknown summary line; present feeds set `injury_status: 'available'`; removed the 5-player-per-team cap.
- `src/swarm/engine/unifiedDossier.ts`: added `injuryStatus`/`injuryStatusReason` to entries; failed/empty/missing injury calls become unknown with error/empty/tool-missing reason; empty/no-report summaries normalize to unknown; present injuries kept full in normal formatting (unknown markers never trimmed); compact one-line index shows `Health: Unknown (injury data unavailable)` instead of `Health: None`; `computeOutCountDiff` returns 0 for unknown.
- `src/swarm/engine/fullSlatePaging.ts`: missing/'None' entries normalize to explicit unknown; fallback entries carry unknown state; unknown markers are mandatory full text in tight pages.
- `src/swarm/engine/verifierEvidence.ts`: `compactInjurySummary` keeps all present raw injury lines (no filtering/trimming) and returns explicit unknown for empty summaries.
- `src/swarm/engine/analystExecution.ts`: minimal critic dossier prints full normalized injury text (no 190-char cut); shared injury prefetch produces unknown with reason on failure/empty/catch and never trims the `Injury evidence` block.
- `src/swarm/agent.ts`: critic dossier compaction preserves full present injury lines and writes an explicit unknown line when the dossier has no injury line.
- `src/swarm/morning/gameContext.ts`: always prints an Injuries line; empty list emits unknown with `source_status` reason; present injuries map all players (removed 8-player cap) and include reason when present.
- `src/swarm/engine/evidencePlanner.ts`: facts carry full present injuries (removed 8-player cap) or unknown state with source_status/tool reason; unknown never counts as injury-satisfied evidence.
- `src/swarm/tools/claimGrounding/teamDescriptors.ts`: unknown/unavailable/no-report/error injury reads do not count as successful injury coverage for positive health claims.
- `scripts/shadow-swarm/snapshotDossier.ts`: snapshot entries default missing injury data to unknown with reason, not `'None'`.
- No DuelOdds repository files were touched; the TPS side now distinguishes feed error/empty via tool result state and context `source_status`.

## Regression tests
- `src/injuryStatePrompt.test.ts`: real `get_injury_and_roster_delta` with 503 feed error, HTTP 200 `[]` empty response, and 13 present injuries -> `fetchTwoHopSlateDossier` -> seat dossier prompt asserts unknown + reason / full payload.
- `src/swarm/morning/gameContext.test.ts`: missing injury list prints unknown with `source_status=missing`; 10 present injuries all appear with no 8-cap/ellipsis.
- `src/__repro__/ungroundedFormClaims.repro.test.ts`: genuine symmetric line replaces `'No injuries reported'`; added unknown-read ungrounded-health assertion.

## Checks
- [x] Changed-path tests — 10 files / 129 tests pass
- [x] Shadow suite — 8 files / 100 tests pass
- [x] `npm test` — exit 0 (unit 384 files / 2997 passed / 6 skipped; portable mock, simulation, dist, CLI, server pass)
- [x] `npm run lint` — exit 0
- [x] `npm run build` — exit 0
- [x] Mock live pass — `npm run test:portable` exit 0 (mock providers, no real keys)
- [x] `node scripts/generate-architecture-map.mjs` — exit 0
---

# Manager Lock Requires Stated Win Probability (`fix/tps-require-lock-win-probability`)

Base: `main` `d02037c`. Branch: `fix/tps-require-lock-win-probability`.

## Audit and root cause
- Producer: Manager prompt instructions (`src/swarm/engine/constants.ts` lines 214/248, `src/swarm/engine/scorecardManager.ts` lines 174/186, `scripts/shadow-swarm/contracts.ts` lines 105-112 and `prompts.ts`) and output schema (`ManagerResponseSchema` in `src/swarm/schemas.ts` lines 63-65, tolerant preprocess omitted -> null).
- Parser: `guardManagerResponse` in `src/swarm/parser/managerGuards.ts` preserves top-level `winProbability` and normalizes aliases; shadow runner calls it before ManagerResponseSchema validation and merges paged decisions by copying the chosen page.
- Carrier/calibration: `enforceManagerContract` (`scripts/shadow-swarm/contracts.ts`) calls `calibrateManagerProbability`, writes the calibrated value back to the Manager field, and always records `metadata.probabilityCalibration` with `missing_win_probability` or `win_probability_out_of_range` when absent/invalid; `run.ts` puts the marker on `ShadowRunReport.probabilityCalibration` and in `finalManagerResult`.
- Lock/parlay assembly: `buildLockedPick` (`scripts/shadow-swarm/daily.ts`) called `extractWinProbability` only after choosing legs, wrote the marker/probability onto the pick, and returned `status: 'locked'` at line 851 even when `winProbability` was null (lines 856-858). `formatPickLogLine` omitted win probability; `makeNoPlay` dropped `probabilityCalibration`.
- Comparison/reader: `comparison.ts` `ShadowComparison.shadowPick` omitted win probability/provenance; `audit.ts` `buildConfidenceBrier` already reads explicit `pick.winProbability`/source for Brier and refuses to use confidence.

## Change
- `scripts/shadow-swarm/daily.ts`: `buildLockedPick` now gates on `statedWinProbability !== null` before leg selection; missing -> `no_play` with `noPlayReason` prefixed `win_probability_missing`, out-of-range -> `win_probability_out_of_range`. Both preserve `probabilityCalibration`, `winProbability: null`, `winProbabilitySource: null`, empty legs, zero stake, null parlay odds; no placeholder number is created. `makeNoPlay` preserves `report.probabilityCalibration`; locked pick-log rows include `winProbability`.
- `scripts/shadow-swarm/comparison.ts`: shadowPick carries `winProbability`, `winProbabilitySource`, `probabilityCalibration` into `comparison.json`.
- Prompts/schema: lock condition stated in `constants.ts`, `scorecardManager.ts`, `contracts.ts`, and `ManagerResponseSchema` description; parsing stays tolerant so a gap reaches the lock gate and is recorded by name.
- Tests: missing, out-of-range, and normal-lock regressions in `dailyLoop.test.ts` (including `pick.json` and pick-log checks); fixtures updated in `lineFreshness.test.ts`/`seatModelFit.test.ts`; parser and comparison coverage.
- Docs: `scripts/shadow-swarm/README.md` daily pick/comparison sections updated.

## Checks
- [x] Changed-path tests: 6 files / 96 tests pass
- [x] Shadow suite: 8 files / 101 tests pass
- [x] Full `npm test`: exit 0 (unit 383 files / 2994 passed / 6 skipped; portable mock-provider, simulation, dist, CLI, server pass)
- [x] Mock live pass: `npm run test:portable` (mock providers; no real keys)
- [x] `npm run lint`: exit 0
- [x] `npm run build`: exit 0
- [x] `node scripts/generate-architecture-map.mjs`: exit 0 (no map diff)
- [x] PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/411 (open, not merged)

---

## Live pass regressions: lesson paging + injury normalization (`fix/tps-live-pass-regressions`, 2026-12-22)

Base: `main` `d634a94`. Branch: `fix/tps-live-pass-regressions`.

## Root cause
- Regression 1: `fitProposerSeatContent` gave `a2` a 14,358-char lessons block with a 5,600-char Groq limit. `planFullSlatePages` failed, then `fitByTrim` silently dropped `lessons`, `snapshot_context`, `context`, and `slate_tail`, returning `strategy=unfit`, `sentChars=0`.
- Regression 2: `normalizeInjurySummary` only recognized bare missing-summary strings. A live composite `Injuries: None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric` (and compact `0O0Q vs 0O0Q`) passed through as `available`, and raw snapshot prompts rendered `Injuries: Health Balance: symmetric Summary: 0O0Q vs 0O0Q`.

## Changes
- `scripts/shadow-swarm/lessons.ts`: new `splitLessonsPromptBlock(block, maxChars)` splits rendered lessons whole at lesson boundaries into numbered pages (`— page i/N`, `(continued from previous page)`, `[Lessons page i/N — continued on next page]` / `end of lessons`); returns null if one lesson unit cannot fit; falls back to plain-text line boundaries when no bullet markers exist.
- `src/swarm/engine/seatFit.ts`: required-block paging (`SeatFitRequiredBlock`, `fitRequiredBlockPages`) pages lessons in order, attaches game slate pages where they fit or uses lessons-only pages, plans remaining games without lessons, and never drops a block in `fitByTrim` (only explicit `trimSteps` may trim). Unfit results carry `unfitReason` naming block, size, and provider limit.
- `scripts/shadow-swarm/seatContent.ts`: proposer/manager pass `requiredBlock` lessons, inject per-page lesson chunks, and lessons-only prompter requires a valid blank no-play scorecard (`seat`, `edge`, `status`).
- `scripts/shadow-swarm/run.ts`: seat/unfit errors include `unfitReason` so run report shows the named block and size.
- `src/swarm/injuryState.ts`: `normalizeInjurySummary` detects positive injury counts/status tags as available, and turns `None reported`, empty summaries, zero-out counts (`0 OUT, 0 Q` and `0O0Q`), and metadata-only summaries into unknown with named reasons.
- `scripts/shadow-swarm/prompts.ts`: raw snapshot injury lines and critical-injury context entries normalize to unknown rather than showing available `Health Balance: symmetric`.
- `src/swarm/agent.ts`: manager fallback explicit marked trimmer shrinks until token/char fit; evidence loss still refuses.
- Tests and docs: regressions in `seatModelFit.test.ts`, `injuryStatePrompt.test.ts`, `snapshotContext.test.ts`; README updated.

## Checks
- [x] Changed-path tests: seatModelFit + injuryStatePrompt + snapshotContext + dailyLoop 4 files / 49 tests pass; managerFallback 3 tests pass
- [x] Shadow suite: 8 files / 104 tests pass
- [x] Full `npm test`: exit 0 (unit 384 files / 3005 passed / 6 skipped; portable mock-provider, simulation, dist, CLI, server pass)
- [x] Mock live pass: `npm run test:portable` exit 0 (no real provider keys)
- [x] `npm run lint`: exit 0
- [x] `npm run build`: exit 0
- [x] `node scripts/generate-architecture-map.mjs`: exit 0 (no map diff)

---

## Live pass budget + injury reason (`fix/tps-live-pass-budget`, 2026-12-22)

Base: `main` `6e0d925` (PR #412). Branch off current main; not merged.

- **Paging:** `seatFit.ts` and `seatContent.ts` now greedily pack lesson units at lesson/observation boundaries up to the provider limit, using compact lesson-only system instructions and a minimal prompt with blank scorecard JSON. Lesson-only pages no longer repeat slate context. Shadow proposer/manager `maxGamesPerPage` uses `MAX_SLATE_EVENTS`; required-block lesson chunks attach greedily beside the largest fitting game prefix. A 14,358-char lessons block against Groq `a2` 5,600 chars uses the minimum 3 pages.
- **Time budget:** `run.ts` and `cli.ts` use a default 360,000ms per-seat timeout (`DEFAULT_SEAT_TIMEOUT_MS`; `timeoutMs` remains an alias). Timeout yields a named `seat_timeout (seat)` outcome naming pages needed and got; other seats continue, and the pipeline continues when all missing proposer scorecards are seat timeouts.
- **TPM pacing:** `limiter.ts` paces calls up front from the provider TPM limit using the last successful same-agent token log entry, folded into `budgetWaitMs`; failed calls do not consume budget. `agent.ts` passes an agent id, bypasses stale header-only `TokenBudgetManager` gates for paced providers, and keeps local usage enforcement (`tokenBudgetManager.ts` records `usage` vs `headers` source).
- **Injury reason:** `compactInjuryFields` in `fullSlatePaging.ts` keeps readable named reasons such as `Injury status: unknown (feed reported no injuries)`; unavailable fundamentals/market render as `none` to stay within the lean manager token budget.
- **Checks:** changed-path 16 files / 152 tests; shadow suite 8 files / 107 tests; full `npm test` exit 0 (unit 384 files / 3010 passed / 6 skipped; portable mock, simulation, dist, CLI, server pass); lint, build, portable mock pass, architecture map all exit 0 with no map diff.
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/413 (open, not merged).

---

## Shadow snapshot optional fundamentals (`fix/tps-snapshot-optional-fundamentals`, 2026-12-22)

Base: `main` `22dcbd7d` (Fixes Part A from DuelOdds `dedb04b7` live snapshot `5847d991-365d-4113-b660-e1e87db9da42`).

- **Root cause:** `validateShadowSnapshotContext` called `isUsableSideFundamentals` on the full Fundamentals side; any side containing the word `unavailable` (including optional `SOS` / `Adj Eff`) was rejected as missing context.
- **Fix:** parse Fundamentals into segments and count a side usable when a non-unavailable segment carries a real core field (`W-L`, `Net Margin`, `PF/PA`, or `L5`). Record each unavailable labeled optional field as a named unknown gap (`<side> <field>: unknown (<cause>)`) in `dataGaps` / `gapNotes`, the prompt `Snapshot Data Gaps` block, and the compact board. Keep side form/H2H gap text and hard rejection for no dossier, no usable core fundamentals, or missing/placeholder market.
- **Tests:** `scripts/shadow-swarm/snapshotContext.test.ts` adds accepted optional-gap regression (W-L + Net Margin with unavailable SOS/Adj Eff) and rejected missing-fundamentals/no-core-fundamentals regressions. Changed-path 3 files / 72 tests; shadow 8 files / 109 tests; full unit 384 files / 3012 passed / 6 skipped; lint 0; architecture map 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/414 (open, not merged).

---

## Parlay trigger event filtering & batching (`fix/tps-parlay-trigger-batching`, 2026-12-22)

Base: `main` `22dcbd7d` (Fixes Part B from live DuelOdds `dedb04b7` snapshot trigger HTTP 400 `event_ids_limit_exceeded`).

- **Root cause:** TPS enforces the provider constraint `MAX_SLATE_EVENTS = 64` on root `eventIds` in `src/swarm/engine/historyScope.ts`; the 81-event slate trigger sent every board event in one request with no parlay eligibility filter or batching, so it failed before the workflow.
- **Fix:** added caller-side `src/swarm/parlayTrigger.ts` (exported from `src/swarm/index.ts`). `planParlayTriggerBatches` decides parlay-eligible events using named slate rules (`invalid_event_id`, `duplicate_event_id`, `missing_slate_context`, `not_today_ct`, `event_already_started`, `no_priced_main_market_option`), splits eligible events into batches `<=64`, and builds each batch's data with full untrimmed selected context and global sections intact (`sliceSnapshotDataForEvents`). `logParlayTriggerPlan` logs `[ParlayTriggerPlan]` with batch event ids and the complete exclusion list. `SwarmClient` remote `analyze`/`stream` now use the planner for >64-event parlay triggers and merge multi-batch results. Server cap and dossier/prompt caps unchanged.
- **Tests:** `src/swarm/parlayTrigger.test.ts` (4 tests) covers an 81-event slate -> 64+6 batches with every event accounted by batch or named rule, full context preservation, log output, and the `SwarmClient` remote stream trigger path sending bounded batches. Related suites 6 files / 36 tests pass; full unit 385 files passed (exit 0); lint 0; architecture map 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/415 (open, not merged).

---

## Shadow critic provider-capacity fallback (`fix/tps-seat-provider-fallback`, 2026-12-22)

Base: `main` `6308a7c808f8be121bef48b1be5f4aae75d62cee` (PR #415 merged). Branch off current main; not merged.

- **Root cause:** OpenRouter critic `nvidia/nemotron-3.5-lightning:free` returns HTTP 429 `free-models-per-day` (50 requests/day); the 429 ended the primary critic seat attempt and fallback stopped on unfit Groq or capacity errors. With no valid critic scorecard the Manager did not run and the daily pick recorded `seat run ended failed; no valid ManagerResponse for a 3-leg parlay`.
- **Capacity classification:** `src/swarm/providers/limiter.ts` adds `ALL_PROVIDERS_EXHAUSTED_OUTCOME = 'all_providers_exhausted'`, `extractProviderErrorStatus`, and `assessProviderCapacityFailure(provider, err)` (429/quota/rate-limit = capacity `daily_cap_reached`/`rate_limited`; non-429 hard 4xx/auth/billing excluded).
- **Core Agent:** `src/swarm/agent.ts` records capacity failures per provider; during a capacity fallback an unfit backup is skipped (no prompt trim/shorten/capability downgrade) and the next target is tried; 429/quota without a backup breaks immediately (no in-place retry); logs `seat`, `provider`, `model`, `status`, `attempt`, `answeredBy`; if the chain ends with only capacity/unfit/unavailable failures it names `outcome = 'all_providers_exhausted'` with `providerFailures[]` and every reason.
- **Shadow seat fallback:** `adapter.ts` exports `DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS` in provider roster order (gemini, groq, cohere, cloudflare, nvidia) and `withDefaultShadowCriticBackups` appends missing defaults to every critic seat; `run.ts` precomputes backup agents, clears critic internal fallbacks so the seat loop owns retries, reuses the primary-fitted prompt/system unchanged for each backup, skips backups that would need trimming as unfit, retries on 429/quota/invalid output/timeout/5xx in roster order, fails fast on non-429 hard 4xx/auth errors, logs `[ShadowSeatProvider] seat=... provider=... model=... status=... attempt=...` with `answeredBy=<provider>/<model>` on success, and records `errorCode: all_providers_exhausted` + `providerFailures[]` + named error entry on true exhaustion. `daily.ts` uses the named no-play reason.
- **Tests:** `scripts/shadow-swarm/shadowSwarm.test.ts` adds OpenRouter critic 429 fallback to a valid ManagerResponse with logs and unchanged backup prompt/schema; all-providers-429 `all_providers_exhausted` with each provider reason; hard 400 fail-fast with no backups; >=3 keyed critic backups in roster order. `src/swarm/agent.criticFailover.test.ts` adds OpenRouter 429 skipping unfit Groq to Gemini unchanged, and all-429 named exhaustion with per-provider reasons. Related suites 12 files / 179 tests pass; full `npm run test:unit` 385 files / 3022 passed / 6 skipped exit 0; `npm run lint` exit 0; architecture map exit 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/416 (open, not merged). Commit `9148b63`.

---

## Shadow manager no-play reason + provider failover (`fix/tps-manager-no-play-fallback`, 2026-12-22)

Base: `main` `46f30ef386295f2e81731f3e633d00c3081720cd` (PR #416 merged). Branch off current main; not merged; no deploy, no env change.

- **Root cause:** `buildLockedPick` replaced a valid Manager `no_play` response with the generic `seat run ended no_play; no valid ManagerResponse for a 3-leg parlay` text (live `a7601b96`). Separately the Manager seat had no seat-level provider failover: a Gemini 503 led to an unfit Groq fallback (part 6/7) and the run failed (live `254e4f3a`).
- **Pick builder:** `daily.ts` now keeps a valid Manager no-play's `status` and `reason` word for word in both `noPlayReason` and `reasoning` (`<reason> (manager status=<status>)`). Generic text only when the Manager did not answer or its seat is invalid/skipped/error. Named insufficient/unapproved reasons keep their existing prefixes and scrubbed reasoning.
- **Manager backups:** `adapter.ts` exports `DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS` in provider roster order (groq/gpt-oss-20b, openrouter/nemotron-3.5-lightning:free, cohere/command-a-03-2025, cloudflare, nvidia), `withDefaultShadowManagerBackups`, and `withDefaultShadowSeatBackups`. Live Render keys yield 3 keyed backups (Groq, OpenRouter, Cohere).
- **Manager failover:** `run.ts` owns manager provider retries, clears internal manager fallbacks, reuses the primary-fitted prompt/pages unchanged, checks each backup page against its capability bounds, skips unfit backups without trimming/shortening, keeps `ManagerResponseSchema` and `maxTokens` identical, retries 503/error and 429/quota on the next backup, fails fast on non-429 hard 4xx/auth/billing errors, logs `[ShadowSeatProvider] seat=manager ...` and `answeredBy=<provider>/<model>`, and reports `errorCode: all_providers_exhausted` + `providerFailures[]` + named error when every provider fails. Manager calls use `noRetry` so a 503 keeps status 503 for failover/classification.
- **Tests:** `shadowSwarm.test.ts` adds 5 regressions (exact live manager no-play pick reason; manager 503 fallback with same prompt/schema + logs; manager all-429 `all_providers_exhausted`; manager hard-400 fail-fast; manager default >=3 keyed backups in roster order). `seatModelFit.test.ts` adds 1 regression (Gemini manager 503 -> unfit Groq skipped -> Cohere answers with identical primary pages/system; providerFailures/logs). Focused 4 files / 92 tests pass; full `npm run test:unit` 385 files / 3028 passed / 6 skipped exit 0; `npm run lint` exit 0; architecture map exit 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/417 (open, not merged). Commit `1413257`.

---

# Shadow Funnel Acceptance + Veto Hard Fail (2026-12-28)

Branch `fix/shadow-funnel-veto-hard-fail` from `09f55d52`. Part A (TPS funnel): partial-math rows eligible with code-computed EV; Critic `risk` usable with caveat; adaptive leg count 3 -> 2 -> 1 behind `SHADOW_ADAPTIVE_LEG_COUNT` default on; pick output records `legsOffered`/`legsPassed`/`legCountReason`. Part B (veto): TPS and DuelOdds shadow engine-veto hard-fail `edge_withheld === model_disagrees_market` and negative computed EV; truly missing inputs skip as before. Out of scope: roster, thinking levels, provider profiles, shortlist filters, schema/migrations, Qdrant writes, deploy, merge.
