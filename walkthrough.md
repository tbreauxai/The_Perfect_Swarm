# Game Judgment 2026-12-29 Repair Tool

Branch `docs/repair-game-judgments-2026-12-29` from main `7b7b0128` (#533).

## What changed
- `scripts/repair-game-judgments-2026-12-29.ts`: documented one-off historical tool. The header records that the 7-row repair was applied on 2026-12-30 through the connected Supabase SQL tool on `uthqgfryvdyccvhosfpu` with the guarded two-field update. The script is idempotent, dry-run by default, and warns not to run `--apply` against an already-repaired table.

## Verification
- Live read-only SQL check: `2026-12-29` has 100 rows with 0 blank validation-failure rows; `2026-12-30` has 65 rows with 0 blank.
- Script dry run against live repaired row values printed `Candidate rows ... 0` and `Nothing to repair. Idempotent no-op.` No `--apply` run.
- `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- No schema change, migration, deploy, other-date touch, odds pull, provider call, or swarm run.

## Open
- `judgment_attempts` remains `0` on the 7 repaired rows because no row recorded a real attempt count. This is unresolved and not invented.

---

# Seat Wall Clock Budget

Branch `fix/seat-wall-clock-budget` from main `aa2bd415` (#528).

## What changed
- `src/swarm/engine/analystExecution.ts`: `SEAT_WALL_CLOCK_BUDGET_MS` raised from `300_000` to `380_000` to match `MARKET_NVIDIA_SEAT_DEADLINE_MS` and `QUANT_NVIDIA_SEAT_DEADLINE_MS`, so the seat clock no longer cuts a2 before its own Nvidia deadline.
- `src/swarm/engine/a2PagePackingAndSeatWallClock.test.ts`: regression asserts the budget equals both Nvidia seat deadlines (`380_000`) and that after a 138,712 ms first page the second call still has a positive remaining budget above 230,000 ms (`241,288 ms`).

## Test results
- `npm run lint` (`tsc --noEmit`) exit 0.
- Focused suite `src/swarm/engine/a2PagePackingAndSeatWallClock.test.ts`: 7/7 pass.
- No merge, deploy, env/flag change, migration, or odds pull.

---

# NVIDIA Lightning Fallback Timeout (B3)

Branch `fix/nvidia-lightning-timeout` from main `05d04ac1` (#524).

## What changed
- `src/swarm/providers/nvidia.ts`: `lightningWindowMs` now bounds `requestedTimeout` (options timeout, config timeout, or the profile default 360s) by the run deadline instead of always using `quantLightningFallbackTimeoutMs` (360s). This matches the other adapters and lets the page fail on its own window so the page retry can run.
- `src/swarm/providers/nvidia.test.ts`: regression test sends `timeoutMs: 100_000` to the a1 Lightning fallback and asserts the captured timeout is 100,000ms, not 360ms.
- a2 Super-VL high-thinking reserve: current value is **21,504 tokens**, from `nvidiaProfile.modelOutputProfiles` super-vl base `reasoningReserveTokens: 6,144` × `THINKING_RESERVE_MULTIPLIERS.high: 3.5` in `seatOutputBudget.ts`; `resolveSeatThinkingLevel` picks high via the a2 `marketProposer` super-vl roleModelPatch. Wire cap is 24,576. Correct, no change.

## Test results
- `npm run lint` (`tsc --noEmit`) exit 0.
- Focused suites 88/88 pass: `nvidia.test.ts`, `profiles.test.ts`, `seatOutputBudget.test.ts`, `analystThinkingBudget.test.ts`, `seatToolLoop.test.ts`.
- Full `npm run test:unit`: 375 files pass / 43 fail; 3,412 passed / 66 failed / 6 skipped. 42 failing files also fail on baseline `05d04ac1` (pre-existing profile/removed-provider, stale repro, shadow expectation/timeout, and 5s timeout flakes). Extra `evidencePlanner.test.ts` timed out under full load and passes standalone (12/12).

---

# Paging Fit + Failover Schema Fixes (B1, B5)

Branch `fix/paging-fit-failover-schema` from merged main `00e45703` (#523).

## What changed
- B1: `src/swarm/promptFitPolicy.ts` `resolveSeatChainFitBounds` returns the primary provider's bounds only; `fitSeatContent` prefers the target provider's own bounds (chain only when no provider is supplied). `analystExecution` paging now sizes pages from the primary profile; fallback/backup refit sizes its own pages. Regressions in `promptFitPolicy.test.ts`: large primary (Gemini 32k) + Groq fallback with task >8,965 chars yields a valid page plan whose pages exceed Groq's limit; genuinely small Groq primary still fits every page.
- B5 schema/prompt: `AgentRunConfig.responseJsonSchemaForProvider` in `src/swarm/types.ts`; `Agent.run` in `src/swarm/agent.ts` builds the schema for the target provider and strips the builder from provider config; `scorecard.ts` supplies the builder and a per-fallback repair prompt (`includeLimits` false when target schema has no limits); `cohere.ts` `sanitizeCohereResponseSchema` strips `maxLength`/`maxItems` recursively without mutating input. Regressions in `scorecard.test.ts` (Groq primary schema keeps limits; Cohere failover schema has none) and `cohere.test.ts`.
- B5 Gemini truncation: `gemini.ts` classifies truncation (`MAX_TOKENS`/`incomplete_stream`/truncated JSON) before format rejection, preserving `reason`, `parseFailed`, `truncatedJson`, `formatRejection=false`; format rejection requires explicit flag or real status 400 with format wording. `callExecutor.ts` `classifyCallFailure` maps truncated output to `max_tokens` (not format/fatal). Regressions in `gemini.test.ts` and `callExecutor.test.ts`.
- B5 Manager bare array: `parser/managerGuards.ts` `wrapBareManagerArrayReply` wraps array values or bare array JSON strings as `{ui_title, picks, components, _repaired: true}`; wired into `guardManagerResponse`, `isMalformedManagerSynthesisOutput`, and `agent.ts` strict Manager parse. Regression in `parser.test.ts`.
- Shadow tests updated to primary-profile semantics: `pageSizeChainFit.test.ts` and `shadowPickPagingPath.test.ts` expectation updates (primary bounds 32k, Groq 8k, per-seat page counts, unfit test uses genuinely small Groq primary).

## Test results
- `npm run lint` (`tsc --noEmit`) exit 0.
- Focused suites passed 156/156: `promptFitPolicy.test.ts`, `parser.test.ts`, `callExecutor.test.ts`, `gemini.test.ts`, `cohere.test.ts`, `scorecard.test.ts`, `pageSizeChainFit.test.ts`, `shadowPickPagingPath.test.ts`. Additional impacted suites passed 137/137: `managerGuardAndSchemaRegression.test.ts`, `failover-timeout.test.ts`, `pagedProposerShortlist.test.ts`, plus callExecutor/scorecard/parser/gemini.
- Full `npm run test:unit`: 376 files passed / 42 failed; 3,413 passed / 65 failed / 6 skipped. Remaining failures are pre-existing on baseline `00e45703`: provider-profile/removed-provider tests, stale repro tests, shadow timeout/expectation tests (`shadowSwarm`, `criticPromptBudget`, `seatChainPolicy`, `seatModelFit`), and 5s timeout flakes; baseline worktree reproduces the changed-area-adjacent failures (`shadowSwarm`, `criticPromptBudget`, `seatChainPolicy`, `dossierCoverageGaps`, `agent.criticFailover`, `criticReasoning`, `partialResult`).

---

# Gemini Cross-Repo Audit Fixes (B6, B9, B10)

Branch `fix/gemini-audit-b6-b9-b10` from main `af0b56aa`.

## What changed
- B6: `scripts/shadow-swarm/lineFreshness.ts` adds `chicagoSlateDateFromMs` using `America/Chicago`; `sourceDateFromMs` and `slateDateFromHeader` commence fallback use it. Regression in `lineFreshness.test.ts` covers 8:30 PM CT (`2026-12-29T02:30Z`) with and without a passed slate date.
- B9: `scripts/shadow-swarm/lineMovement.ts` mirrors a spread opening sign only when the opening quote names the opposite side or is a bare one-sided home line, so explicit zero-crossing spreads keep row-perspective delta. Regression in `lineMovement.test.ts` covers home `-1.5 -> +0.5` (against) and `+1.5 -> -0.5` (for) with Critic and `isFreshContraSteamMovement` checks.
- B10 compact vig: `src/swarm/engine/unifiedDossier.ts` computes raw implied probability for a one-row priced pool; `vigFreeMarketGrouping.test.ts` expects `R3` at `52.4%` and compact `mkt=52.4%`. Pools with more than two priced rows still skip.
- B10 cited row: DuelOdds `src/services/swarm/normalizer/singlePick.ts` `resolveCitedRow` returns a row only when the token maps to exactly one event; regression added to `singlePickRowEvent.test.ts` in a separate DuelOdds PR.

## What did not change
- No board context, pick lists, shortlist filters, gate thresholds, roster, thinking, schema, migrations, Qdrant writes, deploy, or merge.

---

# Remove Invented Completion-Token Caps

Branch `freebuff/remove-invented-token-caps` from main `f2f2febec69a6b2c314ed767ae4b487536e565de` (rebased over PRs #442–#446; original base `dce07e6`). One PR; no merge, deploy, flag, env, migration, or odds pull.

## Audit table (main lines)

| Cap / limit | File:line (main) | Value | Limits | Enforced by | What breaks today / action |
|---|---|---|---|---|---|
| `SCORECARD_ANALYST_MAX_TOKENS` | `src/swarm/engine/scorecard.ts:23,68-70` | 800 | Analyst scorecard completion | Swarm-invented | Reasoning spends >800 on hidden thinking, visible JSON truncates or is empty and the seat fails over. Removed; default is no cap, explicit setting kept. |
| `SCORECARD_CRITIC_MAX_TOKENS` | `src/swarm/engine/scorecardCritic.ts:33,323,346`; `scripts/shadow-swarm/run.ts:3039` | 2,000 | Critic scorecard completion | Swarm-invented | Long critic verdicts truncate. Removed; shadow caps optional. |
| Seat output budgets / `getSeatOutputCap` | `src/swarm/capabilityRegistry.ts:95-153,894-925`; `src/swarm/agent.ts:1273-1280` | Analyst 1,536+512; critic/manager 3,584+512; grader 60+128; prompt_generator 300+256; default 1,500+512 | Default completion cap per seat | Swarm-invented | Every uncapped call gets a low cap (plus reserve) and reasoning models truncate. Removed; Agent defaults to provider real max. |
| Reasoning reserve | `capabilityRegistry.ts:163,527-661,912`; adapters | Groq 1,024; Gemini 2,048-6,144; NVIDIA/OpenRouter/Cloudflare 4,096-6,144; 0 non-reasoning | Hidden thinking inside completion budget | Swarm-invented, kept conditionally | Only added when an explicit caller cap binds below real max; clamped to real max; no-op at provider max. |
| Capability `maxOutputTokens` / `chatMaxOutputTokens` / `minOutputTokens` / `maxCompletionTokens` | `capabilityRegistry.ts:26,57,59,60,302,331,352,354,368,395,421,447,473,505,520` | 1,500 (800 Groq); chat 2,000; min 800; maxCompletion 1,500 | Provider default/chat/min completion | Swarm-invented | Low defaults and skip thresholds truncate seats. Removed; adapters use real max. |
| `practicalMaxOutputTokens` | `capabilityRegistry.ts:165,171,527-661` | 1,500-16,384 | Working output ceiling | Swarm-invented | Caps below provider max (e.g. Gemini 16,384 vs 65,536 real; Groq 1,500 vs 65,536). Removed. |
| Request-policy output defaults | `capabilityRegistry.ts:218,227,233-236,248-249`; `cohere.ts:92`; `openrouter.ts:31`; `github.ts:39`; `groq.ts:75-81`; `nvidia.ts:91` | Default 8,192; Gemini floor 4,096; Groq legacy 6,000/1,024/2,048/256; NVIDIA 2,048/8,192 | Adapter defaults / legacy clamp | Swarm-invented | Caps lower than provider max; floor overrides small caps. Removed; Groq uses 7,000 TPM remainder. |
| `GROQ_CHAT_MAX_TOKENS` / `GROQ_CHAT_MIN_TOKENS` and skip | `src/swarm/providers/groq.ts:20,22,26,51,154-166` | 2,000 / 800 | Groq chat completion and skip | Swarm-invented | Chat capped at 2,000 despite TPM room; remainder <800 skipped the seat. Removed; positive remainder sent (history pruned when scorecard cap exceeds it). |
| `GROQ_GPT_OSS_120B_MAX_COMPLETION_TOKENS` | `groq.ts:87,190` | 1,500 | `max_completion_tokens` clamp | Swarm-invented | Forced 1,500 output even when TPM budget was higher. Removed; equals max_tokens. |
| `NVIDIA_SUPER_FALLBACK_MAX_TOKENS` | `nvidia.ts:14`; `capabilityRegistry.ts:249` | 8,192 | NVIDIA Super fallback | Swarm-invented | Lower than 131,072 real max. Removed. |
| Emergency synthesis cap | `src/swarm/engine/partialResult.ts:399` | 200 | Emergency summary | Swarm-invented | Truncated fallback summary. Removed. |
| Offline reflection cap | `src/swarm/feedback/offlineReflection.ts:333` | 450 | Reflection call | Swarm-invented | Truncated reflection. Removed. |
| Lesson-overflow failure | `analystExecution.ts:2427-2435`; `promptFitPolicy.ts:1514-1560` | fail seat | Prompt fit | Swarm-invented failure | Huge lessons failed the seat. Now trims lessons first, then low-priority blocks; records `droppedBlocks` and `Prompt Trimmed for Provider Budget`. |
| Manager TPM ceiling subtraction | `promptFitPolicy.ts:4540-4541,4911-4912` | subtract `minOutputTokens` (800) | Manager prompt ceiling | Swarm-invented | Reserved an invented output floor. Removed subtraction; keeps real 7,000 TPM char ceiling. |
| Groq 5,600-char prompt cap (plus 18k chat / 6k morning) | `capabilityRegistry.ts:332,350-351`; `promptFitPolicy.ts:4853-4855` | 5,600 chars | Seat prompt chars | Real TPM-derived guard (kept) | Not a published char limit but protects the 8,000 TPM free window; calls over it risk 413/429. Kept per instruction; pages/trims prompts. |
| Gemini window | `capabilityRegistry.ts:363-365,549-558` | 1,000,000 -> 1,048,576 | Context/input tokens | Real provider limit (kept) | Corrected to real 1,048,576; calls beyond window fail with provider 400. Input caps (8k/6k) kept. |
| Manager / critic page limits | `wireContract.ts:46`; `promptFitPolicy.ts:1162,1461-1462,1615`; `scorecardCritic.ts:252`; `scorecardManager.ts:304`; `managerPageDispatch.ts:57,59` | 64 games; 10 analyst pages; 7 games/page; 64 manager/critic pages; 75,000ms page cap/20,000ms reserve | Pages, board size, per-page deadline | Swarm-invented | Boards >64 games lose tail; analyst paging capped at 10; manager page refused when shared deadline leaves <20s reserve. Kept unchanged (not completion caps). |
| Seat timeout budgets | `capabilityRegistry.ts:104-164,217-250,681`; `managerPageDispatch.ts:57,59` | Analyst 45s call/150s seat; critic 150s/330s; manager 75s/150s; grader 90s/210s; prompt_generator 30s/90s; default 30s/90s; provider 20-30s; Gemini proposer 45s; NVIDIA 45s/75s/45s/150s | Wall-clock call/seat deadlines | Swarm-invented (client) | Slow free reasoning calls time out and fail over. Kept unchanged (not completion caps). |
| Probe caps | `capabilityRegistry.ts:226`; `providers/adapter.ts` billing preflight 8; `server/modelsProvider.ts` 64; `server/liveModels.ts` maxOutputTokens 1 | 256/8/64/1 | Probe-only output | Probe-specific (kept) | Kept; not seat completion caps. |

## What changed
- Default seat completion budget is the provider real model maximum (`getProviderMaxOutputTokens`): Gemini 65,536; NVIDIA Super 131,072; NVIDIA/OpenRouter/Cloudflare/Cohere command-a-plus/Groq gpt-oss 65,536; Cohere command-a 8,192; Cloudflare gpt-oss 32,768; Groq qwen 16,384. Explicit caps are bounded only by real max; reasoning reserve is added only when an explicit cap still binds (clamped to real max; no-op at provider max).
- Groq keeps the 7,000 TPM remainder: no invented 2,000/1,500 cap, no <800 skip; sends any >=1 remainder, prunes input history when a scorecard cap exceeds the remainder.
- Removed all invented constants/functions listed above. Real limits kept: Groq prompt chars, Gemini 1,048,576 window, input caps, paging, timeouts, probes.
- Lesson trimming uses main's `fitLessonSectionToBudget` (lesson-first order, `Retrieved N of M` header) as the base in `analystExecution` and `promptFitPolicy`; zero-lesson overflow trims low-priority blocks and dropped blocks are recorded in run debug and events. No duplicate helper.
- Regression tests: new `src/swarm/providers/inventedTokenCaps.test.ts` (5 tests), prompt trim tests in `promptFitPolicy.test.ts`, no-cap capture in `offlineReflection.test.ts`; updated changed-path tests and two repro tests that pinned the removed Groq 1,500 and OpenRouter 1,800 caps.

## Checks
- Changed-path tests: 21 files passed; new regression file 5/5.
- `npm run lint` exit 0; `npm run build` exit 0; architecture map regenerated; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.
- Pre-rebase full unit: 390 passed / 10 failed files; 3,194 passed / 11 failed / 6 skipped tests. All 10 failed files reproduce on clean `dce07e6` in focused runs.
- Post-rebase (`f2f2febe`): changed-path plus main lesson/market suites 23 files / 262 tests pass; `npm run lint` exit 0; `npm run build` exit 0; architecture map regenerated; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0. Main lesson-trim (`lessonWholeText`) and market-line (`seatScope`) suites pass with main's parser unchanged.

---

# Cut 5 Gate 3 Implementation (Afternoon Seat Scope Gate Helper)

Branch: `plan/cut-5-gate-fixes` (PR #442, base `dce07e6` merged main with #441). Gate 3 only; Gate 1 and Gate 2 untouched pending Tyler approval.

## Gate 3 changes
- `src/swarm/engine/seatScope.ts`: added `isAfternoonSeatScopeActive(params, scorecardMode)` returning `Boolean(params?.afternoonSeatScope) && scorecardMode`.
- `src/swarm/engine/clusterPipeline.ts`: `seatScopeSkipCritic` uses the helper with `isScorecardMode(params, settings)`; route env checks unchanged.
- `src/swarm/engine/index.ts`: computed `afternoonSeatScopeActive` after `scorecardMode`; scoped synthesis branch and deep-analysis guard use it. No prompt, seat order, budget, contract, event, or debug change.
- Tests: `seatScope.test.ts` helper truth table; `seatScopeCriticFailover.test.ts` settings-derived scoped-pass regression with `scorecardMode` omitted.

## Gate 3 verification
- Changed-path tests first: 6 files / 73 tests passed (`seatScope.test.ts`, `seatScopeCriticFailover.test.ts`, `scorecardMode.server.test.ts`, `scorecard.test.ts`, `runLimits.test.ts`, `backtest.test.ts`).
- `npm run lint` exit 0; `npm run build` exit 0; `npm run test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0; architecture map generated with no diff.
- Parity dump against `e2de9ef` with #441 isolated:
  - Gate truth table: 648 cases (flag off/unset/on x explicit scorecard unset/true/false x settings scorecard unset/true/false x 3 tasks x workflow unset/anomaly x responseSchema unset/morning_judge x anomalyDetection unset/true): base old effective gate and new helper identical SHA-256 `521b00734cd72c3ac51d6b19d50a60d72c138d8a51a6b40620a71f97078fb1d9`; 59 active; 0 old-formula mismatches.
  - Engine gate projection vs `e2de9ef`: 48 scenarios (flag off/on x explicit scorecard unset/true/false x settings scorecard unset/true x classic/anomaly task x responseSchema unset/morning_judge), local mock providers only: identical SHA-256 `474bcd1363720e0bdbd426222a21fc42b7bbb2356cc8797dde0c39e851197ea2`; 0 diffs; 0 errors.
  - Full engine outputs vs direct parent `dce07e6` (#441 isolated): 48 scenarios; provider call order and prompt hashes, event role/action/model sequence, and normalized finalAnalysis (dynamic ids/timing counters excluded) identical SHA-256 `93ccff28679f20b27c9dd32ebb17aec163e4ea756316ae82e8a39e1db9e57da7`; 0 diffs. `git diff e2de9ef..dce07e6` has no gate-condition changes.
  - Temporary harness and extracted base trees removed before commit.
- Gate 1 and Gate 2 untouched: no diff in `runLimits.ts`, `routes/analyze.ts`, `streaming.ts`, or their tests.
- Rollback: revert this Gate 3 commit; no flags, env, migrations, deploy, odds pull, or persistent writes.

---

# Cut 4 Accepted + Cut 5 Plan (Gate Fixes)

## Cut 4 accepted on merged main `e2de9ef`
- 485 tests pass; live check on `e2de9ef` is clean; morning per-game seats still pick the strong analyst with fallbacks and the advisory Gemini critic after the merge; cut 4 is done.

## Cut 5 plan (planning only; `plan/cut-5-gate-fixes`)
- Plan: `implementation_plan.md` top section `Complexity Cut 5 — Gate Fixes Implementation Plan`; cut 4 accepted on `e2de9efdcba2f3c23c078dc9183b1a1d5e1ad5b1`. Main advanced during planning to `dce07e617ffe953f462a09254662dd899bea83e2` (#441 seat-scope key numbers, reasoning reserve, afternoon base merge); branch merged `dce07e6` and refreshed gate line references. Gate logic is unchanged; parity remains against `e2de9ef` with #441 isolated (full engine matrix direct parent `dce07e6`).
- Ordered open gate items: (1) `runLimits.isFullBoardPagedRun` raw scorecard gate (live: large auto-scorecard boards miss the 480s deadline; intentional budget change, approval needed); (2) `/api/swarm/backtest` forced boolean (offline backtests disagree with #433 routes; intentional mode-resolution change, approval needed); (3) remaining `AFTERNOON_SEAT_SCOPE` duplicate/inert gate cleanup (no behavior change; single helper in `seatScope.ts` used by cluster and engine; no approval).
- Dropped/closed: audit #1 and route forced-boolean gates fixed by #433; `maxOutTokens`/`getSeatTimeoutBudget` removed cut 1; `params.anomalyDetection`/`params.workflow` HTTP auto-enable needs a contract change (dropped); retired GitHub active enumerations elsewhere; classic-run seat-scope expansion dropped.
- Tests: `runLimits`, `backtest`, `scorecardMode.server`, `seatScope`, `seatScopeCriticFailover`, `scorecard`, then full lint/build/runtime suites. Parity harness against `e2de9ef` expects 0 diffs except approved Gate 1/2 rows (Gate 3 full output against `dce07e6` direct parent to isolate #441). Rollback: one commit per gate. Plan PR is docs-only; no implementation, flags, env, migrations, deploy, merge, odds pull, or row writes.

---

# Cut 3 Merged Live Check + Cut 4 Plan (Prompt Fit and Paging)

## Cut 3 merged live check (`20d132b2`, read-only)
- Render serves merged main `20d132b261b86478b5299111b6a49e6a689e9a72`: commit time `2026-12-24T23:35:04Z`; root `last-modified` `Thu, 24 Dec 2026 23:35:30 GMT` with `x-render-origin-server: Render`; live root HTML SHA-256 `7c75d4b0c41ad984ff38d04dabb836c1768ef96d8bea2a96cd5741d44351dc36` matches a local build from `20d132b2` (build exit 0, `cmp` 0); assets `/assets/index-7ooX1QWJ.js` and `/assets/index-KrpBuEk.css`.
- `/api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `/api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}`.
- Protected GETs all 200 (token not printed): `/api/swarm/config` 265 bytes and `/api/swarm/capabilities` 18,656 bytes byte-for-byte matches to prior live captures; model responses byte-for-byte matches with counts: gemini 12 fresh, groq 4 fresh, openrouter 3 fresh, cohere 1 stale, cloudflare 3 fresh, nvidia 17 fresh.
- One minimal free-model, no-odds analyze probe (`wf-1798155516726`, 2026-12-24T23:38:36Z–23:38:42Z): HTTP 200 in 6.04s, `x-swarm-contract: 1`, complete, partial=false, degraded=[], model_substitutions=[], tools_called=[], picks=[], `ui_title`: `Error Smoke Check Dashboard`. Attempts 1 each, failovers 0; a1 Groq `openai/gpt-oss-20b` 505ms/141 completion tokens; manager Gemini `gemini-3.5-flash-lite` 2,108ms/347 completion tokens; timeout_summary none. Debug GET `/api/debug/runs/wf-1798155516726` returned 200.
- Row result: probe wrote no game row and no judgment row (analyze path has no `game_judgments` write; no odds pull; tools called none, picks empty). A `swarm_run_debug` trace row may persist if `SWARM_RUN_DEBUG_PERSIST=1`. Direct DB verification was unavailable: Supabase MCP returned Unauthorized, Postgres MCP DNS failed for `db.uatbvreevshidjossbky.supabase.co`, and the connected Supabase account lists only personal project `uthqgfryvdyccvhosfpu`, not DuelOdds `uatbvreevshidjossbky`. No flag, env, migration, deploy, or merge changed.

## Cut 4 implementation (PR #439, `plan/cut-4-prompt-fit-paging`)

- Single portable owner `src/swarm/promptFitPolicy.ts`: budgets/bounds and `promptFitsBounds`, trim pipeline, critic/manager/lifecycle/betting fit, Groq cap/prune, full-slate/full-board/manager paging, page composition/merges, and critic page selection. Deleted `context/promptBudget.ts`, `engine/promptTrimmer.ts`, `engine/seatFit.ts`, `engine/fullSlatePaging.ts`, and `engine/fullBoardContext.ts`; kept `engine/managerPageDispatch.ts` as dispatch only.
- Rewired `agent.ts`, `synthesisPipeline.ts`, `analystExecution.ts`, `lifecycle.ts`, `scorecardManager.ts`, `scorecardCritic.ts`, `groq.ts`, `blackboard.ts`, `clusterPipeline.ts`, `engine/index.ts`, `verificationPipeline.ts`, `seatToolLoop.ts`, `runDebugRecord.ts`, shadow scripts/tests, repro tests, live-verify paths, and docs. Excluded items remain out: token-aware `assertPromptFits`, scorecard `+2` reserve removal, model in `fitChunkToProvider`, and 1M cap above 32k. No flag, env, migration, merge, deploy, or odds pull.
- Tests: new `src/swarm/promptFitPolicy.test.ts` 15/15; moved/changed-path suites pass; Groq provider tests 19/19; shadow suite 7/8 files (125 tests) pass, `dailyLoop` manager-leg failure matches clean `20d132b2`; changed repro tests 44/44 pass; live-verify checks 24/24 pass. `npm run lint`, `npm run build`, `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server`, and architecture map generation all exit 0.
- Parity dump against `20d132b2`: 10 scenario groups / 523 cases; base and new canonical JSON SHA-256 `7344f7782604cb96ddeb1f164678aa7f78164709795c367f1dd789e40ae985dc`; byte-identical (`cmp` 0), 0 diffs. Scenario groups: limits matrix, trim corpus, critic fit, manager fit + Agent fallback safety, seat fit, full-slate paging, full-board/manager pages, critic selection/paths, chunk/Groq, manager page dispatch. Temporary harness and base worktree removed before commit.
- Full unit: 399 files, 387 passed / 12 failed files; 3,173 passed / 18 failed / 6 skipped tests. Clean `20d132b2` focused run reproduces 17 of 18 failures; extra `wf1795652004895` S2.3 timing check passes standalone. Morning per-game PR is not merged into `origin/main` (`20d132b2` unchanged at final fetch); no rebase or shared-file resolution was needed.

## Cut 4 plan (planning only; `plan/cut-4-prompt-fit-paging`)
- Plan: `implementation_plan.md` top section `Complexity Cut 4 — Prompt Fit and Paging Implementation Plan`, based on merged main `20d132b2`.
- One portable owner `src/swarm/promptFitPolicy.ts` for budgets/bounds and fit predicates, trim pipeline, critic/manager fit, Groq prompt cap/prune, full-slate/full-board/manager paging, page composition, and merges. Delete `context/promptBudget.ts`, `engine/promptTrimmer.ts`, `engine/seatFit.ts`, `engine/fullSlatePaging.ts`, `engine/fullBoardContext.ts`; keep `engine/managerPageDispatch.ts` as provider dispatch only; remove duplicate 32,000 manager literals and route `agent.ts`, `synthesisPipeline.ts`, `analystExecution.ts`, `lifecycle.ts`, `scorecardManager.ts`, `scorecardCritic.ts`, `blackboard.ts`, `engine/index.ts`, `verificationPipeline.ts`, `seatToolLoop.ts`, `runDebugRecord.ts`, and `providers/groq.ts` through policy.
- Behavior preserved exactly; intentional behavior changes for approval: **none**. Tests include new direct `fitSeatContent` and `planFullSlatePages` coverage plus moved suite imports and lint/build/runtime suites. Parity dump runs base/new scripts over 10 scenario groups with expected 0 diffs. Rollback is docs close/revert for this plan, or `git revert` cut 4 commits and redeploy prior commit with no data cleanup. Plan PR is docs-only; no implementation, flags, env, migrations, deploy, or merge.

---

# Cut 3 Implementation (Seat Chain Policy) + Cut 2 Merged Live Check

## Cut 3 implementation (PR #438)
- Added portable `src/swarm/seatChainPolicy.ts` as the single owner of seat order, attempt/failure budget, run-scoped parking, and sibling skip. Moved `MANAGER_CHAIN`, analyst safety fallbacks, morning pool/seat plan, 1M/role ordering/seat-independence, per-game constants, verifier candidates, and JSON recovery candidates; added `resolveSeatTargets`, `resolveAgentRuntimeChain`, `resolveAgentTargets`, `findNextSeatTarget`, `selectSeatFailoverTarget`, `resolveSeatAttemptBudget`, `getSeatChainState`/parking helpers, `evaluateSeatFailureParking`, `shouldSkipSiblingTargets`, `decideCallTransition`, and `createProviderFailureBudget`.
- Rewired `engine/agentResolution.ts`, `agent.ts`, `engine/managerPageDispatch.ts`, `engine/analystExecution.ts`, `engine/verificationPipeline.ts`, `morning/perGameBeta.ts`, `engine/synthesisPipeline.ts`, and `providers/callExecutor.ts`. Deleted `engine/managerChain.ts`, `engine/morningProviders.ts`, `engine/seatIndependence.ts`, and `seatModelFailures.ts`; updated imports/tests/docs and regenerated the architecture map. `callExecutor.ts` keeps `resolveCallPolicy`, `executeProviderCall`, `classifyCallFailure`, and `MAX_CALL_ATTEMPTS`.
- Approved intentional changes: one shared 2-failure budget per seat + `provider::model` across repeated seat calls (generic failures park after 2; cap failures immediate; manager cap/TPM immediate preserved), and consistent Gemini sibling skip in manager pages, analyst pages, and verifier/JSON recovery while `Agent.run` behavior stays unchanged.
- No flags, env, migrations, odds pull, merge, deploy, or persistent writes. Rollback: revert the cut 3 commit(s), push/review rollback, and restart; in-memory seat state resets and no data cleanup is needed.

## Cut 3 tests and checks
- Changed-path suite (18 files): 15 files / 153 tests pass; 3 files / 4 tests fail. All four failures reproduce as baseline or load-sensitive, not regressions: `seatIndependence.test.ts` 2 timeouts match base `118c18d`; `wf1795734233660...` fails the same `75000 <= 18000` stale assertion on base; `wf1795624413788...` fails only in parallel and passes standalone (8/8) on both branches.
- `seatChainPolicy.test.ts` 18/18 (chain/data snapshots, transition and budget moved coverage, failure budget/seat isolation, cap/manager parking, sibling-skip matrix, next-target selection, recovery/verifier order, Agent repeated-failure parking, manager page sibling skip, manager cap/TPM immediate park). `callExecutor.test.ts` 16/16 (single-call retry/classification/executor only); `fullBoardAllSeats.test.ts` 17/17 (scorecard a1 timeout test updated for two-failure Gemini parking).
- `npm run lint` exit 0; `npm run build` exit 0; `npm run test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.

## Cut 3 parity dump (base `118c18d` worktree vs branch)
- Local deterministic stubs only (no network, DB, or paid calls): 12 chain-resolution scenarios (default, explicit fallbacks, morning, seat independence, manager 1M, quant peer, limiter cooldown, missing key, morning plan, manager chain, verifier normal, verifier manager 503), 384 transition decisions (16 failure families x 24 inputs), 4 failure-budget sequences (21 steps), 8 Agent runtime scenarios, and 2 manager page scenarios. 4,644 base leaf values vs 4,639 new (excluding metadata); all match except 12 leaf-level differences across 5 fields in two approved intentional scenarios (metadata `branch`/`generatedAt` differs as expected):
  1. `agentScenarios.genericBudget.calls`: base `[gemini, groq, gemini, groq, gemini, groq]` vs new `[gemini, groq, gemini, groq, groq]` (third run skips parked Gemini).
  2. `agentScenarios.genericBudget.events`: third-run failover events are replaced by one `Provider Skipped` event (`seat_model_failed_in_run`, `failureReason: seat_failure_budget`).
  3. `agentScenarios.genericBudget.parking`: base `null` vs new `seat_failure_budget`.
  4. `managerScenarios.geminiTimeoutSiblingSkip.calls`: base `[gemini-3.5-flash-lite, gemini-3.1-flash-lite]` vs new `[gemini-3.5-flash-lite, cloudflare]`.
  5. `managerScenarios.geminiTimeoutSiblingSkip.providersUsed`: base `[gemini]` vs new `[cloudflare]`.
- Exact matches include all chain/order/verifier scenarios, Agent preserve/LB/peer/forced order, Agent Gemini timeout sibling skip, Agent cap parking (`empty_completion`), Quant NVIDIA one-attempt budget, manager two-failure parking, all 384 transitions, and all failure-budget steps. Scratch parity script and base worktree removed before commit.

---

## Merged build live check
- Confirmed Render built `118c18d075337b2fe18962b36ab3dacf938d6107`: commit time 2026-12-24T22:49:43Z; root `last-modified` 22:50:01 GMT with `x-render-origin-server: Render`; root HTML SHA-256 `7c75d4b0c41ad984ff38d04dabb836c1768ef96d8bea2a96cd5741d44351dc36` matches recorded build; `/api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `/api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}`.
- Protected GETs all 200 with same token (not printed/committed): `/api/swarm/config` 265 bytes, `/api/swarm/capabilities` 18,656 bytes, both exact byte matches to recorded values; six `/api/swarm/models?provider=...` responses exact byte matches: gemini 12 fresh, groq 4 fresh, openrouter 3 fresh, cohere 1 stale, cloudflare 3 fresh, nvidia 17 fresh. One first cloudflare read warmed stale; repeat matched.
- Approved minimal free-model, no-odds analyze probe #2: HTTP 200, workflowId `wf-1798152733689`, `x-swarm-contract: 1`, complete, partial=false; attempts 1 each, failovers 0, `tools_called: []`, no model substitutions; Groq `openai/gpt-oss-20b` analyst 713ms / 77 completion tokens, Gemini `gemini-3.5-flash-lite` manager 1,283ms / 339 completion tokens; learning store skipped; feedback/profiling/tiered cache disabled. No game or judgment row observed. `GET /api/debug/runs/wf-1798152733689` returned 200 in-memory debug record proving `SWARM_RUN_DEBUG=1`; debug trace persistence row may exist if `SWARM_RUN_DEBUG_PERSIST=1` (same caveat as probe #1).
- Second-failure retry cap evidence: local stub `callExecutor.test.ts` 21/21 pass (at most two attempts; second error surfaced; combined failure sequences stop after two); `parity.new.json` shows max 2 attempts for `format-format-success`, `429-then-timeout`, `transient-503-success`.

## Cut 3 plan (planning only)
- New `src/swarm/seatChainPolicy.ts` is the single portable owner of seat order, seat attempt/failure budget, run-scoped parking, and sibling skip. It receives moved data tables and builders from `engine/managerChain.ts`, `engine/morningProviders.ts`, `engine/seatIndependence.ts`, `seatModelFailures.ts`, per-game seats, verifier selection, and JSON recovery.
- Call sites merge into it: `engine/agentResolution.ts` (`resolveSeatTargets`), `agent.ts` (`resolveAgentRuntimeChain`, `findNextSeatTarget`, `selectSeatFailoverTarget`, `resolveSeatAttemptBudget`), `engine/managerPageDispatch.ts` (`resolveAgentTargets`, shared seat chain state, parking), `engine/analystExecution.ts`, `engine/verificationPipeline.ts`, `morning/perGameBeta.ts`, and `engine/synthesisPipeline.ts`; `providers/callExecutor.ts` retains only single-call retry/classification/executor, with `decideCallTransition` and `createProviderFailureBudget` moved to policy.
- Behavior kept: all existing target orders, filters, events/errors, cut 2 retry rules, budgets, cooldowns, and Agent sibling skip. Intentional changes: one shared 2-failure budget per seat+`provider::model` across repeated seat calls (generic failures park after 2; cap failures immediate; manager cap/TPM immediate preserved), and consistent Gemini sibling skip in manager pages, analyst pages, and verifier/JSON recovery (Agent unchanged).
- Tests: new `seatChainPolicy.test.ts` (chain snapshots, failure budget/parking, sibling skip, next-target selection, attempt budget), move transition/budget tests from `callExecutor.test.ts`, update direct importers/repro tests, add repeated-call parking and page sibling-skip regressions. Parity dump against `118c18d` covers chain-resolution matrix and runtime transition/failure matrix; expected diffs limited to the two intentional changes. Rollback: revert PR and restart process; no migrations/data cleanup.

---

# Cut 1 Live Check (read-only) + Cut 2 Plan

## Live check evidence
- Main commit `b985284f5e480a60d5a587aa2daac3a1a2c59797` committed 2026-12-24T21:18:53Z.
- Render root `/` `last-modified` Thu, 24 Dec 2026 21:19:12 GMT, `x-render-origin-server: Render`; live root HTML SHA-256 `7c75d4b0c41ad984ff38d04dabb836c1768ef96d8bea2a96cd5741d44351dc36` equals local `dist/index.html` built from `b985284`; asset refs `/assets/index-7ooX1QWJ.js`, `/assets/index-KrpUpbEk.css`.
- 2026-12-24T21:34:06Z: `GET /api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `GET /api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}`.
- Deploy of exact SHA is inferred (merge time + fresh last-modified + matching build hash); GitHub deployment/check status is empty, no Render API key, and `/server.mjs` returns 404.

## Live read-only parity (after token supplied)
- Supplied bearer token used only for this check; never printed or committed. All protected GETs returned HTTP 200: `/api/swarm/config` (265 bytes), `/api/swarm/capabilities` (18,656 bytes), and `/api/swarm/models?provider=...` for gemini, groq, openrouter, cohere, cloudflare, nvidia.
- Compared with local `e2a96a8` baseline build (approved): `/config` and `/capabilities` are exact JSON matches. Capabilities contractVersion 1; 13 features true; 6 configured providers; 13 endpoints; 8 invariants; 24 tools.
- `/models` route/provider code is unchanged (`git diff e2a96a8..b985284 -- src/swarm/server` empty); baseline `capabilityScore` matches live 40/40 models. Offline baseline differs only in live probe status/list and `· cNN` display suffixes. Live fresh counts: gemini 12, groq 4, openrouter 3, cohere 1 stale, cloudflare 3, nvidia 17.

## Approved minimal analyze probe
- One free-model, no-odds analyze probe approved and run; no rerun. HTTP 200, workflowId `wf-1798149176883`, `x-swarm-contract: 1`, status complete.
- `fastPathEligible=false` (calibration prepend; 131 tokens / 426 bytes); Groq `openai/gpt-oss-20b` analyst 461ms / 102 completion tokens, then Gemini `gemini-3.5-flash-lite` manager 4,183ms / 397 completion tokens; total cost ledger `$0.000463`; `tools_called: []`, no odds tools/pulls, no fallback; ui_title `Error Smoke Check Dashboard` (learning store skipped); feedback/profiling/tiered cache disabled. `/api/swarm/metrics`: totalRequests 8, activeRuns 0. No game/judgment row observed.
- **Caveat/risk:** `GET /api/debug/runs/wf-1798149176883` returned 200 in-memory debug record, proving `SWARM_RUN_DEBUG=1`; async persistence may have inserted a `swarm_run_debug` row if `SWARM_RUN_DEBUG_PERSIST=1`. Could not verify: Postgres MCP returned `ENOTFOUND`, Supabase MCP returned `Unauthorized`. The full swarm also did read-only Qdrant retrieval despite `disableMemoryRetrieval:true`.

## Cut 2 implementation (single call executor)
- New `src/swarm/providers/callExecutor.ts` owns max 2 HTTP attempts per logical call, retry/backoff policy, failure classification, and provider transition/failure-budget decisions: `resolveCallPolicy`, `executeProviderCall`, `classifyCallFailure`, `decideCallTransition`, `createProviderFailureBudget`.
- `baseOpenAi.ts`, `gemini.ts`, `openrouter.ts`, `limiter.ts`, `agent.ts`, and `managerPageDispatch.ts` now delegate retry/classification/transition logic to it. Limiter executes `fn()` once and holds its slot across adapter retries; Agent keeps validation retries but no longer retries transport failures or sleeps 2s/4s on the same target.
- Second commit deletes cut 1 shims `src/swarm/modelCapabilities.ts` and `src/swarm/seatOutputBudget.ts`, rewrites imports to `capabilityRegistry.ts`, updates tests/docs, and regenerates the gitignored architecture map. No flags, env, DB migration, deploy, merge, or odds pull.

## Parity dump (base `b985284` worktree vs current)
- 102 scenarios: 86 adapter scenarios across six providers + 16 Agent transition scenarios. 84 match exactly on request bodies/headers/directives, attempt counts, delays, timeout hooks, results/errors, and transitions.
- 18 intentional diffs (14 adapter, 4 Agent), all in planned single-executor categories:
  - `format-format-success` (cloudflare, cohere, groq, nvidia, openrouter): base 3 attempts/success vs new 2 attempts/400 error.
  - `429-then-timeout` (all six providers): base surfaces original 429 vs new surfaces second timeout; NVIDIA base 3 attempts vs new 2.
  - `billing-preflight-timeout::gemini`: base 2 attempts vs new 1.
  - `noRetry-timeout::gemini` and `::nvidia`: base 2 attempts vs new 1.
  - Agent `timeout-failover-no-adapter-marker`: base retried Gemini once (3 calls) vs new immediate failover (2 calls).
  - Agent `503-failover`: base limiter retried mock adapter 503 (groq twice, success) vs new limiter no retry + failover cloudflare.
  - Agent `503-no-fallback`: base limiter+Agent retries (3 calls, 2,000ms delay) vs new 1 call/error.
  - Agent `parse-failure-no-fallback`: base 2 calls + 2,000ms delay vs new 1 call.

## Checks
- Focused changed-path suites: callExecutor 21 tests; limiter, gemini/nvidia/openrouter/groq/cloudflare/cohere, agent fallback/attempt diagnostics/critic failover, l42 deadline recovery, fullBoardAllSeats, manager fallback/chain/schema, seatScopeCriticFailover, toolJsonTimeoutQdrant, providerBillingEligibility, providerQuotaDeadRoutes, capabilityRegistry, analystThinkingBudget - all passed.
- `npm run lint` (`tsc --noEmit`): exit 0.
- `npm run build`: exit 0.
- Non-unit suites `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server`: all exit 0.
- `npm run test:unit`: 383 passed files, 14 failed files (19 tests; 3,144 passed, 6 skipped) vs clean `e2a96a8` baseline 382 passed files / 13 failed files (18 tests). 17 failures are unchanged baseline failures; `agent.fallbackOrder` now passes after its limiter test was updated; the 2 extra failures are timing-sensitive under full parallel load and pass standalone: `wf1795624413788` fast-skip (8/8 in 148ms; full-run elapsed 94ms vs <50ms) and `marketFullSlate` L40b (4/4 standalone passes, ~3.9-4.3s vs 5,000ms timeout). `wf1795448851648` updated for limiter no-retry (10/10 pass).
- Architecture map regenerated with `node scripts/generate-architecture-map.mjs` (gitignored; shim rows removed, `callExecutor.ts` listed).

## Rollback
- One PR, no migrations, flags, env vars, or persistent writes. Revert the two PR commits and restart the process so in-memory limiter/cooldown/breaker state resets; re-deploying `b985284` restores prior behavior. No data cleanup needed.

## Remaining needs
- Verify whether the probe inserted a `swarm_run_debug` row (DB access unavailable; check `SWARM_RUN_DEBUG_PERSIST`).
- Optional: Render API key to confirm the deployed commit SHA.
- Review/merge the PR.

---

# Complexity Cut 1: Capability Registry — Walkthrough

## What changed
- `src/swarm/capabilityRegistry.ts` (new) is the single home for capability, output-profile, seat-budget/deadline, daily-reset, and adapter timeout/output policy tables.
- `src/swarm/modelCapabilities.ts` and `src/swarm/seatOutputBudget.ts` are now re-export shims; old imports keep working.
- Adapters (`gemini`, `groq`, `nvidia`, `cloudflare`, `cohere`, `openrouter`, `github`), `limiter.ts`, `agent.ts` (`GEMINI_PROPOSER_TIMEOUT_MS`), `context/promptBudget.ts`, and `engine/seatToolLoop.ts` read those values from the registry. Provider metadata lists and seat role predicates are unchanged.
- Removed `getSeatTimeoutBudget`/`SeatTimeoutBudget` and `SeatBudget.maxOutTokens`; `scripts/shadow-swarm/run.ts` and `scripts/shadow-swarm/seatModelFit.test.ts` compute the same page-aware timeout from `seatTimeoutBaseMs`/`seatTimeoutPerPageMs`.

## Parity evidence
- Pre/post behavior dump (`tsx`, 10 providers x 15 models): capabilities, output profiles, seat caps, limiter limits/maps, daily resets/day math, known-profile checks and explicit-cap bounds matched exactly (PARITY_OK).
- Golden tests: `src/swarm/capabilityRegistry.test.ts`.

## Rollback
- Single PR, no migrations/flags/env/persistent writes. Revert the PR commit and restart the process to clear in-memory limiter/registry state; no data cleanup is needed.

## Checks
- Changed-path suites (`capabilityRegistry`, `promptBudget`, `analystThinkingBudget`, provider adapter/quota/limiter suites, `seatToolLoop`, `fullBoardAllSeats`, `toolJsonTimeoutQdrant`, `agent.criticFailover`, `l42AnalystDeadlineRecovery`, `agent.attemptDiagnostics`, shadow `seatModelFit`): 24 files / 225 tests passed.
- Pre/post behavior dump parity: PARITY_OK (10 providers x 15 models; caps, output profiles, seat caps, limits, resets, day math, known-profile checks, explicit-cap bounds).
- `npm run lint` (`tsc --noEmit`): exit 0.
- `npm run test:unit`: 382 passed files, 13 failed files (18 tests). All 13 files fail identically on clean `e2a96a8` (verified in a throwaway archive): stale timeout/repro expectations and known `agent.fallbackOrder` / `seatIndependence` failures; none touch the changed files.
- `npm run test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server`: all exit 0.
- `npm run build`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0 (wrote `docs/ARCHITECTURE_MAP.md`, 378 lines, gitignored).
- Live read-only parity checks against DuelOdds were not run (no authenticated endpoint/token used).

---

# Adapter-Boundary Timeout Diagnostics — Walkthrough

## What changed
- Adapter-internal timeout retries now report every timed-out attempt at the shared fetch/adapter boundary through `ProviderCallOptions.onTimeoutAttempt` (`providers/adapter.ts` helper, used by OpenAI-compatible `baseOpenAi.ts` and `gemini.ts`).
- Agent writes a `Seat Attempt` error event for each reported timeout with provider, model, elapsed ms, `errorType: 'timeout'`, `httpStatus`, `errorMessage`, `errorBody` when present, token counts when present, `earlierProviderOrModelAnswered`, truncated `earlierProviderOrModelAnswer.answerSnippet`, total `inFlightSeatCalls`, and provider-specific `inFlightProviderCalls`.
- `runDiagnostics.ts` preserves the new fields and timeout summary counts adapter-internal timeouts. Hard-fail timeouts already reported by the adapter skip the duplicate Agent attempt event; no-retry failures still write `judge_failed` in morning per-game beta.

## Checks
- Changed-path suites: 7 files, 73 tests passed (`agent.attemptDiagnostics`, `morning/perGameBeta`, `providers/nvidia`, `providers/gemini`, `providers/groq`, `providers/cohere`, `providers/cloudflare`).
- `npm run lint` - exit 0.
- No network or paid provider calls; all tests use stubbed fetch.

---

# PR #432 Follow-up — Walkthrough

## What changed
- Game-filtered retry: `POST /api/swarm/morning` accepts `{"date":"YYYY-MM-DD","resume":true,"eventIds":["nba-401910177"]}`; `runMorningSlate({ dateInput, resume: true, eventIds })` and client `morning({ date, resume, eventIds })` / `morningAsync(...)` accept the same filter.
- Filtered resume reads only saved `game_board_v2` rows and saved morning context, with zero ESPN board pulls and zero odds pulls. A requested id that is missing from the saved board, already has a finished judgment, or has no posted price is skipped and listed in summary `notRetried` and `skippedGames` as `not_retried` with the reason.
- Timeout diagnosis: every timed-out attempt now logs and stores provider, model, elapsed ms at cutoff, error type, HTTP status, error message/body when returned, token counts when returned, whether the same provider/model answered another game earlier in the run and that call elapsed ms, and in-flight seat call count at failure.
- Per-run timeout summary line: `[Timeout Summary] <provider>/<model> waitedMs=<max> (timeouts=<n>); ...` appears in diagnostics (`timeoutSummary`), engine result (`timeout_summary`), engine run log, and morning per-game summary (`timeoutSummary`) and log.

## Checks
- `npm run lint` - exit 0.
- Changed suites: `agent.attemptDiagnostics`, `perGameBeta`, `runDiagnostics.seatModels`, `agent.criticFailover`, `seatToolLoop`, `toolCallingCriticTimeout.repro` - 56 passed; broader morning/route suites - 201 passed.
- `node scripts/generate-architecture-map.mjs` - wrote `docs/ARCHITECTURE_MAP.md` (377 lines).
- Live provider retry not run (no paid calls).

---

# Morning Resilience — Walkthrough

## What changed
- Morning per-game beta no longer stops on a timeout or single-game 429. It records the failed game, moves on, and stops only on a provider-wide block (quota cap on every provider in the chain or auth/key failure).
- On a provider-wide block, every remaining priced game gets a saved row: column `status='judge_failed'` (allowed by the unchanged constraint), `model_snapshot.per_game_beta.status='not_run'`, and `stop_reason`; the run report uses `status='not_run'` and carries `stopReason`.
- Resume mode reads the saved board from `game_board_v2`, selects only priced rows whose saved judgment is `not_run` or `failed`, runs the per-game path, reports `paidBoardPulls=0`, and makes no ESPN board request.
- Critic deadlines: per-call **60s -> 150s**; critic stage **180s -> 330s** (two attempts fit: 2 x 150s <= 330s). Other seats keep their timeouts; timeout failover is unchanged. NVIDIA critic slow-model clamp now allows the 150s per-call timeout; manager stays 60-90s.
- Every seat attempt emits `Seat Attempt` into context events/tracer with provider, model, elapsed ms, error type (`timeout`, `empty_completion`, `429`, `other`) and provider token counts when returned. Diagnostics exposes `seatAttempts` and `fallbackSummary`; run result exposes `fallback_summary`; morning beta summary exposes `fallbackSummary`.

## How to start resume mode
`POST /api/swarm/morning` with body `{"date":"YYYY-MM-DD","resume":true}` (sync or `Prefer: respond-async`), or call `runMorningSlate({ dateInput: 'YYYY-MM-DD', resume: true })` / client `morning({ date, resume: true })`.

## DB
No migration. `game_judgments_status_check` already allows `judge_failed`. Not-run state lives in existing `model_snapshot.per_game_beta`.

## Checks
- `npm run lint` - exit 0.
- Affected suites: `perGameBeta`, `agent.attemptDiagnostics`, `analystThinkingBudget`, `seatToolLoop`, `runDiagnostics.seatModels`, `agent.criticFailover`, `toolCallingCriticTimeout.repro`, `slateCoverage`, `judgeValidationRetry`, `slateMemoryFlag`, `criticVetoBinding`, `afternoonBase`, `evidencePlan`, `seatBriefs` - passed.
- Live morning/afternoon provider runs not executed here (no env keys / no paid calls).

---

# Afternoon Live-Run Breaks — Walkthrough

## What changed
- `src/swarm/engine/index.ts`: seat-scope critic success from a failover answer is accepted; later stage-2 critic audit no longer marks it failed; only a fully exhausted critic chain fails closed as `Risk Critic Unavailable`.
- `src/swarm/agent.ts`, `src/swarm/engine/agentResolution.ts`, `src/swarm/engine/runDiagnostics.ts`: fallback targets prefer a provider/model not active on another analyst; if a fallback still collides, the answer is kept and `diversity_degraded` is written to events, tracer, and diagnostics (`diversityDegraded`, `diversityDegradedNotes`).
- `scripts/dry-build-afternoon-prompt.ts`: loads `.env` files, validates/takes the requested date, reads `game_context_current` for that date, creates scoped groups, batches by wire limits, merges context-store reads, and states clearly when fixture data is used.
- `src/swarm/morning/supabase.ts`: failed game row writes `status: 'judge_failed'` instead of disallowed `'failed'`. `perGameBeta.ts`: remaining games skipped after a provider-block stop carry the stop reason on `skippedGames` and per-game reports.

## DB / constraint details (not changed here)
- Database: `postgres`; Supabase project: `uthqgfryvdyccvhosfpu` (host `db.uthqgfryvdyccvhosfpu.supabase.co`, Postgres 17.6).
- `game_judgments_status_check`: `CHECK ((status = ANY (ARRAY['judged'::text, 'awaiting_lines'::text, 'live'::text, 'final'::text, 'void'::text, 'judge_failed'::text])))`.
- Live run skip reason: 12 skipped games were skipped by design after the per-game beta run stopped on the NVIDIA timeout (`provider_cap_blocked`); they were not individually attempted/failed. They now record `stopReason`.

## Checks
- `npm run lint` — exit 0.
- New/affected suites: `agent.diversity`, `seatScopeCriticFailover`, `perGameBeta`, `seatScope`, `agent.criticFailover`, `criticIntegrity.integration`, `runDiagnostics.seatModels`, `afternoonBase`, `gameContext` — passed.
- Dry build `2026-12-23` without local env — fixture path clearly marked `fixtureUsed: true`; live path could not be run here (no env/no paid calls).
- Note: `agent.fallbackOrder` single-empty-retry and two `seatIndependence` long manager trim tests fail/timeout on the base code and are unrelated to these changes.

---

# Afternoon Seat Scope — Walkthrough

## What changed
- `src/swarm/engine/seatScope.ts` (new): `AFTERNOON_SEAT_SCOPE` flag gate (default off, exact `1`/`true`); `buildCriticPrompt` (proposed legs only, per-leg dossier, price, analyst stated reason); `parseCriticRisks` (risks only; veto/pass/fail fields stripped); `buildManagerPrompt` (proposals + critic risks + requested scope + constraints, no full board); `parseManagerDecision` (accept/decline every leg and parlay; accepted high-risk leg without `riskAcceptanceReason` becomes a decline; parlay drops high-risk leg with no stated reason); `buildSecondRoundBrief` / `buildGapFillPrompt` (accepted legs marked DONE, manager brief attached, full board returned to analysts, gap fillers only); `recheckAcceptedLegPrices` (moved or missing price gets one quick look then drops; stale price never locked); `runSeatScopedSynthesis` (one second round maximum, call log, metrics).
- `src/swarm/engine/clusterPipeline.ts`: when `afternoonSeatScope` is on, proposer seats run with the full board and the early full-board critic pass is skipped; the scoped critic runs after proposals exist.
- `src/swarm/engine/index.ts`: flag-on branch builds proposed legs from blackboard scorecards/cited rows, runs the existing critic/manager agents with the scoped prompts, supports one analyst gap-fill round on the full board, re-checks prices from the current request snapshot before lock, and attaches `seat_scope_metrics`.
- `src/swarm/engine/types.ts`, `src/swarm/server/routes/analyze.ts`: pass `afternoonSeatScope` only when the flag is on (excluded for morning_judge and seed manifests); flag off unchanged.
- `scripts/dry-build-seat-scope.ts` (new): fixture dry build. `src/swarm/engine/seatScope.test.ts` (new): 15 tests.

## Dry build (20-game fixture, 131 rows, 3 proposed legs)
- Source: `scripts/live-verify/fixtures.ts` (`main`, 20 games / 131 rows); dry build only, no LLM seats called; seat responses stubbed.
- Critic prompt chars: **13,426 before -> 1,102 after**.
- Manager prompt chars: **12,963 before -> 978 after**.
- Expected call count for a 3-leg run: **4 without second round** (2 analysts + critic + manager) and **8 with second round** (+2 analysts + critic + manager).
- Actual dry-run orchestrator calls: 2 without second round (analyst reports supplied; critic + manager) and 5 with second round (critic + manager + 2nd-round analyst callback + critic + manager); the 4/8 expected counts include the round-1 analyst calls run by the cluster pipeline.

## Checks
- `npm run lint` — exit 0.
- `npx vitest run src/swarm/engine/seatScope.test.ts` — 15 passed.
- Affected suites: `scorecardCritic.test.ts`, `criticAnalystScope.test.ts`, `criticScopedEvidence.test.ts`, `waveBudgetPacing.test.ts` — 4 files, 21 passed.
- `node scripts/generate-architecture-map.mjs` — exit 0.
- No env change and no flag turn-on.

---

# Afternoon Morning-Judgment Base — Walkthrough

## What changed
- `src/swarm/morning/morningRecord.ts` (new): fixed-schema morning record + builder + legacy row recovery. Every field is required; `recordedAt` is set on each build.
- `src/swarm/morning/index.ts` / `perGameBeta.ts` / `supabase.ts`: attach a fresh `model_snapshot.morning_record` whenever a judgment is saved or re-run; on-demand drill-down selects and returns `model_snapshot` so `get_game_context` / `duelodds_supabase_lookup` return the full record.
- `src/swarm/morning/afternoonBase.ts` (new): compact afternoon prompt builder (one line per priced game, `moved` flag, delta blocks only for moved games, tool guidance), morning-record fetch, and per-seat drill-down metrics including games reached and fields reached.
- `src/swarm/server/routes/analyze.ts`: `AFTERNOON_MORNING_BASE` wiring for `/api/swarm/analyze` and `/api/swarm/stream`; compact prompt replaces full context feed only when the flag is on and morning records exist, otherwise existing path continues.
- `src/swarm/engine/types.ts`, `memoryGrounding.ts`, `index.ts`, `runDiagnostics.ts`: compact-prompt mode skips full snapshot/on-demand feed injection; metrics are written into the result, `finalAnalysis`, diagnostics, and a run-log event.
- `scripts/dry-build-afternoon-prompt.ts`: dry prompt build; tries live Supabase then falls back to the repo fixture with an explicit source label.

## Dry build numbers (2026-12-23 requested)
- Source: fixture fallback (no live Supabase credentials / no live rows for 2026-12-23; fixture data date 2026-11-06), 2 games, 0 moved.
- Prompt chars before: 5,538; after: 1,290.
- Per-seat drill-down counts from this dry build (no seats invoked): a1=0, a2=0, critic=0, manager=0.
- Games with full detail: none; fields reached: none.

---

# Full Board for Every Slate-Reasoning Seat — Walkthrough

## Problem
On `origin/main` `680fd6c`, several seats did not receive the complete slate:
- Paged analyst rows came from dossier entries, not header options, so rows lost board prices/lines.
- Early Risk Critic, Scorecard Critic, and Scorecard Manager ran over scoped/capped boards; early critic had no paging and scoped tool pulls.
- Normal Manager compile scoped headers/dossiers to proposed games; verification sliced `rawBoard` to 1,600 chars and lifecycle ran a single manager prompt.
- Paging was capped at 10 calls rather than the 64-event board limit.

## Base / Branch
- Base: `origin/main` `680fd6c`
- Branch: `fix/full-board-all-seats`

## Changes

### Shared full-board paging
`src/swarm/engine/fullBoardContext.ts` (new):
- `resolveCriticBoardLimits` / `resolveManagerBoardLimits` derive provider-specific char/token limits (Groq manager 18,000 chars / 5,800 input tokens).
- `planFullBoardPages` wraps full-slate planning with `maxPages: MAX_SLATE_EVENTS` (64).
- `formatFullBoardCompactText`, `pageBoardText`, `promptContainsFullBoard`.
- `mergeClassicCriticPages`, `mergeClassicSeatPages`, `mergeCriticScorecardPages`, `mergeScorecardSeatPages`, `mergeManagerResponses` preserve picks/verdicts/coverage across pages; critic merger unions plan-covered and tool-covered event ids.

`src/swarm/engine/fullSlatePaging.ts`:
- `rowsWithBoardPrices` formats every game header option with id, market, side, line, and price; `buildFullBoardEntries` enriches every header entry.
- Planner cap raised to `MAX_SLATE_EVENTS` (64 pages max); paged dossiers keep full team names and price-complete rows. 37 games → 6 pages (7,7,7,7,7,2); 64 games → 10 pages (9×7,1).

### Proposers and early Risk Critic
`src/swarm/engine/analystExecution.ts`:
- a1/a2 classic and scorecard paging uses full headers, full dossier entries, and price-complete rows; merged result/visibility reports all games and rows.
- Early Risk Critic parses full headers, builds full-board entries/page plans, computes per-page proposed-pick summaries from header options + dossier rows + per-pick `resolveSelectedGameIds`, and plans pages for both classic and scorecard modes.
- Classic paged critic carries `priorEvidenceItems` from prior tool runs; tool pulls are scoped only to the page's audit target event ids. Final instruction uses `Audit all N proposed leg(s)` on pages with proposed picks and a pass/no-picks review otherwise.

### Scorecard blackboard, critic, and manager
`src/swarm/engine/blackboard.ts`, `scorecardCritic.ts`, `scorecardManager.ts`, `index.ts`:
- Blackboard stores full `boardHeaders`/`boardEntries` and a full compact board up to 64 events; `boardTable`/`compactSlateBoard` default to all rows/events.
- Scorecard Critic renders the full board + cited rows, keeps `"Audit the analysts' picks against these rows"`, paginates when the single prompt does not fit, and merges per-page scorecards/coverage.
- Scorecard Manager paginates the full board across manager pages and sends all pages through `executeManagerSynthesis`; page results merge into one response.

### Normal manager and verification/lifecycle
`src/swarm/engine/synthesisPipeline.ts`:
- Compile builds full game slate + unified full dossier; if the single prompt does not cover/fit the full board (or exceeds the manager token ceiling), it plans full-board pages, refuses truncated fallback if paging fails, and sets `fullBoardPromptPages`.
- Oversize tool evidence trims whole EVENT blocks with `[evidence trimmed]` before generic trimming; paging evidence compaction preserves the trim marker. Single-game prompts use the existing trim path.
- `executeManagerSynthesis` sends/merges all `promptPages` (fit per provider ceiling); single normal manager prompts still trim safely.

`src/swarm/engine/verificationPipeline.ts`, `src/swarm/lifecycle.ts`:
- Verification passes full compact `fullBoard`, `rawBoard`, `dataSample`, all headers, and `fullBoardPages` to lifecycle.
- Lifecycle applies per-page directives and Groq limits, executes all manager pages, merges page JSON, and uses the full board for deterministic audits/grounding.

## Before / After Coverage (37-game / 222-row fixture)
| Seat | Before | After |
|---|---|---|
| a1 Quant Proposer | Up to 10 calls, rows missing header prices | 37 games / 222 rows with prices; 6 parts, max 4,805 chars / 1,755 tokens |
| a2 Market Proposer | Same price gap | 37 games / 222 rows; 6 parts, max 4,936 chars / 2,004 tokens |
| Early Risk Critic | Scoped to audit targets (2–3 games) | 37/37; classic 13 parts max 3,177 chars / 1,250 tokens; scorecard 10 parts max 3,704 / 1,448; pulls target-scoped |
| Scorecard Critic | Capped 24-row/24-event single prompt | 37/37; 12 parts max 3,792 chars / 1,493 tokens |
| Scorecard Manager | Capped 24-row/24-event single prompt | 37/37; 6 parts max 13,841 chars / 5,360 tokens |
| Normal Manager Node | Scoped to proposed games (17-game test: 3 games ≤9,000 chars) | 37/37; compile 6 parts max 13,053 / 5,007; execute 6 parts max 13,674 / 5,290 |
| Verification / lifecycle | 1,600-char sliced rawBoard; single manager prompt | Full 37-game compact board + 6 manager pages; verification pages max 5,429 chars / 2,313 tokens |

All prompt sizes are under their provider/seat caps (Groq analyst/critic ≤5,600 chars; Groq manager ≤18,000 chars and ≤5,800 tokens). Per-page critic splits are 10–13 parts for 37 games because critic budgets reserve verdict instructions; the 64-page max allows a 37-game critic board without dropping games.

## Regression Tests
`src/swarm/engine/fullBoardAllSeats.test.ts`:
- 37-game/222-row and 64-game/384-row planner coverage, no drop/repeat, fields/prices, prompt caps.
- a1 classic and a2 scorecard: every game/field/row once, visibility covers all 37.
- Early Risk Critic classic + scorecard: full board pages, scoped/empty tool pulls; exact audit phrase co-exists with full board.
- Scorecard Critic: all 37 games across pages, legacy audit phrase retained.
- Scorecard Manager: all 37 games across pages within char/token caps.
- Normal Manager compile + execute: all 37 games across pages at Groq limits.
- Verification + lifecycle: `rawData.fullBoard`/`rawBoard`/`dataSample` contain all 37 games/fields/prices; `fullBoardPages` forwarded; lifecycle sends/merges every page.

Updated obsolete scoping tests in: `criticScopedEvidence.test.ts`, `runNov20.repro.test.ts`, `runNov20f.repro.test.ts`, `wf1795307844843.repro.test.ts`, `wf1795376977763.p1.repro.test.ts`, `wf1795448851648.consolidated.repro.test.ts`, `criticPromptBudget.test.ts`, `scorecardMode.test.ts`, `synthesisPipeline.test.ts`, `marketFullSlate.test.ts`, `scorecardMode.server.test.ts`.

## Checks
- `npm run lint` — exit 0.
- Focused tests — pass.
- `npm run test:unit` — 375 files, 2,896 passed, 6 skipped (after merging `main` `302bd953`).
- `npm test` — exit 0: unit 375 files / 2,896 passed / 6 skipped; portable, simulation, dist, CLI, and server suites all pass.
- `npm run build` — exit 0 (client + swarm bundles + d.ts).
- `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.
- Merge `main` `302bd953`: kept shared `pickMatchesVetoedTarget`, strict `americanOddsToImpliedPct`, and shadow-swarm `gradingMath.ts`/`clvParity.test.ts`; focused merged tests 4 files / 29 passed.

## Tyler Notes
- Every seat now sees all games/rows/fields, with prices restored from header options and paging used only to stay inside free-provider caps; no game, row, or field is dropped.
- Early critic / scorecard critic may make more pages than analysts (10–13 for 37 games) because their verdict/scorecard instructions reserve budget; each page still stays inside the critic provider cap.
- Tool pulls for critics stay scoped to proposed/target event ids even though the prompt shows the full board.
- No paid models, new providers, env/flag changes, or schema/DB changes.
- PR #381 merged to `main` as `85e92bd`; live verification added below.

---

## Live Verification — Render `85e92bd` (2026-12-19)
- Fixture: existing 37-game / 222-row board (`shadow-runs/2026-12-18/_live-full-slate-swarm-run/request-payload.json`); `forceFullSwarm: true`, `bypassCache: true`.
- Auth: no `SWARM_APP_TOKENS` in local TPS/DuelOdds env files; direct Render `/api/swarm/capabilities` 401 with no token and with Supabase E2E token. Live runs went through `https://duelodds.pages.dev/api/proxy/swarm/stream` with Supabase E2E session. Need local app token to test direct Render auth.
- Scorecard attempts (latest `wf-1797674441458`; complete `wf-1797673527238`): early Risk Critic PASS 6/6 pages 37/222 priced 222/222; Scorecard Critic PASS 6 pages (7 calls incl. one page-3 repair) 37/222 priced; a2 delivery PASS 6/6 pages 37/222 priced (attempt 2 completed all; attempt 3 page 6 timed out); Scorecard Manager FAIL 1/7 pages (6 games / 36 rows) after provider chain failure, recovered 4-leg parlay; a1 FAIL page 1 only (7 games / 42 rows, priced 42/42), `seat_timeout` ~93-110 s in all 3 attempts.
- Classic (`wf-1797673901060`, partial): a1 and a2 PASS 6/6 pages 37/222 priced 222/222; early Risk Critic classic FAIL 0 prompts (`Full-board critic paging required but no valid page plan fit provider budget; refusing truncated critic prompt`); normal Manager compile PASS 6 pages 37/222 priced; execute FAIL 5/6 pages (35 games / 210 rows), page 6 (2 games / 12 rows) failed; verification/lifecycle FAIL (manager chain exhausted, fail-closed NO PLAY).
- Other checks: completed scorecard attempt 2 produced valid 4-leg parlay shape; Qdrant judgment/graded_lesson writes confirmed for all 4 workflows; provider checks FAIL (OpenRouter/Cloudflare daily 429, Gemini 503, Groq 429/TPM waits, NVIDIA 18 s timeout, manager fallback `prompt_exceeds_provider_limit`).
- Full report: `.live-verify/2026-12-19-85e92bd/verification-report.md`.

---

# Mainline Record (merged from 302bd953)

# L48 Fix 3 — TPS Veto Matcher and Implied-Odds Consolidation Walkthrough

## Problem
Structural audit suggested fix 3 for `The_Perfect_Swarm` flagged two duplicate helpers:
- `pickMatchesVetoedTarget` had separate copies in `src/swarm/engine/verificationPipeline.ts` and `src/swarm/tools/claimGrounding/vetoTargets.ts`, so veto matching could differ by stage.
- `americanOddsToImpliedPct` had separate copies in `src/swarm/engine/unifiedDossier.ts` (accepted any non-zero odds) and `src/swarm/tools/claimGrounding/steamParsing.ts` (rejected `|odds| < 100`).

## Base / branch
- Base: `main` `e9219f6` (L47 merged, PR #377)
- Branch: `fix/l48-structural-audit-dedupe`

## L28 — duplicate `pickMatchesVetoedTarget`

### Behavioral comparison
| Difference | `verificationPipeline.ts` copy | `vetoTargets.ts` copy | Winner |
|---|---|---|---|
| RowId conflict with matching team alias | Fell through and matched team alias | Rejected on rowId conflict | `vetoTargets.ts` (strict row identity) |
| EventId conflict | Ignored mismatch; team alias still matched | Rejected on event mismatch | `vetoTargets.ts` (strict event scope) |
| EventId with no rowId/teamAliases | Positive eventId shortcut matched | Never positively matched | `vetoTargets.ts` (event alone does not identify a leg) |
| Pick event fields | `event_id` only | `event_id` and `eventId` | `vetoTargets.ts` (both fields) |
| Pick row fields | `row`/`id` plus embedded `R#` in side | `row`/`Row`/`rowId`/`id`/`ID` exact `R#` only | Combined: all field names plus embedded `R#` |
| Side text fields | First truthy of `side`/`pick`/`selection`/`team` | Joined `side`/`pick`/`selection`/`team`/`Side`/`Pick` | `vetoTargets.ts` (all side fields) |
| Alias matching | Case-sensitive for short aliases; team-aware canonical aliases | Case-insensitive bounded aliases on joined side text | Combined: case-insensitive text + canonical team aliases |
| Target rowId comparison | Uppercased both sides | Case-sensitive against target string | `verificationPipeline.ts` (normalize case/whitespace) |
| Row-only pick resolution | Optional `rowMap` supplied row text, team aliases, eventId | No `rowMap` support | `verificationPipeline.ts` (optional `rowMap` enrichment) |

### Consolidated behavior
`src/swarm/tools/claimGrounding/pickIdentity.ts` now owns pick identifier/alias building. `src/swarm/tools/claimGrounding/vetoTargets.ts` exports the single `pickMatchesVetoedTarget(pk, target, rowMap?)` implementation with the strict row/event guards from the grounding copy and the case normalization/rowMap/team-aware enrichment from the pipeline copy. `src/swarm/engine/verificationPipeline.ts` imports and re-exports it, so both import paths stay working and point to the same function.

Regression: `src/swarm/tools/pickMatchesVetoedTarget.test.ts` (11 tests) asserts both imports are the same function and covers every behavioral difference above.

## L29 — duplicate `americanOddsToImpliedPct`

### Decision
`src/swarm/math/probabilityMath.ts` now exports one strict helper: it returns `undefined` for non-finite values, zero, and impossible American odds with `|odds| < 100`; otherwise it returns the implied probability percentage. Both `src/swarm/engine/unifiedDossier.ts` and `src/swarm/tools/claimGrounding/steamParsing.ts` use it.

The loose copy was used only by `unifiedDossier.extractSharpSteamMetrics`; no existing test or real caller needs it, and that path already gates odds arrows on at least one side having `|odds| >= 100`. Valid fixtures use odds with magnitude >= 100.

Regression: `src/swarm/engine/impliedOddsConsolidation.test.ts` (5 tests) covers helper validation, `steamParsing` extraction for impossible vs valid odds, and dossier contra-steam behavior for impossible vs valid odds.

## Checks
- `npm run lint` (`tsc --noEmit`) — exit 0.
- Focused changed-path tests — 2 files / 16 tests pass; related existing veto/grounding/dossier tests also pass.
- Full unit suite — exit 0.
- Portable, simulation, dist, CLI, and server suites — all pass.
- `npm run build` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.

## PR
- Branch `fix/l48-structural-audit-dedupe` pushed; PR #379 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/379

---

## Page Sizing & Provider Fallback — Branch `fix/full-board-page-sizing-fallback` (2026-12-19)

Base: `main` `85e92bd`.

### Changes
- New `src/swarm/engine/managerPageDispatch.ts`: structured manager page specs; shared frame/system builder (`buildManagerSystemForTarget`); provider-aware planning; re-chunking a page for the next provider on `prompt_exceeds_provider_limit`, long TPM wait, or provider failure; shared failure budget across pages (`maxFailuresPerProvider=2`); shared deadline; events `Manager Page Re-chunk for Next Provider` / `Manager Page Provider Failover`; `manager_page_budget` errors are rethrown, never partial; no available target raises `ManagerChainExhaustedError`.
- Classic manager (`synthesisPipeline.ts`) and scorecard manager (`scorecardManager.ts`) build the fixed instruction block once as a shared frame, keep it in the system prompt, and send board-only page prompts; tight providers use `COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION`; only mock/simulated providers inline the frame.
- `fullBoardContext.ts`: `resolveManagerTargetBoardLimits` and exported Groq manager limits; `managerChain.ts`: Cohere + Mistral appended as last-resort free providers (chain order cloudflare, groq 120b, groq 20b, nvidia, gemini, cohere, mistral, groq qwen); `agent.ts`: `forceTarget` / `forceTargetChain` / `getPrimaryCredential`, forced chain skips long TPM waits.
- Early Risk Critic paging chooses the first usable provider target whose cap fits the board and sets `forceTargetChain` to the full original chain; `planFullSlatePages` validates candidate ranges with the widest 2-digit page label.
- Cohere adapter sends `response_format: { type: 'json_schema', json_schema: { name: 'swarm_response', schema } }` (live 422 on old `type: 'json_object', schema`).
- `verificationPipeline.ts` / `lifecycle.ts` forward structured page specs and use the shared dispatcher while retaining the string `fullBoardPages` fallback.

### Regression tests
`src/swarm/engine/fullBoardAllSeats.test.ts`: 2-game/12-row last page under Groq fallback cap with shared framing; manager page only fits after re-chunking for next provider; manager page fails provider 1 and succeeds provider 2. Updated `cohere.test.ts`, `managerChain.test.ts`, and four `src/__repro__` chain expectations.

### Live verification (branch working tree, same 37/222 fixture)
Report: `.live-verify/2026-12-19-fix-full-board-sizing/verification-report.md`.
- Classic `wf-1797677961261`: complete, `partial: false`, `degraded: []`. a1/a2/early critic/manager all 6/6 pages, 37/222 rows, priced 222/222. Manager page 6 (2 games/12 rows) **1,338 chars** (was 17,189); manager pages 1,338–4,640 chars; 3 provider failovers recovered; zero prompt-size/chain-exhausted errors.
- Scorecard `wf-1797677983099`: complete, `partial: false`, `degraded: []`. a1/a2/early critic/scorecard critic 6/6 pages 37/222 priced 222/222. Scorecard manager page 1 **2,799 chars** (was 13,550); 6/11 pages completed (22 games/132 rows) with Gemini/NVIDIA failures recovered on next provider (Cohere); page 7 hit overall `run_deadline_exceeded`; recovered 8 picks; zero prompt-size errors.
- Provider failures seen (not page sizing): OpenRouter daily 429, Groq RPD 100/100, Gemini free-tier 429 RPM, NVIDIA 18 s timeout, Mistral 402. Proxy still points at unmerged Render `85e92bd`; rerun through DuelOdds proxy after deploy.

### Checks
`npx tsc --noEmit`, `npm run lint`, `npm run build`, architecture map pass; full `npm test` pass (unit 375 files / 2,899 passed / 6 skipped; portable, simulation, dist, CLI, server pass); new regressions pass.

---

## Post-Deploy Live Verification — main `b27bc10` (2026-12-19)
- Method: same 37-game / 222-row fixture (`forceFullSwarm: true`, `bypassCache: true`) sent through `https://duelodds.pages.dev/api/proxy/swarm/stream` with Supabase E2E session; classic first, then scorecard. No in-process app, mock provider, or simulated output. Report: `.live-verify/2026-12-19-b27bc10/verification-report.md`.
- Classic `wf-1797680714958`: HTTP 200, no `swarm_complete`; `swarm_error run_timeout` 241,386 ms. a1 6/6 pages 37/222 priced 222/222 (1,707–5,009 chars); a2 6/6 completed (7 started) 37/222 priced 264/264 entries (1,704–4,573); early critic 6/6 37/222 priced 222/222 (2,963–6,225). Manager 57 started / 55 completed / 2 failed, 13 planned pages chunked to single-game calls (prompts 665–1,413; frame 11,584, system 19,196, max page 2,050). Page 10/13 chunk 1/2: Gemini 429 quota, NVIDIA then Cohere `run_deadline_exceeded`; `Partial Result Fallback :: Manager Chain Exhausted` degraded `manager`. Counts: prompt-size 0, `prompt_exceeds_provider_limit` 0, `Manager Chain Exhausted` 1, Partial Result Fallback 1.
- Scorecard `wf-1797681022943`: complete, `partial: false`, degraded `["a1"]`, 199,401 ms, 1 pick. a1 1/6 pages, 7 games / 42 rows priced 42/42, `seat_timeout` 102,103 ms on Gemini page 1 (no failover). a2 6/6 37/222 priced 222/222 (4,088–4,635); early critic 6/6 37/222 priced 222/222 (2,257–5,630); Scorecard Critic 7/7 (6 + 1 repair) 37/222 priced 264/264 (2,603–6,409); Scorecard Manager 7/7 37/222 priced 222/222 (862–4,151; page 1 4,082 vs 13,550; shared frame 8,416). All counts 0.
- Providers: answered Gemini/NVIDIA (classic), Gemini/NVIDIA/Groq (scorecard); out OpenRouter/Cloudflare daily quota, Groq 429/TPM wait, Gemini 429 later, NVIDIA/Cohere deadline, Mistral input cap.
- Fix branch `fix/manager-paged-system-budget` off `b27bc10`: `buildManagerSystemForTarget` uses compact paged manager system when full system leaves < 2,000 input tokens and compact leaves more room. New regression in `fullBoardAllSeats.test.ts`; focused 11/11 pass, `tsc --noEmit` pass. Not live-rerun after fix.

---

## Branch fix + proxy check — `fix/manager-paged-system-budget` @ `f68c820` (2026-12-19)
- PR #384 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/384 — `003ed85` (compact manager system) + `f68c820` (failover/page deadline/regressions).
- **Compact manager page-count PASS (unit):** with compact system selected, 37-game board plans 6 pages (board-derived `ceil(37/7)=6`) and dispatch sends 6 multi-game calls (2–7 games/page), full 37/222 coverage.
- **Scorecard a1 timeout failover PASS (unit):** provider 1 hangs, timeout fails over to provider 2 and retries the same page; 6 pages, full 37/222 board, `coveredEventIds` length 37, failover event per page (`retriedSamePage: true`). Critic path retains native fast-TPM fallback.
- **Manager page deadline guard PASS (unit):** 45s per-page cap, 20s reserve per remaining page; `Manager Page Deadline Guard` logs `remainingDeadlineMs` + `pageBudgetMs`; 4 pages/100s budget => first call 40s, all <=45s, reserves 60k/40k/20k/0.
- Checks: focused `fullBoardAllSeats` + `criticPromptBudget` 19/19; pre-commit 191 files / 1,354 passed / 6 skipped; `tsc --noEmit` pass.
- **Proxy check caveat:** DuelOdds proxy is still pinned to production Render `main` `b27bc10`; no Render PR preview for #384 (`the-perfect-swarm-pr-384.onrender.com` 404; render.yaml has no preview service). SSE has zero `Manager Page Deadline Guard` and zero `Scorecard Seat Provider Failover` events, confirming old code. Report: `.live-verify/2026-12-19-f68c820/verification-report.md`.
- Proxy classic `wf-1797683307045` (old `b27bc10`): complete, `partial:false`, `degraded:[]`, 216,633 ms, 0 picks. a1 6/6 37/222 priced 222/222 (1,806–5,108); a2 7 started/6 completed 37/222 priced 258 entries (2,497–4,440); early critic 6/6 37/222 (4,181–7,483). Manager planned 7 pages (frame 15,013, system 15,902) -> sent 15 calls: pages 1–6 split 2 chunks each (12), page 7 retried 3x (Gemini 429 126 ms, NVIDIA timeout 36,004 ms, Cohere ok), 13 completed/2 failed; zero prompt-size/chain counts.
- Proxy scorecard `wf-1797683546248` (old `b27bc10`): partial, `degraded:["a1","a2"]`, 130,840 ms, 0 picks. a1 page 1/6 7/42 priced 42/42 `seat_timeout` 105,900 ms on Gemini with no failover (old code); a2 6/5 completed 37/222 then page 6 Groq `seat_timeout` 114,896 ms; early critic 6/6 37/222; no manager stage. Old code did not log remaining deadline; OpenRouter/Cloudflare out on daily quota, Groq rate limited.
- Live verification of `f68c820` is **blocked/pending** until PR #384 is deployed or a preview exists; proxy run only records old `b27bc10`.

---

# Shadow Runner Dossier + Contracts — Walkthrough (`fix/shadow-runner-contracts`)

Base: `origin/main` `0dd7852`. Branch: `fix/shadow-runner-contracts`.

## Bug 1 — Critic and Manager saw Unavailable dossier pillars
- `scripts/shadow-swarm/run.ts` called `buildBlackboard(...)` without `unifiedDossier`; `buildFullBoardEntries` then fell back to `buildFallbackEntry`, so every game showed `fundamentals: 'Unavailable'`, `injuries: 'None'`, `market: 'Unavailable'` in the Critic and Manager board.
- Added `scripts/shadow-swarm/snapshotDossier.ts`: parses compact slate headers, `=== MATCHUP & ENVIRONMENTAL INTEL ===` blocks, `=== CRITICAL INJURIES & SCRATCHES ===` lines, and `=== GAME DOSSIER ===` blocks into `UnifiedGameDossierEntry[]`, merging dossier fields with intel/injury fallbacks, Venue, and market `as of`. Market segments are labelled `Current:` when DuelOdds emits bare ML/SPR/TOT prices so the tight dossier formatter keeps prices.
- `run.ts` now passes `unifiedDossier: parseSnapshotUnifiedDossier(snapshot.data)` to `buildBlackboard`.
- `UnifiedGameDossierEntry` gained optional `venue` and `asOf` fields; full and tight dossier formatters render `Venue:` / `As of:` lines only when those fields are present (live tool-fetched entries are unchanged). `Blackboard` gained optional `analystOverlap`; `renderScorecardManagerSharedFrame` renders `Overlap: N rows` plus row sets and the 0-overlap no-consensus note.

## Bug 2 — Hard Critic/Manager contracts
- Added `scripts/shadow-swarm/contracts.ts`.
- Critic contract (`validateCriticContract`): picks must be a subset of analyst-cited rows; `row_risks` must cover every cited row; every pick label must bind to its row's market/side via `checkPickRowSideBinding`. `executeScorecardSeat` now accepts a post-schema validator; the initial call plus one repair attempt run the contract, then the Critic fails closed and the Manager is skipped.
- Critic approval/veto port: `run.ts` applies `filterCriticScorecardBySideSignals`, then computes `isBlanketCriticScorecard` and `extractCriticScorecardApprovedRowIds`, mirroring `scorecardManager.ts`.
- Manager contract (`enforceManagerContract`): keeps only picks whose row is Critic-approved and whose label binds to the row; rejects unapproved/misbound picks with `report.errors` entries and `metadata.shadowContract.rejectedPicks`; a blanket Critic veto forces `NO PLAY` (`picks: []`, `wageringPass: true`, `status: 'no_play'`, `criticApproved: false`).
- Overlap/consensus: `computeAnalystOverlap(a1, a2)` counts shared picks + parlay rows; `Overlap: N rows` is injected into the Manager context. At 0 overlap, a Manager summary/analysis/pick-reason claiming analyst consensus/agreement/unanimity is flagged in `report.errors` and `metadata.shadowContract.consensusClaimRejected`.

## Regression Tests (`scripts/shadow-swarm/shadowSwarm.test.ts`)
- `regression (a)`: stub snapshot (no `unifiedDossier`) with intel, injuries, and game dossier sections; asserts Critic and Manager prompts contain real `W-L/L5/Net Margin`, `Health Balance` + injury counts (game 1 from dossier, game 2 from injuries section), market price/Steam/Divergence, Venue (game 1 from intel, game 2 from dossier), and `As of:` stamps, with no `Unavailable`/`Injuries: None`, and `Overlap: 1 rows`.
- `regression (b)`: Critic returns uncited R12 (misbound "Georgia Tech +7.5" on TOT O 163.5) and misbound R5; rejected on initial attempt, repair request includes `critic contract violated`, Critic ends `invalid` after 2 attempts, Manager skipped, `finalStatus: failed`, errors cite uncited rows and label contradiction.
- Critic repair regression: first reply uncited, retry cites allowed rows with full `row_risks`; Critic `repaired: true`, `finalStatus: ok`.
- `regression (c)`: a1/a2 share 0 rows; Manager prompt contains `Overlap: 0 rows`; Manager "Analyst consensus…" claim is flagged in `report.errors` and `metadata.shadowContract.consensusClaimRejected: true` while approved picks remain.
- Manager approval/veto regressions: unapproved R5 and label-misbound R1 are dropped; blanket veto forces NO PLAY.
- `dailyLoop.test.ts` fixtures updated so analysts cite and Critic approves the rows Manager selects (R1/R4/R7); repeated-event and unknown-row cases approve their special rows explicitly.

## Checks
- `npx tsc --noEmit` — exit 0.
- `npx vitest run scripts/shadow-swarm/shadowSwarm.test.ts scripts/shadow-swarm/dailyLoop.test.ts` — 34 tests pass.
- `npx vitest run scripts/shadow-swarm` — 47 tests pass (4 files).
- `npm run test:unit` — 377 files, 2923 passed, 6 skipped.
- `node scripts/generate-architecture-map.mjs` — exit 0.

---

# Shadow Partial Dossier Gate — Walkthrough (`fix/shadow-partial-dossier-gap`)

Base: current `main` `f478331`. Branch: `fix/shadow-partial-dossier-gap`.

## Root cause
- `scripts/shadow-swarm/snapshotContext.ts` used `isUsableDossierPillar` on the whole Fundamentals string. Any `unavailable` or `missing` token (for example away form or H2H provider gaps) rejected the whole event, even when the home side and market row were present.

## Fix
- Fundamentals now parses per team side (`Home`, `Away`, `Neutral`, `Site unknown`) and treats an event as present when it has a usable Market row and at least one side with real stats (`W-L`, `PF/PA`, `Net Margin`, or `L5`).
- Unusable sides and unavailable H2H are recorded as `dataGaps` notes instead of failing the event. Example: `Away form: unavailable (provider_error)` and `H2H: unavailable (provider_error)`.
- Analyst prompts add a `Snapshot Data Gaps:` block. `snapshotDossier.ts` stores `gapNotes` on the entry, and full/tight dossier formatters render them in `Gaps:` so Critic and Manager see the partial gap.
- Events with no market and no real team-side fundamentals still fail with `missing_event_dossiers`; explicit market gaps still fail.

## Regression tests
- `snapshotContext.test.ts`: exact 2026-12-19 Fundamentals line passes the gate, reports both gap notes, and shows `Away form: unavailable (provider_error)` in the built analyst slate and full-board dossier. Separate test asserts no-market/no-fundamentals and placeholder events still fail.
- `shadowSwarm.test.ts`: partial dossier snapshot runs to `finalStatus: ok` and all four seat prompts contain the away-form gap.

## Checks
- `npx vitest run scripts/shadow-swarm` — 5 files, 57 tests pass.
- `npm run lint` — exit 0.
- `npx tsc --noEmit` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0.

## PR
- PR #391 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/391
- Commit: `2ae7d7d` on `fix/shadow-partial-dossier-gap`.

---

# Shadow Critic Repair Prompt + Audit — Walkthrough (`fix/shadow-critic-repair-prompt`)

Base: current `main` `5fcefd1`. Branch: `fix/shadow-critic-repair-prompt`.

## Fix
- Critic repair now appends a `CRITIC CONTRACT REPAIR` block with the exact allowed row ids in order, `Picks MUST come from that list`, `At most 8 picks.`, `Every cited row needs a row_risk entry in row_risks`, and the label/side binding reminder.
- `validateCriticContract` returns structured violation codes: `INVALID_ROW_ID`, `UNCITED_ROW`, `LABEL_SIDE_MISMATCH`, `MISSING_ROW_RISK`. Schema failures map over-8 picks to `TOO_MANY_PICKS`; other schema failures use `SCHEMA_VALIDATION_FAILED`.
- Failed critic attempts record `rawPicks`, `violations`, and `violationCodes` on the critic seat report, each `attempts[]` entry, `validation`, and the final critic `errors[]` entry. The repair prompt error includes the violation codes.
- Fail-closed behavior is unchanged: after two failed Critic attempts the Manager is skipped, the run ends failed, and the daily lock records NO_PLAY. Roster and contract rules are unchanged.

## Regression tests
- `shadowSwarm.test.ts`: uncited rows twice fail closed with no Manager call, exact repaired prompt constraints, and recorded raw picks + `UNCITED_ROW`; cited-rows repair succeeds; >8 picks record `TOO_MANY_PICKS` and raw picks.
- `dailyLoop.test.ts`: uncited rows twice locks `no_play` with zero legs and stake while keeping the critic audit fields.

## Checks
- `npx vitest run scripts/shadow-swarm` — 5 files, 60 tests pass.
- `npm run lint` — exit 0.
- `npx tsc --noEmit` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0.

## PR
- PR #392 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/392
- Commit: `9a13448` on `fix/shadow-critic-repair-prompt`.

---

# Shadow Fallback Audit + Degraded Diversity — Walkthrough (`fix/shadow-fallback-diversity`)

Base: current `main` `a175dc1`. Branch: `fix/shadow-fallback-diversity`.

## Fix
- `scripts/shadow-swarm/types.ts`: added `ShadowFallbackRecord`, `ShadowDiversityOverlap`, and `ShadowDiversityDegradation`; `ShadowAttempt`/`ShadowSeatReport` gain optional `fallbacks[]` + `fallback`, and `ShadowRunReport` gains `fallbacks[]`, `degradedDiversity`, and optional `degradedDiversityDetail`.
- `scripts/shadow-swarm/run.ts`: `callScorecardAttempt` and `executeManagerSeat` now read `context.events` instead of discarding them. `extractFallbackRecords` matches fallback events (`Provider Failover Triggered`, `Provider Skipped`, `Manager Fallback Refused`) to the attempt, records original provider/model from `Started execution`, provider `status`/`error`/`reason`, fallback provider/model from the actual completed call (or cascade target), `attempt`, `kind`, and normalized `trigger` (`429`, `timeout`, status code, or provider reason/error). Records are attached to each attempt, each seat report, and the top-level run report.
- Failover behavior in `src/swarm` is untouched. When proposing seats `a1` and `a2` finish on the same actual model (case-insensitive), `computeDiversityDegradation` sets `degradedDiversity: true` with `degradedDiversityDetail` (`degraded: true`, `reason` saying `degraded diversity`, `overlaps[]` with model/seats/providers). The run is not blocked and `errors[]` is unchanged.

## Regression tests (`scripts/shadow-swarm/shadowSwarm.test.ts`)
- Stubbed a2 primary returns HTTP 429; configured `fallbackProviders` backup answers. Asserts backup was called, `finalStatus: ok`, no errors, `degradedDiversity: false`, and run/seat/attempt fallback records contain original provider/model, fallback provider/model, `status: 429`, `trigger: '429'`, `attempt: 1`, and error/reason.
- Stubbed a2 primary throws a 30s timeout; backup model matches a1's model. Asserts backup was called, `degradedDiversity: true`, overlap detail names both seats/provider/model with a `degraded diversity` reason, fallback trigger is `timeout`, and the Manager still runs with `finalStatus: ok` (not blocked).

## Checks
- `npx vitest run scripts/shadow-swarm` — 5 files, 62 tests pass.
- `npm run lint` — exit 0.
- `npx tsc --noEmit` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0.

## PR
- PR #393 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/393
- Commit: `0404399` on `fix/shadow-fallback-diversity`.

---

# Shadow Critic Enumerated Verdicts — Walkthrough (`fix/shadow-critic-enumerated-verdicts`)

Base: current `main` `b8587e1`. Branch: `fix/shadow-critic-enumerated-verdicts`.

## Fix
- Server-side Critic task (`buildCriticRowTask` in `scripts/shadow-swarm/contracts.ts`): for each exact cited row id in sorted order, builds an entry with the bound `market`, `side`, and `label` from `rowMap` plus analyst reason(s) (`a1`/`a2` pick notes, parlay fallback). Prompt in `prompts.ts` enumerates these entries and removes the old free-pick output format.
- Critic schema (`CriticVerdictScorecardSchema`): strict `{ seat, verdicts: [{ row, verdict: 'approve' | 'veto' | 'risk', note }] }` (optional `key_risk`/`confidence`/`status`); old free-pick shape (`picks`/`row_risks`) fails schema validation with `SCHEMA_VALIDATION_FAILED`.
- Contract (`validateCriticVerdicts`): requires exactly one verdict per cited row in the same order; codes `UNCITED_ROW`, `MISSING_ROW_VERDICT`, `DUPLICATE_ROW_VERDICT`, `VERDICT_ROW_ORDER_MISMATCH`. Repair prompt (`buildCriticVerdictRepairPrompt`) repeats expected rows in order and verdict shape; one repair attempt then fail closed. Report records `criticTask`, `rawVerdicts`, `rawPicks`, `violations`, `violationCodes` on seat/attempts/errors.
- Manager behavior (`criticVerdictCardToScorecard`): only `approve` rows become allowlisted picks; `risk`/`veto` are not approved; no approved rows (or `status: no_play`) yields blanket-veto NO_PLAY. Side-signal guard, violation recording, and same-model degraded-diversity flag unchanged.

## Regression tests
- `shadowSwarm.test.ts`: enumerated task lines assert exact order, market/side/label/analyst reasons, response schema row enum, `criticTask`, valid verdicts letting Manager run; missing-verdict repair then success; extra row, omitted row, and reordered rows rejected after one repair with Manager skipped and NO_PLAY fail-closed; old free-pick shape rejected `SCHEMA_VALIDATION_FAILED`; allowlist/veto and blanket veto regressions.
- `dailyLoop.test.ts`: Critic adding an extra row twice locks `no_play` with zero legs/stake and records `UNCITED_ROW` + `rawVerdicts`; repeated-event/missing-row fixtures use verdict shape.

## Checks
- `npx vitest run scripts/shadow-swarm` — 5 files, 64 tests pass.
- `npm run lint` — exit 0.
- `npx tsc --noEmit` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0.

## PR
- PR #394 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/394
- Commit: `e23e97d` on `fix/shadow-critic-enumerated-verdicts`.

---

# Shadow Critic Provider Request + Strict Contract + Free Seat Fallback — Walkthrough (`fix/shadow-critic-provider-request-fallback`)

Base: current `main` `6224ad4b` (PR #394 merged). Branch: `fix/shadow-critic-provider-request-fallback`.

## Root cause
Replay expected cited rows `R23, R47, R95, R114, R115, R128`, but OpenRouter `nvidia/nemotron-3.5-lightning:free` returned legacy free-pick JSON (`picks`, `row_risks`, `parlay_odds`/`parlay_legs`, `edge`) twice in under 4s each -> `SCHEMA_VALIDATION_FAILED` twice -> fail-closed NO_PLAY and Manager skipped. `Agent` pre-send critic compaction matched `SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION` with the legacy scorecard regex (`^You are the Swarm Scorecard Critic\.`) and replaced it with `COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION`; `buildStructuredCriticCompaction` classified the new `Critic task` and `CRITIC VERDICT OUTPUT FORMAT` chunks as generic `other` evidence that could be trimmed.

## Fixes
1. **Request proof + task delivery**
   - `src/swarm/types.ts`, `agent.ts`, `providers/baseOpenAi.ts`, `providers/gemini.ts`: `ProviderRequestCapture` hook (`AgentRunConfig.onProviderRequest`, `ProviderCallOptions.onRequest`); Agent emits post-compaction `source: 'agent'` planned capture, base OpenAI-compatible and Gemini adapters emit exact `source: 'provider'` body capture before fetch/generate.
   - `src/swarm/agent.ts`: `getCompactCriticSystemInstruction` returns null for enumerated verdict systems; `classifyCriticPromptChunk` adds `verdictTask` for `Critic task ... cited rows`; contract chunks include `CRITIC VERDICT OUTPUT FORMAT` / `Audit each enumerated row`; `buildStructuredCriticCompaction` keeps contract + enumerated task verbatim.
   - `scripts/shadow-swarm/run.ts`, `types.ts`, `cli.ts`: `criticRequest` digest recorded on critic seat and every attempt (`source`, provider/model/maxTokens, `bodySha256`, `shortDigest`, `bodyBytes`, system/user hashes + previews + user tail, exact `responseFormat`, format type/name/strict, schema hash + row/verdict enums, `taskPresent`, `taskRows`, `verdictOutputFormatPresent`, `legacyScorecardFormatPresent`, `enumeratedSystemInstruction`); CLI prints `critic-request: ...`, `critic-answer: ...`, and `critic-coercion: ...`.
2. **Strict schema + legacy coercion**
   - `strictJsonSchema: true` on critic calls; `baseOpenAi` sends strict `response_format.json_schema` (`swarm_response`, all required, `additionalProperties: false`, min/max items, row/verdict enums) when config is JSON, no tools, and schema present; 400 downgrade to `json_object`, then no format.
   - `scripts/shadow-swarm/contracts.ts`: `buildCriticVerdictResponseSchema` strict shape; `coerceLegacyCriticPicks` maps legacy `picks` onto cited rows when all referenced row ids (picks, `row_risks`, parlay rows/legs) are cited (`approve` for picked, `risk` for non-picked with risk note, `veto` remaining) and records `coercedFromLegacy: true`; uncited/malformed row ids fail with named `LEGACY_ROW_MISMATCH`.
3. **Free critic seat fallback**
   - `scripts/shadow-swarm/run.ts`, `adapter.ts`: after primary critic seat fails validation twice (or errors), builds next seats from the resolved critic fallback chain (existing order, no roster changes), allows only free models (`groq`, `cloudflare`, `nvidia`, `gemini`, `cohere`, `mistral` free allowlist; mock providers allowed for tests), reuses the same original prompt/system/schema/repair builder/cited rows, never switches to paid, records `answeredBy` and `triedCriticSeats[]`, combines attempts, and keeps configured provider/model separate from actual answering seat. Snapshot adapter preserves sanitized `fallbackProviders` (no API keys).
4. **Regression tests**
   - `shadowSwarm.test.ts`: legacy `picks` R1/R5 coerces and Manager runs; legacy `picks` with uncited R9 fails `LEGACY_ROW_MISMATCH`; extra/omitted/reordered verdict regressions remain; primary critic invalid twice then backup critic seat answers with same prompt/system/schema and Manager runs; assertions on digest, `answeredBy`, `triedCriticSeats`, attempts, configured vs actual seat.
   - `src/swarm/engine/criticPromptBudget.test.ts`: six replay rows under >22k prompt + OpenRouter budget compaction keep shadow verdict system/task/format and planned strict `response_format` capture; compaction event reports `systemSwapped: false`, `fits: true`.
   - `src/swarm/providers/openrouter.alias.test.ts`: strict `json_schema` sent + exact body captured + 400 downgrade to `json_object`.

## Expected replay log lines
```
critic-request: source=provider provider=openrouter model=nvidia/nemotron-3.5-lightning:free maxTokens=2000 digest=<16 hex> bytes=<n> format=json_schema/swarm_response/strict=true schemaSha256=<16 hex> taskRows=R23,R47,R95,R114,R115,R128 taskPresent=true verdictFormat=true legacyFormat=false enumeratedSystem=true systemSha256=<16 hex> userSha256=<16 hex>
critic-answer: source=primary provider=openrouter model=nvidia/nemotron-3.5-lightning:free tried=openrouter/nvidia/nemotron-3.5-lightning:free:ok(1)
```
On fallback: `critic-answer: source=fallback provider=groq model=openai/gpt-oss-120b tried=openrouter/nvidia/nemotron-3.5-lightning:free:invalid(2) -> groq/openai/gpt-oss-120b:ok(1)` and the fallback `critic-request` line shows the same `taskRows=R23,R47,R95,R114,R115,R128`, `taskPresent=true`, `verdictFormat=true`, `legacyFormat=false`, `enumeratedSystem=true`. On legacy coercion: `critic-coercion: legacy picks matched enumerated cited rows and were coerced to ordered verdicts` and `coercedFromLegacy: true` in the run record.

## Checks
- `npx vitest run scripts/shadow-swarm src/swarm/agent.criticFailover.test.ts src/swarm/engine/criticPromptBudget.test.ts src/swarm/providers/openrouter.alias.test.ts src/swarm/providers/cohere.test.ts src/swarm/providers/gemini.test.ts` — 10 files, 102 tests pass.
- `npm run lint` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0, no diff.
- No real noon job, no grading, no Jarvis lessons write.

## PR
- PR #395 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/395
- Commit: `8798e67` on `fix/shadow-critic-provider-request-fallback`.

---

## Seat Model Capability Fit — Walkthrough (2026-12-20)

Base `origin/main` `da020ee4`, branch `fix/seat-model-capability-fit`.

### Problem
Shadow a2 on Groq `openai/gpt-oss-120b` never made a call on the 37-game/222-row 2026-12-19 slate: the raw prompt overflowed the provider cap, `prompt_exceeds_provider_limit` skipped Groq, and a2 fell back to Gemini `gemini-3.5-flash-lite` with a1. Both proposers ran the same model (`degradedDiversity: true`).

### Changes
- `src/swarm/modelCapabilities.ts`: one capability profile keyed by provider/model (context size, max input/output tokens, tools, JSON schema support, prompt/tool/manager ceilings, TPM/concurrency/spacing). `PROVIDER_LIMITS` and Groq model TPM limits derive from it.
- `src/swarm/engine/seatFit.ts`: `fitSeatContent` returns the raw model-agnostic request plus fitted pages and `fit: { strategy, droppedBlocks, pages, originalChars, sentChars }`. Strategies: `none`, `paged` (existing `planFullSlatePages`), `trimmed` (defined trim order), `paged_trimmed`, `unfit` (`SeatContentFitError`).
- `src/swarm/agent.ts`: critic content is fitted per target model; prompt size never produces a `Provider Skipped`/`prompt_exceeds_provider_limit` provider switch. Unfit content stops the seat with a named error. Only hard provider error/timeout/invalid output fails over.
- `src/swarm/engine/managerPageDispatch.ts`: prompt-size failure re-chunks the remaining games smaller for the same provider instead of switching provider.
- `src/swarm/context/promptBudget.ts`, `limiter.ts`, `groq.ts`, `seatIndependence.ts`, `fullBoardContext.ts`: limits read capability profiles with existing numeric values preserved.
- `scripts/shadow-swarm/seatContent.ts`, `run.ts`, `types.ts`, `cli.ts`: proposers, critic, and manager use capability fit; multi-page execution merges with existing page mergers; report `seats[].fit` and CLI `seat-fit` line added.

### Replay evidence (37-game / 222-row fixture, offline)
- a2 Groq: `{"strategy":"paged","droppedBlocks":[],"pages":6,"originalChars":69805,"sentChars":28420}`; all 6 calls use `groq / openai/gpt-oss-120b`, compact paged system, ≤5,600 chars; no fallbacks; `degradedDiversity: false`.
- a1 Gemini pages 6; critic OpenRouter trims to `{"strategy":"trimmed","droppedBlocks":["critic_prompt_compaction"],"pages":1,"originalChars":30530,"sentChars":14187}`; manager Gemini pages 6.

### Checks
- New/updated regression tests: `scripts/shadow-swarm/seatModelFit.test.ts`, `src/swarm/agent.criticFailover.test.ts`, `src/swarm/engine/fullBoardAllSeats.test.ts`, `src/swarm/engine/managerFallback.test.ts`, `src/swarm/providers/groq.mode.test.ts`, `src/__repro__/toolCallingCriticTimeout.repro.test.ts`, `src/__repro__/wf1795448851648.consolidated.repro.test.ts`.
- `npm run test:unit`: 379 files passed, 2950 tests passed, 6 skipped, exit 0.
- `npm run lint` (tsc --noEmit): exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.
- Offline 37-game/222-row shadow replay: a2 stays on Groq `openai/gpt-oss-120b` (6 pages), no fallbacks, `degradedDiversity: false`, errors `[]`.

---

## Shadow Zero-Overlap Outcome — Walkthrough (2026-12-20)

Base `origin/main` `c3431f21`, branch `fix/shadow-zero-overlap-outcome`.

### Root cause
`enforceManagerContract` in `scripts/shadow-swarm/contracts.ts` pushed `manager consensus claim rejected: Overlap: 0 rows between a1 and a2` into `errors[]` whenever overlap was 0 and a regex matched, so normal zero overlap appeared as a run error. The regex also matched negated phrases (for example "No analyst consensus"), and `renderScorecardManagerSharedFrame` only told the Manager not to claim consensus at 0 overlap. It did not list the Critic-approved rows or say that approved rows from one proposer are valid at zero overlap, so the live Manager passed with `picks: []` and `wageringPass: true`.

### Changes
- `scripts/shadow-swarm/types.ts`: added `ShadowConsensusRecord` and optional `ShadowRunReport.consensus`.
- `scripts/shadow-swarm/run.ts`: builds the structured `consensus` record from overlap, Critic approvals, proposer row sets, Manager outcome, and contract flags (`level`: none/low/full; `reason`: `no_shared_proposer_rows` / `low_proposer_row_overlap` / `full_proposer_row_overlap`; `approvedRowsByProposer`; `noPlayCause`; `noPlayReason`).
- `scripts/shadow-swarm/contracts.ts`: removed zero-overlap consensus claim from `errors[]` (still flagged in `metadata.shadowContract`); made `findManagerConsensusClaim` skip negated mentions; explicit NO_PLAY reason `No Critic-approved rows are available; NO_PLAY.` when no approved rows exist; rejected/vetoed rows remain unpickable and blanket-veto violations by the Manager still record an error.
- `src/swarm/engine/scorecardManager.ts`: prompt now lists `Critic-approved rows (Manager may cite ONLY these)`, states zero/low overlap is normal and not a pass reason, permits picks from one proposer's approved rows, forbids invented rows or merged proposer claims, and gives the explicit NO_PLAY shape when no row is approved.
- `scripts/shadow-swarm/cli.ts`: prints the `consensus:` summary line.
- `scripts/shadow-swarm/README.md`: documented the structured consensus outcome and Manager rules.
- Tests: updated regression (c); added zero-overlap approved-from-one-proposer pick test and zero-overlap no-approved-rows NO_PLAY/no-error test; asserted `level: low` on the existing overlap test. Restored two stale repro test expectations from PR #396 (`src/__repro__/toolCallingCriticTimeout.repro.test.ts`, `src/__repro__/wf1795448851648.consolidated.repro.test.ts`) that were failing on `c3431f21`; they now match the merged seat-fit behavior.

### Checks
- `npx vitest run scripts/shadow-swarm src/swarm/engine/scorecardMode.test.ts src/swarm/engine/scorecardManager.proposedPicks.test.ts`: 8 files / 84 tests passed.
- `npm run test:unit`: 379 files passed, 2952 tests passed, 6 skipped, exit 0.
- `npm run lint`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.

---

## Shadow Critic Line Source & Blanket Veto — Walkthrough (2026-12-20)

Branch `fix/shadow-critic-line-movement`, base `origin/main` `dfe3fb9e`.

### Problem
Three shadow runs returned 0 approved of 16 cited rows (10 veto, 6 risk) with notes like "line movement against the picks", "heavy chalk risk", and "bare-exception risk", even though an earlier same-day replay approved 5 of 6 rows and built a 3-leg parlay.

### Root cause
The shadow Critic had no row-bound line source and its compact prompt dropped the data needed to judge movement:
- `compactMarketFields` in `src/swarm/engine/fullSlatePaging.ts` selected only one dossier price segment (first `Open:`/`Current:`/ML) and dropped the other snapshot lines (`ML`, `SPR`, `TOT`). A spread or total row could only be compared with a moneyline/open line, which reads as movement against the pick.
- `compactCriticDossierChunk.compactMarket` in `src/swarm/agent.ts` discarded all Market prices and `as of`, keeping only `Steam:` and `Divergence:`. The Critic saw steam direction with no line to compare it to.
- `Full Board (all games...)` was classified as evidence, and prompt compaction kept only the first 4 of 37 dossier blocks and could drop slate headers; cited rows beyond the first few games had no dossier evidence.
- Verdicts were recorded only as approve/veto/risk per row; a blanket veto had `criticBlanketVeto: true` but no reason counts. The rubric did not require a specific row defect or distinguish an outside/stale/another-day line from a true movement defect.

### Changes
- `scripts/shadow-swarm/criticLineSource.ts`: per-cited-row `line check` binds the row placed line (`label`) to the snapshot `Market` source + `as of`. Status: `matched`, `stale_line_date` (marked STALE, source after event start, or >24h before event), `stale_line_mismatch` (row line absent from source), `stale_line_missing` (no source). Movement uses fresh snapshot Steam only (`none`/`for`/`against`/`unknown`).
- `scripts/shadow-swarm/contracts.ts`: `classifyCriticVerdictReason`, `summarizeCriticVerdictCard`, `reviseCriticLineMovementVerdicts`. Movement-only veto/risk on matched fresh source with movement none/for becomes `approve` (`criticLineGuardAdjustments`); movement-only notes on stale sources become the named `stale_line_*` reason; notes with other concrete defects stay strict.
- `scripts/shadow-swarm/prompts.ts`: task rows include `line check` + `source line`; rubric requires a concrete cited row defect, forbids general slate-level caution vetoing rows, rejects generic chalk/bare-exception labels without row facts, limits movement to placed line vs snapshot source, and names stale-line reasons.
- `scripts/shadow-swarm/run.ts`, `types.ts`, `cli.ts`: `criticTask` carries `lineCheck`; `consensus` records `criticVerdictCounts`, `criticBlanketVetoReasonCounts`, and `criticLineGuardAdjustments`; CLI prints verdict/reason counts and guard adjustments.
- `src/swarm/engine/fullSlatePaging.ts`, `fullBoardContext.ts`, `agent.ts`: full-board critics see all snapshot price segments (extra lines compact, opt-in so tight proposer paging keeps its budget); critic compaction keeps slate headers, classifies `Full Board` as slate, keeps price/line source + as-of + stale before Steam/Divergence, and orders cited dossiers first across the budget.

### Checks
- `npx tsc --noEmit` — exit 0.
- `npx vitest run scripts/shadow-swarm/shadowSwarm.test.ts src/swarm/engine/criticPromptBudget.test.ts src/swarm/engine/marketFullSlate.test.ts src/__repro__/wf1795307844843.repro.test.ts` — 4 files / 59 tests pass.
- `npm run test:unit` — 379 files / 2955 passed / 6 skipped, exit 0.
- `npm run lint` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0.

---

## Shadow Manager Leg Count & Paged Decision — Walkthrough (2026-12-20)

Branch `fix/shadow-manager-leg-count`, base new `main` `171dc4a` (after squash merge of PR #398).

### Problem
The 2026-12-19 replay produced 9 Manager picks across 7 paged calls (all Critic-approved), and the CLI ended NO_PLAY with `manager produced 9 pick(s); a locked daily pick requires exactly 3 legs`.

### Root cause
- `mergeManagerResponses` in `src/swarm/engine/fullBoardContext.ts` unioned `picks` from every paged Manager response, so the 7 pages accumulated 9 candidates.
- Manager prompts did not require one final ticket or an exact target leg count, and did not require row-bound side/odds/reason per leg.
- `enforceManagerContract` neither capped/enriched picks to the target leg count nor recorded approved/selected counts; fewer approved rows than legs produced no named reason.

### Changes
- `src/swarm/engine/fullBoardContext.ts`: paged Manager merge selects ONE final page decision (prefer the last page with exact target leg count, else the last non-empty page), dedupes picks by row, and combines summaries/analyses/components without unioning page picks.
- `src/swarm/engine/scorecardManager.ts`: Manager prompts state one final decision, exact target legs, Critic-approved rows only, and row side/odds/reason per leg while keeping the existing output format.
- `scripts/shadow-swarm/contracts.ts`, `prompts.ts`, `seatContent.ts`: added target-leg parsing (`parseTargetLegCount`), target-leg prompt section (full and paged Manager), strict target-leg enforcement for explicit options or task targets `>= 3`, odds/reason hydration, `insufficient_approved_legs` named reason, and metadata fields.
- `scripts/shadow-swarm/run.ts`, `types.ts`, `daily.ts`, `cli.ts`: CLI passes `SHADOW_DAILY_PARLAY_LEGS` (3); `consensus` records `approvedRowCount`, `managerSelectedLegCount`, `managerSelectedRowIds`, `targetLegCount`, `legCountReason`, and `noPlayCause: 'insufficient_approved_legs'`; `buildLockedPick` preserves the named reason and fails with it when fewer than 3 approved rows exist; CLI prints counts.
- `scripts/shadow-swarm/README.md`, `task.md`: documented the one-decision rule, named reason, and report fields.
- Tests: `scripts/shadow-swarm/dailyLoop.test.ts` covers 3 approved rows locking 3 legs, 9 approved rows trimmed to exactly 3 with odds/reason, and 2 approved rows returning the named insufficient-legs reason in report/consensus and locked pick; `scripts/shadow-swarm/seatModelFit.test.ts` covers a 37-game paged Manager (6 pages) returning one 3-leg decision with no page accumulation/duplication while legacy 2-leg fixtures and verdict/order tests stay green.

### Checks
- `npx tsc --noEmit` — exit 0.
- Focused suites (`scripts/shadow-swarm/*.test.ts`, `fullBoardAllSeats.test.ts`, `scorecardMode.test.ts`, `scorecardManager.proposedPicks.test.ts`): 7 files / 90 tests pass.
- `npm run test:unit`: 379 files / 2957 passed / 6 skipped, exit 0.
- `npm run lint`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.

### Follow-up (same PR #399): pick reasoning matches selected legs
- `src/swarm/engine/fullBoardContext.ts`: `mergeManagerResponses` now keeps summary/analysis/components only from the chosen final page, never combines text from discarded pages.
- `scripts/shadow-swarm/daily.ts`: locked pick `reasoning` accepts a page summary/analysis/reason only when it names every selected row id and no other row id; otherwise it builds reasoning from the selected legs and their Critic notes (from the Critic seat verdicts).
- `scripts/shadow-swarm/seatModelFit.test.ts`: paged Manager regression now has earlier-page summary naming `R1` and a thin final-page summary; the locked pick reasoning names only `R7`, `R13`, `R19` and includes the Critic note, with no `R1`.

---

## Shadow Line Freshness Contract — Walkthrough (2026-12-21)

Branch `fix/shadow-line-freshness`, base `main` `694093a`.

### Problem
Board rows carried placed lines but no line freshness metadata. A noon board could mix lines of different ages or a previous day, and proposers, Critic, and lock had no shared stale gate, so an older line could be proposed, approved, and locked as current.

### Changes
- `src/swarm/tools/marketRowBinding.ts`, `scripts/shadow-swarm/lineFreshness.ts`: added `RowLineFreshness` metadata to `RowOptionEntry` (`placedLine`, `asOf`, `ageMinutes`, `ageStatus`, `sourceDate`, `slateDate`, `stale`, `reason`, `thresholdMinutes`). One shared constant `SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES = 180`; named `age_unavailable` when as-of is missing/unparseable; default row build time is newest board as-of with optional `now`/`slateDate`/`referenceTimeMs` overrides. Board builder returns row map, stale ids, age range, and prompt formatter.
- `scripts/shadow-swarm/run.ts`, `prompts.ts`, `seatContent.ts`, `types.ts`: rowMap rows get freshness; proposer prompts show per-row age, as-of, source date, and shared threshold rule (grouped by event to keep 7-game Gemini fit and paged Groq fit); stale proposal picks/parlay rows are dropped before the Critic (all-stale board still reaches Critic audit); report records per-seat freshness counts and oldest/newest ages plus top-level freshness summary.
- `scripts/shadow-swarm/criticLineSource.ts`, `contracts.ts`: Critic line checks use the same freshness builder/threshold; stale rows return `stale_line_date` with named `stale_age`/`stale_date`/`stale_market` and age; Critic approve on a freshness-stale row is forced to veto (`vetoed_stale_line`).
- `scripts/shadow-swarm/daily.ts`: catalog rows and locked legs carry freshness; lock uses slate date/report reference time and refuses stale legs with `stale_leg_line: <leg> age=<age> status=<status> (<reason>)`.
- Tests: `scripts/shadow-swarm/lineFreshness.test.ts` and `shadowSwarm.test.ts` cover fresh board unchanged, full metadata, `age_unavailable`, shared threshold boundary/gate, stale-age skip/Critic/lock, mixed-date named reasons, lock refusal, and per-seat report stats.

### Checks
- Changed-path tests: 5 files / 69 tests pass.
- `npm run test:unit`: 380 files / 2962 passed / 6 skipped, exit 0.
- `npm run lint`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.

---

## Shadow Opening/Current Line Movement & Steam — Walkthrough (2026-12-21)

Branch `fix/shadow-line-movement-steam`, base `main` `f7fd57bcd6a9f7388716c773922dc8776f66d0bd` (after PR #400).

### Problem
Board rows showed only the current placed line. A proposer could not see where the line opened, how far/fast it moved, or whether it was steam; the Critic could not name a leg on the wrong side of a steam move. Rows missing an opening line had no named missing state, and the report had no steam or missing-opening counts.

### Changes
- `src/swarm/tools/marketRowBinding.ts`: `RowLineMovement` / `RowLineMovementQuote` and `RowOptionEntry.lineMovement` (opening and current quotes with own `asOf`/`source`, named `opening_missing`, delta/status, direction, current age copied from `RowLineFreshness`, steam status/reason/threshold/window, steam-for/against leg).
- `scripts/shadow-swarm/lineMovement.ts` (new): single shared constants `SHADOW_STEAM_MOVE_THRESHOLD_POINTS = 1.0`, `SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE = 20`, `SHADOW_STEAM_WINDOW_MINUTES = 30`; parser for `Open -> Current`, plain `Open`/`Current`, `moved from X to Y`, and Steam arrow/move text; strict `|delta| > threshold` gate; opening/current as-of window with fallback to freshness age (no second age calculation); side-aware `steamAgainstLeg` detection; prompt/movement formatters.
- `scripts/shadow-swarm/lineFreshness.ts`, `snapshotDossier.ts`: board builder attaches movement to every row and returns movement maps/counts (`steamRowIds`, `steamForLegRowIds`, `steamAgainstLegRowIds`, `openingMissingRowIds`); current-line as-of extraction stops at `->`/`|` and takes the current/last as-of so opening timestamps never leak into freshness.
- `scripts/shadow-swarm/prompts.ts`, `seatContent.ts`: proposer rows show opening, current, delta, direction, and steam (present rows inline; missing-opening rows use compact `[om]` legend naming `opening_missing`/`delta=missing`/`steam=false` to keep the 7-game Gemini raw prompt at strategy `none` and paged Groq fit); Critic task rows carry the same movement fields with as-of/source and the steam rubric; duplicates removed from role emphasis to hold the fit budget.
- `scripts/shadow-swarm/criticLineSource.ts`, `contracts.ts`, `types.ts`: Critic line check returns `steam_against_leg` with named reason (opening/current/delta/threshold/window) when steam is against the cited leg; line guard forces approve/risk to veto (`vetoed_steam_against_leg`) or relabels a veto lacking the named reason (`relabeled_steam_against_leg`); new `steam_against_leg` verdict reason bucket.
- `scripts/shadow-swarm/run.ts`, `daily.ts`: report top-level `steam` summary and freshness `steamCount`/`missingOpeningLineCount` per seat and board; daily row catalog and locked legs carry `lineMovement`.
- Tests: `lineMovement.test.ts` covers unmoved row not steam, moved row steam + Critic `steam_against_leg` veto, missing opening named, and shared constants/boundary; `shadowSwarm.test.ts` covers end-to-end steam flag, forced Critic veto with named reason, and steam/missing-opening report counts; existing freshness, line-guard, leg-count, and paged-fit suites stay green.

### Checks
- Changed-path tests: 6 files / 74 tests pass (`lineMovement`, `lineFreshness`, `shadowSwarm`, `dailyLoop`, `seatModelFit`, `snapshotContext`).
- `npm run test:unit`: 381 files / 2967 passed / 6 skipped, exit 0.
- `npm run lint` (`tsc --noEmit`): exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.

---

## Provider Quota Accounting & Dead Routes — Walkthrough (2026-12-21)

Branch `fix/provider-quota-dead-routes`, base `main` `f7fd57bc`.

### Problem
- Limiter had token windows but no request counters, so Groq/OpenRouter/Gemini runs kept calling into RPM/RPD caps and eating 429s.
- Daily resets used one shared UTC midnight; daily cap 429 and short 429 shared behavior; 401/402/403 entered a timed 30-minute retry cooldown; GitHub was still registered; Mistral/Cohere had no named report status; no provider call/cap/cooldown report.

### Changes
- `src/swarm/modelCapabilities.ts`: per-provider/model `requestsPerMinute`/`requestsPerDay` caps (Groq 30 RPM/1,000 RPD with gpt-oss 120b/20b model 100 RPD; Gemini 10/250; OpenRouter 20/50; Mistral 60/1,000; Cohere 20/1,000; NVIDIA 40/1,000; Cloudflare 30/10,000). Added `getProviderDailyResetName` and `nextProviderDailyReset` with Gemini `gemini_pacific_midnight` (America/Los_Angeles) and named `<provider>_utc_midnight` UTC boundaries.
- `src/swarm/providers/limiter.ts`: pre-call provider and `provider::model` timestamp counters increment before every provider call (including 503 retry) and prune at the provider day boundary; reached caps skip with `daily_cap_reached` (RPD) or `rate_limited` (RPM). Daily-cap 429 opens a provider/model cooldown to the provider reset boundary with `daily_cap_reached` and never opens the 5-minute breaker; short 429 sets a 60s model cooldown with `rate_limited` (`RATE_LIMIT_COOLDOWN_MS`); 401/402/403 classify `auth_failure`/`billing_failure` with provider name and set a non-expiring run-scoped provider cooldown (`runCooldownReason`) with no timed 30-minute retry. Added `getProviderReport()`/`getReport()` with per-provider calls, callsLastMinute/Today, capHits/rateLimitHits/dailyCapHits, lastFailureReason, skipReason, reset boundary/at, limits, active cooldowns with named kind/reason, and named route status (GitHub `retired`/`retired_github_adapter` selectable false; Mistral/Cohere `unreliable` with named labels; roster unchanged).
- `src/swarm/providers/registry.ts`: GitHub adapter no longer registered; `ProviderRegistry.list()` omits github and `get('github')` throws `GITHUB_MODELS_RETIRED_MESSAGE`.
- `src/swarm/agent.ts`, `src/swarm/engine/runDiagnostics.ts`: preserve auth_failure/billing_failure/daily_cap_reached/rate_limited skip reasons and carry `providerFailureReason` on failover events; Gemini auth/billing no longer opens a timed 30-minute cooldown.
- Reports: `ShadowRunReport.providerReport`, `SwarmWorkflowResult.providerReport`, CLI provider lines, shadow README and root README documentation.
- Regression tests: `src/swarm/providers/providerQuotaDeadRoutes.test.ts` covers all requested cases (low daily counter stops before cap, model RPD counter, daily cap 429 no breaker + reset, Gemini Pacific boundary, short 429 `rate_limited` short cooldown, 401/402 `auth_failure`/`billing_failure` run-scoped no retry, retired GitHub never selectable, named Mistral/Cohere statuses, report counts/cap hits/cooldowns); updated limiter/backpressure/registry and billing repro expectations.

### Checks
- Changed-path tests: 10 files / 58 tests pass.
- Shadow-swarm suite: 7 files / 82 tests pass (`seatModelFit.test.ts` advances the fake provider clock for the 12-call Gemini paging replay so it tests paging, not the 10 RPM cap; also asserts `providerReport` calls, Gemini reset boundary, and retired/unreliable route statuses).
- `npm run test:unit`: 381 files / 2969 passed / 6 skipped, exit 0.
- `npm run lint`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0.

### Rebase onto `9c00ca80` (PR #401 merged)
- Resolved conflicts in `scripts/shadow-swarm/types.ts`, `task.md`, `implementation_plan.md`, and `walkthrough.md`; kept both `RowLineMovement` and `ProviderLimiterReport` imports/types, and both documentation sections.
- Verified auto-merged report keeps `freshness`, `steam`, and `providerReport` together; `lineMovement`/steam prompt and report code plus `lineFreshness.ts` are unchanged from `9c00ca80` (freshness age still comes only from the shared freshness module); `seatModelFit.test.ts` asserts all three report sections exist together.
- Changed-path tests (freshness/steam + quota): 13 files / 99 tests pass.
- Shadow-swarm suite: 8 files / 87 tests pass.
- `npm run test:unit`: 382 files / 2974 passed / 6 skipped, exit 0.
- `npm run lint`: exit 0; `node scripts/generate-architecture-map.mjs`: exit 0.

---

# Remove Mistral from Provider Roster Walkthrough (2026-12-21)

## Base / branch
- Base: `main` `011c93b6`
- Branch: `fix/tps-remove-mistral`

## Changes
- Removed Mistral adapter (`src/swarm/providers/mistral.ts` deleted) and export; `ProviderRegistry` defines `REMOVED_PROVIDERS`, `isRemovedProvider`, `NO_REMAINING_PROVIDER_OUTCOME` and rejects registering/getting `mistral` (`no_remaining_provider`). `resolveProvider` returns no key for removed providers even when legacy `mistralApiKey`/`MISTRAL_API_KEY` exists.
- Removed Mistral from manager chain, morning manager/seat policy (`morningProviders.ts` replaces legacy removed seats or drops them with a named warning; `morning/index.ts` uses Cohere when `COHERE_API_KEY` exists), agent resolution, seat independence, limiter routes/roster/run/skip, model capabilities, server catalogs/live models/capabilities/routes, router, telemetry, scheduler/load-balanced defaults, UI settings/provider maps, `server.ts`, live-verify precheck, shadow fallback map, env/config, and docs.
- Named outcome `no_remaining_provider`: `Agent.run` records a `Provider Chain Exhausted` event and error outcome when only removed targets were left; manager page dispatch, seat execution, partial-result fallback event, offline reflection, morning empty roster, and removed morning seats record the same named outcome.
- Report: `getProviderReport()` only emits registered roster providers; GitHub and Mistral entries are omitted with no placeholder, while Cohere stays `unreliable`.
- Cohere unchanged as morning manager: `buildDefaultAgents({ COHERE_API_KEY })` yields `{ provider: 'cohere', model: 'command-a-03-2025' }` and `applyMorningProviderPolicy`/`resolveSwarmAgents` keep it.

## Regression tests
- New `src/swarm/providers/mistralRemoved.test.ts`: registry lacks/rejects Mistral; no seat/fallback/chain/morning pool resolves it; legacy only-Mistral chains end with `no_remaining_provider`; Cohere resolves as morning manager.
- Updated managerChain, morningProviders, morningNoGroqPrimary, providerQuotaDeadRoutes, limiter, shadow seatModelFit, live-verify precheck, router, UI settings, and repro fixtures for the new roster/report contract.

## Read-only real-call evidence
- `task.md` lines 87-109 and `walkthrough.md` live sections record Mistral 402 subscription in the 2026-12-19 local branch run (`.live-verify/2026-12-19-fix-full-board-sizing/verification-report.md`), Mistral not called due to the 2,000 input-token cap in the `b27bc10` run (`.live-verify/2026-12-19-b27bc10/verification-report.md`), and Cohere answered (`Cohere worked after the schema-format fix`; `Cohere ok` page 7 in `.live-verify/2026-12-19-f68c820/verification-report.md`; Cohere `run_deadline_exceeded` on classic page 10 in `b27bc10`). Those report directories are not present in this workspace; available `.live-verify/2026-12-19-85e92bd` and `.live-verify/2026-12-19-a3f02b4c` are blocked/unexecuted auth reports with no provider calls.

## Checks
- [x] Changed-path tests — 13 files / 124 tests pass
- [x] Shadow-swarm suite — 8 files / 89 tests pass
- [x] `npm run test:unit` — 382 files / 2979 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

# Shadow Probability Calibration Walkthrough (2026-12-21)

## Base / branch
- Base: `main` `3cc42a20`
- Branch: `fix/tps-probability-calibration`

## Changes
- `src/swarm/feedback/probabilityCalibration.ts`: added `PROBABILITY_CALIBRATION_VERSION`, `ProbabilityCalibrationResult`, `applyProbabilityCalibration`, `unavailableProbabilityCalibration`, and `readProbabilityCalibrationMarker`. Calibration applies once; a marker with `calibrationVersion` makes a second call a no-op. Missing or `<8` sample state preserves raw probability and sets `status: 'calibration_unavailable'`.
- `scripts/shadow-swarm/contracts.ts`: `enforceManagerContract` now calibrates the Manager parlay probability once, writes the calibrated number back to the winning Manager probability field, stores `metadata.probabilityCalibration`, and returns it. Contract filtering/legs/stake/odds are unchanged.
- `scripts/shadow-swarm/run.ts` + `types.ts`: `RunShadowSwarmOptions` accepts `calibrationAppId` (default `duelodds`) and `calibrationFit`; `runShadowSwarm` builds fit from restored observations when no explicit fit is given and records `probabilityCalibration` on the run report.
- `scripts/shadow-swarm/daily.ts`: pick records `probabilityCalibration` from the Manager contract marker and keeps the raw number when `calibration_unavailable`.
- `scripts/shadow-swarm/cli.ts`: `run` and `pick` restore Qdrant/Supabase learning state and hydrate calibration observations for the shadow app before running.
- `scripts/shadow-swarm/README.md`: documented the owner layer, provenance fields, missing-state behavior, and CLI restore.

## Regressions
- `src/swarm/feedback/probabilityCalibration.test.ts`: calibration applies once; second call with marker is a no-op; missing/too-small state gives raw number + `calibration_unavailable`.
- `scripts/shadow-swarm/dailyLoop.test.ts`: report and pick carry raw/calibrated/version/sample size; missing state keeps 0.71 + `calibration_unavailable`; second `enforceManagerContract` call is a no-op; calibrated report keeps the same legs, stake, parlay odds and leg count.

## DuelOdds read-only answer
- `tbreauxai/DuelOdds` `src/services/swarm/normalizer/singlePick.ts` → `normalizeSinglePick` reads `pCal` and calls `calibrateWinProbability(uncalibratedProbability, sportKey, calibrationFit, ...)` for non-model fair probabilities. It does not check a TPS calibration marker, so TPS-calibrated probabilities entering `normalizeSinglePick` would be calibrated a second time. DuelOdds shadow ingestion (`scripts/log-shadow-day.ts` → `buildTrackedPickPayloadFromFile`, `scripts/sync-shadow-runs.ts`) stores/logs the pick without applying calibration, so current TPS shadow picks are not double-corrected there. Queue DuelOdds separately to skip `calibrateWinProbability` when the incoming pick carries `probabilityCalibration.calibrationVersion`.

---

# Manager Approved Rows & Record Cleanliness Walkthrough (2026-12-21)

## Base / branch
- Base: `main` `011c93b6`
- Branch: `fix/tps-manager-approved-rows`

## Changes
- `src/swarm/engine/scorecardManager.ts`: Manager prompt renderer accepts explicit server-enumerated `approvedRowIds` plus `boardContextOnly`; renders `PICKABLE rows (server-enumerated)` from that exact list and marks the full board `[CONTEXT ONLY — NOT PICKABLE]`, including paged board pages.
- `scripts/shadow-swarm/prompts.ts`, `seatContent.ts`, `run.ts`: `runShadowSwarm` passes the same `criticApprovedRowIds` list (after line guard, side-signal guard and blanket veto) to `buildManagerSeatPrompt`, `fitManagerSeatContent`, and `enforceManagerContract`, so prompt and contract cannot drift.
- `scripts/shadow-swarm/contracts.ts`: unapproved picks are rejected as before, but now recorded in `rejectedPickIds` (`{row, reason}`) on the Manager result, `metadata.shadowContract`, and report `consensus`. If rejected unapproved picks leave fewer than the target legs, the contract sets named `manager_unapproved_pick` NO_PLAY (`legCountReason`, `reason`, `noPlayCause`) while keeping the remaining legs in `picks`/`managerSelectedRowIds`. Post-contract sanitization removes rejected row ids from summary, analysis, reasoning, pick reasons, scorecards and metadata reasoning text; filters rejected DataTable rows/InsightList entries and drops stale components; falls back to a summary built from the remaining legs.
- `scripts/shadow-swarm/types.ts`, `run.ts`: `ShadowConsensusRecord` records `rejectedPickIds`, adds `manager_unapproved_pick` to `legCountReason`/`noPlayCause`.
- `scripts/shadow-swarm/daily.ts`: `buildLockedPick` preserves the named `manager_unapproved_pick` NO_PLAY reason and sanitized reasoning.
- `scripts/shadow-swarm/README.md`: documented prompt enumeration/context marking, rejection fields, NO_PLAY behavior, sanitization, and consensus fields.
- No changes to leg count rules, Critic, calibration, freshness, or steam gates.

## Regression
- `scripts/shadow-swarm/dailyLoop.test.ts`: replay regression with R165 (unapproved) plus R1 and R4 (approved), target 3. Asserts prompt lists only R1,R4,R7 as pickable and marks R165 as context-only/not pickable; contract records `rejectedPickIds` for R165, keeps R1 and R4, returns `no_play` with `manager_unapproved_pick`, and scrubs R165 from summary/analysis/pick reasons/components/scorecards and locked-pick reasoning.

## Checks
- Changed-path tests (`dailyLoop`, `shadowSwarm`, `scorecardMode`, `seatModelFit`): 4 files, 72 passed.
- Shadow-swarm suite: 8 files, 90 passed.
- `npm run test:unit`: 382 files, 2979 passed, 6 skipped.
- `npm run lint`: exit 0.
- `node scripts/generate-architecture-map.mjs`: exit 0, no map diff.

---

# Manager Parlay Win Probability Walkthrough (2026-12-21)

## Base / branch
- Base: `main` `32ab25c0`
- Branch: `fix/tps-manager-win-probability`

## Changes
- `src/swarm/schemas.ts`, `src/swarm/parser/managerGuards.ts`: Manager output schema now carries `winProbability` (required for a parlay ticket: 0 to 1, honest estimate the selected parlay wins, not confidence; null when passing). Omitted values pass as null; out-of-range/invalid values reach the contract; top-level aliases normalize to `winProbability`.
- `src/swarm/engine/constants.ts`, `src/swarm/engine/scorecardManager.ts`, `scripts/shadow-swarm/contracts.ts`, `prompts.ts`, `seatContent.ts`: added one short `winProbability` instruction to the Manager response contract and both single and paged Manager prompts (live and shadow), keeping only Critic-approved rows pickable and the full board context-only.
- `src/swarm/feedback/probabilityCalibration.ts`: added optional `reason` and nullable raw/calibrated values for unavailable markers; named reasons `missing_win_probability`, `win_probability_out_of_range`, `calibration_state_missing`, `calibration_sample_too_small`; marker reader accepts unavailable null pairs; calibration formula untouched.
- `scripts/shadow-swarm/contracts.ts`: `enforceManagerContract` still owns calibration once. Valid probability gets raw/calibrated/version/sample size; omitted/out-of-range returns `calibration_unavailable` with reason and null probability without dropping legs; under-sampled/missing state keeps raw probability and sample size; second call returns existing marker.
- `scripts/shadow-swarm/daily.ts`, `types.ts`, `run.ts`: report top-level `probabilityCalibration` and `pick.json` carry the full marker; pick keeps null probability when omitted/out-of-range and raw when unavailable calibration; staking, odds maths, leg selection and leg count unchanged.
- `scripts/shadow-swarm/README.md`: documented required `winProbability`, prompt instruction, unavailable reasons, and report/pick provenance.

## Regression
- `scripts/shadow-swarm/dailyLoop.test.ts`: top-level probability calibration + prompt instruction; omitted probability keeps the same locked legs with `missing_win_probability`; out-of-range rejected with `win_probability_out_of_range` without corrupting the pick; under-sampled calibration keeps raw + sample size; second contract call no-op.
- `src/swarm/feedback/probabilityCalibration.test.ts`: missing/under-sampled reasons and unavailable null marker round-trip.
- `src/schemas.test.ts`: schema preserves top-level probability and defaults omitted to null.
- `scripts/shadow-swarm/seatModelFit.test.ts`: paged Manager pages include the `winProbability` instruction.

## Checks
- [x] Changed-path tests — 4 files / 45 tests pass
- [x] Shadow-swarm suite — 8 files / 93 tests pass
- [x] `npm run test:unit` — 382 files / 2984 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

# Shadow Line Freshness Chain Fix Walkthrough (2026-12-21)

## Base / branch
- Base: `main` `b6be0ebe2772363066719d587365f963615afa72`
- Branch: `fix/tps-line-freshness-chain`

## Changes
- `scripts/shadow-swarm/lineFreshness.ts`: default reference is `Date.now()`; board freshness no longer falls back to newest observed `asOf`; timestamp regex accepts every ISO-8601 offset (`Z`, `±HH:MM`, `±HHMM`); missing/unparseable line time yields `stale: true`, `ageStatus: 'age_unavailable'`, and reason prefixed with named `stale_line_age_unavailable`; adds exported `SHADOW_LINE_FRESHNESS_STALE_AGE_UNAVAILABLE`; run freshness summary includes `staleRowIds`, `ageUnavailableRowIds`, and named `staleReasons`.
- `scripts/shadow-swarm/run.ts`, `cli.ts`: `runShadowSwarm` computes one `runReferenceNow` from valid `options.now` or `Date.now()`, passes it to both board freshness builds, and reports it; CLI passes explicit `now` and slate date in `run`/`pick`, prints freshness reference, and passes a fresh lock-time `now`.
- `scripts/shadow-swarm/daily.ts`: `buildLockedPick` uses its own lock-time clock (or passed `now`) for catalog freshness and ignores the report reference; rejects `stale_line_mismatch`, `stale_line_missing`, and `stale_line_age_unavailable` from the snapshot line check and the reported Critic task with named status/reason.
- `scripts/shadow-swarm/criticLineSource.ts`, `types.ts`: adds `stale_line_age_unavailable` Critic line status; checks missing source, unavailable age, freshness stale, and token mismatch in order.
- `scripts/shadow-swarm/contracts.ts`, `prompts.ts`: force veto for any approve on `stale_line_mismatch`, `stale_line_missing`, `stale_line_age_unavailable`, or freshness-stale `stale_line_date`; prompts name the unavailable rejection.
- `scripts/shadow-swarm/lineMovement.ts`: offset-aware ISO timestamp regex.
- `scripts/shadow-swarm/README.md`: documented clock reference, offsets, named unavailable rejection, forced veto, lock rejection, and report fields.

## Regression
- `scripts/shadow-swarm/lineFreshness.test.ts`: reference defaults to now; newest line 6 hours old fails at lock; `-05:00` parses; `age_unavailable` rejected by name at proposal, critic, and lock; approve on mismatch/missing becomes veto.
- `scripts/shadow-swarm/shadowSwarm.test.ts`: report reference time with explicit and default clock; dossier fixtures updated.
- Existing fixtures updated for explicit clocks/dossiers: `dailyLoop.test.ts`, `seatModelFit.test.ts`, `lineMovement.test.ts`.

## Checks
- [x] `npm run lint` — exit 0
- [x] `npx vitest run scripts/shadow-swarm` — 8 files / 99 tests pass
- [x] `npm run test:unit` — 382 files / 2990 passed / 6 skipped
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

# Lesson Whole Text (`fix/tps-lesson-whole-text`)

Base: `main` `dcaf732`. Branch: `fix/tps-lesson-whole-text`.

## What changed
- `src/swarm/memory/memorySanitizer.ts`: removed `MAX_LESSON_FEEDBACK_CHARS` (300), `MAX_MEMORY_SNIPPET_CHARS` (350), `MAX_CORTEX_MEMORY_BLOCK_CHARS` (1200), `truncateMemorySnippet`, `capCortexMemoryBlock`; `sanitizeMemoryWrite` keeps `lesson`/`feedback`/`content` whole (no 480/420 cuts).
- `src/swarm/engine/learningPipeline.ts`: removed 300-char feedback cap and 480-char content cuts; pass lessons store `passLessonText = feedback || stripContractBoilerplate(rawSummary) || passReason` whole in `lesson`, `feedback`, and content `Reason:`.
- `src/swarm/engine/memoryGrounding.ts`: `formatLessonRule` prefers whole `lesson`/`feedback`/`rule`/`reason`/`content`/`resultSummary`; removed 160-char line, 350-char snippet, 1200-char block, and 6000-byte history caps.
- `src/swarm/engine/analystExecution.ts`: full `Lessons:` block reserved in single-game and paged budgets; single-game scorecard trim preserves the whole lesson tail or throws a named error; paged lessons appended whole.
- `src/swarm/engine/seatFeedback.ts`: stored `reason`/`fix`/`produced`/`rule`/`before` keep whole text (`cleanWholeLessonLine`); embedded `content` carries full wrong/fix guidance without raw `produced` dump; derived short note caps (360/160) remain for the seat hint only.
- `src/swarm/memory/consolidation/cortexConsolidator.ts`: exemplar and contrastive win/loss summaries use full text (no 100/110/220/260/350 cuts).
- `src/swarm/feedback/offlineReflection.ts`: fallback task/correction/rule/trigger text kept whole.
- `src/swarm/engine/synthesisPipeline.ts`: removed silent 3900-token truncation; marked provider-ceiling trimmer remains.
- `scripts/shadow-swarm/seatContent.ts`: removed 300-char lesson slice and fake `droppedBlocks: ['lessons']`; planner sizes pages with whole lessons.

## Root cause and left limits
- Actual bite: explicit 300-char `MAX_LESSON_FEEDBACK_CHARS` on write in `memorySanitizer.ts` and `learningPipeline.ts` (stored prefix), plus 480-char content cuts. Read/prompt caps (160/350/1200/6000-byte/450/3900-token/shadow 300) compounded it.
- No embedding input cap or DB column width; no migration. Left explicit downstream limits: `promptTrimmer.ts` manager ceiling trimmer (marked `[trimmed for manager context ceiling]`), `lifecycle.ts` `[context trimmed]`, derived seat-note caps (360/160), lesson count caps (9/12 with omission note).

## Regression
- `src/swarm/engine/lessonWholeText.test.ts`: 1306-char lesson with tail sentinel keeps full text through learning pipeline store, Cortex payload, grounding retrieval, manager synthesis prompt, and analyst prompt.
- `scripts/shadow-swarm/seatModelFit.test.ts`: >300-char lesson stays whole on every paged Groq proposer page.
- `src/__repro__/wf1795321520065.p0_1.repro.test.ts`: updated old 300/1200-cap expectations to whole text.

## Checks
- [x] Changed-path tests — 7 files pass
- [x] `npm test` — exit 0 (unit 383 files / 2992 passed / 6 skipped; portable, simulation, dist, CLI, server pass)
- [x] `npm run lint` — exit 0
- [x] `npm run build` — exit 0
- [x] `npm run test:portable` — mock-provider swarm pass, exit 0
- [x] `npm run test:simulation` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0

---

# Stale Line Veto Regression (`fix/tps-stale-line-veto`)

Base: `main` `4966e3c`. Branch: `fix/tps-stale-line-veto`.

## Audit
- Current `main` already contains the staleness veto from PR #407 (`dcaf732`): `filterScorecardForFreshness` drops stale proposal rows, `reviseCriticLineMovementVerdicts` forces veto for stale Critic approvals, and `buildLockedPick` refuses stale legs.
- Local branch `fix/tps-line-freshness-chain` (`49a767d`) is tree-identical to `dcaf732`; rebase on current `main` changed nothing.
- No separate unpushed staleness branch or commit exists in this workspace.

## Change
- `scripts/shadow-swarm/lineFreshness.test.ts`: new regression `rejects one stale-age line at proposal, critic, and lock`. Uses a line `SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES + 1` minutes old and checks the proposal filter/prompt, forced Critic veto, and lock rejection on the same row.
- No production code changed.

## Checks
- [x] `npx vitest run scripts/shadow-swarm` — 8 files / 101 tests pass
- [x] `npm run test:unit` — 383 files / 2993 passed / 6 skipped
- [x] `npm run lint` — exit 0
- [x] `npm run build` — exit 0

---

# Injury Unknown State (`fix/tps-injury-unknown-state`)

Base: `main` `4966e3c`. Branch: `fix/tps-injury-unknown-state`.

## Root cause
- `src/swarm/engine/unifiedDossier.ts:1149` (`entry.injuries = compact || 'None'`) and `:225` (`'None'` for empty/no-report injury summaries) turned failed/missing injury reads into `Injuries: None`, read as healthy.
- Other defaults: `verifierEvidence.ts:18` (`'No injuries reported'`), `morning/gameContext.ts:1288-1299` (empty omitted, present capped at 8), `snapshotDossier.ts:289` (`'None'`), `fullSlatePaging.ts:196,640` (`'None'`), `evidencePlanner.ts` (`'None'`/undefined), claim grounding treating unknown `INJ:` lines as coverage.

## Change
- `src/swarm/injuryState.ts`: shared `formatInjuryUnknown` / `normalizeInjurySummary` state helpers.
- Tool, dossier, full-slate pager, verifier evidence, evidence planner, morning prompt, shadow dossier, critic compaction, prefetched injury evidence, and claim grounding carry explicit unknown/unavailable state with reason; present injury payloads stay full in normal prompts; unknown state never counts as healthy evidence.
- No DuelOdds change.

## Regression
- `src/injuryStatePrompt.test.ts`: feed error 503, empty `[]` response, and present 13-player injury payload each reach the unified seat prompt with the right state.
- `src/swarm/morning/gameContext.test.ts`: missing injury read prints unknown; 10 present injuries all reach the morning prompt.
- `src/__repro__/ungroundedFormClaims.repro.test.ts`: unknown/no-report lines cannot ground a healthy claim.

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

## Root cause
- `scripts/shadow-swarm/daily.ts` `buildLockedPick`: `extractWinProbability` returned `{ winProbability: null, probabilityCalibration }` for a Manager output with no probability or a value outside 0..1, but the builder still returned `status: 'locked'` at base line 851 with `winProbability: null` (lines 856-858). The calibration marker recorded `missing_win_probability` / `win_probability_out_of_range`, so the gap was visible in provenance but never blocked the parlay. `ManagerResponseSchema` tolerantly preprocesses an omitted `winProbability` to null, parser/contract preserve it, and `comparison.ts` did not carry the probability on `shadowPick`.

## Change
- `scripts/shadow-swarm/daily.ts`: before assembling legs/parlay, `buildLockedPick` now fails a lock when `statedWinProbability` is null: `no_play` with `noPlayReason` `win_probability_missing: ...` or `win_probability_out_of_range: ...`, empty legs, zero stake, null parlay odds, `winProbability: null`, `winProbabilitySource: null`, and the existing `probabilityCalibration` marker kept on the pick. `makeNoPlay` also preserves `report.probabilityCalibration`; locked pick-log lines include `winProbability`.
- `scripts/shadow-swarm/comparison.ts`: `ShadowComparison.shadowPick` now carries `winProbability`, `winProbabilitySource`, and `probabilityCalibration`; `comparison.json` keeps the gap/provenance.
- `src/swarm/engine/constants.ts`, `src/swarm/engine/scorecardManager.ts`, `scripts/shadow-swarm/contracts.ts`, `src/swarm/schemas.ts`: prompts/schema now state that a missing or out-of-range probability blocks the lock; schema parsing remains tolerant so the named failure is recordable.
- `scripts/shadow-swarm/README.md`: updated daily pick and comparison docs.

## Regression and checks
- `scripts/shadow-swarm/dailyLoop.test.ts`: missing probability fails lock with `win_probability_missing` and persists `pick.json` + pick-log reason/marker; out-of-range fails with `win_probability_out_of_range`, empty legs/stake; normal lock with 0.71 still locks with source and `winProbability`.
- `scripts/shadow-swarm/lineFreshness.test.ts`, `seatModelFit.test.ts`: lock fixtures now carry stated probability so stale-line/leg-count assertions still test their own gates.
- `src/swarm/parser.test.ts`: `guardManagerResponse` preserves valid, out-of-range, and alias win probability values for the lock gate.
- `scripts/shadow-swarm/comparison.test.ts`: comparison writer carries win probability/source/calibration.
- [x] Focused tests: 11 files / 155 tests pass
- [x] `npm run lint` — exit 0
- [x] `npm run build` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0 (no map diff)
- [x] Changed-path tests: 6 files / 96 tests pass; shadow suite: 8 files / 101 tests pass
- [x] Full `npm test`: exit 0 (unit 383 files / 2994 passed / 6 skipped; portable, simulation, dist, CLI, server pass)
- [x] Mock live pass: `npm run test:portable` (mock providers, exit 0; no real provider keys)
- [x] PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/411 (open, not merged)

---

## Live pass regressions: lesson paging + injury summary normalization (`fix/tps-live-pass-regressions`, 2026-12-22)

- Regression 1: a 14,358-char lessons block now pages whole at lesson boundaries for Groq `a2` (5,600-char limit) with continuation markers; every page is delivered in order and each page fits. The fit check reports `strategy: paged`, `droppedBlocks: []`, `sentChars > 0` instead of `unfit`. A single lesson unit that cannot fit fails with `block "lessons" size=<n> chars ... provider_limit=5600 chars` in both fit and run errors.
- Regression 2: `normalizeInjurySummary` turns `Injuries: None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric`, compact `0O0Q vs 0O0Q`, empty, and metadata-only summaries into `Injury status: unknown (reason: ...)`; snapshot prompts no longer show `Health Balance: symmetric`. Genuine reports with injured players remain `available` with the full list.
- Tests: `scripts/shadow-swarm/seatModelFit.test.ts` adds the real 14,358-char fit/run-order regression and impossible-block named-reason regression; `src/injuryStatePrompt.test.ts` adds exact live `None reported`, zero-out/empty, and genuine full-report regressions; `scripts/shadow-swarm/snapshotContext.test.ts` adds parsed live dossier/prompt normalization regression.
- Checks: changed-path tests 4 files / 49 tests + `managerFallback.test.ts` 3 tests pass; shadow suite 8 files / 104 tests pass; full `npm test` exit 0 (unit 384 files / 3005 passed / 6 skipped; portable mock, simulation, dist, CLI, server pass); `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff).

---

## Live pass regressions: lesson paging, seat budget, TPM pacing, injury reason (`fix/tps-live-pass-budget`, 2026-12-22)

- **Lesson paging:** 14,358-char lessons against Groq `a2` 5,600 chars now use 3 lesson pages (minimum) instead of 7 live / 6 synthetic. Lesson-only pages carry a compact system instruction and minimal prompt with blank scorecard JSON and no slate context. Live Groq `a2` drops from 18 calls (7 lesson + 11 slate) to 14 calls (3 lesson + 11 slate); synthetic 37-game fixture drops from 19 total pages (6 lesson) to 16 total pages (3 lesson). The hard 7-game page cap is gone.
- **Seat timeout:** per-seat default budget is 360s. Timeout produces a named reason like `seat_timeout (a2): ran out of time after 1/18 pages (pages needed: 18, pages got: 1; seat budget: 120ms)`. Other seats still run; pipeline continues when all missing proposer scorecards are seat timeouts, preserving picks. Regression fixture runs all 18/18 `a2` pages on a 60-game slate with 14,358-char lessons.
- **TPM pacing:** provider calls are paced up front from TPM limits per seat/agent; only successful calls add to the token log. Locally recorded token usage remains enforced; stale header-derived gates no longer block paced providers.
- **Injury reason:** compact unknown injury lines keep readable reasons, e.g. `Injury status: unknown (feed reported no injuries)`, for feed/empty/missing reasons. Unavailable fundamentals/market render `none` to keep the lean manager budget.
- **Checks:** changed-path 16 files / 152 tests; shadow 8 files / 107 tests; full `npm test` exit 0 (unit 384 files / 3010 passed / 6 skipped; portable, simulation, dist, CLI, server pass); lint 0; build 0; portable mock 0; architecture map 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/413 (open, not merged).

---

## Shadow snapshot optional fundamentals (`fix/tps-snapshot-optional-fundamentals`, 2026-12-22)

- **Root cause:** valid NCAAB dossiers with real W-L and Net Margin were rejected as missing because an optional `SOS: unavailable` / `Adj Eff: unavailable` field made the whole Fundamentals side match the unavailable check.
- **Changed:** `scripts/shadow-swarm/snapshotContext.ts` checks usable core fundamentals per segment; missing optional fields become named unknown gaps (`Home SOS: unknown (provider_error)`, `Away Adj Eff: unknown (provider_error)`) shown in snapshot data gaps for proposer seats and in dossier gap notes for Critic/Manager. Hard rejection stays for no dossier, no usable core fundamentals, or missing market.
- **Tests:** `scripts/shadow-swarm/snapshotContext.test.ts` regressions cover accepted W-L+Net Margin with unavailable SOS/Adj Eff and rejected truly missing/no-core fundamentals. Changed-path 3 files / 72 tests; shadow 8 files / 109 tests; full unit 384 files / 3012 passed / 6 skipped; lint exit 0; architecture map exit 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/414 (open, not merged).

---

## Parlay trigger event filtering & batching (`fix/tps-parlay-trigger-batching`, 2026-12-22)

- **Root cause:** an 81-event slate exceeds the 64 unique root `eventIds` wire cap (`MAX_SLATE_EVENTS` in `src/swarm/engine/historyScope.ts`). The caller sent all board events in one trigger request without parlay eligibility filtering or batching, so TPS returned HTTP 400 `event_ids_limit_exceeded` before the workflow.
- **Changed:** `src/swarm/parlayTrigger.ts` (exported via `src/swarm/index.ts`) adds `planParlayTriggerBatches`, `logParlayTriggerPlan`, and `sliceSnapshotDataForEvents`. Eligibility excludes only named rules (`invalid_event_id`, `duplicate_event_id`, `missing_slate_context`, `not_today_ct`, `event_already_started`, `no_priced_main_market_option`); eligible events are kept in order and split into batches of at most 64. Each batch's data preserves all global sections and full untrimmed headers/matchups/injuries/dossiers for its events. The plan log lists every batch id and every excluded event with its rule and detail. `SwarmClient` remote `analyze`/`stream` apply the planner for >64-event parlay triggers and merge multi-batch results. Limit, server route cap, dossiers, and prompt content are untouched.
- **Tests:** `src/swarm/parlayTrigger.test.ts` 4 tests (81-event slate -> batches 64+6; every input event accounted for by batch or named rule; per-batch context complete; plan log complete; SwarmClient remote stream trigger sends <=64 unique event ids per batch and logs exclusions). Related suites 6 files / 36 tests pass; full unit 385 files passed (exit 0); lint exit 0; architecture map exit 0 (no diff).
- **PR:** https://github.com/tbreauxai/The_Perfect_Swarm/pull/415 (open, not merged).

---

# Shadow Critic Provider-Capacity Fallback — Walkthrough (`fix/tps-seat-provider-fallback`)

Base: current `main` `6308a7c808f8be121bef48b1be5f4aae75d62cee` (PR #415 merged). Branch: `fix/tps-seat-provider-fallback`.

## Root cause

Live runs at 09:56 UTC and 10:5x UTC on 2026-12-22 ended `NO_PLAY` with `seat run ended failed; no valid ManagerResponse for a 3-leg parlay` even though the slate data was present. OpenRouter returned HTTP 429 `free-models-per-day` for the critic model `nvidia/nemotron-3.5-lightning:free` (daily free quota 50 requests).

A 429/quota error was handled as the end of that seat attempt: the core critic failover hit an unfit backup provider (Groq cannot fit the enumerated verdict critic content in 5,600 chars / 1,500 tokens) and stopped the target loop, and runner-level backup attempts did not keep the seat alive across capacity failures. With no valid critic scorecard the Manager never ran, so the daily pick fell back to the generic failure no-play.

## What changed

1. **Capacity failure classification** (`src/swarm/providers/limiter.ts`)
   - `ALL_PROVIDERS_EXHAUSTED_OUTCOME = 'all_providers_exhausted'`.
   - `assessProviderCapacityFailure(provider, err)` classifies HTTP 429 and quota/rate-limit text (`free-models-per-day`, `daily_cap_reached`, `rate_limited`, `quota exceeded`, `RESOURCE_EXHAUSTED`, `too many requests`) as provider capacity failures with named reasons. Non-429 hard 4xx/auth/billing errors are never capacity.
2. **Core Agent fallback** (`src/swarm/agent.ts`)
   - Tracks capacity failures per provider.
   - When a seat is already failing over due to capacity, a backup that cannot take the seat content unchanged is skipped (recorded as unfit) and the next target is tried; no trimming, shorter prompt, or capability downgrade for the backup.
   - 429/quota with no remaining backup breaks immediately instead of retrying the same provider in place.
   - Logs `[ProviderCapacity] seat=... provider=... model=... status=... attempt=... outcome=...` and on recovered success `answeredBy=<provider>/<model>`.
   - If the chain ends with only capacity/unfit/unavailable failures, throws with `outcome = 'all_providers_exhausted'`, `providerFailures[]`, and a message listing every provider/model/status/attempt/reason.
3. **Shadow critic seat fallback** (`scripts/shadow-swarm/adapter.ts`, `run.ts`, `types.ts`)
   - `DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS` in provider roster order: `gemini/gemini-3.5-flash-lite`, `groq/openai/gpt-oss-20b`, `cohere/command-a-03-2025`, `cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `nvidia/nemotron-3.5-lightning-30b-a3b`. `withDefaultShadowCriticBackups` appends missing defaults to every critic seat (explicit snapshot fallbacks stay first) on a copy so the snapshot summary is unchanged.
   - The primary critic agent's internal fallbacks are cleared after resolving its backup agents; the seat loop owns provider-by-provider retries so each provider attempt is logged and counted in order.
   - Every backup receives the same primary-fitted prompt, system instruction, strict verdict schema, and max tokens. If a backup would need trimming, it is marked unfit and skipped (no data trimming, no shorter prompt, no capability downgrade).
   - 429/quota/invalid-output/timeout/5xx failures continue to the next backup in roster order; non-429 hard 4xx/auth/billing errors fail fast with no backup attempts.
   - Logs `[ShadowSeatProvider] seat=critic provider=<p> model=<m> status=<429|200|...> attempt=<n> outcome=... reason=...` and on backup success `answeredBy=<provider>/<model>`.
   - True exhaustion sets `seat.errorCode = 'all_providers_exhausted'`, `seat.providerFailures[]`, `triedCriticSeats[]`, and a named error entry `all_providers_exhausted: seat=critic ...` with each provider reason. `daily.ts` uses that named reason for the no-play pick instead of the generic seat failure.
   - Learning flag and `SWARM_VERDICT_V1` untouched.

## Fallback chain on live Render keys

`openrouter/nvidia/nemotron-3.5-lightning:free` (primary) → `gemini/gemini-3.5-flash-lite` → `groq/openai/gpt-oss-20b` (recorded unfit for the enumerated critic prompt, no call) → `cohere/command-a-03-2025` → optional keyed `cloudflare` and `nvidia` entries → existing resolved manager-chain entries. At least three backups are configured by default (Gemini, Groq, Cohere on Render).

## Tests

- `scripts/shadow-swarm/shadowSwarm.test.ts`
  - Critic 429 `free-models-per-day` on OpenRouter falls through to backup providers and returns a valid ManagerResponse; asserts `seat`, `provider`, `model`, `status`, `attempt`, `answeredBy` log fields and that the answering backup got the same prompt/system/schema/maxTokens as the primary.
  - All providers 429 sets `critic.errorCode = 'all_providers_exhausted'`, `providerFailures` (4 entries, status 429, attempt 1), an errors entry with all reasons, per-provider logs + exhausted summary log, and a named no-play pick reason.
  - Non-429 hard 400 error fails fast with one primary call, zero backup calls, no `all_providers_exhausted`.
  - Default critic seat resolves at least 3 keyed backups in roster order.
- `src/swarm/agent.criticFailover.test.ts`
  - OpenRouter 429 skips unfit Groq and answers on Gemini with identical content; no compaction event.
  - All providers 429 throws `all_providers_exhausted` with `providerFailures` and every provider reason.
- Evidence: related suites 12 files / 179 tests pass; `npm run test:unit` 385 files / 3022 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no diff).

## PR

https://github.com/tbreauxai/The_Perfect_Swarm/pull/416 (open, not merged). Commit `9148b63`.

---

# Shadow Manager No-Play Reason & Provider Failover — Walkthrough (`fix/tps-manager-no-play-fallback`)

Base: current `main` `46f30ef386295f2e81731f3e633d00c3081720cd` (PR #416 merged). Branch: `fix/tps-manager-no-play-fallback`.

## Root cause

1. Live snapshot `a7601b96`: every seat answered and the Manager returned a valid `no_play` (`status: no_play`, `reason: No Critic-approved rows are available; NO_PLAY.`), but `buildLockedPick` treated `finalStatus: no_play` as failure and overwrote it with the generic `seat run ended no_play; no valid ManagerResponse for a 3-leg parlay` text.
2. Live snapshot `254e4f3a`: the Manager had no seat-level provider failover. Gemini returned 503 on part 6/7, the internal Groq fallback was unfit for that page, and the run ended failed.

## What changed

1. **`scripts/shadow-swarm/daily.ts`**
   - Detect a valid Manager answer (`finalManagerResult` present and manager seat not invalid/error/skipped, validation not failed).
   - A valid Manager no-play (`status: no_play`, `wageringPass`, `pass`, or empty picks) keeps its `status` and `reason` word for word in both `noPlayReason` and `reasoning`: `<reason> (manager status=<status>)`.
   - Generic `no valid ManagerResponse` text now appears only when there is no valid Manager response.
   - Named `insufficient_approved_legs` / `manager_unapproved_pick` reasons keep their existing prefix and scrubbed reasoning (to keep rejected-row scrubbing intact), with the status suffix on `noPlayReason`.
2. **`scripts/shadow-swarm/adapter.ts`**
   - `DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS` in provider roster order excluding the Gemini primary: `groq/openai/gpt-oss-20b`, `openrouter/nvidia/nemotron-3.5-lightning:free`, `cohere/command-a-03-2025`, `cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`.
   - `withDefaultShadowManagerBackups` appends missing defaults to manager seats on a copy; `withDefaultShadowSeatBackups` injects both critic and manager defaults. Snapshot summary is unchanged.
3. **`scripts/shadow-swarm/run.ts`, `types.ts`**
   - Manager seat loop builds backup agents (including the free OpenRouter Nemotron model in the free-model filter), clears internal manager fallbacks, and reuses the primary-fitted prompt/pages, system instruction, `ManagerResponseSchema`, and `maxTokens` unchanged on every backup.
   - Each backup's capability bounds are checked against every primary page; an unfit backup is skipped and recorded without trimming, shortening, or a provider call.
   - 503/error, 429/quota, timeout, and invalid-output failures retry the next backup; non-429 hard 4xx/auth/billing errors fail fast with no backup attempts. Manager `agent.run` uses `noRetry: true` so a 503 keeps its status for failover/classification.
   - Logs `[ShadowSeatProvider] seat=manager provider=... model=... status=... attempt=...` and `answeredBy=<provider>/<model>` for the answering provider; manager seat reports record `answeredBy` and `providerFailures[]`.
   - True manager exhaustion sets `status: error`, `errorCode: all_providers_exhausted`, `providerFailures[]` with every provider reason, a named error entry `all_providers_exhausted: seat=manager ...`, and an exhaustion log line (`answeredBy=none`).

## Fallback chain on live Render keys

`gemini/gemini-3.5-flash-lite` (primary) → `groq/openai/gpt-oss-20b` (skipped as unfit when the primary-fitted page does not fit unchanged) → `openrouter/nvidia/nemotron-3.5-lightning:free` → `cohere/command-a-03-2025` → optional keyed `cloudflare` and `nvidia` → existing resolved manager-chain entries.

## Tests

- `scripts/shadow-swarm/shadowSwarm.test.ts`
  - Exact live manager response keeps `status` and reason word for word in `noPlayReason` and `reasoning`; generic text absent.
  - Manager 503 falls through to backup with same prompt/schema; logs `seat=manager`, provider/model/status/attempt, and `answeredBy=<provider>/<model>`; valid answer.
  - All manager providers 429 reports `all_providers_exhausted` with each provider reason and named pick reason.
  - Non-429 hard 400 manager error fails fast without backups.
  - Manager default backups resolve at least 3 keyed providers in roster order.
- `scripts/shadow-swarm/seatModelFit.test.ts`
  - 37-game paged Manager: Gemini 503, unfit Groq backup skipped with no call, later Cohere backup answers with identical primary page prompt/system; `providerFailures` records the 503 error and Groq unfit; logs match.
- Evidence: focused shadow suites 4 files / 92 tests passed; full `npm run test:unit` 385 files / 3028 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no diff).

## PR

https://github.com/tbreauxai/The_Perfect_Swarm/pull/417 (open, not merged). Commit `1413257`. No deploy, no env change.

---

## Gemini Preflight Park Fix (2026-12-25, `fix/gemini-preflight-park`, base `0a24c065`)

- **Problem:** live run `wf-1798235105251` (nba-401909099) logged cached `[BillingPreflight] provider=gemini ... decision=preflight_unavailable cached=true`, yet a1 still called Gemini and burned 120s; a later Gemini 429 only cooled one model for 60s and could retry in the adapter.
- **Preflight skip:** `src/swarm/agent.ts` now treats a cached `preflight_unavailable` for Gemini as a skip before the attempt loop, logs one line with the run id (`[BillingPreflight] Skipped gemini for runId=...`), marks Gemini unavailable for the run, and moves to the fallback chain.
- **Gemini 429 park:** `src/swarm/providers/limiter.ts` marks the Gemini provider unavailable for the rest of the run on any 429 (`rate_limited (provider=gemini) - route cooled for run after HTTP 429`); `beginBillingRunScope` clears all run-scoped cooldowns on a new run. `src/swarm/providers/callExecutor.ts` disables 429 retry for Gemini, so the adapter makes no second Gemini attempt.
- **Manager pass check:** a Manager pass with `picks=[]`, `wageringPass=true`, `pass=true` and a critic veto is only normalized (`status=no_play`, `criticApproved=false`, maybe title/reason/scorecards) and stays a pass with empty picks. The old `canRestore` path could turn an explicit Manager pass into a wager when the critic approved a row; `src/swarm/tools/criticAudit.ts` now blocks restore when the Manager explicitly passed. Regression added.
- **Tests:** `providerBillingEligibility.test.ts` (cached preflight skip and Gemini 429 park + NVIDIA fallback), `callExecutor.test.ts` (no Gemini 429 retry), `limiter.test.ts`, `__repro__/wf1795652004895.repro.test.ts`, `__repro__/wf1795448851648.consolidated.repro.test.ts`, `criticAudit.survivingLeg.test.ts`, `scorecardSurvivor.integration.test.ts`, `memoryBudgetCallers.test.ts`. Changed-path and adjacent suites 138 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- **Scope:** no deploy, env, flag, model, roster or thinking change.

---

# Retry Run-Budget Guard (`fix/retry-run-budget`)

Base: `main` `9445e0f7` (#469). PR only; no deploy, env, flag, model, roster, thinking, or merge change.

## Root cause

Run `wf-1798235668452` (2026-12-25 21:54 UTC): a1 returned in 10.4s; a2 NVIDIA timed out at 150001ms, and the adapter immediately started its one 150s retry at the run's 300s deadline. The caller cut the run at 300s before the retry, critic, or manager could run. Zero picks.

## Changes

- `src/swarm/providers/callExecutor.ts`: added `TIMEOUT_RETRY_RESERVE_MS = RUN_CRITIC_STAGE_RESERVE_MS + RUN_AGGREGATION_RESERVE_MS` (60s + 60s = 120s) and `resolveTimeoutRetryBudget`. Before any `timeout` retry, `executeProviderCall` compares `remainingMs = run deadline - now` with `neededMs = retry timeout + 120000`. When it does not fit, it throws the timeout error with `timeoutRetrySkippedForBudget=true` and logs once: `[retry-budget] seat=<seat> retry skipped remainingMs=<ms> neededMs=<ms> runId=<runId>`. No `onRetry` warning or second attempt. The timeout error then follows the normal Agent failover/stop path.
- `src/swarm/providers/baseOpenAi.ts`, `src/swarm/providers/gemini.ts`: pass the actual per-attempt retry timeout (`config.timeoutMs` / `timeoutMs`) into `executeProviderCall`, so every provider timeout retry gets the guard (including NVIDIA a1/a2, Gemini, and other OpenAI-compatible providers).
- `src/swarm/agent.ts`, `src/swarm/types.ts`: attach the run id (`context.id`) to adapter call options for the budget log.
- `src/swarm/engine/clusterPipeline.ts`: when the proposer stage produces no report at all, skip the critic stage with a `No Analyst Output — Critic Skipped` event. This stops a zero-output run from spending tail budget on a critic that only counts as analyst output later, so the workflow reaches the existing `All analysts failed; no analyst output to compile` error quickly.
- `src/swarm/providers/callExecutor.test.ts`: budget math; a2 NVIDIA timeout retry skipped with one log line containing `seat=a2`, `retry skipped`, `remainingMs`, `neededMs=270000`, `runId`; retry still runs when the budget fits.
- `src/swarm/engine/retryRunBudget.test.ts`: a2 NVIDIA timeout retry skipped on a 200s remaining budget while a1's output reaches both critic and manager; both analysts failing with skipped retries rejects with `All analysts failed` in under 5s and does not call critic or manager.

## Checks

- `npx vitest run src/swarm/providers/callExecutor.test.ts src/swarm/providers/nvidia.test.ts src/swarm/providers/gemini.test.ts src/swarm/failover-timeout.test.ts src/swarm/engine/retryRunBudget.test.ts src/swarm/engine/partialResult.test.ts src/swarm/engine/waveBudgetPacing.test.ts src/swarm/engine/seatScopeCriticFailover.test.ts src/swarm/engine/seatToolLoop.test.ts src/swarm/capabilityRegistry.test.ts`: 10 files / 118 tests passed.
- `npx tsc --noEmit`: exit 0.
- `npm run lint`: exit 0.

---

# Hop-1 RPC Timeout + 57014 Retry (`fix/hop1-rpc-timeout`)

Base: `main` `fda5c557` (#470). PR only; no deploy, env, flag, model, roster, thinking, migration, or DuelOdds change.

## Problem

Live run `wf-1798235668452` (2026-12-25 21:54 UTC) logged HTTP 500/57014 `canceling statement due to statement timeout` for `get_injury_and_roster_delta_v1` and `get_matchup_fundamentals_v1`; the 4000ms `HOP1_TOOL_EXECUTION_TIMEOUT_MS` fired and the curated dossier ended with fundamentals gaps for 3 of 4 games.

## Changes

- `src/swarm/tools/duelodds/rpcClient.ts`: added `HOP1_RPC_TIMEOUT_MS = 15000` and `HOP1_RPC_RETRY_TIMEOUT_MS = 30000`; each attempt has an AbortController budget. A SQLSTATE 57014 failure gets exactly one retry with the longer budget; any other failure gets none. Every attempt logs one line: `[RPC] fn=... attempt=... elapsedMs=... status=... endpoint=...` plus `empty=`/`reason=` when present.
- `src/swarm/engine/unifiedDossier.ts`: `HOP1_TOOL_EXECUTION_TIMEOUT_MS` is now 45000 (first 15s attempt plus one 30s retry; independent of seat deadlines). When fundamentals are still unusable after the retry, `fundamentalsUnavailableReason` is stored and the dossier gap line shows `Gaps: fundamentals; fundamentals unavailable: statement_timeout_57014: ...`.
- `src/swarm/promptFitPolicy.ts`, `src/swarm/engine/seatScope.ts`, `src/swarm/engine/criticLegScope.ts`: pass `entry.fundamentalsUnavailableReason` into `formatDossierGapLine` so seats and critic prompts show the same reason.
- Tests: `teamTrendsMissingInput.test.ts` (57014 retry succeeds with a longer budget than the first attempt; persistent 57014 makes exactly two attempts; per-attempt logs), `dossierCoverageGaps.test.ts` (persistent gap is `Unavailable` with the 57014 reason in dossier text), `unifiedDossier.totalPillars.test.ts` (constants: tool timeout >= 15000ms, retry budget longer than first attempt).

## Timing note

This workspace has no DuelOdds Supabase env, so no live RPC elapsed timing could be measured after the change. The live Render log window for the failing run is ~3s (21:54:37-21:54:40 UTC) and both RPCs already returned 57014 before the old 4s tool timeout; if retry logs still show 57014 near ~3s, the server-side statement timeout/query cost is the limit and the DuelOdds RPC query needs indexing (no migration in this repo).

## Checks

- `npx vitest run src/swarm/tools/duelodds/teamTrendsMissingInput.test.ts src/swarm/engine/dossierCoverageGaps.test.ts src/swarm/engine/unifiedDossier.totalPillars.test.ts src/swarm/engine/triagePipeline.test.ts`: 4 files / 51 tests passed.
- `npx vitest run src/swarm/promptFitPolicy.test.ts src/swarm/engine/seatScope.test.ts src/swarm/engine/criticLegScope.test.ts`: 3 files / 46 tests passed.
- `npx tsc --noEmit`: exit 0.
- `npm run lint`: exit 0.

## Groq scorecard schema `required`

- `src/swarm/engine/scorecard.ts`: `buildScorecardResponseSchema` now sets `required` to all property keys on every object node for all providers; `includeLimits` only adds `maxLength`/`maxItems`. The response property shape is unchanged.
- `src/swarm/engine/scorecard.test.ts`: updated the Groq strict schema test and added a per-provider request test (Groq, NVIDIA, OpenRouter, Cloudflare, Cohere, Gemini) that checks `required` lists and the Groq strict schema rules.
- Read-only slate-date note: `scripts/shadow-swarm/lineFreshness.ts:98-103` (`slateDateFromHeader`) derives each row's slate date from the event `commence` timestamp in UTC and only falls back to `--date`/`options.slateDate` when `commence` is missing.

---

# Shadow Funnel Acceptance + Veto Hard Fail (2026-12-28)

## What changed

- TPS `scripts/shadow-swarm/engineVeto.ts`: `resolveRowEvPercentage` computes EV% from `p_final` + `price_american` when stored EV is missing; `edge_withheld === model_disagrees_market` hard-fails `edge_below_min`; computed negative EV fails via edge gate; missing EV/price still records `skippedChecks: ['edge']`.
- TPS `scripts/shadow-swarm/proposerShortlist.ts`: partial-math rows stay eligible when code can price them; unpriceable rows drop as `ev_missing` (`ev_unpriceable: missing finite p_final and price_american inputs`).
- TPS `contracts.ts`, `run.ts`, `types.ts`, `prompts.ts`, `daily.ts`: Critic `risk` rows enter the allowlist and keep caveats; adaptive target (`SHADOW_ADAPTIVE_LEG_COUNT`, default on) resolves to 3/2/1 from approved count and manager selection; consensus adds `requestedLegCount`/`adaptiveLegCount`; pick output adds `legsOffered`/`legsPassed`/`legCountReason`; flag off keeps fixed 3-leg behavior.
- TPS tests: `engineVeto.test.ts`, `proposerShortlist.test.ts`, `dailyLoop.test.ts`, `shadowSwarm.test.ts` updated with withheld-edge, computed-EV, partial-math, risk, 2-leg, 1-leg, flag-off, and 3-leg regressions.
- DuelOdds branch `fix/shadow-engine-veto-edge-hard-fail`: `scripts/shadow-engine-veto.ts` computes EV% from `p_final` + American price when stored EV is missing and hard-fails withheld/negative computed EV while retaining missing-input skips; added `scripts/__tests__/shadow-engine-veto-hard-fail.test.ts`.
- `scripts/shadow-swarm/README.md` updated for the flag, adaptive counts, pick fields, risk rows, partial-math eligibility, and veto hard-fail.

## Checks

- TPS `npm run lint`: exit 0.
- TPS targeted shadow suites (`engineVeto`, `proposerShortlist`, `dailyLoop`, `shadowSwarm`, `pagedProposerShortlist`, `lineFreshness`, `lineMovement`): 122 passed; 1 failure is a pre-existing baseline failure on HEAD `09f55d52` (`shadowSwarm.test.ts` > `reuses the real seat prompts...` expects `DEFAULT_SEAT_MAX_OUTPUT_TOKENS` 12000 but the mock seat cap is 800; reproduced in a clean HEAD worktree).
- TPS full `npm run test:unit`: 379 files passed / 39 failed (3,421 passed, 51 failed, 6 skipped); all shadow failures are pre-existing on HEAD `09f55d52` (the baseline `maxTokens` 800-vs-12000, paging 5600-vs-8000, and manager timeout 25000-vs-75000 expectations). DuelOdds tests could not be run locally from this workspace (private repo, no checkout); the added regression file was verified byte-for-byte on the pushed branch.

## Notes

- No schema/migration changes, no Qdrant writes, no deploy, no merge. No changes to the roster, thinking levels, provider profiles, shortlist filters, or the protected `20261010100600_place_delete_bet.sql` / `20261008*` migrations.
