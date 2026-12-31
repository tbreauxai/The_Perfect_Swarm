# Game Judgment 2026-12-29 Repair Tool (2026-12-30)

Branch: `docs/repair-game-judgments-2026-12-29` from main `7b7b0128` (#533). One-off historical tool only. No live fix, schema change, migration, deploy, odds pull, provider call, or swarm run.

## **[Stage 1 | Persona: Architect]**
- [x] Verified project ref `uthqgfryvdyccvhosfpu`; live `2026-12-29` has 100 rows with 0 blank validation-failure rows; `2026-12-30` has 65 rows with 0 blank.
- [x] Confirmed the 7 repaired rows keep `judgment_attempts = 0` because no real attempt count was recorded; unresolved and not invented.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added `scripts/repair-game-judgments-2026-12-29.ts` as documented one-off tool; header records the 2026-12-30 SQL repair, guard, dry-run default, idempotency, and no `--apply` warning.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Re-ran dry run read-only on live repaired row values; printed `Candidate rows ... 0` and `Nothing to repair. Idempotent no-op.`
- [x] Live read-only SQL check: `2026-12-29` 100 rows, 0 blank; `2026-12-30` 65 rows, 0 blank. No `--apply` run.
- [x] `npx tsc --noEmit` exit 0; `npm run lint` exit 0.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `walkthrough.md` and this checklist.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit, push branch, open PR; no merge or deploy. `judgment_attempts = 0` remains unresolved; no real count recorded.

---

# Seat Wall Clock Budget (2026-12-29)

Branch: `fix/seat-wall-clock-budget` from main `aa2bd415` (#528). No model, thinking, output cap, provider timeout, page packing, prompt, retry, env, flag, migration, parlay, or gate change.

## **[Stage 1 | Persona: Architect]**
- [x] Confirmed `SEAT_WALL_CLOCK_BUDGET_MS` was `300_000` in `src/swarm/engine/analystExecution.ts`; Nvidia per-seat deadlines are `380_000` in `src/swarm/providers/profiles/registry.ts`.
- [x] Confirmed the 16:14Z a2 second call got 159,278 ms remaining after a 138,712 ms first pass.

## **[Stage 2 | Persona: Codesmith]**
- [x] Raised `SEAT_WALL_CLOCK_BUDGET_MS` from `300_000` to `380_000`; comment notes the Nvidia deadline match.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added regression in `src/swarm/engine/a2PagePackingAndSeatWallClock.test.ts`: budget equals QUANT/MARKET Nvidia seat deadlines and `380_000`; after a 138,712 ms first page, remaining call budget is `241,288 ms` (>230,000).
- [x] `npm run lint` exit 0; focused suite 7/7 pass.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [ ] Not done: merge or deploy.

---

# NVIDIA Lightning Fallback Timeout (B3) (2026-12-28)

Branch: `fix/nvidia-lightning-timeout` from main `05d04ac1` (#524). No change to flags, roster, thinking, provider profile values, board, pick lists, shortlist, schema, migrations, Qdrant, deploy, or merge.

## **[Stage 1 | Persona: Architect]**
- [x] Checked main `05d04ac1`: B3 timeout remains; `NvidiaAdapter` overrides the a1 Lightning fallback timeout to `quantLightningFallbackTimeoutMs` (360s) and ignores the caller timeout.
- [x] Checked a2 Super-VL high-thinking reserve: 21,504 tokens (super-vl base 6,144 × high multiplier 3.5 in `seatOutputBudget.ts`); correct, no change.

## **[Stage 2 | Persona: Codesmith]**
- [x] `src/swarm/providers/nvidia.ts`: a1 Lightning fallback now uses the caller-requested timeout (options/config/default 360s) bounded by the run deadline, instead of always using 360s.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Updated `src/swarm/providers/nvidia.test.ts`: a 100s caller timeout on the a1 Lightning fallback stays 100s, not 360s.
- [x] `npm run lint` exit 0; focused provider suites 88/88 pass. Full unit: 375 files pass / 43 fail; 42 failing files match baseline `05d04ac1`; extra `evidencePlanner.test.ts` timeout flake passes standalone.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [ ] No merge or deploy.

---

# Paging Fit + Failover Schema Fixes (B1, B5) (2026-12-28)

Branch: `fix/paging-fit-failover-schema` from merged main `00e45703` (#523). No change to board context, pick lists, shortlist filters, gate thresholds, roster, thinking levels, provider profile values, schema, migrations, Qdrant, deploy, or merge.

## **[Stage 1 | Persona: Architect]**
- [x] Audited B1: `resolveSeatChainFitBounds` took the smallest provider in the chain, so a Groq 5,600/8,000-char fallback shrank 128k/1M primary pages and crashed an 8,965+ char task with no valid page plan.
- [x] Audited B5: failover sent the primary response schema and limits to every fallback (Groq `maxLength`/`maxItems` hit Cohere), Gemini truncation was read as a format 400, and a bare Manager JSON array failed validation.

## **[Stage 2 | Persona: Codesmith]**
- [x] B1: `resolveSeatChainFitBounds` now returns the primary provider's own bounds; `fitSeatContent` prefers the target provider's own bounds and uses the chain only when no provider is given. A smaller fallback constrains only pages it serves (backup refit uses its own bounds).
- [x] B5 schema/prompt: `AgentRunConfig.responseJsonSchemaForProvider` builds the scorecard schema per target provider on failover, and the critic repair prompt omits limits when the fallback does not support them. Cohere adapter recursively strips `maxLength`/`maxItems` as defense in depth.
- [x] B5 Gemini: truncation is classified before format rejection (own `max_tokens`/`incomplete_stream` reason, retry/failover, not format/fatal); only a real status 400 with format wording is a format error. `classifyCallFailure` maps truncated output to `max_tokens`.
- [x] B5 Manager: `wrapBareManagerArrayReply` wraps a bare JSON array `[...]` as `{ui_title, picks, components}` before validation in guards, malformed checks, and strict Agent parse.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Regressions: large primary + Groq fallback with >8,965-char task valid page plan; genuinely small primary fits pages; scorecard schema per failover target (Groq limits kept, Cohere stripped); Cohere schema strip; Gemini truncation 400 -> `max_tokens`; bare Manager array wrapped; callExecutor truncation classification. Shadow paging tests updated to primary-profile semantics.
- [x] `npm run lint` exit 0; focused suites 156/156 and 137/137 pass. Full unit 3,413 pass / 65 fail; remaining 42 failing files reproduce on baseline `00e45703` (details in `walkthrough.md`).

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`; preserved existing sections including Piece 4.
- [ ] Not done: merge, deploy, schema/migration, Qdrant writes, out-of-scope behavior changes.

---

# Shadow Funnel Acceptance + Veto Hard Fail (2026-12-28)

Branch: `fix/shadow-funnel-veto-hard-fail` from main `09f55d52` (#522). No roster, thinking-level, provider-profile, shortlist-filter, schema, migration, Qdrant, deploy, or merge change.

## **[Stage 1 | Persona: Architect]**
- [x] Audited Part A funnel gaps: partial-math rows dropped as `ev_missing`, Critic `risk` excluded from allowlist, fixed 3-leg target with no adaptive drop, and pick output missing counts/reason.
- [x] Audited Part B veto gaps: TPS withheld `edge_withheld` skipped, missing `ev_percentage` skipped instead of code-computing EV, and DuelOdds shadow-engine-veto needed the same computed-EV fallback.

## **[Stage 2 | Persona: Codesmith]**
- [x] TPS partial-math rows stay playable: `resolveRowEvPercentage` computes EV% from `p_final` + `price_american`; truly unpriced rows drop as `ev_missing` with named `ev_unpriceable` detail. README `scripts/shadow-swarm/README.md` updated.
- [x] Critic `risk` rows stay in the allowlist and slate, with the caveat preserved in prompts and locked pick reasoning.
- [x] `SHADOW_ADAPTIVE_LEG_COUNT` (default on) adapts target 3 -> 2 -> 1 from approved row count; flag off keeps existing 3-leg behavior. Consensus records `requestedLegCount`/`adaptiveLegCount`; pick output records `legsOffered`, `legsPassed`, `legCountReason`.
- [x] TPS engineVeto hard-fails `edge_withheld`, negative computed EV, and withheld/missing edge while genuinely missing inputs still skip as before.
- [x] DuelOdds shadow-engine-veto hard-fails withheld/negative computed EV with the same computed-EV fallback; separate DuelOdds branch/PR.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Regressions: withheld-edge pass-fails-today, computed EV pass/fail, missing-input skip, partial-math slate eligibility, risk usable/caveat, 2-leg lock, 1-leg lock, adaptive manager-returns-2, flag-off 3-leg requirement, and DuelOdds hard-fail/skip tests.
- [x] TPS targeted shadow suites: 6 files passed / 1 file has one pre-existing baseline failure (`reuses the real seat prompts...` expects 12000 maxTokens but HEAD also returns 800); 122 passed. `npm run lint` exit 0. Full `npm run test:unit`: 379 files passed / 39 failed (51 tests), all failures pre-existing on baseline HEAD; details in `walkthrough.md`.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`, and `scripts/shadow-swarm/README.md`; preserved the dirty Piece 4 section.
- [ ] Not done: merge, deploy, schema/migration, Qdrant writes, roster/thinking/provider-profile/shortlist-filter changes.

---

# Piece 4 Live Test (2026-12-28)

## **[Stage 1 | Persona: Architect]**
- [x] Verified Render live on `af0b56aa`: root `last-modified` `2026-12-28 21:17:41 GMT`, root SHA-256 `afd335f7...` matches local build; `/api/health` 200; `/api/ready` 200.
- [x] Confirmed today's public slate: 50 unique events in `game_context_current` and `game_board_v2` (NCAAB 36, NHL 7, NBA 4, NCAAF 2, NFL 1).
- [ ] Live parlay run for 2026-12-28: blocked by missing auth. `/api/swarm/analyze`, `/api/swarm/stream`, and `/api/swarm/config` return 401 `Unauthorized`; no `SWARM_APP_TOKEN`, E2E credentials, or `.env` values exist in this workspace.
- [ ] No live page counts, timings, timeout/`PARSE_FAILED:max_tokens` events, fallback seats, or notifications errors collected; no run executed and no mock substituted.
- [x] Wrote blocked-run evidence report: `.live-verify/2026-12-28-piece4/verification-report.md` and raw probe log `.live-verify/2026-12-28-piece4/deploy-and-auth-probe.log`.
- [ ] Needs Tyler: save `SWARM_APP_TOKEN` (token part of Render `SWARM_APP_TOKENS`) as Freebuff project secret; or `E2E_EMAIL` + `E2E_PASSWORD` / `E2E_ACCESS_TOKEN` for the DuelOdds shadow/no-lock path.

---

# Remove Invented Completion-Token Caps

Branch: `freebuff/remove-invented-token-caps` from main `f2f2febec69a6b2c314ed767ae4b487536e565de` (rebased over PRs #442–#446; original base `dce07e6`). No merge, deploy, flag, env, migration, or odds pull.

## **[Stage 1 | Persona: Architect]**
- [x] Audited every completion-token cap, prompt/input guard, page limit, and timeout in the swarm path against `docs/FREE_PROVIDER_REFERENCE.md`; audit table in `walkthrough.md`.
- [x] Split limits: remove invented completion caps; keep real provider limits (Groq TPM/prompt chars, Gemini window, per-provider input caps); keep reasoning reserve only on caps that still bind.

## **[Stage 2 | Persona: Codesmith]**
- [x] Removed `SCORECARD_ANALYST_MAX_TOKENS` (800), `SCORECARD_CRITIC_MAX_TOKENS` (2000), `getSeatOutputCap` answer/margin budgets, capability `maxOutputTokens`/`minOutputTokens`/`chatMaxOutputTokens`/`maxCompletionTokens`, `practicalMaxOutputTokens`, request-policy output defaults, Groq chat/min/gpt-oss caps and skip, NVIDIA super fallback cap, Gemini 3/4 min floor, emergency 200, offline reflection 450, and shadow scorecard caps.
- [x] Default completion budget is now the provider real model maximum; explicit caller caps stay bounded only by that maximum; reasoning reserve applies only when an explicit cap binds below it (clamped to real max). Groq uses the real 7,000-token TPM remainder and sends any positive remainder instead of skipping.
- [x] Replaced lesson-overflow seat failures (`analystExecution`, `promptFitPolicy`) with trimming: lessons first, then low-priority blocks, recording dropped blocks and a `Prompt Trimmed for Provider Budget` event. Kept Groq prompt chars, Gemini window (corrected to 1,048,576), input caps, paging, timeouts, and probe caps unchanged.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `src/swarm/providers/inventedTokenCaps.test.ts` covering removed 800/2000 constants, provider real-max defaults across all adapters, reasoning reserve only on binding caps, Groq remainder/no-skip/1,500-clamp removal, and a reasoning model needing >800 visible tokens; added promptFitPolicy lesson/low-priority drop coverage and offlineReflection no-cap assertion.
- [x] Changed-path tests 21/21 files pass; `npm run lint`, `npm run build`, `node scripts/generate-architecture-map.mjs`, `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0. Full unit results recorded in `walkthrough.md`.
- [x] Post-rebase onto `bc9a2df9`: changed-path 21 files / 240 tests pass; `npm run lint`, `npm run build`, architecture map, `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.
- [x] Post-rebase onto `f2f2febe`: changed-path + main lesson/market suites 23 files / 262 tests pass; `npm run lint`, `npm run build`, architecture map, `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.

## **[Stage 4 | Persona: Scribe]** (rebases)
- [x] Rebased onto `bc9a2df9`; kept main's `fitLessonSectionToBudget` lesson-first order and `Retrieved N of M` header as the base, kept low-priority trim fallback with drop records, kept provider real-max defaults and Groq TPM remainder; no invented cap restored and no duplicate lesson helper.
- [x] Rebased onto `f2f2febe`; kept main's market-movement key-numbers parser and its regression test unchanged, kept all main changes from #442–#446, and dropped nothing.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit, push branch, open one PR against `main`; no merge or deploy.
- [x] Pushed PR #445 updated heads; no PR merge or deploy.

---

## **[Stale Unit Expectations Triage | 2026-12-25 | `fix/stale-unit-expectations`]**
Base: `main` `7d172227`. Triages the 11 failing unit tests on clean main.
- [x] Architect: mapped each failure to current main contracts (`#420` schema limits + truncated JSON retry, `#425` billing preflight, `#427` timeout/fallback changes, `#436` central tables) or code bugs.
- [x] Codesmith code fixes: bounded `KV_PAIR_RE` key length + skip `=`-less lines in `universalNormalizer.parseStructuredLogs` (quadratic backtracking caused both `seatIndependence` timeouts); dedupe raw `Provider Failover Triggered` when a `Seat Attempt` event sits before its cascade in `runDiagnostics` (duplicate failover entry in `wf1795635950672`).
- [x] Codesmith test updates: `dailyLoop` manager mock within 8-pick schema; L44 truncated case expects one same-provider retry; `wf1795638625511`, `wf1795652004895`, `wf1795734233660`, `wf1795899251546` updated to `#427` timeouts/fallback chain; `wf1795799478600` advances fake timers until settled; `wf1795804428974` filters billing-preflight fetch body.
- [x] QA: focused changed-path 11 files / 93 tests pass; `npm run lint` exit 0; `npm run build` exit 0.
- [x] QA: full `npm run test:unit`: 3,211 passed / 1 failed / 6 skipped (1,132 files). The 11 audited failures are fixed. The remaining failure is the pre-existing load-sensitive `wf1795624413788` `< 50ms` fast-skip (passes standalone, 8/8 in 45ms); not one of the 11.
- [x] Git Master: commit `d32a064`, pushed `fix/stale-unit-expectations`, opened PR **#447** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/447); no merge, deploy, flag/env change, or odds pull.

---

## **[Scoped Market Key-Numbers Fix | 2026-12-25 | `fix/seat-scope-market-key-numbers`]**
Base: `main` `bc9a2df9`. Fixes scoped prompt key-numbers line leaking `spread]` and dropping Delta (`- Key numbers: spread] | Open: ... -> Current: ...`).
- [x] Architect: `extractMarketKeyNumbers` split the raw summary on pipes/newlines and sliced the first two matching segments, which leaked the header fragment and dropped Delta/Divergence.
- [x] Codesmith: strip `[MARKET MOVEMENT: ...]` tags, parse labelled Open/Current/Latest/Delta/Divergence segments, and render a clean `- Market: open X -> current Y (move Z)` line; keep Delta and include meaningful Divergence when it fits the existing 190-char key-numbers budget, preserving provider prompt cap and lesson trimming order.
- [x] QA: added regression with the real NFL summary (`away Houston Texans -5.5` -> `-6.5`, `Delta: -1`), asserting no `]`/`spread]` fragment and that open, current, delta appear; also checks meaningful Divergence is kept. Changed-path tests 3 files / 31 tests pass (`seatScope`, `criticPromptBudget`, `seatScopeCriticFailover`); `npm run lint` exit 0; `npm run build` exit 0.
- [x] Git Master: commit `3bae21f`, pushed `fix/seat-scope-market-key-numbers`, opened PR **#446** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/446); no merge, deploy, flag/env change, or odds pull.

---

## **[No-Legs No-Play Label Fix | 2026-12-25 | `fix/no-legs-no-play-label`]**
Base: `main` `e2d35ee2`. Fixes scoped no-legs skip being relabeled `NO PLAY — Risk Critic Unavailable`.
- [x] Architect: seat scope skip for `no_proposed_legs` flows into critic integrity guard, which marks critic required/unavailable even though critic never ran.
- [x] Codesmith: track `seatScopeSkippedNoLegs`; set explicit `NO PLAY — No Proposed Legs` title/reason; exclude no-legs skip from `criticRequired`/`criticUnavailable`; keep critic-unavailable wording for real critic failures.
- [x] QA: added engine regression for no proposed legs (critic and manager not called, no critic-unavailable wording); changed-path 3 files / 36 tests pass; `npm run lint` exit 0; `npm run build` exit 0.
- [x] Git Master: commit `5430cba`, pushed `fix/no-legs-no-play-label`, opened PR **#444** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/444); no merge, deploy, flag/env change, or odds pull.

---

# Cut 4 Accepted + Cut 5 Plan: Gate Fixes

Branch: `plan/cut-5-gate-fixes` from merged main; cut 4 accepted on `e2de9efdcba2f3c23c078dc9183b1a1d5e1ad5b1`. Main advanced during planning to `dce07e617ffe953f462a09254662dd899bea83e2` (#441 seat-scope key numbers, reasoning reserve, afternoon base merge); branch merged `dce07e6` and refreshed gate line references. No flags, env, migrations, deploy, merge, odds pull, or game/judgment row writes.

## **[Stage 1 | Persona: Architect]** (cut 5 Gate 3 implementation)
- [x] Gate 3 approved and scoped: one `isAfternoonSeatScopeActive` helper, wired in cluster and engine; Gate 1 and Gate 2 held untouched pending Tyler approval.
- [x] Confirmed no behavior change allowed: keep parity against `e2de9ef` with #441 isolated.

## **[Stage 2 | Persona: Codesmith]** (cut 5 Gate 3 implementation)
- [x] Added `isAfternoonSeatScopeActive(params, scorecardMode)` in `src/swarm/engine/seatScope.ts`.
- [x] Wired helper in `clusterPipeline.ts` and `engine/index.ts`; route env checks unchanged; Gate 1 and Gate 2 untouched.
- [x] Added helper truth-table regression and settings-derived scoped-pass regression.

## **[Stage 3 | Persona: QA Engineer]** (cut 5 Gate 3 implementation)
- [x] Changed-path tests first: 6 files / 73 tests passed; `npm run lint` exit 0; `npm run build` exit 0; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0; architecture map generated with no diff.
- [x] Parity dump against `e2de9ef` with #441 isolated: 648 truth-table cases identical SHA-256 `521b0073...` (0 mismatches); 48 engine scenarios gate projection vs `e2de9ef` identical SHA-256 `474bcd13...` (0 diffs); full engine outputs vs `dce07e6` parent identical normalized SHA-256 `93ccff28...` (0 diffs); harness removed.
- [x] Confirmed Gate 1 and Gate 2 untouched (no diff in `runLimits.ts`, `routes/analyze.ts`, `streaming.ts`, or their tests).

## **[Stage 4 | Persona: Scribe]** (cut 5 Gate 3 implementation)
- [x] Updated `walkthrough.md` and `task.md` with Gate 3 implementation, tests, and parity.

## **[Stage 5 | Persona: Git Master]** (cut 5 Gate 3 implementation)
- [x] Commit and push Gate 3 on `plan/cut-5-gate-fixes`; update PR #442; no merge or deploy.

## **[Stage 3 | Persona: QA Engineer]** (cut 4 accepted)
- [x] Cut 4 accepted on `e2de9ef`: 485 tests pass; live check clean; morning per-game seats still pick the strong analyst with fallbacks and the advisory Gemini critic after the merge.

## **[Stage 1 | Persona: Architect]** (cut 5 plan, planning only)
- [x] Read audit Section 3 and cut-plan history; identified open gate items: `isFullBoardPagedRun` raw scorecard gate, `/api/swarm/backtest` forced boolean, remaining `AFTERNOON_SEAT_SCOPE` dead/duplicate branches; marked dropped items (`anomalyDetection`/`workflow` HTTP params, retired GitHub enumeration, classic seat-scope expansion).
- [x] Wrote cut 5 plan in `implementation_plan.md`: exact file/function/current behavior/problem, live-impact order, smallest fixes, approval flags for Gate 1 (budget) and Gate 2 (backtest mode), tests, parity plan vs `e2de9ef`, rollback.
- [x] No implementation changes; plan docs only (`implementation_plan.md`, `task.md`, `walkthrough.md`).

## **[Stage 3 | Persona: QA Engineer]** (cut 5 plan)
- [x] Verified plan doc diff is docs-only and clean (`git diff --check` exit 0; 3 docs files); no code tests needed for docs-only.

## **[Stage 4 | Persona: Scribe]** (cut 5 plan)
- [x] Updated `walkthrough.md` with cut 5 plan summary and cut 4 acceptance evidence.

## **[Stage 5 | Persona: Git Master]** (cut 5 plan)
- [x] Commit plan branch (6edfed7), open PR #442 against `main`, merge newer main `dce07e6` (#441), refresh gate line references, and push update; no merge or deploy.

---

## **[Lesson-Budget Trimming for Seat-Scoped and Analyst Prompts | 2026-12-25 | `fix/seat-scope-lesson-trim`]**
Base: `main` `69066e9757` (rebased onto PR #442). Fixes full lesson text pushing scoped critic/manager and analyst prompts past provider caps (`Seat a1 prompt exceeds provider char budget (5600) with full lesson text; refusing to truncate lessons.`).
- [x] Rebase: kept PR #442 cut 5 gate 3 plan/checklists and re-applied lesson-trim notes on top; no gate 3 changes dropped.
- [x] Architect: `promptFitPolicy.ts` gains ranked `fitLessonSectionToBudget`: keeps leading `[Baseline N]` or generic lesson units that fit, drops tail, updates baseline header to `Retrieved N of M`, returns kept/dropped ids and chars.
- [x] Codesmith: analystExecution fits lessons after non-lesson blocks (task, slate rows, proposed legs, key numbers, dossier untouched); paged lessons use ranked fit; hard refusal only when zero-lesson prompt is over cap and names the oversized part. seatScope appends fitted lessons to scoped critic/manager prompts and records `criticLessons`/`managerLessons` metrics; index passes historical context and provider caps and logs `critic ran with N of M lessons`.
- [x] QA: `seatScope.test.ts` scoped critic long lesson block fits 5,600 cap, keeps Baseline 1, drops Baseline 40, critic call runs, manager prompt fits, hard-refusal names oversized part; `lessonWholeText.test.ts` long analyst lesson block fits Groq 5,600 and keeps top baseline. Post-rebase focused 6 files / 53 tests pass; `npm run lint` exit 0; `npm run build` exit 0; `npm run test:portable` exit 0.
- [x] Git Master: rebased `fix/seat-scope-lesson-trim` onto `69066e9757` (#442), resolved `task.md` conflict keeping #442 plan/checklists plus lesson-trim notes, force-pushed updated PR **#443** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/443); not merged; no deploy, flag/env change, or odds pull.

---

# PR #441 Verification (main `dce07e61`)

Read-only verification; no merge, deploy, flag, env, odds pull, or code edits.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Render serves `dce07e61`: merge commit `2026-12-25T00:52:15Z`; root `last-modified` `2026-12-25T00:52:34Z` with `x-render-origin-server: Render`; root HTML SHA-256 `7c75d4b0...` matches local build; client bundle `index-7ooX1QWJ.js` SHA-256 `7bde9ea1...` matches local dist byte for byte; `/api/health` 200, `/api/ready` 200.
- [ ] Protected Render GETs (`/api/swarm/config`, `/api/swarm/capabilities`, `/api/swarm/models?provider=...`) and the live free-model analyze probe: blocked by 401 because no `SWARM_APP_TOKEN`/project secret is available in this workspace.
- [x] Local fixture prompts (event `nfl-401873140`, R2 ML HOU -310): critic prompt 1,059 chars, manager prompt 1,257 chars; both contain form/net margin, health balance + OUT counts, line/steam, weather, data gaps; no other game/board content; system+prompt well under 5,600 seat limit.
- [x] Reasoning reserve: OpenRouter lightning 800 cap sent as 4,896 max_tokens; empty `finish_reason=length` threw `[EMPTY_REASONING]` reason `reasoning_exhausted`, provider call attempted once, parking `{parkNow:true, reason:'reasoning_exhausted'}`, transition `park_model`. Focused suites 6 files / 80 tests pass.
- [ ] Open issue: `Key numbers` includes `spread]` fragment from `[MARKET MOVEMENT: ... | spread]` header; cosmetic.

---

# Cut 4 Implementation: Prompt Fit and Paging

Branch: `plan/cut-4-prompt-fit-paging` (PR #439, from merged main `20d132b261b86478b5299111b6a49e6a689e9a72`). Approved: zero intentional behavior changes. Scope is `src/swarm/promptFitPolicy.ts`, call sites, scripts, and tests named in the plan. No merge, deploy, flag, env, migration, or odds pull.

## **[Stage 1 | Persona: Architect]** (cut 4 implementation)
- [x] Plan approved; implemented in same branch and PR #439.
- [x] Added `src/swarm/promptFitPolicy.ts`; deleted five old fit/paging modules (`context/promptBudget.ts`, `engine/promptTrimmer.ts`, `engine/seatFit.ts`, `engine/fullSlatePaging.ts`, `engine/fullBoardContext.ts`); kept `engine/managerPageDispatch.ts` as dispatch owner.
- [x] Rewired production call sites, scripts, tests, and live-verify path rules.

## **[Stage 2 | Persona: Codesmith]** (cut 4 implementation)
- [x] Implemented policy APIs and manager/critic/analyst/lifecycle/Groq call-site rewires with zero behavior change. Kept excluded items out: token-aware `assertPromptFits`, scorecard `+2` reserve removal, model in `fitChunkToProvider`, and 1M cap above 32k.
- [x] Added direct policy tests (`src/swarm/promptFitPolicy.test.ts`), updated moved-import tests, and built the 10-scenario parity dump harness (removed before commit).

## **[Stage 3 | Persona: QA Engineer]** (cut 4 implementation)
- [x] Changed-path tests first: new `promptFitPolicy.test.ts` 15/15; moved suites (`promptBudget`, `promptTrimmer`, `criticPromptBudget`, `dynamicChunkSizing`, `l87FullSlatePaging`, `marketFullSlate`, `fullBoardAllSeats`, `scorecardCritic`, `scorecardManager.proposedPicks`, `managerFallback`, `managerGuardAndSchemaRegression`, `flightRecorder` 20261204/20261205, `seatChainPolicy`, `agent.criticFailover`, `leanContext`, `dossierCoverageGaps`, `proposerHeaderBudget`, `seatToolLoop`) pass; Groq provider tests 19/19; shadow suite 7/8 files 125 tests pass, `dailyLoop` 1 failure is identical on clean `20d132b2`; changed repro tests 8/8 files 44 tests pass; `live-verify/checks.test.ts` 24/24 pass.
- [x] Parity dump against `20d132b2`: 10 scenario groups, 523 cases; base and new canonical JSON SHA-256 `7344f7782604cb96ddeb1f164678aa7f78164709795c367f1dd789e40ae985dc`; `cmp` 0, 0 diffs; saved `/tmp/cut4_parity_base.json` and `/tmp/cut4_parity_new.json`; temporary harness and base worktree removed.
- [x] `npm run lint` exit 0; `npm run build` exit 0; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Full unit: 399 files, 387 passed / 12 failed files; 3,173 passed / 18 failed / 6 skipped tests. All 17 failures reproduced on clean `20d132b2` focused run; the extra `wf1795652004895` S2.3 elapsed check passes standalone (load-sensitive under parallel full run). No changed-path regression.

## **[Stage 4 | Persona: Scribe]** (cut 4 implementation)
- [x] Updated `walkthrough.md` and `task.md`; regenerated architecture map and updated live-verify path rules, shadow README, and provider reference.

## **[Stage 5 | Persona: Git Master]** (cut 4 implementation)
- [x] Fetched `origin/main` at `20d132b2`; morning per-game PR is not merged into `origin/main` (`fix/per-game-margin-sign` local commits only), so no rebase was needed and no shared files were changed by both branches.
- [x] Commit, push, update PR #439; no merge or deploy.

---

# Cut 3 Merged Live Check + Cut 4 Plan: Prompt Fit and Paging

Branch: `plan/cut-4-prompt-fit-paging` from merged main `20d132b261b86478b5299111b6a49e6a689e9a72` (PR #438). Planning only: no code, flags, env, migrations, deploy, merge, odds pull, or game/judgment row writes.

## **[Stage 3 | Persona: QA Engineer]** (cut 3 merged live check)
- [x] Render serves `20d132b2`: commit time 2026-12-24T23:35:04Z; root `last-modified` 23:35:30 GMT with `x-render-origin-server: Render`; root HTML SHA-256 `7c75d4b0c41ad984ff38d04dabb836c1768ef96d8bea2a96cd5741d44351dc36` matches local build from `20d132b2`; `/api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `/api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}`.
- [x] Protected GETs all 200 with token not printed: `/api/swarm/config` 265 bytes and `/api/swarm/capabilities` 18,656 bytes exact byte matches to prior live values; six `/api/swarm/models?provider=...` exact matches: gemini 12 fresh, groq 4 fresh, openrouter 3 fresh, cohere 1 stale, cloudflare 3 fresh, nvidia 17 fresh.
- [x] Minimal free-model, no-odds analyze probe run once: HTTP 200 in 6.04s at 2026-12-24T23:38:36Z–23:38:42Z, workflowId `wf-1798155516726`, `x-swarm-contract: 1`, status complete, partial=false, degraded=[], model_substitutions=[], tools_called=[], picks=[], `ui_title`: `Error Smoke Check Dashboard`. Attempts 1 each, failovers 0 (a1 Groq `openai/gpt-oss-20b` 505ms/141 completion tokens; manager Gemini `gemini-3.5-flash-lite` 2,108ms/347 completion tokens); no timeout; debug GET 200.
- [x] Probe analyzed without odds pull or game/judgment write (analyze path writes no `game_judgments`; `tools_called: []`, `picks: []`); a `swarm_run_debug` row may persist if `SWARM_RUN_DEBUG_PERSIST=1` (debug endpoint returned 200). Direct DB verification unavailable: Supabase MCP Unauthorized, Postgres MCP DNS failure, and connected Supabase account exposes only personal project `uthqgfryvdyccvhosfpu`, not `uatbvreevshidjossbky`. No flag, env, migration, deploy, or merge changed.

## **[Stage 1 | Persona: Architect]** (cut 4 plan, planning only)
- [x] Researched prompt fit and paging owners on `20d132b2`; wrote cut 4 plan in `implementation_plan.md`: `src/swarm/promptFitPolicy.ts` API, exact moved/deleted files and call sites, preserved behavior, zero intentional behavior changes for approval, tests, 10-scenario parity dump against `20d132b2`, and rollback.
- [x] No implementation changes; plan docs only (`implementation_plan.md`, `task.md`, `walkthrough.md`).

## **[Stage 3 | Persona: QA Engineer]** (cut 4 plan)
- [x] Verify plan doc diff is docs-only and clean (`git diff --check`); no code tests needed for docs-only.

## **[Stage 4 | Persona: Scribe]** (cut 4 plan)
- [x] Update `walkthrough.md` with cut 3 live check results and cut 4 plan.

## **[Stage 5 | Persona: Git Master]** (cut 4 plan)
- [x] Commit and push plan branch; open new PR; no merge or deploy.

---

# Cut 2 Merged Live Check + Cut 3 Plan: Seat Chain Policy

Branch: `plan/cut-3-seat-chain-policy` from merged main `118c18d075337b2fe18962b36ab3dacf938d6107`; implementation in PR #438. No flags, env, migrations, deploy, merge, odds pull, or game/judgment row writes.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Confirmed Render built `118c18d`: commit time 2026-12-24T22:49:43Z; root `last-modified` 22:50:01 GMT with Render origin; root HTML hash matches recorded `7c75d4b0...`; `/api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `/api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}`.
- [x] Live protected GETs all HTTP 200 with same token (not printed/committed): config 265 bytes, capabilities 18,656 bytes exact matches; models exact matches: gemini 12 fresh, groq 4 fresh, openrouter 3 fresh, cohere 1 stale, cloudflare 3 fresh (one warm-up read showed stale, repeat matched), nvidia 17 fresh.
- [x] Approved minimal free-model, no-odds analyze probe #2: HTTP 200, workflowId `wf-1798152733689`, `x-swarm-contract: 1`, complete, partial=false; attempts 1 each, failovers 0, tools_called [], no model substitutions; Groq `openai/gpt-oss-20b` analyst 713ms / 77 completion tokens, Gemini `gemini-3.5-flash-lite` manager 1,283ms / 339 completion tokens; learning store skipped, feedback/profiling/tiered cache disabled. No game or judgment row observed. Debug trace row may persist again if `SWARM_RUN_DEBUG_PERSIST=1` (same caveat as probe #1).
- [x] Second-failure retry cap evidence: local stub tests `callExecutor.test.ts` 21/21 pass (max two attempts, second error surfaced, combined failure sequences stop after 2); parity dump `parity.new.json` shows max 2 attempts for format-format-success, 429-then-timeout, transient-503-success.

## **[Stage 1 | Persona: Architect]**
- [x] Researched seat order, seat failure budget, parking, and sibling skip owners; wrote exact cut 3 plan at top of `implementation_plan.md`: new `src/swarm/seatChainPolicy.ts` owns data tables, `resolveSeatTargets`, `resolveAgentRuntimeChain`, `resolveAgentTargets`, `findNextSeatTarget`, `selectSeatFailoverTarget`, `resolveSeatAttemptBudget`, failure budget/parking, and sibling skip; merges `managerChain`, `morningProviders`, `seatIndependence`, `seatModelFailures`, manager page dispatch, Agent, analyst page, verifier, and per-game chain paths; planning only, no code changes.

## **[Stage 2 | Persona: Codesmith]**
- [x] Implemented cut 3 from the approved plan: added portable `src/swarm/seatChainPolicy.ts` with moved tables/builders, `resolveSeatTargets`, `resolveAgentRuntimeChain`, `resolveAgentTargets`, `findNextSeatTarget`, `selectSeatFailoverTarget`, `resolveVerifierSeatTargets`, `resolveAnalystJsonRecoveryTargets`, `resolveSeatAttemptBudget`, shared state/failure budget/parking, sibling skip, and moved transition/budget.
- [x] Rewired `agentResolution.ts`, `agent.ts`, `managerPageDispatch.ts`, `analystExecution.ts`, `verificationPipeline.ts`, `perGameBeta.ts`, `synthesisPipeline.ts`, and `callExecutor.ts`; deleted `managerChain.ts`, `morningProviders.ts`, `seatIndependence.ts`, and `seatModelFailures.ts`; updated importers/tests/docs/architecture map. No flags, env, migrations, odds pull, merge, or deploy.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`/`walkthrough.md` and wrote cut 3 plan in `implementation_plan.md`; commit planning docs only, push branch, open one planning PR; no code, merge, or deploy (PR link in final handoff).

## **[Stage 3 | Persona: QA Engineer]**
- [x] Changed-path suite (18 files): 15 files / 153 tests pass, 3 files / 4 tests fail. All four failures are baseline or load-sensitive, not cut 3 regressions: `seatIndependence.test.ts` 2 timeouts are identical on `118c18d`; `wf1795734233660` fails the same `75000 <= 18000` stale expectation on `118c18d`; `wf1795624413788` fails only under parallel load and passes standalone (8/8) on both branches. `seatChainPolicy.test.ts` 18/18; `callExecutor.test.ts` 16/16; `fullBoardAllSeats.test.ts` 17/17.
- [x] `npm run lint` exit 0; `npm run build` exit 0; `npm run test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.
- [x] Parity dump base `118c18d` worktree vs branch (local stubs; no network/DB/payments): 12 chain-resolution scenarios, 8 Agent runtime scenarios, 2 manager page scenarios, 384 transition decisions (16 failure families x 24 inputs), 4 failure-budget sequences (21 steps). 4,644 base leaf values vs 4,639 new (excluding metadata); all match except 12 leaf-level differences across 5 fields in two approved intentional scenarios: Agent generic two-failure budget parking (`genericBudget`: calls, events, parking) and manager page Gemini timeout sibling skip (`geminiTimeoutSiblingSkip`: calls, providersUsed). Agent timeout sibling skip, cap parking, manager two-failure parking, chain/verifier order, transitions, and budget exact.
- [x] Updated `task.md`/`walkthrough.md`/plan status; commit and push same branch/PR #438; no merge or deploy.

---

# Cut 1 Live Check (read-only) + Cut 2 Plan: Single Call Executor

Branch: `plan/cut-2-single-call-executor` at `b985284f5e480a60d5a587aa2daac3a1a2c59797`. No flags, deploy, merge, odds pull, or row writes.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Live protected GETs succeeded with supplied token: config, capabilities, models for gemini, groq, openrouter, cohere, cloudflare, nvidia (all HTTP 200; token not printed or committed).
- [x] Compared live values with local `e2a96a8` baseline build: `/config` (265 bytes) and `/capabilities` (18,656 bytes; contractVersion 1; 13 features true; 6 providers; 13 endpoints; 8 invariants; 24 tools) are exact JSON matches. `/models` route/provider code is unchanged (`git diff e2a96a8..b985284 -- src/swarm/server` empty); baseline `capabilityScore` matches live values 40/40 models; offline baseline differs from live only in live probe status/list and `· cNN` display suffixes. Live fresh counts: gemini 12, groq 4, openrouter 3, cohere 1 stale, cloudflare 3, nvidia 17.
- [x] One minimal free-model, no-odds analyze probe run with approval: HTTP 200, workflowId `wf-1798149176883`, `x-swarm-contract: 1`, status complete; fastPathEligible=false (calibration prepend; 131 tokens / 426 bytes); Groq `openai/gpt-oss-20b` analyst 461ms / 102 completion tokens then Gemini `gemini-3.5-flash-lite` manager 4,183ms / 397 completion tokens; cost ledger `$0.000463`; `tools_called: []`, no odds tools/pulls, no fallback; ui_title `Error Smoke Check Dashboard` (learning store skipped); feedback/profiling/tiered cache disabled; `/api/swarm/metrics` totalRequests 8, activeRuns 0. **Risk/caveat:** `GET /api/debug/runs/wf-1798149176883` returned 200 in-memory debug record proving `SWARM_RUN_DEBUG=1`; async persistence may have inserted a `swarm_run_debug` row if `SWARM_RUN_DEBUG_PERSIST=1` (could not verify: Postgres MCP `ENOTFOUND`, Supabase MCP `Unauthorized`). Full swarm did read-only Qdrant retrieval despite `disableMemoryRetrieval:true`. No game/judgment row observed.

## **[Stage 2 | Persona: Codesmith]**
- [x] Implemented cut 2 call executor plan: `callExecutor.ts` owns max 2 HTTP attempts, retry/backoff/failure classification/transition decisions; `baseOpenAi`, `gemini`, `openrouter`, `limiter`, `agent`, and `managerPageDispatch` delegate.
- [x] Deleted cut 1 shims `modelCapabilities.ts` and `seatOutputBudget.ts` and rewrote imports (second commit).

## **[Stage 3 | Persona: QA Engineer]**
- [x] Tests, parity dump, lint, build, non-unit suites: parity dump 102 scenarios (86 adapter + 16 Agent), 84 exact and 18 intentional diffs; `npm run lint` exit 0; `npm run build` exit 0; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0; full unit 383 passed files / 14 failed (17 unchanged baseline failures + 2 load-sensitive tests that pass standalone; `agent.fallbackOrder` fixed).
- [x] Open one PR; do not merge or deploy (PR link in final handoff).

## **[Stage 3 | Persona: QA Engineer]**
- [x] Render deploy evidence for `b985284`: main commit `2026-12-24T21:18:53Z`; root `/` `last-modified` `Thu, 24 Dec 2026 21:19:12 GMT` with Render origin; live root HTML SHA-256 `7c75d4b0c41ad984ff38d04dabb836c1768ef96d8bea2a96cd5741d44351dc36` matches local `dist/index.html` from `b985284`; asset refs `/assets/index-7ooX1QWJ.js`, `/assets/index-KrpUpbEk.css` match. Exact SHA is inferred (no Render API key and no GitHub deployment status); `/server.mjs` is not served.
- [x] `GET /api/health` -> 200 `{"status":"ok","edge":true,"profiles":"ready"}`; `GET /api/ready` -> 200 `{"status":"ready","profiles":"ready","cortex":"ready"}` (checked 2026-12-24T21:34:06Z).
- [x] Protected parity GETs previously blocked resolved after token was supplied: live `/config`, `/capabilities`, and all six `/models?provider=...` GETs returned HTTP 200; results in top section. No pre-cut-1 live responses existed; comparison used approved local `e2a96a8` baseline build.
- [x] Real call path timeout/output cap check previously blocked resolved after approval: one minimal free-model, no-odds analyze probe ran; results and debug-persist caveat in top section. `scripts/live-verify` was not used (it runs refresh prechecks and POST runs).
- Remaining needs from Tyler: verify whether the live probe inserted a `swarm_run_debug` row (DB access unavailable; check `SWARM_RUN_DEBUG_PERSIST`); optionally a Render API key for exact SHA confirmation; review/merge PR.

## **[Stage 1 | Persona: Architect]**
- [x] Pulled main `b985284` and created `plan/cut-2-single-call-executor`; working tree otherwise clean.
- [x] Cut 2 plan recorded in `implementation_plan.md`: one `src/swarm/providers/callExecutor.ts` owns max attempt count (2), timeout/429/503/format/alias retries, backoff, and failure/failover/park decisions; adapters, limiter, Agent, and manager page dispatch delegate to it.

---

# Complexity Cut 1: Capability Registry

Branch: `refactor/cut-1-capability-registry`; base `main` `e2a96a8`. No flags, deploy, merge, DB, env, or provider-metadata changes.

## **[Stage 1 | Persona: Architect]**
- [x] Pulled `main` `e2a96a8`; scoped cut 1 to capability and timeout tables, kept old adapter seat predicates and `modelCapabilities.ts` shim paths, and left provider-metadata lists for a later cut.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added `src/swarm/capabilityRegistry.ts`: provider capability defaults/model overrides, ordered output profiles, daily resets, seat classes/budgets/deadlines, adapter request timeout/output policies, provider call deadlines, offline deadlines, and run reserves.
- [x] Converted `modelCapabilities.ts` and `seatOutputBudget.ts` to re-export shims; moved adapter numeric defaults and `GEMINI_PROPOSER_TIMEOUT_MS` onto registry policies; removed `getSeatTimeoutBudget`/`SeatTimeoutBudget` and `SeatBudget.maxOutTokens`.
- [x] Left provider-metadata lists, Groq/NVIDIA seat predicates, and seatToolLoop role predicates unchanged.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `src/swarm/capabilityRegistry.test.ts` golden parity tests; updated promptBudget/toolJson expectations and shadow timeout math callers.
- [x] Changed-path tests, `npm run lint`, `npm run test:unit`, `npm run build`, non-unit suites, architecture map.
- [x] `npm run test:unit`: 382 files pass; 13 files (18 tests) fail identically on clean `e2a96a8` (stale timeout/repro expectations and known `agent.fallbackOrder`/`seatIndependence` failures).

## **[Stage 4 | Persona: Scribe]**
- [x] Updated task/plan/walkthrough with checks and rollback note; regenerated architecture map.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit, push `refactor/cut-1-capability-registry`, open one PR against `main`.

---

# Adapter-Boundary Timeout Diagnostics

Branch: `fix/adapter-timeout-diagnostics`; base `main` `f969226`. No env/flag/DB/deploy/Qdrant/paid-provider change.

## **[Stage 1 | Persona: Architect]**
- [x] Pulled `main` `f969226`; mapped adapter-internal retry paths (OpenAI-compatible base, Gemini) and existing Agent timeout diagnostics/timeout summary.
- [x] Plan: report each timed-out attempt at the shared adapter boundary through `ProviderCallOptions.onTimeoutAttempt`; Agent records a full `Seat Attempt` error event and tracker records truncated earlier answer snippets.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added shared `reportAdapterTimeoutAttempt` in `providers/adapter.ts`; `baseOpenAi.ts` and `gemini.ts` report every timed-out attempt and mark reported hard-fail errors so Agent does not emit a duplicate attempt.
- [x] Agent handles adapter timeout evidence with earlier-answer snippet, provider/total in-flight counts, and existing tracker/diagnostics fields; `runDiagnostics.ts` preserves new fields.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added regression tests: hanging fetch + one retry + success records timeout diagnostics and `[Timeout Summary] ... timeouts=1`; status/body/token metadata test; no-retry hard-fail still writes `judge_failed`.
- [x] Changed-path tests 73 passed; `npm run lint` exit 0.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md` and `walkthrough.md`; ran architecture map generator.

## **[Stage 5 | Persona: Git Master]**
- [ ] Commit, push `fix/adapter-timeout-diagnostics`, open one PR against `main`.

---

# PR #432 Follow-up: Event-Filtered Retry + Timeout Diagnosis

Branch: `fix/morning-resilience-critic-timeouts` (PR #432). No new board pull, no odds credits, no env/flag/DB changes.

## **[Stage 1 | Persona: Architect]**
- [x] Mapped saved-board resume selection, morning route/client options, seat attempt events/diagnostics, and per-game beta/engine summaries.
- [x] Plan: optional `eventIds` filter reads only `game_board_v2` + saved morning context; skip non-board/finished targets as `not_retried` with reason. Enrich timeout attempts with HTTP status/body, tokens, earlier same provider/model answer, in-flight seat calls; add per-run timeout summary line.

## **[Stage 2 | Persona: Codesmith]**
- [x] Add `eventIds` to resume selection, `MorningSlateOptions`, route, client, and morning summaries; zero ESPN/odds pulls.
- [x] Add run-scoped seat call tracker and timeout diagnostic fields in agent events/diagnostics; add timeout summary in diagnostics, engine results, and morning summary log.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Add regression tests: filtered retry touches only one game/row with no board or odds pull; missing/finished eventIds listed as `not_retried` with reason; timeout attempt writes all diagnosis fields and summary.
- [x] Run changed-path tests, typecheck, regenerate architecture map.

## **[Stage 4 | Persona: Scribe]**
- [x] Update task/plan/walkthrough and architecture map.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit and push onto PR #432 branch.

---

# Morning Resilience: Per-Game Continue, Provider-Block Not-Run/Resume, Critic 150s/330s, Fallback Diagnostics

Branch: `fix/morning-resilience-critic-timeouts`; base `main` `802fa005` (PR #431). No database change; `game_judgments_status_check` already allows `judge_failed`.

## **[Stage 1 | Persona: Architect]**
- [x] Pulled `main` `802fa005`; mapped per-game beta loop, saved board source `game_board_v2`, critic timeout budgets, and run diagnostics/failover events.
- [x] Planned: continue after any per-game failure; stop only on provider-wide block; persist not-run rows; saved-board resume mode; critic 150s per call / 330s stage; per-attempt logs and per-seat fallback summary.

## **[Stage 2 | Persona: Codesmith]**
- [x] `perGameBeta.ts` / `resume.ts` / `index.ts` / `types.ts` / `supabase.ts`: timeouts and single-game failures record the game and move on; provider-wide block (all-chain quota cap or auth/key) records every remaining priced game as `not_run` with stop reason (`judge_failed` row + `model_snapshot.per_game_beta.status='not_run'`); resume mode loads `game_board_v2` and selects only not-run/failed rows with zero ESPN board pulls; failed/not-run placeholders retry on normal runs.
- [x] `seatOutputBudget.ts` / `nvidia.ts` / `agent.ts`: critic per-call deadline 60s -> 150s and seat stage 180s -> 330s (fits 2 attempts); other seats keep their timeouts; critic provider fallback on timeout stays.
- [x] `agent.ts` / `adapter.ts` / `gemini.ts` / `runDiagnostics.ts` / `engine/*`: every seat attempt emits `Seat Attempt` with provider, model, elapsed ms, error type (timeout/empty completion/429/other) and provider-returned tokens; diagnostics exposes `seatAttempts` and `fallbackSummary`; run summary exposes `fallback_summary` per seat; morning beta summary also includes `fallbackSummary`.
- [x] Route/client: `POST /api/swarm/morning` accepts `{"resume": true}` (sync and async); client `morning({ resume: true })` / `morningAsync({ resume: true })`.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added/updated tests: critic timeout continues; provider block records every remaining priced game as not-run with stop reason; resume runs only not-run/failed from saved board with no board pull; plain 429 continues; critic 150s/330s constants and two-attempt fit; attempt diagnostics and per-seat fallback counts.
- [x] `npm run lint` passes; affected suites pass (see walkthrough).

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`; regenerated architecture map.

## **[Stage 5 | Persona: Git Master]**
- [ ] Commit, push `fix/morning-resilience-critic-timeouts`, open one PR against `main`.

---

# Afternoon Live-Run Breaks (Failover Success, Diversity Guard, Dry Build, Failed Row)

Branch: `fix/afternoon-live-breaks`; base `main` `c8b78d59` (PR #430).

## **[Stage 1 | Persona: Architect]**
- [x] Pulled `main` `c8b78d59`; mapped seat-scope critic guard, analyst fallback chain, afternoon dry build, and failed morning row path.

## **[Stage 2 | Persona: Codesmith]**
- [x] Seat-scope critic failover: a valid scoped critic answer from any provider now marks critic parsed and healthy; stage-2 audit no longer fails it; fail closed only when every critic provider fails.
- [x] Analyst diversity guard: fallbacks prefer provider/model not used by the other analyst; colliding fallback answer is kept and records `diversity_degraded` in run events, tracer log, and diagnostics.
- [x] `scripts/dry-build-afternoon-prompt.ts`: loads `.env`, takes a date, resolves day event ids from `game_context_current`, builds scoped groups (batched to wire limits), and clearly labels fixture fallback.
- [x] `recordFailedGameJudgment` now writes `status: 'judge_failed'` (allowed by `game_judgments_status_check`); remaining skipped games record `stopReason` after a provider-block stop.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `seatScopeCriticFailover.test.ts` and `agent.diversity.test.ts`; updated `perGameBeta.test.ts` for `judge_failed` and stop reason.
- [x] `npm run lint` passes; affected suites pass; fixture fallback dry run labels `fixtureUsed: true`.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`; regenerated architecture map.

## **[Stage 5 | Persona: Git Master]**
- [ ] Commit, push `fix/afternoon-live-breaks`, open one PR against `main`.

---

# Afternoon Seat Scope (Default-Off Flag)

Branch: `feat/seat-scope`; base `main` `9caca40c` (PR #429).
Flag: `AFTERNOON_SEAT_SCOPE` (default off; exact `1`/`true`).

## **[Stage 1 | Persona: Architect]**
- [x] Pulled `main` at `9caca40c`, created `feat/seat-scope`.
- [x] Mapped full-board seat flow: proposers in `clusterPipeline.ts`, scorecard critic/manager in `scorecardCritic.ts` / `scorecardManager.ts`, engine branch in `index.ts`, route flag wiring in `analyze.ts`.
- [x] Plan: seat-scope module with scoped critic/manager prompts, risks-only parser, manager final-call parser, one second-round gap-fill pass, price re-check before lock, dry-build script, tests.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added `src/swarm/engine/seatScope.ts`: `AFTERNOON_SEAT_SCOPE` gate; critic prompt from proposed legs only (dossier, price, analyst reason); risks-only critic system/prompt/parser that drops veto/pass/fail fields; manager prompt from proposals + risks + scope + constraints with no full board; manager parser requiring a stated reason to keep a high-risk leg; gap-fill brief marking accepted legs DONE; one-second-round cap; price re-check with one quick look then drop; stale-price guard.
- [x] Wired route flag into `SwarmWorkflowParams.afternoonSeatScope` (morning_judge and seed manifest excluded); engine flag-on branch runs scoped critic/manager on proposer outputs; cluster skips full-board critic when flag is on; flag off keeps existing path.
- [x] Added `scripts/dry-build-seat-scope.ts` using the fixed 20-game fixture.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `src/swarm/engine/seatScope.test.ts` (15 tests) covering all required behaviors.
- [x] `npm run lint` passes; changed and affected suites pass (see walkthrough).
- [x] Dry build: critic 13,426 -> 1,102 chars; manager 12,963 -> 978 chars; 3-leg call count 4 without second round, 8 with second round.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`; regenerated architecture map.

## **[Stage 5 | Persona: Git Master]**
- [ ] Commit, push `feat/seat-scope`, open one PR against `main`.

---

# Afternoon Morning-Judgment Base (Compact Prompt + On-Demand Tools)

Branch: `feat/afternoon-morning-base`; base `main` `a7189c58` (PR #428).
Flag: `AFTERNOON_MORNING_BASE` (default off; exact `1`/`true`).

## **[Stage 1 | Persona: Architect]**
- [x] Pull latest main (`a7189c58`) and branch `feat/afternoon-morning-base`.
- [x] Mapped afternoon full-swarm context feed (`memoryGrounding` + `analyze` routes), morning judgment persistence, tools, and prompt builders.
- [x] Planned fixed-schema morning record in `model_snapshot.morning_record` (no new columns), compact afternoon prompt with `moved` deltas, drill-down metrics, default-off flag, tests, dry prompt-size run.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added `src/swarm/morning/morningRecord.ts`: fixed-schema morning record (verdict, confidence, reasons, FanDuel price, spread, total, injuries, ratings, form, weather, public money, recordedAt) and legacy-row recovery.
- [x] Morning writer attaches a fresh `morning_record` on initial judgment and every re-run (default + per-game beta); upsert fallback keeps direct callers covered without new DB columns.
- [x] Added `src/swarm/morning/afternoonBase.ts`: one line per priced game, `moved` flag + delta blocks only for moved games, existing-tool drill-down guidance, morning-record fetch, and per-seat drill-down metrics/fields reached.
- [x] Wired `AFTERNOON_MORNING_BASE` in `/api/swarm/analyze` + `/api/swarm/stream`; when on, compact prompt replaces full context feed; when off, old path unchanged.
- [x] Engine attaches `afternoon_base_metrics` to run result, `finalAnalysis`, diagnostics, and run-log event; memory grounding skips full feed/on-demand pull when compact prompt is active.
- [x] Drill-down (`get_game_context`, `duelodds_supabase_lookup`, on-demand pull) now selects and returns `model_snapshot.morning_record` and includes it in the summary.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `src/swarm/morning/afternoonBase.test.ts` covering fixed schema + re-run timestamp, every priced game line, moved deltas vs unchanged, full-record drill-down, per-seat metrics, route summary, and flag-off old path.
- [x] Updated the one existing exact snapshot-equality test to normalize the new `morning_record.recordedAt` timestamp; learningLoop select assertions include `book,ml_away`.
- [x] `npm run lint` and changed/affected suites pass (see walkthrough).
- [x] Dry build on requested 2026-12-23: fixture fallback (no live Supabase credentials / no live rows) — 5,538 -> 1,290 chars; per-seat drill-down counts all 0 (no seats invoked).

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`.

## **[Stage 5 | Persona: Git Master]**
- [ ] Commit, push branch, open one PR against `main`.

# Full Board for Every Slate-Reasoning Seat

Base: `origin/main` `680fd6c`; merged `origin/main` `302bd953` (PR #379 L28/L29 + PR #380 shadow parity).
Branch: `fix/full-board-all-seats`.

## Conflict Resolution — Merge `main` `302bd953`
- [x] Merged `origin/main` (`302bd953`) into `fix/full-board-all-seats`.
- [x] Resolved doc conflicts (`task.md`, `implementation_plan.md`, `walkthrough.md`) preserving mainline records; `plans/fix-queues.md` auto-merged.
- [x] Kept main's `vetoTargets.ts`/`pickIdentity.ts` shared matcher, strict `americanOddsToImpliedPct`, and `scripts/shadow-swarm/gradingMath.ts` + `clvParity.test.ts`; auto-merged `verificationPipeline.ts` preserves both full-board and shared matcher changes.
- [x] Run `npm run lint` (exit 0), full `npm test` (exit 0; unit 375 files / 2,896 passed / 6 skipped; portable, simulation, dist, CLI, server pass), `npm run build` (exit 0), focused full-board + merged-main tests (4 files / 29 passed), architecture map (exit 0, no diff).
- [x] Push branch; confirm PR #381 mergeable clean.

## Objective
Tyler wants every slate-reasoning seat to see the full board he always has:
- a1 Quant Proposer and a2 Market Proposer
- early Risk Critic (classic and scorecard)
- Scorecard Critic
- Scorecard Manager
- normal Manager Node (compile + execute)
- verification/lifecycle passes

Every seat must receive all slate games (up to `MAX_SLATE_EVENTS` = 64), every board row with its prices and lines, and each game's form, injuries, and market movement. Prompts stay inside provider limits by paging/batching; existing `prompt_exceeds_provider_limit` guards and L40b/L27c protections remain. No paid models, new providers, env/flag changes, or DB/migration changes.

## **[Stage 1 | Persona: Architect]**
- [x] Audited each seat's board construction, paging limits, prompt caps, and legacy scoped tests against `origin/main` `680fd6c` on branch `fix/full-board-all-seats`.
- [x] Found primary gaps: no shared full-board context module; critic and manager paths scoped headers/dossiers to proposed/cited rows; scorecard blackboard board capped at 24 rows/events; paged rows omitted header option prices; early critic had no paging; paging max was capped at 10 calls (28-game assumption) instead of `MAX_SLATE_EVENTS` (64).
- [x] Plan: centralize full-board limits, planner wrapper, page merging, and full-board coverage checks in `fullBoardContext.ts`; enrich rows from header options via `rowsWithBoardPrices`; wire every seat to paging; update obsolete scoping tests and add a 37/64-game cross-seat regression test.

## **[Stage 2 | Persona: Codesmith]**
- [x] Added `src/swarm/engine/fullBoardContext.ts`: shared limits, `planFullBoardPages`, full-board compact formatter, `promptContainsFullBoard`, and page mergers (`mergeClassicCriticPages`, `mergeClassicSeatPages`, `mergeCriticScorecardPages`, `mergeScorecardSeatPages`, `mergeManagerResponses`).
- [x] Extended `src/swarm/engine/fullSlatePaging.ts`: added `rowsWithBoardPrices` and `buildFullBoardEntries` so every row keeps its header option line and prices; raised page cap to `MAX_SLATE_EVENTS`; compiled full-board paged dossiers keep full team names.
- [x] Wired a1/a2 proposer paging in `analystExecution.ts` (full board, price-complete rows, full-board telemetry); early Risk Critic now parses full headers, plans full-board pages for classic and scorecard modes, merges page results, keeps prior evidence across pages, passes page-scoped tool IDs only for the proposed/audit target events, and reports counted `Audit all N proposed leg(s)` when proposed picks exist.
- [x] Wired `scorecardCritic.ts` and `scorecardManager.ts` to full-board paging; `blackboard.ts` now stores full-board headers/entries and renders all games up to 64; `renderCriticPrompt` keeps the `"Audit the analysts' picks against these rows"` marker and full-board wording.
- [x] Wired normal manager compile/execute in `synthesisPipeline.ts`: full-board section/pages, full-board coverage gate, explicit failure if paging cannot fit, and whole-event evidence trimming that preserves the `[evidence trimmed]` marker before generic trimming.
- [x] Wired verification/lifecycle in `verificationPipeline.ts` and `lifecycle.ts`: full compact board is passed as `fullBoard`/`rawBoard`/`dataSample` to lifecycle; verification passes forward `fullBoardPages`; lifecycle executes and merges all manager pages (with per-page Groq token fitting).
- [x] Updated `src/swarm/engine/index.ts` to pass full-board blackboard data and paging through the workflow.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Updated obsolete scoping tests and added full-board expectations across repro and engine suites (`criticScopedEvidence`, `runNov20`, `runNov20f`, `runNov20c`, `criticPromptBudget`, `scorecardMode`, `synthesisPipeline`, `marketFullSlate`, `wf1795307844843`, `wf1795376977763.p1`, `wf1795448851648.consolidated`, `toolCallingCriticTimeout`, `criticIntegrity.integration`, `scorecardMode.server`).
- [x] Added `src/swarm/engine/fullBoardAllSeats.test.ts`: 37-game/222-row and 64-game/384-row planner checks; explicit coverage/fields/price/prompt-cap assertions for a1/a2, early critic (classic + scorecard), Scorecard Critic, Scorecard Manager, normal manager compile + execute, verification, and lifecycle manager pages.
- [x] `npm run lint` — exit 0.
- [x] Focused tests — pass.
- [x] `npm run test:unit` — 375 files, 2,896 passed, 6 skipped (after merging `main` `302bd953`).
- [x] `npm test` — exit 0: unit 375 files / 2,896 passed / 6 skipped; portable, simulation, dist, CLI, and server suites all pass.
- [x] `npm run build` — exit 0.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`, and `plans/fix-queues.md`.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit `4578d53`, push branch `fix/full-board-all-seats`, open one PR against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/381
- [x] Merge `main` `302bd953` (commit `38ad45a`), resolve conflicts, keep L28/L29 + shadow parity, push, confirm PR #381 mergeable clean.

---

## **[Live Verification | 2026-12-19 | Render `85e92bd`]**
- [x] Ran the existing 37-game / 222-row fixture (`shadow-runs/2026-12-18/_live-full-slate-swarm-run/request-payload.json`) with `forceFullSwarm: true` and `bypassCache: true`. Local `.env` has no `SWARM_APP_TOKEN(S)`; direct Render `/api/swarm/capabilities` returns 401 with no token and with the Supabase E2E token. Live runs used `https://duelodds.pages.dev/api/proxy/swarm/stream` with a Supabase E2E session. Report: `.live-verify/2026-12-19-85e92bd/verification-report.md`.
- [x] Scorecard attempts (latest `wf-1797674441458`, complete `wf-1797673527238`): early Risk Critic PASS 6/6 pages 37 games / 222 rows priced 222/222; Scorecard Critic PASS 6 pages (7 calls incl. one repair) 37/222 priced; a2 delivery PASS 6/6 pages 37/222 priced (attempt 2 complete; attempt 3 page 6 timed out); Scorecard Manager FAIL 1/7 pages (6 games / 36 rows), provider chain failed, recovered 4-leg parlay; a1 FAIL page 1 only (7 games / 42 rows, priced 42/42), `seat_timeout` ~93-110 s in all 3 attempts.
- [x] Classic run (`wf-1797673901060`, partial): a1 and a2 PASS 6/6 pages 37/222 priced 222/222; early Risk Critic classic FAIL 0 prompts (`Full-board critic paging required but no valid page plan fit provider budget; refusing truncated critic prompt`); normal Manager compile PASS 6 pages 37/222 priced; execute FAIL 5/6 pages completed (35 games / 210 rows), page 6 (2 games / 12 rows) failed `prompt_exceeds_provider_limit` after Gemini 503 / NVIDIA timeout; verification/lifecycle FAIL (manager chain exhausted, fail-closed NO PLAY).
- [x] Regression checks: completed scorecard attempt 2 has valid 4-leg parlay shape and `verdict_v1`; Qdrant judgment writes PASS (`memoryType: judgment` + `graded_lesson` points confirmed for all 4 workflows; point count 1684->1686->1688 and 1694->1696); provider rate/cap/timeout check FAIL (OpenRouter daily 429, Cloudflare daily 429, Gemini 503, Groq 429/TPM waits, NVIDIA 18 s timeout, manager prompt cap).
- [ ] Needs Tyler: app token in local `.env` for direct Render auth; provider quota/capacity recovery; fixes for early Risk Critic classic paging and manager page sizing/provider caps (classic page 6 17,189 chars for 2 games; scorecard page 1 13,550 chars for 6 games).

---

# Mainline Record (merged from 302bd953)

# Shadow CLV/Odds Parity with DuelOdds — Structural Audit Item 4

No schema, Qdrant, env, or flag changes.

- [x] Architect: compared TPS `scripts/shadow-swarm/grade.ts` computeClv + `daily.ts` odds helpers with DuelOdds `src/math/clv.ts` `clvPct` + `src/math/odds.ts`; found raw implied-points CLV, one-sided close requirement, rounded decimal, push/void CLV samples, missing stake crash
- [x] Codesmith: added `scripts/shadow-swarm/gradingMath.ts` (pinned DuelOdds formulas, Shin devig, stake-return percent `clvPct`); wired `daily.ts` conversions and `grade.ts` CLV to it; added two-way close inputs (`closingOddsOther`), `void` result, null CLV for push/void, finite stake fallback
- [x] Codesmith: added `scripts/shadow-swarm/clvParity.test.ts` with pinned DuelOdds reference copy and regression note; updated `dailyLoop.test.ts` fixtures for two-way close
- [x] QA: `npx vitest run scripts/shadow-swarm` 4 files / 41 tests PASS (clvParity 6); `npx tsc --noEmit` exit 0; `npm run test:unit` 374 files / 2889 passed / 6 skipped; `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0
- [x] Git Master: branch `test/shadow-clv-odds-parity`, commit `6dc4283` pushed; PR **#380** opened against `The_Perfect_Swarm` main; Jarvis structural audit plan updated

---

## **[Page Sizing & Provider Fallback | 2026-12-19 | `fix/full-board-page-sizing-fallback`]**
- [x] Architect: root causes from live `85e92bd` run — fixed manager frame grew every page (classic page 6 17,189 chars for 2 games/12 rows; scorecard page 1 13,550 chars for 6 games/36 rows); pages used a global cap instead of the target provider cap; manager page failures dropped the page instead of re-chunking for the next provider; scorecard manager stopped at 1/7 pages with no shared retry budget or last-resort free provider; planner validated ranges with a one-digit page label.
- [x] Codesmith: added `src/swarm/engine/managerPageDispatch.ts` (structured page specs, shared frame/system builder, provider-aware planning/re-chunking, shared failure budget `maxFailuresPerProvider=2` per provider across pages, shared deadline, `Manager Page Re-chunk for Next Provider` / `Manager Page Provider Failover`, `ManagerPageBudgetError`, `ManagerChainExhaustedError`).
- [x] Codesmith: classic manager shared frame moved to system (`fullBoardSharedFrame`, board-only page composer); scorecard manager shared frame + board page composer; `COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION` and `buildManagerSystemForTarget` for tight providers; frame inline only for mock/simulated providers.
- [x] Codesmith: `Agent.run` supports `forceTarget` / `forceTargetChain` and `getPrimaryCredential`; `hasFastBackup` skips long TPM waits for forced chains; `MANAGER_CHAIN` adds Cohere (`command-a-03-2025`) and Mistral (`mistral-small-latest`) as last-resort free providers; Cohere adapter now sends `response_format: { type: 'json_schema', json_schema: { name: 'swarm_response', schema } }` (live 422 on the old `type: 'json_object', schema` shape).
- [x] Codesmith: early Risk Critic paging plans across usable provider targets in order and forces the full original chain for failover logging; `planFullSlatePages` validates candidates with the widest 2-digit page label; `manager_page_budget` rethrows instead of partial recovery; no available target raises `ManagerChainExhaustedError`.
- [x] Tests: added three regressions in `src/swarm/engine/fullBoardAllSeats.test.ts` — 2-game/12-row last page under Groq fallback cap with shared framing; manager page fits only after re-chunking for next provider; manager page fails provider 1 and succeeds provider 2. Updated `cohere.test.ts`, `managerChain.test.ts`, and four `src/__repro__` chain expectations.
- [x] QA: `npx tsc --noEmit` pass; `npm run lint` pass; focused suites pass (`fullBoardAllSeats` 10/10, `managerChain` 13/13, `criticPromptBudget` 5/5, cohere 7/7); full `npm test` pass (unit 375 files / 2,899 passed / 6 skipped; portable, simulation, dist, CLI, server pass); `npm run build` pass; architecture map pass.
- [x] Live (2026-12-19 branch, same 37-game/222-row fixture, `forceFullSwarm` + `bypassCache`, local branch app via `createMainApp` because PR is unmerged and proxy still points at Render `85e92bd`; report `.live-verify/2026-12-19-fix-full-board-sizing/verification-report.md`): classic `wf-1797677961261` complete, `partial:false`, `degraded:[]`; a1 6/6 37/222, a2 6/6 37/222 (NVIDIA/Cohere failover), early critic 6/6 37/222, manager 6/6 pages 37/222 at 1,338–4,640 chars (page 6 **1,338** chars vs 17,189) with 3 provider failovers recovered. Scorecard `wf-1797677983099` complete, `partial:false`, `degraded:[]`; a1/a2/early critic/scorecard critic all 6/6 37/222 priced 222/222; scorecard manager page 1 **2,799** chars vs 13,550, completed 6/11 pages (22 games/132 rows) with Gemini/NVIDIA failures recovered on next provider, page 7 hit overall `run_deadline_exceeded`, recovered 8 picks. Zero prompt-size failures, zero `prompt_exceeds_provider_limit`, zero `Manager Chain Exhausted`, zero `Partial Result Fallback`.
- [x] Provider failures observed live: OpenRouter daily 429 until `2026-12-20T00:00Z`; local Groq key RPD 100/100; Gemini free-tier 429 RPM; NVIDIA 18 s timeout; Mistral 402 subscription; Cohere worked after the schema-format fix. Rerun through DuelOdds proxy after PR deploy.

---

## **[Post-Deploy Live Verification | 2026-12-19 | main `b27bc10`]**
- [x] Ran existing 37-game / 222-row fixture (`forceFullSwarm: true`, `bypassCache: true`) through `https://duelodds.pages.dev/api/proxy/swarm/stream` with Supabase E2E session, first classic then scorecard. No in-process app, mock provider, or simulated output. Report: `.live-verify/2026-12-19-b27bc10/verification-report.md`.
- [x] Classic `wf-1797680714958`: HTTP 200, no `swarm_complete`, `swarm_error run_timeout` 241,386 ms. a1 6/6 pages 37/222 priced 222/222 (1,707–5,009 chars); a2 6/6 completed (7 started, 3 failed attempt events) 37/222 priced 264/264 entries (1,704–4,573); early critic 6/6 37/222 priced 222/222 (2,963–6,225). Manager 57 started / 55 completed / 2 failed: 13 planned pages (shared frame 11,584, system 19,196, max page prompt 2,050) chunked to single-game calls (37 calls attempt 1, verification retry attempt 2; prompts 665–1,413). Page 10/13 chunk 1/2 failed Gemini 429 quota, then NVIDIA and Cohere `run_deadline_exceeded`; `Partial Result Fallback :: Manager Chain Exhausted: run_deadline_exceeded` with degraded `["manager"]`.
- [x] Classic counts: prompt-size failures 0; `prompt_exceeds_provider_limit` 0; `Manager Chain Exhausted` 1; `Partial Result Fallback` 1.
- [x] Scorecard `wf-1797681022943`: complete, `partial: false`, degraded `["a1"]`, 199,401 ms, 1 pick. a1 1/6 pages started 7 games / 42 rows priced 42/42, `seat_timeout` 102,103 ms on Gemini `gemini-3.5-flash-lite` page 1 (pre-existing a1 scorecard timeout; no failover). a2 6/6 37/222 priced 222/222 (4,088–4,635); early critic 6/6 37/222 priced 222/222 (2,257–5,630); Scorecard Critic 7/7 (6 pages + 1 repair) 37/222 priced 264/264 (2,603–6,409); Scorecard Manager 7/7 37/222 priced 222/222 (862–4,151; page 1 4,082 vs 13,550; shared frame 8,416). Scorecard counts all 0.
- [x] Providers answered: classic Gemini 67, NVIDIA 6; scorecard Gemini 13, NVIDIA 12, Groq 1. Out/failed: OpenRouter daily 429 until `2026-12-20T00:00Z`; Cloudflare daily 429; Groq 429/TPM wait; Gemini 429 on classic manager page 10; NVIDIA/Cohere deadline on classic manager page 10; Mistral not called (2,000 input-token cap).
- [ ] PASS/FAIL: fix 1 PASS; fix 2 FAIL classic (PASS scorecard); fix 3 FAIL classic (PASS scorecard); fix 4 FAIL classic (PASS scorecard); fix 5 PASS. Fix branch `fix/manager-paged-system-budget` off `b27bc10`: `buildManagerSystemForTarget` selects compact paged manager system when full system leaves < 2,000 input tokens and compact leaves more board room; regression added. Focused `fullBoardAllSeats` 11/11 pass; `tsc --noEmit` pass. Not live-rerun after fix.

---

## **[Branch Fix + Proxy Check | 2026-12-19 | `fix/manager-paged-system-budget` @ `f68c820`]**
- [x] PR #384 open against `main`, not merged: https://github.com/tbreauxai/The_Perfect_Swarm/pull/384 (commits `003ed85` + `f68c820`).
- [x] Compact manager system + page-count regression PASS: 37-game board with compact system selected plans **6** pages (board-derived `ceil(37/7)=6`, allowed 5–7); dispatch sends **6** calls, each 2–7 games, all 37/222 covered; system starts with `COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION`.
- [x] Scorecard a1 timeout failover regression PASS: provider 1 hangs on every page, per-provider timeout fails over to provider 2 and retries the **same page**; 6 pages, 37/222 full board, `coveredEventIds` length 37, one `Scorecard Seat Provider Failover` event per page (`retriedSamePage: true`). Critic paging path kept its native fast-TPM fallback unchanged.
- [x] Manager per-page deadline guard PASS: `MANAGER_PAGE_MAX_DEADLINE_MS=45s`, `MANAGER_PAGE_DEADLINE_RESERVE_MS=20s` per remaining page; 4 pages / 100s budget gives first call 40s and all calls <=45s with reserves 60k/40k/20k/0 and `Manager Page Deadline Guard` logging `remainingDeadlineMs` + `pageBudgetMs`.
- [x] Checks: focused `fullBoardAllSeats` + `criticPromptBudget` 19/19 pass; pre-commit 191 files / 1,354 passed / 6 skipped; `tsc --noEmit` pass.
- [x] Proxy check (same 37/222 fixture, classic then scorecard, Supabase E2E, no in-process app): proxy still serves Render `main` `b27bc10` — `SWARM_BASE_URL` pinned to `https://the-perfect-swarm.onrender.com`, no Render PR preview for #384 (`the-perfect-swarm-pr-384.onrender.com` 404), SSE has zero `Manager Page Deadline Guard` and zero `Scorecard Seat Provider Failover` events. Report: `.live-verify/2026-12-19-f68c820/verification-report.md`.
- [x] Proxy classic `wf-1797683307045` (old `b27bc10`): complete, `partial:false`, `degraded:[]`, 216,633 ms, 0 picks. a1 6/6 37/222 priced 222/222 (1,806–5,108 chars); a2 7 started/6 completed 37/222 priced 258 entries (2,497–4,440); early critic 6/6 37/222 priced 222/222 (4,181–7,483). Manager planned 7 pages (frame 15,013, system 15,902, max page 3,995) and sent 15 calls: pages 1–6 re-chunked to 2 calls each (12), page 7 retried 3x (Gemini 429 126 ms, NVIDIA timeout 36,004 ms, Cohere ok); 13 completed/2 failed. Counts all 0.
- [x] Proxy scorecard `wf-1797683546248` (old `b27bc10`): partial, `partial:true`, `degraded:["a1","a2"]`, 130,840 ms, 0 picks. a1 page 1/6 7 games/42 rows priced 42/42, `seat_timeout` 105,900 ms on Gemini with **no failover**; a2 6 started/5 completed 37/222 (3,519–4,654) then page 6 Groq `seat_timeout` 114,896 ms; early critic 6/6 37/222 (2,257–5,709); no Scorecard Critic/Manager stage. Counts all 0. OpenRouter/Cloudflare daily quota out; Groq rate limit; remaining deadline not logged by old `b27bc10`.
- [ ] PASS/FAIL per fix: compact manager system/page count **PASS (unit)**, a1 timeout failover **PASS (unit)**, manager page deadline guard **PASS (unit)**; PR **PASS**. Live proxy **PENDING / BLOCKED**: proxy must serve `f68c820` (deploy or Render preview + point `SWARM_BASE_URL`) before claiming live PASS; old `b27bc10` proxy failures are not current branch failures.

---

## **[Shadow Runner Dossier + Contracts | 2026-12-20 | `fix/shadow-runner-contracts`]**
- [x] Architect: audited `scripts/shadow-swarm/run.ts` against `main` `0dd7852`; found `buildBlackboard(...)` omitted `unifiedDossier` so fallback entries rendered `Fundamentals: Unavailable`, `Injuries: None`, `Market: Unavailable` to Critic/Manager, and found no hard Critic/Manager contract enforcement.
- [x] Codesmith: added `scripts/shadow-swarm/snapshotDossier.ts` to parse `=== COMPACT SLATE ===`, `=== MATCHUP & ENVIRONMENTAL INTEL ===`, `=== CRITICAL INJURIES & SCRATCHES ===`, and `=== GAME DOSSIER ===` (including Venue and `as of`) into `UnifiedGameDossierEntry[]`; passed it to `buildBlackboard` in `run.ts`; rendered optional `venue`/`asOf` in shared dossier formatters (`UnifiedGameDossierEntry`, full/tight dossier output) without affecting live entries.
- [x] Codesmith: added `scripts/shadow-swarm/contracts.ts`; Critic picks must be a subset of analyst-cited rows, `row_risks` must cover every cited row, pick labels must bind to their row market/side (`checkPickRowSideBinding`), with one repair then fail-closed; ported `filterCriticScorecardBySideSignals`, `isBlanketCriticScorecard`, `extractCriticScorecardApprovedRowIds`; Manager picks outside critic-approved rows (or misbound) are rejected; blanket veto forces NO PLAY; a1/a2 overlap is computed and injected as `Overlap: N rows` in the Manager frame; consensus claims at 0 overlap are flagged in `report.errors` and `metadata.shadowContract`.
- [x] QA: added 2026-12-19-shape regressions in `shadowSwarm.test.ts` for (a) real fundamentals/injuries/market/venue/as-of for Critic and Manager, (b) uncited/misbound Critic row rejected after one repair, (c) `Overlap: 0 rows` and Manager consensus claim flagged; added Critic repair, Manager approval/veto, and Manager label-binding regressions; updated `dailyLoop.test.ts` fixtures for critic-approved rows; `npx vitest run scripts/shadow-swarm` 4 files / 47 tests PASS; `npx tsc --noEmit` exit 0; `npm run test:unit` 377 files / 2923 passed / 6 skipped; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md` and `walkthrough.md`.
- [x] Git Master: commit `5fa3f63`, pushed branch `fix/shadow-runner-contracts`, opened PR #390 against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/390

---

## **[Shadow Partial Dossier Gap Gate | 2026-12-20 | `fix/shadow-partial-dossier-gap`]**
- [x] Architect: live 2026-12-19 replay failed `missing_event_dossiers` for `mens-college-basketball-401917580` because `isUsableDossierPillar` rejected the whole Fundamentals string when away form and H2H were unavailable. Fix: event is present when Market has a usable row and at least one team side in Fundamentals has real stats.
- [x] Codesmith: updated `scripts/shadow-swarm/snapshotContext.ts` with per-side Fundamentals parsing, `dataGaps` extraction (`Away form: unavailable (provider_error)`, `H2H: unavailable (provider_error)`), usable-market row check, and retained failure for empty/placeholder events and explicit market gaps.
- [x] Codesmith: surfaced gaps to seats: analyst Snapshot Context adds `Snapshot Data Gaps:` lines; `snapshotDossier.ts` stores `gapNotes` on `UnifiedGameDossierEntry`; full/tight dossier formatters render them in `Gaps:` so Critic and Manager boards show the partial gap. Added `formatDossierGapLine` in `unifiedDossier.ts` without changing live entries.
- [x] QA: added exact-line partial dossier regression (gate pass, gaps in analyst slate and Critic/Manager board, all-seat integration run `finalStatus: ok`) and no-market/no-fundamentals failure regression in `snapshotContext.test.ts`; `npx vitest run scripts/shadow-swarm` 5 files / 57 tests PASS; `npm run lint` exit 0; `npx tsc --noEmit` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md` and `walkthrough.md`.
- [x] Git Master: branch `fix/shadow-partial-dossier-gap` prepared against current `main` `f478331`; commit `2ae7d7d` pushed; PR #391 opened against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/391

---

## **[Shadow Critic Repair Prompt + Audit | 2026-12-20 | `fix/shadow-critic-repair-prompt`]**
- [x] Architect: live 2026-12-19 replay showed Critic attempt 1 uncited rows + label/side mismatch, repaired attempt 2 uncited rows with 9 picks (max 8); repair prompt did not state the exact cited row list or repeat caps, and failed repair did not record raw picks or violation codes.
- [x] Codesmith: Critic repair prompt appends exact allowed row ids in order, `Picks MUST come from that list`, `At most 8 picks.`, and `Every cited row needs a row_risk entry in row_risks`; `validateCriticContract` returns coded violations (`INVALID_ROW_ID`, `UNCITED_ROW`, `LABEL_SIDE_MISMATCH`, `MISSING_ROW_RISK`); schema failures map >8 picks to `TOO_MANY_PICKS`. Failed critic attempts record `rawPicks`, `violations`, and `violationCodes` on seat report, attempts, validation, and errors; fail-closed behavior and contract rules unchanged.
- [x] QA: added regressions in `shadowSwarm.test.ts` for uncited rows twice (fail closed, prompt exact list, raw picks + `UNCITED_ROW` audit), cited-row repair success, and >8 picks (`TOO_MANY_PICKS`); added `dailyLoop.test.ts` uncited-twice NO_PLAY lock test; `npx vitest run scripts/shadow-swarm` 5 files / 60 tests PASS; `npm run lint` exit 0; `npx tsc --noEmit` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md`, `walkthrough.md`, and `scripts/shadow-swarm/README.md`.
- [x] Git Master: commit `9a13448`, pushed branch `fix/shadow-critic-repair-prompt`; PR #392 opened against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/392

---

## **[Shadow Fallback Audit + Degraded Diversity | 2026-12-20 | `fix/shadow-fallback-diversity`]**
- [x] Architect: live 2026-12-19 replay showed a2 configured as `groq / openai/gpt-oss-120b` ran `gemini / gemini-3.5-flash-lite`, same model as a1, with no recorded fallback trigger; `callScorecardAttempt`/`executeManagerSeat` discarded `context.events` after model extraction. Scope: audit only, failover behavior unchanged.
- [x] Codesmith: added `ShadowFallbackRecord`, `ShadowDiversityOverlap`, `ShadowDiversityDegradation`, and report fields (`fallbacks`, `degradedDiversity`, optional `degradedDiversityDetail`) in `types.ts`; `run.ts` extracts fallback triggers from `Provider Failover Triggered` / `Provider Skipped` / `Manager Fallback Refused` events (original provider/model from `Started execution`, status/error/reason, fallback provider/model, attempt, kind, trigger label `429`/`timeout`/reason) and attaches `fallbacks`/`fallback` to attempts, seat reports, and the run report; computes actual-model overlap across ran `a1`/`a2` and sets degraded-diversity detail without adding errors or blocking.
- [x] QA: added regressions in `shadowSwarm.test.ts` for a stubbed a2 429 failure falling back to its configured backup with trigger + both models in run/seat/attempt reports, and for an a2 timeout fallback onto a1's model setting `degradedDiversity: true` with detail while Manager still runs and `finalStatus: ok`; `npx vitest run scripts/shadow-swarm` 5 files / 62 tests PASS; `npm run lint` exit 0; `npx tsc --noEmit` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md`, `walkthrough.md`, and `scripts/shadow-swarm/README.md`.
- [x] Git Master: commit `0404399`, pushed `fix/shadow-fallback-diversity`, opened PR #393 against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/393

---

## **[Shadow Critic Enumerated Verdicts | 2026-12-20 | `fix/shadow-critic-enumerated-verdicts`]**
- [x] Architect: live 2026-12-19 replay showed Critic repair listed exact allowed ids (`R23, R47, R51, R95, R114, R126`) yet repaired Critic picked uncited `R5, R13, R10`; old free-pick scorecard lets the model choose ids and fails closed twice. Plan: server-enumerate exact cited rows with bound market/side/label and analyst reason; replace shadow Critic schema with ordered per-row verdicts (`approve`/`veto`/`risk` + note); strict exact row count/order validation; one repair then fail closed; derive approved allowlist for Manager, blanket-veto NO_PLAY, violations and diversity flag unchanged.
- [x] Codesmith: implemented server-enumerated `Critic task` (row, bound market/side/label, analyst reasons), strict `CriticVerdictScorecardSchema` (`verdicts:[{row,verdict:approve|veto|risk,note}]`, old free-pick shape rejected), contract validation for exact row count/order/duplicates, verdict repair prompt, and verdict-card conversion to the internal allowlist/veto scorecard; Manager allowlist, blanket-veto NO_PLAY, violation recording/rawVerdicts, side-signal guard, and degraded-diversity flag kept.
- [x] QA: updated Critic fixtures and added regressions for enumerated task/valid verdicts letting Manager run, repair success, extra/missing/reordered rows failing closed with NO_PLAY, old free-pick schema rejection, allowlist, blanket veto, and daily lock extra-row NO_PLAY; `npx vitest run scripts/shadow-swarm` 5 files / 64 tests PASS; `npm run lint` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, and `walkthrough.md`; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Git Master: commit `e23e97d`, pushed `fix/shadow-critic-enumerated-verdicts`, opened PR #394 against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/394

---

## **[Shadow Critic Request Capture + Strict Contract + Free Seat Fallback | 2026-12-20 | `fix/shadow-critic-provider-request-fallback`]**
- [x] Architect: replay on `6224ad4b` expected `R23, R47, R95, R114, R115, R128` but OpenRouter `nvidia/nemotron-3.5-lightning:free` returned legacy free-pick JSON (`picks`, `row_risks`, `parlay`, `edge`) twice (`SCHEMA_VALIDATION_FAILED`), then NO_PLAY with Manager skipped. Root cause: `Agent` pre-send critic compaction matched `SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION` with legacy scorecard regex and swapped in `COMPACT_CRITIC_SCORECARD_SYSTEM_INSTRUCTION`; new `Critic task`/`CRITIC VERDICT OUTPUT FORMAT` chunks were classified as trimmable `other`.
- [x] Codesmith: preserved enumerated verdict system/task/contract during compaction (`classifyCriticPromptChunk` `verdictTask`, mandatory `verdictContract`+task in `buildStructuredCriticCompaction`, `getCompactCriticSystemInstruction` returns null for verdict systems); added `ProviderRequestCapture` hook through Agent and OpenAI-compatible base + Gemini adapters with `criticRequest` digest on shadow critic seat/attempts (`bodySha256`, `shortDigest`, prompt hashes/previews, exact `responseFormat`, schema hash/enums, task/taskRows/format/system flags); added `strictJsonSchema` provider `response_format.json_schema` with 400 downgrade to `json_object` then none; added legacy `picks` deterministic coercion onto cited rows or named `LEGACY_ROW_MISMATCH`; added free-only critic seat fallback from the existing resolved chain after primary invalid/error, reusing the same enumerated prompt/system/schema and recording `answeredBy` + `triedCriticSeats`; preserved sanitized `fallbackProviders` through the snapshot adapter; CLI prints `critic-request`, `critic-answer`, and coercion lines.
- [x] QA: updated legacy free-pick regression to coercion success and added uncited-row `LEGACY_ROW_MISMATCH`; kept extra/omitted/reordered verdict fail-closed regressions; added second-critic-seat fallback regression; added six-row OpenRouter compaction regression proving shadow verdict system/task/format reach provider and strict schema/response format is captured; added OpenRouter strict `json_schema` body-capture + downgrade regression. Changed-path tests: 10 files / 102 tests PASS; `npm run lint` (`tsc --noEmit`) pass; `node scripts/generate-architecture-map.mjs` pass (no diff). No noon job, grading, or Jarvis lessons writes.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, and `walkthrough.md`.
- [x] Git Master: commit `8798e67`, pushed `fix/shadow-critic-provider-request-fallback`, opened PR #395 against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/395

---

## **[Seat Model Capability Fit | 2026-12-20 | `fix/seat-model-capability-fit`]**

Base: `origin/main` `da020ee4`.

- [x] Architect: audited every provider/model-specific seat behavior (Groq seat budget, manager full-board Groq guard, provider prompt caps throwing `prompt_exceeds_provider_limit`, compact system/prompt swaps, provider chunk limits, TPM floor).
- [x] Codesmith: added `src/swarm/modelCapabilities.ts` (single provider/model capability profile) and `src/swarm/engine/seatFit.ts` (`fitSeatContent`, fit record, named `unfit`, ordered trim/paging).
- [x] Codesmith: refactored `promptBudget.ts`, `limiter.ts`, `groq.ts`, `agent.ts`, `seatIndependence.ts`, `fullBoardContext.ts`, `managerPageDispatch.ts` to read capability profiles; critic prompt size fits instead of skipping; manager page prompt-size failure re-chunks same provider.
- [x] Codesmith: wired capability fit into shadow runner (`scripts/shadow-swarm/seatContent.ts`, `run.ts`, `types.ts`, `cli.ts`): proposers page raw seat content, critic trims, manager pages shared frame; seat record carries `fit`.
- [x] QA: added `scripts/shadow-swarm/seatModelFit.test.ts` (profile, identical seat request across models, 37-game Groq manager board fit, 37-game a2 Groq replay with no prompt-size fallback and `degradedDiversity: false`); updated critic failover and manager re-chunk tests for no provider switch on prompt size.
- [x] Codesmith: refactored remaining hard-coded content limits to capability profiles in `synthesisPipeline.ts`, `lifecycle.ts`, `analystExecution.ts`, `seatToolLoop.ts`, `clusterPipeline.ts`, `fastPath.ts`, `columnarSketcher.ts`, `specialistAffinityRouter.ts`, `managerChain.ts`; updated `managerFallback`, `groq.mode`, critic failover, and limiter repro tests for no provider switch on prompt size.
- [x] Final: changed-path tests PASS (9 files / 73 tests), offline 37-game shadow replay PASS, `npm run lint` exit 0, `node scripts/generate-architecture-map.mjs` exit 0, `npm run test:unit` 379 files / 2950 passed / 6 skipped exit 0; commit, push, open one PR with provider-specific behavior list and exact seat-fit lines.

---

## **[Shadow Zero-Overlap Outcome | 2026-12-20 | `fix/shadow-zero-overlap-outcome`]**

Base: `origin/main` `c3431f21`; branch `fix/shadow-zero-overlap-outcome`.

- [x] Architect: read live replay error `manager consensus claim rejected: Overlap: 0 rows`; root cause: `enforceManagerContract` treated zero overlap plus a consensus phrase as an `errors[]` entry, the claim regex matched negated mentions, and the Manager prompt had no explicit Critic-approved row allowlist or permission to pick single-proposer approved rows at zero overlap.
- [x] Codesmith: added `ShadowConsensusRecord` report field (`overlap`, `overlapRows`, `a1Rows`, `a2Rows`, `level`, `reason`, `approvedRowIds`, `approvedRowsByProposer`, `criticBlanketVeto`, `managerOutcome`, `noPlayCause`, `noPlayReason`, `managerConsensusClaimRejected`, `managerConsensusClaim`); removed zero-overlap consensus claim from `errors[]` (metadata only); made `findManagerConsensusClaim` negation-aware; added explicit `Critic-approved rows (Manager may cite ONLY these)` section plus zero/low-overlap single-proposer guidance to `renderScorecardManagerSharedFrame`; explicit `No Critic-approved rows are available; NO_PLAY.` reason for no-approved-row walks. CLI prints consensus summary.
- [x] QA: updated regression (c) to assert no errors + structured `consensus`; added zero-overlap approved-one-proposer pick test and zero-overlap no-approved-rows NO_PLAY/test; default low-overlap test asserts `level: low`; restored two stale repro test expectations from PR #396 (`toolCallingCriticTimeout`, `wf1795448851648.consolidated`) that were still failing on main. Changed-path tests 8 files / 84 passed; `npm run test:unit` 379 files / 2952 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md` and `walkthrough.md`.
- [x] Git Master: commit `ceeafae`, pushed branch `fix/shadow-zero-overlap-outcome`, opened PR #397 against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/397

---

## **[Shadow Critic Line Movement & Blanket Veto | 2026-12-20 | `fix/shadow-critic-line-movement`]**
- [x] Architect: investigated the three blanket-veto causes in order. (1) Line movement: shadow Critic never received a row-bound source line. `compactMarketFields` kept only the first dossier price segment (ML or Open) and dropped SPR/TOT/Current; `compactMarket` in critic prompt compaction dropped all Market prices and `as of` (only Steam/Divergence survived); `Full Board` was classified as evidence and only the first 4 of 37 dossiers survived compaction. Spread/total rows were compared with a different market line or a stale/another-day snapshot source, so "line movement against the pick" fired on every row. (2) Blanket veto: `criticBlanketVeto` existed but no verdict/reason counts were recorded in `consensus`, so 0 approved of 16 rows (10 veto, 6 risk) needed reading every verdict. (3) Rubric: the shadow prompt required same-game comparison but did not require a row-specific cited defect or forbid general slate-level caution / generic labels from vetoing each row, and did not define stale-line reasons or limit movement to row placed line vs snapshot source.
- [x] Codesmith: added `scripts/shadow-swarm/criticLineSource.ts` with deterministic `line check` per cited row: binds row label (placed line) to snapshot `Market` source and `as of`; statuses `matched`, `stale_line_date` (marked STALE, after event start, or >24h before event), `stale_line_mismatch` (row line absent from source), `stale_line_missing` (no source); movement computed from fresh snapshot Steam (`none`/`for`/`against`/`unknown`).
- [x] Codesmith: `contracts.ts` adds `classifyCriticVerdictReason`, `summarizeCriticVerdictCard` (approve/veto/risk counts + reason buckets `stale_line`, `line_movement`, `heavy_chalk`, `bare_exception`, `injury_health`, `other`), and `reviseCriticLineMovementVerdicts`. A movement-only veto/risk on a `matched` fresh source with movement none/for is cleared to `approve` and recorded in `criticLineGuardAdjustments`; a movement-only note on `stale_line_*` is relabeled with the named stale-line reason; notes with other concrete defects stay strict.
- [x] Codesmith: `run.ts` computes line checks for every cited row, includes `lineCheck` in `criticTask`, applies the line guard before side-signal guard, records `criticVerdictCounts`, `criticBlanketVetoReasonCounts`, and `criticLineGuardAdjustments` in `consensus`; CLI prints verdict counts, veto reasons, and line-guard adjustments.
- [x] Codesmith: `prompts.ts` adds line-check data to each enumerated Critic row and rewrites the rubric: veto/risk note must cite a row-specific defect; general slate-level caution cannot veto rows; generic "heavy chalk risk"/"bare-exception risk" labels without row-specific facts are invalid; judge movement only between placed line and snapshot source; use named `stale_line_*` reasons; never compare outside/live lines not in prompt; keep vetoes strict for real defects.
- [x] Codesmith: `fullSlatePaging.ts` keeps all snapshot price segments (`ML`, `SPR`, `TOT`, Open/Current) for full-board critics (`includeAllPriceSegments` on `formatFullBoardCompactText`), with compact extra lines; paged proposer output keeps existing budget. `agent.ts` classifies `Full Board` slate headers as `slate`, keeps price/line source + as-of + stale before Steam/Divergence in critic `compactMarket`, and orders cited dossier blocks first across the budget.
- [x] Tests: added regressions in `shadowSwarm.test.ts`: matched snapshot lines with movement-only veto/risk are cleared to approve, prompt shows all market lines + line check + rubric, guard adjustments recorded; stale/another-day snapshot relabels movement-only veto to named `stale_line_date` (blanket veto reason count `stale_line: 2`); blanket veto records verdict and reason counts (`heavy_chalk`, `bare_exception`, `injury_health`, `other`); existing ordered verdict tests stay green.
- [x] QA: `npx tsc --noEmit` exit 0; focused `scripts/shadow-swarm/shadowSwarm.test.ts`, `src/swarm/engine/criticPromptBudget.test.ts`, `src/swarm/engine/marketFullSlate.test.ts`, `src/__repro__/wf1795307844843.repro.test.ts` 4 files / 59 tests pass; `npm run test:unit` 379 files / 2955 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md` and `walkthrough.md`.

---

## **[Shadow Manager Leg Count & Paged Decision | 2026-12-20 | `fix/shadow-manager-leg-count`]**
- [x] Step 1 Git Master: merged PR #398 with squash via GitHub (`171dc4a`); pulled new `main`; created branch `fix/shadow-manager-leg-count`.
- [x] Architect: root cause: `mergeManagerResponses` in `src/swarm/engine/fullBoardContext.ts` unions `picks` from every paged Manager response, so the 7-page replay returned 9 candidates; `enforceManagerContract` did not cap/validate the target 3-leg ticket, record approved/selected counts, or emit a named insufficient-approved-legs reason. Manager page prompts did not state one final target leg count or require row/side/odds/reason per leg.
- [x] Codesmith: change paged Manager merge to select ONE final decision (prefer last exact-target decision, no union; dedupe), add one-final-decision/target-leg prompt rules, enforce exact target legs (3 for shadow daily) from Critic-approved rows with odds + reason per leg, named `insufficient_approved_legs: N approved row(s) available; 3 legs required` when fewer than target approved rows, and record approvedRowCount / managerSelectedLegCount / targetLegCount / legCountReason in consensus + CLI.
- [x] Codesmith: `buildLockedPick` preserves named `insufficient_approved_legs` reason and explains report counts; keep legacy 2-leg fixtures/order/verdict tests green.
- [x] QA: added regressions: 3 approved rows -> 3-leg pick; 9 approved rows -> exactly 3; paged Manager pages do not duplicate/accumulate legs; 2 approved rows -> named insufficient-legs reason. Changed-path suites 7 files / 90 tests pass; `npx tsc --noEmit` exit 0; `npm run test:unit` 379 files / 2957 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated README, walkthrough, architecture map.
- [x] Git Master: commit, push branch, open PR against new main naming root cause; report changed items and what Tyler needs.
- [x] Architect follow-up: replay locked 3 legs (R7, R146, R171), 13 approved rows, empty errors, a2 stayed on Groq; defect: pick.json reasoning still carried earlier Manager page picks.
- [x] Codesmith follow-up: `mergeManagerResponses` keeps summary/analysis/components only from chosen final page; `buildLockedPick` reasoning uses a page summary only when it names every selected row id and no other row id, else builds from selected legs and Critic notes.
- [x] QA follow-up: paged Manager regression with earlier page naming R1 and thin final summary produces locked pick reasoning naming only selected rows R7, R13, R19; focused suites 8 files / 100 tests pass; `npm run test:unit` 379 files / 2957 passed / 6 skipped; `npm run lint` exit 0; architecture map exit 0; push same branch; squash-merge PR #399.

---

## **[Shadow Line Freshness Contract | 2026-12-21 | `fix/shadow-line-freshness`]**

Base: `main` `694093a`; branch `fix/shadow-line-freshness`.

- [x] Architect: row contract had no freshness metadata; proposers and lock did not know line age or source date, so an older or previous-day line could be proposed, approved, and locked. Critic line checks already compared snapshot source as-of to event start.
- [x] Codesmith: added `scripts/shadow-swarm/lineFreshness.ts` with one shared `SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES = 180`, per-row `RowLineFreshness` metadata (`placedLine`, `asOf`, `ageMinutes`, `ageStatus`, `sourceDate`, `slateDate`, `stale`, `reason`, `thresholdMinutes`), named `age_unavailable` when age cannot be computed, board freshness builder/attachment to `RowOptionEntry.lineFreshness`, proposer skip helper, prompt formatter, and seat/report summaries. Deterministic default build time is the newest line as-of in the board (overridable with `now`/`referenceTimeMs`).
- [x] Codesmith: `run.ts` attaches freshness to rowMap rows, shows per-row age in proposer prompts (inline page freshness for paged prompts), drops freshness-stale proposal picks/parlay rows before the Critic, records per-seat `freshness` (`droppedForFreshness`, `droppedRowIds`, `proposalRowsDropped`, oldest/newest line age and eligible age, `ageUnavailableRows`) and top-level report freshness; `prompts.ts` adds the shared threshold rule to proposer and Critic prompts and row freshness text to Critic task rows; `seatContent.ts` adds paged freshness and allows enough pages for 37-game Groq fits.
- [x] Codesmith: `criticLineSource.ts` uses the same freshness builder/threshold; stale freshness becomes `stale_line_date` with the named freshness status (`stale_age`/`stale_date`/`stale_market`) and age; `contracts.ts` forces a stale freshness row back to veto if the Critic approves it. `daily.ts` attaches freshness to catalog rows and legs, passes lock slate date/reference time, and refuses a stale leg with `stale_leg_line: <leg> age=<age> status=<status> (<reason>)`.
- [x] Tests: added `scripts/shadow-swarm/lineFreshness.test.ts` and `shadowSwarm.test.ts` regressions: fresh board unchanged, full row metadata, named `age_unavailable`, one shared threshold constant/boundary, stale-age row skipped and stale in Critic/lock, mixed dates produce named `stale_date` reasons and `stale_leg_line`, per-seat report counts/oldest/newest ages, and stale previous-day row excluded from proposer output and Critic cited rows. Existing line-guard, leg-count, ordered-verdict, paged-fit tests remain green.
- [x] QA: changed-path tests 5 files / 69 tests pass; `npm run test:unit` 380 files / 2962 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md` and `walkthrough.md`.
- [x] Git Master: commit, push branch, open PR against `main`; report changed items and what Tyler needs.

---

## **[Shadow Opening/Current Line Movement & Steam | 2026-12-21 | `fix/shadow-line-movement-steam`]**

Base: `main` `f7fd57bcd6a9f7388716c773922dc8776f66d0bd` (PR #400 squash-merged; `fix/shadow-line-movement-steam` created from fetched main).

- [x] Architect: map opening/current line, delta/direction, current-line age, and steam contract onto the existing freshness builder without adding a second age calculation; define shared movement/steam constants and parser.
- [x] Codesmith: add row `lineMovement` metadata (opening/current quotes with as-of/source, named `opening_missing`, delta/direction, current line age from freshness, steam flag, thresholds/window); attach in board builder and prompt formatters.
- [x] Codesmith: proposer and Critic prompts show opening/current/delta/direction/steam on each row; Critic line check returns named `steam_against_leg`; guard forces veto instead of silent approval; report records steam counts and missing-opening counts.
- [x] Tests: unmoved row not steam; moved row steam with Critic `steam_against_leg`; missing opening named not guessed; proposer and Critic use same constants; keep freshness/line-guard/leg-count/paged-fit tests green.
- [x] QA: changed-path tests (6 files / 74 tests), `npm run test:unit` (381 files / 2967 passed / 6 skipped), `npm run lint` (exit 0), `node scripts/generate-architecture-map.mjs` (exit 0).
- [x] Scribe: update README, walkthrough, task.md.
- [x] Git Master: commit, push branch, open PR against `main`, report changes and Tyler needs.

---

## **[Provider Quota Accounting & Dead Routes | 2026-12-21 | `fix/provider-quota-dead-routes`]**

Base: `main` `f7fd57bc`; branch `fix/provider-quota-dead-routes`.

## **[Stage 1 | Persona: Architect]**
- [x] Audited limiter/registry/report gaps: no pre-call RPM/RPD counters for provider or model; daily reset/cooldown shared UTC midnight; daily cap 429 mixed with short 429; 401/402/403 took 30-minute timed cooldown; GitHub adapter still registered; Mistral/Cohere had no named route status in reports.
- [x] Plan: add capability RPM/RPD caps and per-provider reset boundaries; pre-call counters and named `daily_cap_reached`/`rate_limited` reasons; run-scoped `auth_failure`/`billing_failure`; gate retired GitHub out of registry; provider report in shadow + workflow result; regressions.

## **[Stage 2 | Persona: Codesmith]**
- [x] `modelCapabilities.ts`: added RPM/RPD caps per provider/model (Groq 30/1,000; gpt-oss 120b/20b model 100 RPD; Gemini 10/250; OpenRouter 20/50; Mistral 60/1,000; Cohere 20/1,000; NVIDIA 40/1,000; Cloudflare 30/10,000) and provider-specific daily reset helpers: `gemini_pacific_midnight` via America/Los_Angeles, UTC providers `<provider>_utc_midnight`.
- [x] `limiter.ts`: pre-call provider + `provider::model` RPM/RPD timestamp counters prune at each provider's reset boundary, increment before each provider call (including 503 retry) and skip with named `daily_cap_reached` or `rate_limited`; daily cap 429 cools until provider reset with no breaker; short 429 cools model for 60s (`RATE_LIMIT_COOLDOWN_MS`) with `rate_limited`; 401/402/403 classify `auth_failure`/`billing_failure` with provider name and run-scoped cooldown (no timed 30-minute path); `getProviderReport()`/`getReport()` records calls, cap hits, cooldowns and named route status (GitHub `retired`, Mistral/Cohere `unreliable`, roster unchanged).
- [x] `registry.ts`: removed GitHub registration and added retired gate so `list()` omits github and `get('github')` throws the retired message; `agent.ts`/`runDiagnostics.ts` preserve named auth/billing/rate/daily skip reasons and add `providerFailureReason`; `engine/types.ts`, `engine/index.ts`, `fastPath.ts`, `scripts/shadow-swarm/{types,run,cli}.ts`, `scripts/shadow-swarm/README.md`, `README.md` emit/print `providerReport`; architecture map updated.

## **[Stage 3 | Persona: QA Engineer]**
- [x] Added `src/swarm/providers/providerQuotaDeadRoutes.test.ts`: low daily cap stops calls before cap; model RPD counter; daily cap 429 `daily_cap_reached` no breaker + restart at reset; Gemini Pacific reset boundary; short 429 `rate_limited` 60s cooldown; 401/402 auth/billing run-scoped no timed retry and zero extra calls; retired GitHub never selectable + named Mistral/Cohere report statuses.
- [x] Updated limiter/backpressure/registry/billing repro expectations; `seatModelFit.test.ts` advances the fake provider clock for the 12-call Gemini paging replay and asserts `providerReport` wiring (calls, reset boundary, retired/unreliable routes).
- [x] QA results: changed-path 10 files / 58 tests pass; shadow-swarm suite 7 files / 82 tests pass; `npm run test:unit` 381 files / 2969 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.

## **[Stage 4 | Persona: Scribe]**
- [x] Updated `task.md`, `implementation_plan.md`, `walkthrough.md`, `README.md`, `scripts/shadow-swarm/README.md`.

## **[Stage 5 | Persona: Git Master]**
- [x] Commit, push `fix/provider-quota-dead-routes`, open one PR against `main` (not merged); report changes and what Tyler needs.
- [x] Rebased onto `9c00ca80` (PR #401 merged); resolved docs/types conflicts keeping freshness, `lineMovement`/steam, and `providerReport`/quota fields together; prompt and shared freshness modules unchanged from #401. Changed-path 13 files / 99 tests pass; shadow-swarm suite 8 files / 87 tests pass; `npm run test:unit` 382 files / 2974 passed / 6 skipped exit 0; `npm run lint` exit 0; architecture map exit 0.

---

## **[Shadow Probability Calibration | 2026-12-21 | `fix/tps-probability-calibration`]**
Base: `main` `3cc42a20`.
- [x] Architect: found the owner layer for shadow parlay probability is the Manager output contract (`enforceManagerContract`), not proposer/critic seats or the pick/report writer; DuelOdds swarm normalizer `normalizeSinglePick` applies its own `pCal`/`calibrateWinProbability`, while shadow-pick logging does not calibrate.
- [x] Codesmith: added `applyProbabilityCalibration` + `PROBABILITY_CALIBRATION_VERSION` + idempotent `calibrationVersion` marker; missing/insufficient state returns raw + `calibration_unavailable`; wired exactly once in `enforceManagerContract`; report and pick carry `probabilityCalibration` (raw, calibrated, version, sample size); shadow CLI restores Qdrant + Supabase calibration state for `run`/`pick`; no staking/odds/leg-selection changes.
- [x] QA: added regressions in `src/swarm/feedback/probabilityCalibration.test.ts` and `scripts/shadow-swarm/dailyLoop.test.ts` (apply once, second call no-op, missing state raw + `calibration_unavailable`, report raw/calibrated/version/sample size, leg count/stake/odds unchanged).
- [x] Checks: changed-path tests (2 files / 30 tests), shadow-swarm suite (8 files / 89 tests), `npm run test:unit` (382 files / 2978 passed / 6 skipped), `npm run lint` (exit 0), `node scripts/generate-architecture-map.mjs` (exit 0, no map diff).
- [ ] Git Master: commit, push, open one PR against `main`.

---

## **[Manager Approved Rows + Record Cleanliness | 2026-12-21 | `fix/tps-manager-approved-rows`]**
Base: `main` `011c93b6`.
- [x] Architect: inspect replay failure, Manager prompt/renderer, Manager contract, pick reasoning, report consensus; plan one server-approved row list shared by prompt and contract, named rejection, fail-closed incomplete ticket, and post-contract text/component sanitization.
- [x] Codesmith: pass `criticApprovedRowIds` from `runShadowSwarm` to `buildManagerSeatPrompt` and `fitManagerSeatContent`; render only that list as pickable and mark full board CONTEXT ONLY / NOT PICKABLE (including paged manager prompts); add `rejectedPickIds` with `{row, reason}` and named `manager_unapproved_pick` NO_PLAY when rejected picks leave fewer than target legs; keep remaining legs in result/consensus; sanitize summary, analysis, reason, pick reasons, scorecards, metadata reasoning text, and components to remove rejected row ids.
- [x] QA: added replay regression in `scripts/shadow-swarm/dailyLoop.test.ts` (R165 + R1 + R4, target 3) and prompt/list assertions; changed-path tests (4 files / 72 tests), shadow-swarm suite (8 files / 90 tests), `npm run test:unit` (382 files / 2979 passed / 6 skipped), `npm run lint` (exit 0), architecture map (exit 0, no map diff).
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit, push, open PR #404 against `main` (merged into `main` at `c8109baa`).

---

## **[Remove Mistral from Provider Roster | 2026-12-21 | `fix/tps-remove-mistral`]**
Base: `main` `011c93b6`.
- [x] Architect: removed Mistral from the active roster while leaving Cohere and every other provider/model/seat unchanged; mapped every remaining selectable path (registry, manager chain, morning policy, precheck, live models, catalogs, pricing, UI).
- [x] Codesmith: deleted `src/swarm/providers/mistral.ts`; registry rejects removed `mistral` (`REMOVED_PROVIDERS`, `isRemovedProvider`, `NO_REMAINING_PROVIDER_OUTCOME`); removed Mistral from `managerChain.ts`, `morning/index.ts`, `morningProviders.ts` (legacy seats replaced or dropped, never kept), `agentResolution.ts`, `seatIndependence.ts`, `limiter.ts` (route/roster/run/getSkipReason), `agent.ts`, `managerPageDispatch.ts`, `analystExecution.ts`, `engine/index.ts`, `offlineReflection.ts`, `modelCapabilities.ts`, `server/{modelsProvider,liveModels,capabilities,streaming,routes/helpers,routes/models}.ts`, `router.ts`, `telemetry.ts`, scheduler/load-balancer defaults, UI settings/provider maps, `server.ts`, live-verify precheck, shadow fallback map, env/config/docs.
- [x] Cohere unchanged: still the morning manager (`command-a-03-2025`) whenever `COHERE_API_KEY` exists; still on the roster with `unreliable` status in the report.
- [x] Named outcome: `no_remaining_provider` is recorded on `Agent.run` exhausted events/errors, manager chain exhausted errors + partial-result event, seat chain exhaustion, offline reflection result, morning empty-agents result, and dropped removed morning seats. Filtering happens before report generation: `getProviderReport()` lists only registered roster providers (GitHub/Mistral omitted, no placeholder).
- [x] Regression tests: new `src/swarm/providers/mistralRemoved.test.ts` (registry lacks/rejects Mistral; no seat/fallback/chain/morning pool resolves it; legacy seat-only chains end with named outcome; Cohere resolves as morning manager); updated managerChain, morningProviders, morningNoGroqPrimary, providerQuotaDeadRoutes, limiter, shadow seatModelFit, live-verify precheck, router, UI, and repro fixtures.
- [x] Read-only real-call evidence: recorded live reports in `task.md` (lines 87-109) and `walkthrough.md` name Mistral 402 subscription and Cohere answers/deadline/Cohere ok; available `.live-verify` files are blocked auth reports with no provider calls. No live calls made for this change.
- [x] QA: changed-path tests 13 files / 124 tests pass; shadow-swarm suite 8 files / 89 tests pass; `npm run test:unit` 382 files / 2979 passed / 6 skipped; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Git Master: commit `722bda9`, push `fix/tps-remove-mistral`, open PR **#405** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/405); not merged.

### Rebase `fix/tps-remove-mistral` onto `c8109baa` (post #404)
- [x] Rebase onto `c8109baa`; conflicts only in `task.md`/`implementation_plan.md`, resolved keeping both #404 section and Mistral section. #404 approved-row enumeration, `rejectedPickIds`, record scrub, and manager prompts remain; Mistral removal and `no_remaining_provider` remain.
- [x] Verify code: `buildManagerSeatPrompt`/`fitManagerSeatContent` pass `approvedRowIds` + `boardContextOnly: true` to `scorecardManager.ts`; full board is marked `[CONTEXT ONLY — NOT PICKABLE]` and only Critic-approved rows are pickable. `getProviderReport()` filters to registered `PROVIDER_ROSTER` providers and excludes removed providers.
- [x] QA: changed-path tests 34 files / 299 tests pass (#404 + #405 paths); shadow-swarm suite 8 files / 90 tests pass; `npm run test:unit` 382 files / 2980 passed / 6 skipped; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Pushed rebased branch via fast-forward bridge merge (tree equals rebased `9050978`); remote branch updated.

---

## **[Manager Parlay Win Probability | 2026-12-21 | `fix/tps-manager-win-probability`]**
Base: `main` `32ab25c0`.
- [x] Architect: traced missing probability to `ManagerResponseSchema` (no win-probability field, guard strips unknown top-level keys) and `findManagerProbability` returning null when omitted. Plan: add tolerant required `winProbability` field to Manager output schema + concise prompt/contract instruction; keep calibration in `enforceManagerContract`; always return a `ProbabilityCalibrationResult` marker (calibrated, under-sampled raw, omitted/out-of-range with named reason); carry it in report and `pick.json`; never drop legs.
- [x] Codesmith: added tolerant required `winProbability` field to `ManagerResponseSchema` (preserved through `guardManagerResponse`, aliases normalized); added required prompt instruction in `MANAGER_SYSTEM_INSTRUCTION`, `COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION`, `renderScorecardManagerPrompt`/`renderScorecardManagerBoardPage`, `buildManagerTargetLegInstruction`, and single/paged shadow Manager prompts. `probabilityCalibration.ts` now names unavailable reasons (`missing_win_probability`, `win_probability_out_of_range`, `calibration_state_missing`, `calibration_sample_too_small`) and allows null raw/calibrated for omitted/out-of-range; `enforceManagerContract` always returns a marker and never drops legs; `daily.ts` carries marker into `pick.json`; report carries top-level `probabilityCalibration`.
- [x] QA: added regressions in `scripts/shadow-swarm/dailyLoop.test.ts`, `src/swarm/feedback/probabilityCalibration.test.ts`, `src/schemas.test.ts`, `scripts/shadow-swarm/seatModelFit.test.ts`. Changed-path tests: 4 files / 45 passed; shadow-swarm suite: 8 files / 93 passed; `npm run test:unit`: 382 files / 2984 passed, 6 skipped; `npm run lint`: exit 0; `node scripts/generate-architecture-map.mjs`: exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `bfbddac`, push `fix/tps-manager-win-probability`, open PR **#406** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/406); not merged.

---

## **[Shadow Line Freshness Chain Fix | 2026-12-21 | `fix/tps-line-freshness-chain`]**
Base: `main` `b6be0ebe2772363066719d587365f963615afa72`.
- [x] Architect: audited three HIGH line-freshness gaps: freshness defaulted to newest observed `asOf` instead of the clock, missing/unparseable line times were treated as fresh and only `Z` timestamps parsed, and Critic `approve` on `stale_line_mismatch`/`stale_line_missing` was not forced to veto or rejected at lock.
- [x] Codesmith: default freshness reference is `Date.now()`; `runShadowSwarm` computes one run reference from `options.now` or `Date.now()`, passes it to both board freshness builds, and reports `freshness.referenceTime`; CLI passes explicit `now` and slate date for `run` and `pick`, prints the reference, and lock uses its own lock-time clock. Timestamp parsing accepts `Z` and ISO-8601 offsets (`+00:00`, `-05:00`, `+0000`). Missing/unparseable `asOf` is `age_unavailable` with `stale: true` and named `stale_line_age_unavailable` at proposal filter/prompt, Critic line check, forced veto, lock, and report `staleReasons`.
- [x] Codesmith: `reviseCriticLineMovementVerdicts` forces veto for approve on `stale_line_mismatch`, `stale_line_missing`, `stale_line_age_unavailable`, and freshness-stale `stale_line_date`; lock rejects mismatch/missing/age-unavailable from snapshot source and reported Critic task with named status. Threshold 180m, three-leg lock, calibration, and roster unchanged.
- [x] QA: added regressions in `scripts/shadow-swarm/lineFreshness.test.ts` and `shadowSwarm.test.ts` for default-now reference, 6-hour-old board failing at lock, `-05:00` parsing, `age_unavailable` rejected by name at proposal/critic/lock, and approve on mismatch/missing becoming veto; updated existing fixtures for explicit clocks and dossiers.
- [x] Checks: `npm run lint` exit 0; `npx vitest run scripts/shadow-swarm` 8 files / 99 tests pass; `npm run test:unit` 382 files / 2990 passed / 6 skipped; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`.

---

## **[Lesson Whole Text | 2026-12-22 | `fix/tps-lesson-whole-text`]**
Base: `main` `dcaf732`.
- [x] Architect: audited every lesson write, store, retrieve, and prompt path: `memorySanitizer`, `learningPipeline`, `seatFeedback`, `offlineReflection`, `cortexConsolidator`, `memoryGrounding`, `analystExecution`, `synthesisPipeline`, and shadow `seatContent`/`lessons`.
- [x] Root cause: explicit 300-char write cap `MAX_LESSON_FEEDBACK_CHARS` in `src/swarm/memory/memorySanitizer.ts` (`sanitizeMemoryWrite` `cleanLesson`) and `src/swarm/engine/learningPipeline.ts`, plus 480-char content cuts and a 420-char boilerplate-strip call. Stored `lesson`/`feedback` was already a 300-char prefix before Qdrant write. Read/prompt caps stacked on top: 160-char baseline line (`MAX_LESSON_RULE_CHARS`) and 350-char snippets, 1200-char Cortex memory block and 6000-byte history budget in `memoryGrounding`, 450-char `Lessons:` room and paged lesson trim in `analystExecution`, silent 3900-token synthesis cut, 300-char shadow paged lesson slice, and 100-350-char exemplar/consolidator/seat-feedback caps. No embedding input cap and no database column width in TPS: Qdrant JSON payload accepts whole strings and TPS does not write the DuelOdds `lessons` table, so no SQL migration was needed.
- [x] Codesmith: removed lesson write/read/prompt caps in `memorySanitizer.ts`, `learningPipeline.ts`, `seatFeedback.ts`, `offlineReflection.ts`, `cortexConsolidator.ts`, `memoryGrounding.ts`, `analystExecution.ts`, `synthesisPipeline.ts`, and `scripts/shadow-swarm/seatContent.ts`; `formatLessonRule` prefers full `lesson`/`feedback` text; `analystExecution` reserves full lesson text in single-game and paged budgets and throws a named error if full lesson text cannot fit the provider char budget; shadow planner sizes pages with full lesson text; seat-feedback payload keeps raw `produced` whole while embedded `content` carries full wrong/fix guidance without dumping raw output. Kept explicit provider-ceiling trimmers (`promptTrimmer.ts` `[trimmed for manager context ceiling]`, `lifecycle.ts` `[context trimmed]`), derived short seat-note caps (360 total / 160 per line), and lesson count caps (`MAX_LESSONS_PER_RETRIEVAL`, `MAX_PROMPT_LESSONS` with omission note).
- [x] QA: added `src/swarm/engine/lessonWholeText.test.ts` (1306-char lesson through learning pipeline storage/content, Cortex store payload, grounding retrieval, manager synthesis prompt, analyst prompt); added >300-char lesson paged shadow regression in `scripts/shadow-swarm/seatModelFit.test.ts`; updated stale 300/1200-cap assertions in `src/__repro__/wf1795321520065.p0_1.repro.test.ts`. Changed-path tests 7 files pass; full `npm test` exit 0 (unit 383 files / 2992 passed / 6 skipped, portable, simulation, dist, CLI, server); `npm run lint` exit 0; `npm run build` exit 0; mock-provider swarm pass `npm run test:portable` and `npm run test:simulation` pass; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `232ce8e`, push `fix/tps-lesson-whole-text`, open PR **#408** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/408); not merged.

---

## **[Stale Line Veto Regression | 2026-12-22 | `fix/tps-stale-line-veto`]**
Base: `main` `4966e3c`.
- [x] Architect: audited current main and local refs for the staleness veto work. Existing #407 code in `scripts/shadow-swarm` already drops stale proposal rows (`filterScorecardForFreshness`), forces Critic veto on stale line checks (`reviseCriticLineMovementVerdicts`), and refuses stale legs at lock (`buildLockedPick`). Local branch `fix/tps-line-freshness-chain` (`49a767d`) has an identical tree to merged #407 (`dcaf732`, ancestor of `main`); rebasing onto current `main` changes nothing. No separate unpushed staleness branch or commit exists in this workspace.
- [x] Codesmith: added regression `rejects one stale-age line at proposal, critic, and lock` in `scripts/shadow-swarm/lineFreshness.test.ts` (stale line past the shared age threshold: dropped at proposal with prompt marker, forced Critic veto, lock `no_play` with `stale_leg_line`). No production code changed.
- [x] QA: shadow-swarm suite 8 files / 101 tests pass; `npm run test:unit` 383 files / 2993 passed / 6 skipped; `npm run lint` exit 0; `npm run build` exit 0.
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `ef69fb3`, push `fix/tps-stale-line-veto`, open PR **#409** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/409); not merged.

---

## **[Injury Unknown State | 2026-12-22 | `fix/tps-injury-unknown-state`]**
Base: `main` `4966e3c`.
- [x] Architect: mapped injury read/shape/reason paths: DuelOdds fetch (`get_injury_and_roster_delta` in `src/swarm/tools/duelodds/injuryRosterDelta.ts`), dossier builders (`unifiedDossier.ts`, `fullSlatePaging.ts`), verifier evidence (`verifierEvidence.ts`), seat prompts (`analystExecution.ts`, `agent.ts`, `morning/gameContext.ts`, shadow `snapshotDossier.ts`), evidence planner (`evidencePlanner.ts`), and claim grounding (`claimGrounding/teamDescriptors.ts`). Exact defaults that hid the gap on main: `src/swarm/engine/unifiedDossier.ts:1149` (`entry.injuries = compact || 'None'`) and `:225` (empty/no-report injury summary returns `'None'`); `src/swarm/engine/verifierEvidence.ts:18` (`'No injuries reported'`); `src/swarm/morning/gameContext.ts:1288-1299` (empty injuries omitted; present injuries capped at 8); `scripts/shadow-swarm/snapshotDossier.ts:289` (`'None'`); `src/swarm/engine/fullSlatePaging.ts:196,640` (`'None'`).
- [x] Codesmith: added `src/swarm/injuryState.ts` with the named `Injury status: unknown (reason: ...; injury data unavailable — do not treat as healthy).` state; tool emits `injury_status`/`injury_status_reason` plus explicit unknown summary for feed errors and empty feeds and keeps the full injury list (removed 5-player slice); dossier, full-slate pager, verifier evidence, evidence planner, morning prompt, shadow dossier, critic compaction, prefetched injury evidence, and claim grounding carry unknown/unavailable with reason and never treat it as healthy; present injury payloads are not trimmed in normal prompt paths (marked tight-budget full-slate compaction retained). No DuelOdds change required.
- [x] QA: added `src/injuryStatePrompt.test.ts` for feed error (503), empty response (`[]`), and present 13-injury payload reaching the unified seat prompt; added morning prompt regressions in `gameContext.test.ts` for missing injuries and 10 present injuries; updated stale `'No injuries reported'` claim-grounding expectation to genuine symmetric data plus unknown-not-healthy test. Changed-path tests 10 files / 129 tests pass; shadow suite 8 files / 100 tests pass; full `npm test` exit 0 (unit 384 files / 2997 passed / 6 skipped; portable mock-provider pass, simulation, dist, CLI, server pass); `npm run lint` exit 0; `npm run build` exit 0; mock live pass `npm run test:portable` exit 0; `node scripts/generate-architecture-map.mjs` exit 0.
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `6beeca3`, push `fix/tps-injury-unknown-state`, open PR **#410** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/410); not merged.
---

## **[Manager Lock Requires Stated Win Probability | 2026-12-22 | `fix/tps-require-lock-win-probability`]**
Base: `main` `d02037c280ac625a9fd2a734842516a899ce3ff1` (after PR #409).
- [x] Architect: audited every win-probability producer/carrier/reader: Manager prompts (`src/swarm/engine/constants.ts`, `scorecardManager.ts`, `scripts/shadow-swarm/contracts.ts`, `prompts.ts`), `ManagerResponseSchema` (`src/swarm/schemas.ts`), parser (`guardManagerResponse` in `src/swarm/parser/managerGuards.ts`), contract calibration (`enforceManagerContract` in `scripts/shadow-swarm/contracts.ts`), shadow runner report (`scripts/shadow-swarm/run.ts`, `types.ts`), lock builder + parlay assembly + pick log (`scripts/shadow-swarm/daily.ts`), comparison writer (`scripts/shadow-swarm/comparison.ts`), and audit Brier reader (`scripts/shadow-swarm/audit.ts`).
- [x] Root cause: on base `d02037c`, `buildLockedPick` extracted the probability into `explicitWinProbability` but never gated on it; line 851 returned `status: 'locked'` unconditionally with `winProbability: null` when the Manager omitted or sent an out-of-range value. `ManagerResponseSchema` tolerantly defaults an omitted value to null, and `enforceManagerContract`/`extractWinProbability` recorded `probabilityCalibration` with `missing_win_probability`/`win_probability_out_of_range` but kept the legs. `comparison.ts` did not carry the probability on `shadowPick`, and lock `no_play` records dropped `probabilityCalibration`.
- [x] Codesmith: `buildLockedPick` now requires a stated probability in 0..1 before building the locked parlay; missing or out-of-range values return `no_play` with named `noPlayReason` `win_probability_missing` or `win_probability_out_of_range`, empty legs, zero stake, null odds/probability/source, and the existing `probabilityCalibration` marker preserved on the pick; no default is invented. Manager prompts and schema description now state the lock condition; `comparison.ts` carries `winProbability`, `winProbabilitySource`, and `probabilityCalibration`; locked pick-log rows include win probability.
- [x] Tests: `scripts/shadow-swarm/dailyLoop.test.ts` adds/updates regressions for missing probability (`win_probability_missing`, `pick.json` and pick-log), out-of-range (`win_probability_out_of_range`, empty legs/stake), and normal lock with 0.71 plus provenance; updated fixtures in `lineFreshness.test.ts` and `seatModelFit.test.ts`; added parser preservation assertion and comparison writer assertions.
- [x] QA: focused shadow + parser + schema + scorecard-mode tests 11 files / 155 tests pass; `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff).
- [x] QA: changed-path tests 6 files / 96 tests pass; shadow suite 8 files / 101 tests pass; `npm test` exit 0 (unit 383 files / 2994 passed / 6 skipped; mock-provider portable pass, simulation, dist, CLI, server pass); `npm run lint` exit 0; `npm run build` exit 0; mock live pass `npm run test:portable` exit 0 (no real provider keys).
- [x] Git Master: commit `39347b5`, push `fix/tps-require-lock-win-probability`, open PR **#411** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/411); not merged.

---

## **[Live Pass Regressions: Lesson Paging + Injury Unknown | 2026-12-22 | `fix/tps-live-pass-regressions`]**
Base: `main` `d634a94` (after PR #411).
- [x] Architect: traced Regression 1 to whole lessons block (14,358 chars) failing Groq `a2` 5,600-char fit with `strategy=unfit`, `sentChars=0`, `droppedBlocks=[lessons,snapshot_context,context,slate_tail]`; traced Regression 2 to `normalizeInjurySummary` treating `None reported | Summary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric` as available and raw snapshot prompt rendering `Health Balance: symmetric`.
- [x] Codesmith (Regression 1): `splitLessonsPromptBlock` in `scripts/shadow-swarm/lessons.ts` splits the rendered block whole at lesson boundaries into numbered pages with continuation/end markers and never cuts a lesson; `seatFit.ts` adds required-block paging (`fitRequiredBlockPages`) for proposer and manager seats, gives every page in order, keeps explicit-only `fitByTrim` trimmers, and returns named `unfitReason` with block name + size + provider limit; `run.ts` carries `unfitReason` into seat errors; lessons-only page prompts return a valid no-play scorecard (`seat`, `edge`, `status`) for real providers.
- [x] Codesmith (Regression 2): `src/swarm/injuryState.ts` detects no-real-row summaries (`None reported`, empty summary, zero-out counts, metadata-only) as unknown with named reasons (`feed_reported_no_injuries`, `feed_reported_zero_injury_counts`, `feed_reported_no_injury_report`, `feed_reported_no_injury_rows`) and keeps genuine player lists available whole; `scripts/shadow-swarm/prompts.ts` normalizes raw snapshot injury/context lines so prompts state `Injury status: unknown`.
- [x] Codesmith (fallback trimmer): `src/swarm/agent.ts` explicit marked manager fallback trimmer shrinks iteratively until the target token/char bound fits, keeping evidence-loss refusal and no silent block drop.
- [x] QA: regressions in `scripts/shadow-swarm/seatModelFit.test.ts` (14,358-char lessons block pages whole for 37-game Groq a2 with every lesson present, fit reports `paged` not `unfit`, all 37 events covered once, all pages delivered in order; impossible lesson block fails with `block "lessons" size=... chars` in fit and run errors), `src/injuryStatePrompt.test.ts` (exact live `None reported` shape, zero-out/empty shapes, genuine full report), `scripts/shadow-swarm/snapshotContext.test.ts` (parsed live dossier `injuryStatus: unknown` with reason and prompts remove available balance).
- [x] QA: changed-path tests 4 files / 49 tests + `managerFallback.test.ts` 3 tests pass; shadow suite 8 files / 104 tests pass; `npm test` exit 0 (unit 384 files / 3005 passed / 6 skipped; portable mock-provider, simulation, dist, CLI, server pass); `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff); mock live pass `npm run test:portable` exit 0.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`.

---

## **[Live Pass Budget + Injury Reason | 2026-12-22 | `fix/tps-live-pass-budget`]**
Base: `main` `6e0d925` (PR #412). Branch off current main; do not merge.
- [x] Architect: mapped Groq `a2` 18-page (7 lesson + 11 slate) failure vs 240s global limit, page packing budget, and `compactInjuryFields` reason loss.
- [x] Codesmith: lesson pages packed greedily at boundaries with compact lesson-only system/prompt (no slate context); removed hard 7-game cap; per-seat 360s budget with named `seat_timeout` outcome and continuation for other seats; up-front TPM pacing per provider/model/seat; compact injury unknown line carries readable reason.
- [x] QA: changed-path tests 16 files / 152 tests pass; shadow suite 8 files / 107 tests pass; `npm run lint` exit 0; `npm run build` exit 0; `npm run test:portable` exit 0; architecture map exit 0.
- [x] QA: full `npm test` exit 0 (unit 384 files / 3010 passed / 6 skipped; portable mock-provider, simulation, dist, CLI, server pass).
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `2b6dfb4`, push `fix/tps-live-pass-budget`, open PR **#413** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/413); not merged.

---

## **[Shadow Snapshot Optional Fundamentals | 2026-12-22 | `fix/tps-snapshot-optional-fundamentals`]**
Base: `main` `22dcbd7d`. Fixes Part A from live DuelOdds `dedb04b7` snapshot `5847d991-365d-4113-b660-e1e87db9da42`.
- [x] Architect: root cause in `scripts/shadow-swarm/snapshotContext.ts`: whole-side `unavailable` check rejected W-L/Net Margin sides with optional SOS/Adj Eff unavailable.
- [x] Codesmith: core-field segment check keeps dossier/event present; optional unavailable fields recorded as `Home SOS: unknown (provider_error)` etc. in `dataGaps`/`gapNotes`/slate gap block/board; hard rejection kept for no dossier, no core fundamentals, and missing market.
- [x] QA: regression tests for W-L+Net Margin with unavailable SOS/Adj Eff and truly missing/no-core fundamentals; changed-path 3 files / 72 tests; shadow 8 files / 109 tests; full unit 384 files / 3012 passed / 6 skipped; lint exit 0; architecture map exit 0 (no diff).
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `ead8dd4`, push `fix/tps-snapshot-optional-fundamentals`, open PR **#414** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/414); not merged.

---

## **[Parlay Trigger Event Filtering & Batching | 2026-12-22 | `fix/tps-parlay-trigger-batching`]**
Base: `main` `22dcbd7d`. Fixes Part B from live DuelOdds `dedb04b7` 81-event slate trigger HTTP 400 `event_ids_limit_exceeded`.
- [x] Architect: root cause: `MAX_SLATE_EVENTS = 64` provider wire cap in `src/swarm/engine/historyScope.ts` rejects 81 root `eventIds`; caller sent every board event in one trigger with no parlay eligibility filter or batching.
- [x] Codesmith: added `src/swarm/parlayTrigger.ts` exported from `src/swarm/index.ts`: `planParlayTriggerBatches` applies named eligibility rules (`invalid_event_id`, `duplicate_event_id`, `missing_slate_context`, `not_today_ct`, `event_already_started`, `no_priced_main_market_option`), keeps eligible events in <=64 batches, slices per-batch data without trimming selected dossiers/prompt context, and `logParlayTriggerPlan` logs batch ids plus complete exclusion list. Wired into `SwarmClient` remote `analyze`/`stream` for >64-event parlay requests and merged multi-batch results.
- [x] QA: `src/swarm/parlayTrigger.test.ts` 4 tests (81-event slate -> 64+6 batches, all events accounted by batch or named rule, full context preserved, log verified; SwarmClient remote stream trigger sends 2 bounded batches <=64 unique event ids and logs exclusions). Related suites 6 files / 36 tests pass; full unit 385 files passed exit 0; lint exit 0; architecture map regenerated exit 0 (no diff).
- [x] Scribe: updated `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `b2dde05`, push `fix/tps-parlay-trigger-batching`, open PR **#415** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/415); not merged.

---

## **[Shadow Critic Provider-Capacity Fallback | 2026-12-22 | `fix/tps-seat-provider-fallback`]**
Base: `main` `6308a7c808f8be121bef48b1be5f4aae75d62cee` (PR #415 merged). Fixes live 2026-12-22 09:56/10:5x UTC NO_PLAY `seat run ended failed; no valid ManagerResponse for a 3-leg parlay` where OpenRouter critic `nvidia/nemotron-3.5-lightning:free` returned 429 `free-models-per-day` with a full slate.
- [x] Architect: root cause: a 429 from the OpenRouter critic ended the primary seat attempt, and backup attempts on unfit providers (Groq) or capacity failures ended the critic seat, so no valid critic scorecard reached the Manager. Plan: 429/quota = provider capacity failure, retry backups in roster order with the same fitted seat content, named `all_providers_exhausted` with per-provider reasons, hard non-429 fail fast, >=3 default critic backups.
- [x] Codesmith: `limiter.ts` adds `ALL_PROVIDERS_EXHAUSTED_OUTCOME`, `extractProviderErrorStatus`, and `assessProviderCapacityFailure`; `agent.ts` tracks capacity failures, skips unfit backups without shortening/trimming, logs `seat`/`provider`/`model`/`status`/`attempt`/`answeredBy`, and names chain exhaustion with `providerFailures`; shadow `adapter.ts` adds `DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS` (gemini, groq, cohere, cloudflare, nvidia in roster order) and `withDefaultShadowCriticBackups`; `run.ts` owns critic provider retries (same primary-fitted prompt/system/schema/maxTokens, skips backups needing trim, logs `[ShadowSeatProvider]`, records `errorCode`/`providerFailures`/`triedCriticSeats`/`answeredBy`, fails fast on non-429 hard 4xx); `daily.ts` reports the named no-play reason. Learning flag and `SWARM_VERDICT_V1` untouched.
- [x] QA: `shadowSwarm.test.ts` new regressions (critic 429 on OpenRouter -> next backups -> valid ManagerResponse, same prompt/schema, logs include fields and `answeredBy`; all providers 429 -> `errorCode: all_providers_exhausted` with every provider reason in seat, errors, logs, and pick; hard 400 fails fast with no backup calls; default critic resolves >=3 keyed backups in roster order); `agent.criticFailover.test.ts` regressions (OpenRouter 429 skips unfit Groq and answers on Gemini with identical content; all 429 throws `all_providers_exhausted` with reasons). Related suites 12 files / 179 tests pass; `npm run test:unit` 385 files / 3022 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no diff).
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `9148b63`, pushed `fix/tps-seat-provider-fallback`, opened PR **#416** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/416); not merged.

---

## **[Shadow Manager No-Play Reason & Provider Failover | 2026-12-22 | `fix/tps-manager-no-play-fallback`]**
Base: `main` `46f30ef386295f2e81731f3e633d00c3081720cd` (PR #416 merged). Fixes live snapshot `a7601b96` generic `noPlayReason` losing valid manager `status: no_play` / `No Critic-approved rows are available; NO_PLAY.`, and snapshot `254e4f3a` manager 503 + unfit Groq failing the run.
- [x] Architect: root cause: `buildLockedPick` treated `finalStatus: no_play` as failure and wrote generic no-valid-ManagerResponse text; manager seat had no seat-level provider failover. Plan: preserve valid manager no-play status/reason word for word; give manager roster-order keyed backups, reuse primary pages unchanged, skip unfit without trimming, fail fast on hard non-capacity errors, named `all_providers_exhausted` with per-provider reasons, `[ShadowSeatProvider]` manager logs with `answeredBy`.
- [x] Codesmith: `daily.ts` preserves valid manager status/reason in `noPlayReason` and `reasoning` (generic only for missing/invalid manager; named prefixes/scrubbed reasoning retained); `adapter.ts` adds `DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS` (groq, openrouter free Nemotron, cohere, cloudflare, nvidia), `withDefaultShadowManagerBackups`, `withDefaultShadowSeatBackups`; `run.ts` adds manager seat backup loop reusing primary-fitted pages/prompt/system/schema/maxTokens unchanged, skipping unfit backups without trimming, retrying 503/429/quota, failing fast on hard 4xx/auth/billing, logging `[ShadowSeatProvider]` fields and `answeredBy`, reporting `errorCode: all_providers_exhausted` + `providerFailures[]` + named error on true exhaustion; `types.ts` generalizes answeredBy seat id; manager runs use `noRetry` so 503 status is preserved. Picks, thresholds, primary roster, data, learning flag, `SWARM_VERDICT_V1` untouched.
- [x] QA: `shadowSwarm.test.ts` new regressions (exact live manager no-play response kept word for word; manager 503 -> backup answer with same prompt/schema + logs/answeredBy; all manager 429 -> `all_providers_exhausted` with every reason; manager hard 400 fail-fast; manager default >=3 keyed backups in roster order); `seatModelFit.test.ts` regression (Gemini manager 503 -> unfit Groq skipped no call -> Cohere answers with identical primary pages/system; providerFailures + logs). Focused 4 files / 92 tests pass; full `npm run test:unit` 385 files / 3028 passed / 6 skipped exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no diff).
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`.
- [x] Git Master: commit `1413257`, pushed `fix/tps-manager-no-play-fallback`, opened PR **#417** against `main` (https://github.com/tbreauxai/The_Perfect_Swarm/pull/417); not merged; no deploy, no env change.

---

## **[Post-Deploy Live Verification | 2026-12-23 | main `b4f4857`]**
- [x] Render served the new build (`last-modified` 02:01:15 GMT); `/api/ready` returned ready. Live 64-game / 384-row scorecard full-board run `wf-1797991631169` completed HTTP 200 in 348,944 ms against the 480,000 ms deadline, `partial:false`, degraded `["a2"]`.
- [x] Manager paged 10 pages; the 10 completed manager prompts covered 64/64 games exactly once (8 Gemini + 2 Cloudflare failover). Zero `refusing truncated manager prompt`, zero `prompt_exceeds_provider_limit`, zero `run_deadline_exceeded`.
- [x] Groq critic 7,000-token guard did not trip. Groq critic fallback logged 3 `Seat Content Unfit` events on the 5,600-char prompt cap (5,813 / 5,866 / 5,830 chars), then compacted and answered within budget (1,803 est tokens). No output schema truncation; final result was a valid 2-leg parlay (R3 + R339).
- [x] `/api/debug/runs/wf-1797991631169`, `/api/swarm/metrics`, and `/api/swarm/cortex/diagnostics` showed no server error; the DuelOdds browser notification store in the test profile was empty (the run used Render directly).
- [x] a2 failed planning because the 4,345-char `Lessons` block repeated on every page; fixed in PR **#422** with a 64-game Groq regression.

---

## **[Cloudflare 402 Root Cause & Quota Accounting | 2026-12-25 | `fix/cloudflare-neurons-quota`]**
Base: `main` `1e493ba065159cb4e378f9b36190bdf20f5bf4cf` (PR #447 merged). Live probe `wf-1798165909678` showed a1 failovers: NVIDIA timeout after 43,000ms on `nvidia/nemotron-3.5-lightning-30b-a3b`, then Cloudflare 402 `billing_failure` on `cloudflare/openai/gpt-oss-120b` (route cooled for run, duration 0).
- [x] Architect: no Cloudflare/NVIDIA credentials in this workspace, so the direct provider call/raw body and NVIDIA completion timing could not be measured. Docs + code evidence: `/accounts/{id}/ai/v1/chat/completions` treats bare `openai/gpt-oss-120b` as a third-party AI Gateway model, which returns HTTP 402 payment error (code 2021) without prepaid credits; Workers AI model ID is `@cf/openai/gpt-oss-120b`. Neurons exhaustion is HTTP 429 code 3036/4006, not 402. NVIDIA 43,000ms = analyst per-target deadline 45,000ms minus 2,000ms cleanup reserve in `seatToolLoop`; `QUANT_NVIDIA_TIMEOUT_MS` is still 45,000ms.
- [x] Codesmith: `cloudflare.ts` adds `normalizeCloudflareModelId` and sends the normalized model; `seatChainPolicy.ts` uses `@cf/openai/gpt-oss-120b` and normalizes Cloudflare IDs; `agentResolution.ts` normalizes Cloudflare IDs; `limiter.ts` classifies Cloudflare 3036/4006 daily free-allocation 429 as `daily_cap`; `capabilityRegistry.ts` removes the bogus 10,000 RPD cap and sets 300 RPM.
- [x] QA: targeted 6 files / 62 tests pass (including new Cloudflare model-ID, quota-classification, and capability regressions); `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: direct Cloudflare raw 402 call, NVIDIA live completion timing, merge, deploy, env/flag change, odds pull.

---

## **[Deterministic wf1795624413788 Skip Test | 2026-12-25 | `fix/wf1795624413788-deterministic-skip`]**
Base: `main` `4ebcc06eb6c4065b677346d8755eeaf53a19afd0` (PR #448 merged). Fixes the load-sensitive `<50ms` timeout in `src/__repro__/wf1795624413788.groqTpmGeminiTimeout.repro.test.ts`.
- [x] Architect: `fast-skip` test asserted wall-clock elapsed `<50ms`; the skip decision and reason were already correct. Plan: mock `Date.now`, spy on limiter `sleep` and advance fake time only if it is called, assert the exact skip decision and reason.
- [x] Codesmith: test mocks the clock with a note, asserts `fakeNow === 0`, `sleepSpy` not called, Cloudflare completes, and `Provider Skipped` output matches `reason: 'skipped_tpm_wait: 45000ms'`, `skipped_tpm_wait: 45000`, `toProvider: 'cloudflare'`.
- [x] QA: wf file 8/8 pass; standalone unrelated files that timed out in full runs (`marketFullSlate.test.ts`, `seatModelFit.test.ts`) 35/35 pass. Full unit 3 runs: 3215 pass / 1 fail (L40b 5s test timeout), 3215 pass / 1 fail (L40b 5s timeout + 1 worker teardown error), 3214 pass / 2 fail (L40b + seatModelFit 5s test timeouts). wf file passed all 3 runs; unrelated 5s timeouts occurred under shared-VM load (load avg 3.2, 4 CPUs). `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull.

---

## **[Stable Full Unit Suite Timeouts | 2026-12-25 | `fix/stable-full-unit-timeouts`]**
Base: `main` `e80188d176227da0fd75db15f6f8a9c8fb5d8b66` (PR #449 merged). Fixes random Vitest 5,000ms timeouts in `marketFullSlate.test.ts` L40b and `seatModelFit.test.ts` under load.
- [x] Architect: measured alone: L40b 3,936ms, seatModelFit lesson test 2,300ms. Full suite at load 0.83: L40b 4,933ms, seatModelFit 3,005ms; at load 3.2 both exceeded 5,000ms (5,085–5,485ms). Both do real CPU work (20-game/131-row paging and 37-game slate plus 14,358-char lessons), not waits; shrinking would remove the live-shape coverage. Plan: per-test 15s timeouts with comments, no global limit change. Also found a random worker teardown error from the unconsumed `/api/swarm/stream` 5MB test in `app.test.ts`.
- [x] Codesmith: added explicit `15000`ms timeouts with real-CPU-work comments to L40b in `src/swarm/engine/marketFullSlate.test.ts` and the 14,358-char lesson test in `scripts/shadow-swarm/seatModelFit.test.ts`; `src/swarm/server/app.test.ts` now cancels the large-payload SSE response body so its background workflow stops before worker teardown.
- [x] QA: targeted both files 35/35 pass; full unit 3 runs with matching counts: 3,216 passed / 6 skipped / 400 files / exit 0 each (L40b 5,119 / 4,035 / 4,066ms; seatModelFit 5,351 / 3,487 / 3,077ms). `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull.

---

## **[Afternoon Risk Critic Input Scope | 2026-12-25 | `fix/afternoon-critic-proposed-legs`]**
Base: `main` `52650247654de15d9148fc35aa024e000dcd72ce` (PR #450 merged). Scopes the afternoon Risk Critic prompt to proposed legs only behind default-off flag `AFTERNOON_CRITIC_LEG_SCOPE`.
- [x] Architect: old critic path (`scorecardCritic` via `executeScorecardSynthesis`) sent the whole board. Analysts/market seats still get the full board. Manager keeps the full board plus the critic scorecard/risk list. Critic system instruction, role, output format and veto/flag behavior stay unchanged; only its input scope changes. Flag off preserves the old full-board prompt.
- [x] Codesmith: added `src/swarm/engine/criticLegScope.ts` (flag, proposed-leg collection with full dossier fields/price/analyst reasons, prompt section renderer, scorecard row filter). Wired request flag in `analyze.ts`, `SwarmWorkflowParams`, and `executeScorecardSynthesis`; `runScorecardCritic` renders scoped prompt, records before/after chars, and pages only proposed events if needed. Manager path untouched.
- [x] QA: new regression tests in `src/swarm/engine/criticLegScope.test.ts` cover flag default off, critic prompt only proposed legs (no other game/row), per-leg `row_risks` mapping, manager full board + risks, and flag-off old full-board prompt; focused files 43/43 passed (4 files), full unit suite 401 files / 3,224 passed / 6 skipped / exit 0. Dry build `scripts/dry-build-afternoon-critic-scope.ts` (20-game fixture with synthetic full dossiers, 3 proposed legs): critic prompt 15,945 -> 4,537 chars (total incl system 16,661 -> 5,253; est tokens 6,687 -> 2,000). `npm run lint` exit 0; `npm run build` exit 0. Roster unchanged; prompt now fits Groq gpt-oss-120b small window on this dry build; its free cap is 100 requests/day (8K TPM), a later roster choice.
- [ ] Not done: merge, deploy, env/flag change, odds pull, roster change.

---

## **[Analyst Fallback Order | 2026-12-25 | `fix/analyst-fallback-order`]**
Base: `main` `0fd09b2cec3a9d17240fe552c6cf7d8528b04531` (PR #451 merged). Puts NVIDIA ahead of Cloudflare for the analyst seat only; no roster, provider, or model change.
- [x] Architect: `ROLE_FALLBACK_PROVIDER_PRIORITY.analyst` changed to `['nvidia', 'cloudflare', 'gemini', 'openrouter', 'cohere', 'groq']`. Also found `ANALYST_JSON_BACKUP_CANDIDATES` and the analyst safety-order branch in `resolveSeatTargets` putting Cloudflare ahead of NVIDIA; both fixed. `DEFAULT_ANALYST_SAFETY_FALLBACKS` already had NVIDIA first. `MANAGER_CHAIN`, `ROLE_FALLBACK_PROVIDER_PRIORITY.manager`, and `.critic` left alone.
- [x] Codesmith: reordered `ANALYST_JSON_BACKUP_CANDIDATES` (NVIDIA before Cloudflare); market/alternate analyst seat branch now orders NVIDIA models before Cloudflare.
- [x] QA: added/pinned analyst priority and no-Cloudflare-before-NVIDIA tests; updated old `analystThinkingBudget` order assertion. Changed-path tests: 6 files passed (seatChainPolicy, analystThinkingBudget, managerChain, seatIndependence, l42AnalystDeadlineRecovery, l88RouterDefaults). `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull, roster change.

---

## **[Run-Limit Gates | 2026-12-25 | `fix/run-limit-gates`]**
Base: `main` `39dd88ed34a14fc260f387194504c5fca8ffcb8e` (PR #452 merged). Approved Gate 1 deadline budgets and Gate 2 backtest scorecard forwarding in one PR.
- [x] Architect: Gate 1 `isFullBoardPagedRun` now resolves scorecard mode with `isScorecardMode` (same gate as the engine): full board (>7 games) with explicit true or inferred scorecard (task/workflow/anomaly) gets 480s; explicit false (even over settings true) and `morning_judge` get the 240s default; explicit true keeps 480s. Offline 750s floor for async/morning_judge unchanged. Gate 2 `/api/swarm/backtest` passes `scorecardMode` only when the item/body value is a boolean, so omitted flags resolve from settings/task defaults instead of being forced false.
- [x] Codesmith: edited `src/swarm/server/runLimits.ts` (single comment + condition) and `src/swarm/server/routes/analyze.ts` (backtest per-item gate). No other route changes.
- [x] QA: added Gate 1 deadline tests (inferred full board 480s, explicit false 240s, morning judging 240s, explicit true 480s) in `runLimits.test.ts`; added Gate 2 backtest tests (caller true, caller false, omitted default/inferred, item override) in `backtest.test.ts`. Changed-path tests: 4 files passed, 62 tests passed (`runLimits`, `backtest`, `scorecardMode.server`, `engine/scorecard`). `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull.

---

## **[NVIDIA a1 Timeout Stall | 2026-12-25 | `fix/nvidia-stall-timeouts`]**
Base: `main` `20a5b12abd60533e06506997614946537cee0dbf` (PR #453 merged). Live run `wf-1798172171212`: a1 called NVIDIA first, aborted at exactly 43,000ms with `The operation was aborted due to timeout`, failed over to Cloudflare (9s), and the same NVIDIA model answered in 18s on a later round.
- [x] Architect: 43,000ms comes from `ANALYST_CALL_DEADLINE_MS = 45_000` in `capabilityRegistry.ts` -> `getSeatCallDeadlineMs` in `seatToolLoop.ts` returns 45,000 for a1 -> `seatToolLoop` subtracts a 2,000ms cleanup reserve (`requestTimeoutMs = Math.max(1000, perTargetDeadlineMs - 2000)` = 43,000) -> `Agent` passes 43,000 to `NvidiaAdapter` -> `baseOpenAi.makeRequest` starts the timer with `combineAbortSignals(config.timeoutMs, options.signal)` -> `AbortSignal.timeout(43_000)` in `utils/abort.ts`; `QUANT_NVIDIA_TIMEOUT_MS` is 45,000 so 43,000 is used. Fetch is non-streaming JSON, so the timeout covers connect, upload, queue, first token and full generation. Diagnostics now before this change: Seat Attempt has elapsedMs, errorType, HTTP status, error message/body, in-flight counts, earlier same-model answer and provider token usage if returned; no time to first token, no streamed token count, no slow-start vs slow-reasoning split, no prompt size on timed-out attempts, and live timeout had no token usage. Ranked causes: (1) NVIDIA upstream single-request tail latency/stall (strongest: exact client cutoff, no HTTP error, same model 18s next call); (2) long hidden reasoning with thinking ON / reasoning_effort low (possible; cannot confirm without streamed tokens); (3) upstream queue or network hold (possible; cannot confirm). Current data cannot separate slow start from slow reasoning. Fix: give quant a1 NVIDIA timeout one bounded adapter retry with the same 43,000ms call deadline (max 2 attempts, no context cut, no output caps); never silent — each timeout logs. Add promptChars, estimatedPromptTokens, elapsedMs, errorType and token usage per attempt to timeout diagnostics, Seat Attempt events and run diagnostics.
- [x] Codesmith: `nvidia.ts` enables `retryOnTimeout` for quant a1 non-Super NVIDIA calls while Super analyst fallback and billing preflight stay single-attempt; `types.ts` and `adapter.ts` add `promptChars`/`estimatedPromptTokens` to timeout diagnostics; `agent.ts` adds prompt size/estimate to success, timeout, abort and failed Seat Attempt events plus console warnings; `runDiagnostics.ts` parses the new fields.
- [x] QA: `nvidia.test.ts` covers quant a1 timeout retry once then success at 43,000ms with prompt-size diagnostic, and stop after one retry when both attempts time out; `agent.attemptDiagnostics.test.ts` asserts prompt size/estimate on timeout event and diagnostics. Focused 5 files / 53 tests pass (`nvidia`, `agent.attemptDiagnostics`, `callExecutor`, `runDiagnostics.seatModels`, `failover-timeout`). `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull.

---

## **[NVIDIA a1 55s Timeout Window | 2026-12-25 | `fix/nvidia-a1-55s-deadline`]**
Base: `main` `a49c7941d1dfbfe4c034861b1becf4e900601208` (PR #454 merged).
- [x] Architect: raise `NVIDIA_REQUEST_POLICY.quantTimeoutMs` from `45_000` to `55_000` and add `QUANT_NVIDIA_CALL_DEADLINE_MS = 57_000` in `getSeatCallDeadlineMs`; the existing 2,000ms cleanup reserve leaves a 55,000ms request timeout. Scope it to provider `nvidia` with a1/quant. `ANALYST_CALL_DEADLINE_MS` stays 45,000, `ANALYST_SEAT_DEADLINE_MS` stays 150,000, and other analyst seats keep their old timeouts. Keep the single timeout retry.
- [x] Codesmith: edited `src/swarm/capabilityRegistry.ts`, `src/swarm/engine/seatToolLoop.ts`, and the quant timeout comments in `src/swarm/providers/nvidia.ts`; updated timeout tests in `nvidia.test.ts`, `seatToolLoop.test.ts`, `capabilityRegistry.test.ts`, and `wf1795638625511.contraSteamLatencyInjury.repro.test.ts`.
- [x] QA: changed-path tests 6 files / 78 tests passed (`seatToolLoop`, `nvidia`, `capabilityRegistry`, `analystThinkingBudget`, `l42AnalystDeadlineRecovery`, `wf1795638625511`); `npm run lint` exit 0; `npm run build` exit 0. No other deadline, cap, prompt, or roster changed.
- [ ] Not done: merge, deploy, env/flag change, odds pull.

---

## **[Afternoon Seam P1-5 | 2026-12-25 | `fix/afternoon-seam-p1-5`]**
Base: `main` `aad3c90b0ccf53421fd2f34a48270b7e49728c34` (PR #455 merged). Paid Gemini audit (2026-12-24) afternoon seam findings; all fixes stay behind the existing default-off afternoon flags.
- [x] Architect: `AFTERNOON_MORNING_BASE` compact payload now carries `rows=R1:..., R2:...` per game from the live board lines so seats and the output normalizer tie picks to rows; the route keeps the live board text in `afternoonLiveBoardData` and the seat-scope price re-check reads it first via `priceFromLiveLines` (fallback to `data`, unchanged when the flag is off); `buildAfternoonPromptFromContext` filters the seat scope to games with a FanDuel line and no odds freshness violation; `AFTERNOON_CRITIC_LEG_SCOPE` round-2 critic paging builds each page scope from the full proposed-leg scope, maps rows from entry rows when headers are synthetic, and carries legs with missing/unpaged events on page 1 so no proposed leg is dropped at page boundaries.
- [x] Codesmith: edited `src/swarm/morning/afternoonBase.ts`, `src/swarm/engine/seatScope.ts`, `src/swarm/engine/index.ts`, `src/swarm/engine/types.ts`, `src/swarm/server/routes/analyze.ts`, `src/swarm/engine/criticLegScope.ts`, and `src/swarm/engine/scorecardCritic.ts`.
- [x] QA: regression tests added for row ids in the compact payload and coverage filter (`afternoonBase.test.ts`), live-line price re-check before lock (`seatScope.test.ts`), and round-2 paging across pages with a synthetic-header leg (`criticLegScope.test.ts`). Changed-path tests: 3 files / 48 tests passed. `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: merge, deploy, env/flag change, odds pull, roster change.

---

## **[Paged Proposer Context | 2026-12-25 | `fix/paged-proposer-context`]**
Base: `main` `4b2437aa`.
- [x] Architect: re-read current main. Whole-lesson paging from #412/#413 already fixed the 300-char lesson slice; remaining Part 1 gap was the report claiming all lessons applied and no counted block. Part 2 gap confirmed: paged proposer composer dropped Snapshot Context (public history, pass-2 delta, calibration, portfolio, per-event intel/injuries) and Snapshot Data Gaps.
- [x] Codesmith: `lessons.ts` adds counted line `Lessons: N applied, M omitted`, exports rendered-id extraction, and `summarizeLessons` derives `rulesApplied`/`observationsApplied` from rendered ids with `rulesOmitted`/`observationsOmitted`; `run.ts` collects rendered ids from a1/a2/manager fit pages and derives `promptSeats` and report lessons from them. `prompts.ts` adds `buildPagedSnapshotContextMap` and `pagedSnapshotContextForEvents`; `seatContent.ts` paged proposer composer injects per-event Snapshot Context and gap lines (global lines spread round-robin across events, nothing dropped) inside page budget.
- [x] QA: added regressions in `scripts/shadow-swarm/seatModelFit.test.ts` for 37-game paged applied rule ids + omitted count, report `lessonsApplied` from rendered ids + omitted rules, unrenderable lesson dropped/omitted, and paged snapshot context/gaps across pages; updated page-count assertions in existing paging tests for context. Changed-path tests: seatModelFit, dailyLoop, snapshotContext, shadowSwarm 4 files / 103 tests pass. 37-game Groq a2 page metrics before context: 13 pages, max 4818, avg 4648, total 60423; after: 19 pages, max 5212, avg 5046, total 95874, all pages <= 5600.
- [x] Scribe: updated `scripts/shadow-swarm/README.md`, `task.md`.

---

## **[Shadow Lock Probability & Calibration Marker | 2026-12-25 | `fix/dossier-lock-probability`]**
Base: `main` `4de88a61`. Group D audit findings 6 and 8.
- [x] Verified Finding 6 already fixed: PR #411 (`d634a94`) requires a stated Manager win probability at lock and fails `no_play` with `win_probability_missing` or `win_probability_out_of_range`; no code change.
- [x] Verified Finding 8 still present: a Manager-supplied calibration marker was trusted (`contracts.ts`), could supply `rawProbability` as the win probability when the Manager omitted `winProbability`, and could claim `calibrated`; unavailable markers without a reason were accepted.
- [x] Codesmith: `contracts.ts` tracks app-generated calibration markers with a WeakSet and recomputes calibration for manager-supplied markers; `daily.ts` uses only the app report calibration marker and never takes a win probability from a marker; `probabilityCalibration.ts` rejects unknown statuses and always names a reason for `calibration_unavailable`.
- [x] QA: new regression in `dailyLoop.test.ts` covers marker-only missing probability and forged calibrated marker. Changed-path tests 2 files / 35 tests pass; full shadow-swarm suite 8 files / 131 tests pass; `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: deploy, Render env changes, Qdrant writes, editing `pick.json`.

---

## **[Shadow Steam Opening Timestamp | 2026-12-25 | `fix/dossier-steam-opening-time`]**
Base: `main` `6c240978`. Group E audit finding 9.
- [x] Verified Finding 9 still present: `lineMovement.ts` fell back to `freshness.ageMinutes` (`current_line_age`) when the opening timestamp was absent, so a move with no opening time could read as steam.
- [x] Codesmith: steam now requires a usable opening timestamp and a later current timestamp; missing, unusable, or stale opening timestamps set a named `steamUnavailableReason` (`steam_unavailable_missing_opening_time`, `steam_unavailable_unusable_opening_time`, `steam_unavailable_stale_opening_time`; missing current time also named). Report `steam` and `freshness` summaries carry `steamUnavailableCount`/`steamUnavailableReasons`; freshness prompt and movement fields show the named reason. Removed the `current_line_age` window fallback.
- [x] QA: new regressions in `lineMovement.test.ts` cover missing opening timestamp, stale opening timestamp, and real steam still detected; existing real-steam fixtures now include an opening timestamp. Changed-path tests 3 files / 58 tests pass; full shadow-swarm suite 8 files / 132 tests pass; `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: deploy, Render env changes, Qdrant writes, editing `pick.json`.

---

## **[Shadow Outcome App Scope & Grade Learning Path | 2026-12-25 | `fix/dossier-outcome-app-scope`]**
Base: `main` `1ecde347`. Group F audit findings 10 and 11.
- [x] Verified Finding 10 still present: `SwarmKnowledgeRepository.queryOutcomes({ appId })` fell back to all outcomes when the app index was absent. Fixed to always scope by `appId` (empty list when no index) and filter by record `appId` at the query.
- [x] Verified Finding 11 still present: `gradeDailyPick` wrote only `grade.json`; no outcome record reached the learning store. Fixed: settled grades now write an outcome record (`kind: outcome`, `workflowId: shadow-swarm:<pickId>`, `feedbackProcessed`, `predictedProbability`, `metrics.accuracyScore`, `outcome`/`probabilityOutcome`) through `SwarmKnowledgeRepository.recordOutcome` to Qdrant `swarm_learning` (appId `SHADOW_CALIBRATION_APP_ID` default `duelodds`). Calibration reads it on the next run through `restoreLearningState` -> `queryOutcomes` -> `hydrateFromOutcomeRecords`; learning reads the same outcome records.
- [x] QA: new regressions in `src/swarm/feedback.test.ts` (cross-app outcome isolation) and `scripts/shadow-swarm/dailyLoop.test.ts` (settled grade writes Qdrant outcome and feeds calibration observations). Changed-path tests 2 files / 54 tests pass; full shadow-swarm suite 8 files / 133 tests pass; `npm run lint` exit 0; `npm run build` exit 0.
- [ ] Not done: deploy, Render env changes, live Qdrant writes, editing `pick.json`, Supabase migrations.

---

## **[Manager Reconcile Loud Fix | 2026-12-25 | `fix/manager-reconcile-loud`]**
Base: `main` `1c23ada`. Makes `engine_reconcile_final` noise loud and forces pass on Manager-vs-critic-veto.
- [x] Architect: `engine_reconcile_final` runs at `src/swarm/engine/index.ts` around line 2216; `recordSeatFeedbackOnChange` emits the rewrite line only when `snapshotSeatOutput(finalAnalysis)` differs before/after `reconcileFinalVerdictAndPicks`. The dangerous path was `compiledSurvivorsKept` in `reconcileFinalVerdictAndPicksCore`: a Manager ticket with a vetoed leg plus a surviving leg kept the survivor, rewrote the Risk Critic scorecard to approve, and set `wageringPass=false`.
- [x] Codesmith: added `warnManagerReconcileMismatch` (clones the Manager report, previews reconcile, warns before the live rewrite with run id, game, Manager verdict/pick rows/criticApproved/wageringPass, expected values, and verification/critic/veto state). Engine calls it before `reconcileFinalVerdictAndPicks`. Core now forces a clean pass with `picks=[]`, `wageringPass=true`, `pass=true`, `criticApproved=false`, `status='no_play'` when the critic veto stands and the Manager still names picks not explicitly approved by the critic; skips survivor keeping, restore and clean-subset preservation on that path.
- [x] QA: added regressions in `src/swarm/tools/criticAudit.survivingLeg.test.ts` for Manager-vs-veto pass (row veto and blanket veto) and for warn line original/expected values with run id. Focused tests 50/50 pass, related suites 27/27 pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- [x] Git Master: commit, push branch, open PR against `main`; no merge or deploy.

---

## **[Gemini Preflight Park Fix | 2026-12-25 | `fix/gemini-preflight-park`]**
Base: `main` `0a24c065` (#468). Live run `wf-1798235105251` (21:45-21:48 UTC, nba-401909099) proved #467/#468 work, but a1 still called Gemini after cached `preflight_unavailable` and burned 120s.
- [x] Architect: `agent.ts` billing gate treated cached `preflight_unavailable` as `ok=true` and proceeded; Gemini 429 only set per-model cooldowns and the adapter could retry once; `criticAudit.ts` `canRestore` could turn an explicit Manager pass into a wager when the critic approved a row.
- [x] Codesmith: agent skips Gemini when cached preflight decision is `preflight_unavailable`, logs `[BillingPreflight] Skipped gemini for runId=...` once, and marks Gemini unavailable for the run. `limiter.ts` parks Gemini for the rest of the run on any 429; `callExecutor.ts` disables 429 retry for Gemini. `criticAudit.ts` blocks `canRestore` on an explicit Manager pass (`picks=[]`, `pass`/`wageringPass` true).
- [x] QA: new regressions for cached preflight skip (Gemini never called, NVIDIA fallback, run-id warn line) and Gemini 429 park (one Gemini call, NVIDIA fallback, second seat skips Gemini) in `providerBillingEligibility.test.ts`; updated 429 tests in `callExecutor.test.ts`, `limiter.test.ts`, and two `__repro__` files; Manager pass regression in `criticAudit.survivingLeg.test.ts` plus `scorecardSurvivor.integration.test.ts` restore inputs updated. Changed-path and adjacent suites 138 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- [x] Scribe: Manager pass check: with a critic veto, reconcile only normalizes fields (`status=no_play`, `criticApproved=false`) and stays `picks=[]`, `wageringPass=true`, `pass=true`. The old `canRestore` could change an explicit Manager pass into a wager when the critic approved a row; fixed and tested. Updated `walkthrough.md`.
- [x] Git Master: commit, push, open PR against `main`; no merge or deploy.

---

## **[Retry Run-Budget Guard | 2026-12-25 | `fix/retry-run-budget`]**
Base: `main` `9445e0f7` (#469). Live run `wf-1798235668452` (21:54 UTC): a2 NVIDIA timed out at 150001ms, started its 152s retry at the 300s run deadline, and the run died with zero picks.
- [x] Architect: timeout retries live in `executeProviderCall` (`baseOpenAi`/`gemini`), with adapter retry timeout + `RUN_CRITIC_STAGE_RESERVE_MS` + `RUN_AGGREGATION_RESERVE_MS` (120s) checked against the run signal `deadlineAt`. A2 at 150s on a 300s run has ~150s left vs 270s needed, so the retry must be skipped. No-proposer-output runs also need the critic stage skipped so they reach the normal all-analysts-failed error.
- [x] Codesmith: `callExecutor.ts` adds `resolveTimeoutRetryBudget` and skips timeout retries when `remainingMs < retryTimeoutMs + 120000`, logging `[retry-budget] seat=... retry skipped remainingMs=... neededMs=... runId=...` once and throwing the timeout error marked `timeoutRetrySkippedForBudget`. `baseOpenAi.ts`/`gemini.ts` pass their retry timeout; `agent.ts` passes `runId` from context; `clusterPipeline.ts` skips the critic when no proposer produced output, so zero-output runs reach the existing `All analysts failed` error quickly. No model, roster, thinking, env, or flag change.
- [x] QA: new regressions in `callExecutor.test.ts` (budget math, a2 retry skipped with exact log fields, retry still allowed when budget fits) and `engine/retryRunBudget.test.ts` (a1 output reaches critic/manager after a2 skip; zero-output run rejects with `All analysts failed` in under 5s without manager/critic). 10 changed/adjacent suites, 118 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- [x] Scribe: updated `task.md` and `walkthrough.md` with root cause, guard math, changes, and test evidence.
- [x] Git Master: commit, push branch, open PR against `main`; no merge or deploy.

---

## **[Hop-1 RPC Timeout + 57014 Retry | 2026-12-25 | `fix/hop1-rpc-timeout`]**
Base: `main` `fda5c557` (#470). Live run `wf-1798235668452` (21:54 UTC): both `get_injury_and_roster_delta_v1` and `get_matchup_fundamentals_v1` returned HTTP 500/57014 statement timeout, the 4000ms Hop-1 tool timeout fired, and 3 of 4 games lost fundamentals.
- [x] Architect: `HOP1_TOOL_EXECUTION_TIMEOUT_MS = 4000` in `src/swarm/engine/unifiedDossier.ts`; RPC calls all go through `callSupabaseRpc` in `src/swarm/tools/duelodds/rpcClient.ts` with no client timeout/retry and only `ms=` logs. PostgREST has no per-request statement-timeout header (function/role-level setting only), so the retry budget is client-side and the server-side query cost remains a DuelOdds indexing question.
- [x] Codesmith: `rpcClient.ts` adds `HOP1_RPC_TIMEOUT_MS = 15000`, `HOP1_RPC_RETRY_TIMEOUT_MS = 30000`, AbortController budget per attempt, exactly one retry on SQLSTATE 57014 with the longer retry budget, and one `[RPC]` line per attempt with `fn=`, `attempt=`, `elapsedMs=`, `status=`. `unifiedDossier.ts` raises `HOP1_TOOL_EXECUTION_TIMEOUT_MS` to 45000 (initial 15s + retry 30s, separate from seat deadlines), stores `fundamentalsUnavailableReason` when fundamentals stay unusable, and renders it in the dossier gap line (`Gaps: fundamentals; fundamentals unavailable: ...`) through all dossier formatters (`promptFitPolicy.ts`, `seatScope.ts`, `criticLegScope.ts`).
- [x] QA: regressions for 57014 retry once with longer timeout and success, persistent 57014 exactly two attempts + failure, persistent gap `Unavailable` with `57014`/statement-timeout reason in dossier text, and timeout constants (`>=15000`, retry longer). Changed-path tests 4 files / 51 tests pass; related formatter suites 3 files / 46 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- [x] Scribe: updated `task.md` and `walkthrough.md`; reported no live DuelOdds RPC timing available from this workspace (no env), live Render window shows both RPC 500s within ~3s before the old 4s tool cutoff.
- [ ] Not done: live RPC timing run, merge, deploy, env/flag/model/roster/thinking change, Supabase migration, DuelOdds repo change.

---

## **[Seat max_tokens Caps | 2026-12-26 | `fix/seat-max-tokens-caps`]**
Base: `main` `1a40f0a2` (#477). Live run `wf-1798246033018`: Nvidia a1/a2 seats sent provider maximum max_tokens (65536/131072), so thinking had no ceiling and a2 hit 240s.
- [x] Architect: `NVIDIA_SUPER_VL_PROPOSER_MIN_MAX_TOKENS` / `GEMINI_38_FLASH_PROPOSER_MIN_MAX_TOKENS` were floors, not caps. Request builders defaulted missing config to provider maximum and only raised low caps to 12k.
- [x] Codesmith: `capabilityRegistry.ts` defines `NVIDIA_SEAT_MAX_OUTPUT_TOKENS`, `GEMINI_SEAT_MAX_OUTPUT_TOKENS`, `DEFAULT_SEAT_MAX_OUTPUT_TOKENS`, and `getSeatOutputTokenCap`; existing cap names alias the new constants. `agent.ts` and all provider adapters clamp max_tokens/maxOutputTokens to the seat cap, never provider maximum.
- [x] QA: new constant-named regressions in `nvidia.test.ts` and `gemini.test.ts`; updated stale provider-max expectations. Build, tsc, lint, and full unit (402 files / 3296 passed / 6 skipped) green.
- [ ] Not done: live run, merge, deploy, model/roster/env/flag/timeout change.

---

## **[Stage B Budget Retries Chains | 2026-12-26 | `fix/stage-b-budget-retries`]**
Base: `origin/main` `b5c189ff` (#496). Plan: `plans/tps-strong-model-plan-2026-12-26.md` §2 budgets/retry gate/failover.
- [x] Architect: seeded EWMA thinking rates per provider/model; time-derived wire cap floors (super-vl 24,576; gemini-3.8-flash 16,384); Groq TPM cap min(4,608, 7,000 - T_prompt) with LimiterSkipError below 1,624; zero same-model retry exceptions; at most 1 schema/transient retry only when window >= ttft + 1.25*needed + answer and low-RPD fallback gate; role-specific manager/analyst/critic chains with reasoning Cloudflare models.
- [x] Codesmith: implement the Stage B budget, retry, and chain changes; keep thinking on and >= medium everywhere; no reduced-thinking retries; free models only.
- [x] QA: added `src/swarm/stageBBudgetsRetriesChains.test.ts` and updated stale cap/chain fixtures (`groq.test.ts`, `inventedTokenCaps.test.ts`, `l42AnalystDeadlineRecovery.test.ts`, `analystThinkingBudget.test.ts`, manager-chain repro fixtures, and `wf1796494731630` openrouter/free cap). Changed-path 21 files / 227 tests pass; full unit run before the final `wf1796494731630` expectation update: 3,385 passed / 16 failed / 6 skipped (remaining 15 are the known inherited low-thinking, chat_template_kwargs, timeout, and shadow-fixture stale expectations; `wf1796494731630` now passes in the focused run). `npx tsc --noEmit` and `npm run build` pass.
- [x] Scribe: update task.md, open PR, report PR number, commit, expected live log lines.
- [ ] Not done: live provider run (no keys in workspace), merge, deploy, env/flag/model/roster change.

---

## **[Stage C Prompts Sharding Leg Scoping | 2026-12-26 | `fix/stage-c-prompts-sharding-scoping`]**
Base: `origin/main` `905bab8a` (#497). Plan: Carbon's plan §2 prompts/sharding/leg scoping + §3 tests.
- [x] Architect: mapped pre-gate, sharding, vig-free market probability, v2 no-LLM-edge default, critic/manager leg scope, manager component hydration, prompt cleanup.
- [x] Codesmith: deterministic pre-gate in `unifiedDossier.ts` + `analystExecution.ts` (filtered headers/entries, one-line read-only footer, zero-call no_play when all disqualified); vig-free `mkt=XX.X%` per row in `unifiedDossier.ts` and `promptFitPolicy.ts`; `MAX_REASONING_GAMES_PER_CALL = 8` / hard cap 10 and parallel shards via existing `planFullSlatePages` + `mergeScorecardSeatPages`; default v2 scorecard with code edge/EV/Kelly/3-leg combos; critic/manager scoped to proposed games or top-4 pass-audit games; deterministic manager component hydration in `guardManagerResponse`; critic reasoning override removed; char-count prompt instructions removed; one-pass triage added.
- [x] QA: new `src/swarm/engine/stageCPromptsShardingScoping.test.ts` (10 tests) covers 20-game shards, critic/manager scope, double no_play fallback, vig-free mkt, pre-gate disqualified games/model-call exclusion, proposer no-edge code edge, manager hydration, critic thinking >= medium, prompt cleanup. Changed-path + related suites: 25 files / 284 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0; `npm run build` exit 0; architecture map regenerated (no diff).
- [x] Scribe: update task.md, commit, push branch, open PR; report PR number and plan notes.
- [ ] Not done: live provider run, merge, deploy, Render env changes, paid providers, Qdrant writes, migration.

---

## **[Stages A-C Merged + Stage D Docs | 2026-12-26 | `fix/stage-d-architecture-invariants`]**
Merged on `main`: Stage A `b5c189ff` (#496), Stage B `905bab8a` (#497), Stage C `3c0e9f76` (#498). Stage D is complete on `fix/stage-d-architecture-invariants`: two docs (`docs/swarm-architecture-map.md`, `docs/swarm-live-invariants.md`), no runtime/behavior/flag/env/migration/Qdrant/provider changes.
- [x] Architect: mapped merged main path entry -> dossier/pre-gate -> paging shards -> a1/a2 proposers -> v2 scorecard code math -> leg-scoped critic -> scoped manager + hydration -> verdict/parse -> persistence; collected live invariant proof lines/fields.
- [x] Codesmith: wrote `docs/swarm-architecture-map.md` and `docs/swarm-live-invariants.md` on one branch from `3c0e9f76`.
- [x] QA: facts checked against merged-main code; runtime untouched; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff), `npx tsc --noEmit` exit 0, `npm run lint` exit 0.
- [x] Scribe/Git Master: updated task.md, committed, pushed branch, opened one PR; branch/PR/check results reported.
- [x] Not done: deploy, runtime behavior changes, flag/env/migration/Qdrant writes, provider calls.

---

## **[Vig-Free Market Grouping Fix | 2026-12-26 | `fix/vig-free-market-grouping`]**
Base: `main` `ba471ea` (#499). Live run `wf-1798323790935`, snapshot `d1d021ba-e900-4d25-8483-c8a621468e05`: ML rows R1/R2 (49.9%) and TOT rows R5/R6 (50.1%) shared one 100% pool while SPR rows R3/R4 summed to 100%.
- [x] Architect: `rowMarketGroupKey()` in `src/swarm/engine/unifiedDossier.ts` did not match `TOT`/`TOTAL`/`O`/`U` labels; `TOT O/U 220.5` fell through to `ml`, and `computeVigFreePctByRowId()` normalized the merged four-row group.
- [x] Codesmith: group keys now detect `TOT`/`TOTAL`/`O/U`/`OU`/`Over/Under`/`Over`/`Under` and side+line forms as `total:<line>`, spreads as `spread:<line>`, moneylines as `ml`; unknown rows stay singleton `unclassified:<id>`. Groups not exactly 2 rows are skipped, market pct stays unset, and a clear `[VigFree]` log states the reason; non-positive overround also skips. No runtime flag/env/migration/Qdrant/provider change.
- [x] QA: new `src/swarm/engine/vigFreeMarketGrouping.test.ts` (5 tests): separate 100% sums for ML/SPR/TOT pairs with no TOT/ML shared pool; TOT/TOTAL/O/U/Over/Under/Total Runs label variants; one-sided total left unset + log; three-row total group left unset + log; annotate string keeps ML/TOT pools separate. Guard log uses deduped `console.debug` so unrelated `console.warn`/`console.debug` silence assertions stay intact; `synthesisPipeline.test.ts` now ignores `[VigFree]` diagnostic lines. Focused 4 files / 42 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0; `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0; full `test:unit` 3,394 passed / 23 failed / 6 skipped (all 21 pre-existing stale Stage B/C failures plus 2 load-sensitive `marketFullSlate` timeouts that also fail on baseline `ba471ea` standalone); architecture map regenerated (no diff).
- [x] Scribe/Git Master: task.md updated; commit, push branch, open one PR against `main` titled `fix: vig-free market grouping for totals`; no merge, deploy, flag/env change, migration, Qdrant write, or provider call.
- [ ] Not done: live run, merge, deploy, env/flag/model/roster change.

---

## **[Critic Ordering + Scoped Prompt Budget | 2026-12-26 | `fix/critic-ordering-scoped-prompt-budget`]**
Base: `main` `b9bb3575` (#500). Live run `wf-1798323790935` (19 games, snapshot `d1d021ba-e900-4d25-8483-c8a621468e05`): early Risk Critic ran 6 full-board calls (7/7/5) at 22:23:35-36Z before a1/a2 returned picks at 22:23:43-44Z, got `No proposed picks in this board part`, and returned a blanket no_play that ended the run as `critic_veto`; scoped critic later failed with `Scoped critic prompt exceeds provider char budget (5600) even with zero lessons; oversized part: key-numbers block (11175 chars)`.
- [x] Architect: adaptive scheduling and multi-chunk branches ran all analysts including critic concurrently without pick context; single-chunk branch already deferred critic. Scoped critic renderer emitted full dossier fields for every proposed leg, oversized at 6-7 legs.
- [x] Codesmith: `clusterPipeline.ts` excludes critic seats from initial scheduling/multi-chunk execution, runs one deferred critic stage after all proposer reports across chunks, builds audit context from report picks + scorecard picks, adds `noPickEventIds`/`proposerStatus`, and skips critic when proposer pick list is empty (`No Proposed Picks — Critic Skipped`) while keeping no-output/guarded-zero-pick/seat-scope guards. `analystExecution.ts` tells the critic which page games have no picks and which proposer seats returned nothing, and marks zero-pick pages as approving no-picks (blanket no_play veto invalid). `seatScope.ts` adds `winProbability`, `codeEdge`, `codeEv`, `codeKelly` to `ProposedLeg`/`collectProposedLegs`, compacts critic rendering in tiers (compact/tight/minimal) when capped, keeps every audited row with row/market/selection/price/win probability/code edge/EV/Kelly/key numbers/line move, fits lessons after core via `appendFittedScopedLessons`/fit stats, and logs core trim tier + capped fields in `SeatScopeMetrics.criticCoreFit` and Seat Scope Synthesis event; full uncapped prompt unchanged. `index.ts` logs critic core trims and gates scorecard synthesis critic on stage1 proposed picks. No runtime flag/env/migration/Qdrant/provider/thinking/token-cap change; top-4 pass-audit fallback unchanged.
- [x] QA: new `src/swarm/engine/criticOrderingAndBudget.test.ts` (4 tests): critic call after both proposer pick lists in adaptive scheduling; failed/zero-pick proposer context tells critic which games have no picks; no critic call or blanket veto when proposers return no picks; 19-game/7-pick scoped critic prompt fits 5,600 chars with every audited row and logged core/lesson trims. Existing seatScopeCriticFailover classic test updated to include proposer picks (old fixture had empty pick list, now guarded). Changed-path 6 files / 40 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0.
- [x] QA full suite: existing fixtures updated for the new invariant (`retryRunBudget` picks, `leanContext` picks, `seatScopeCriticFailover` classic picks, `guardedZeroPickShortCircuit` expects critic skipped with verdict_v1 off); morning_judge runs exempt from the no-pick skip because their critic audits seat readings. Changed-path 11 files / 70 tests pass; full `test:unit` 3,397 passed / 24 failed / 6 skipped (all pre-existing baseline failures: 20 stale repro/shadow failures, baseline-failing `dossierCoverageGaps` and `morning/gameBlackboard`, plus load-sensitive `marketFullSlate` L40/L59); `test:portable`, `test:simulation`, `test:dist`, `test:cli`, `test:server` all exit 0.
- [x] Scribe/Git Master: task.md updated; commit, push branch, open one PR against `main` titled `fix: critic ordering and scoped prompt budget`; no merge, deploy, flag/env change, migration, Qdrant write, or provider call.

---

## **[Proposer Failover and Groq Schema | 2026-12-27 | `fix/proposer-failover-groq-schema`]**
Base: `origin/main` `5ebd9b3` (#503). Live run `wf-1798331966342`: a2 made 22 attempts / 14 timeouts across groq, nvidia, openrouter; Groq rejected scorecard `json_schema` 3 times; nvidia super truncated at `max_tokens`; nvidia lightning hit `slot_wait_timeout`.
- [x] Architect: root cause = nested schema objects lacked `additionalProperties:false`; a2 fallback order put nvidia super first and had no hard per-page attempt cap; schema rejections were retried like generic failures.
- [x] Codesmith: `scorecard.ts` adds `additionalProperties:false` to every object node in `buildScorecardResponseSchema` (root, `picks.items`, `parlay`, `row_risks.items`). `seatChainPolicy.ts` adds `SEAT_PAGE_ATTEMPT_BUDGET = 3` and run-scoped `markProviderSchemaRejected` / `isProviderSchemaRejected` / `getProviderSchemaRejectionReason`; a2 market chain order is groq -> nvidia lightning -> openrouter/free -> nvidia super (non-market keeps nvidia lightning -> groq -> openrouter/free -> nvidia super). `agent.ts` uses a shared page budget, increments per attempt, skips schema-rejected providers, parks the provider/target once with one `Schema Rejected Provider Parked` log, keeps max_tokens park-and-next-model, and reports `seat_page_attempt_budget_exhausted` with failure reasons. `callExecutor.ts` enforces the shared budget across adapter retries. `analystExecution.ts` passes one budget per seat page across failover targets, skips schema-rejected providers, caps target runs, and logs/reports the give-up reason. No timeout, thinking, token-cap, env/flag, migration, Qdrant, roster or `seatScope.ts` change.
- [x] QA: new `src/swarm/engine/proposerFailoverBudget.test.ts` (4 tests: schema rejection fatal + logged once/skipped next page; adapter retry max once on schema rejection; max_tokens moves to next model; total attempts capped at 3 with give-up reason); `scorecard.test.ts` walks all schema variants asserting every object node has `additionalProperties:false`; updated `analystThinkingBudget.test.ts` chain-order expectations.
- [x] Checks: `npx tsc --noEmit` exit 0; `npm run lint` exit 0; changed-path tests pass; full unit results recorded below.
- [ ] Not done: live provider run, merge, deploy, env/flag change, migration, Qdrant write.

---

## **[Verified Flag on Clean Seat-Scoped Pass | 2026-12-27 | `fix/verified-flag-clean-pass`]**
Base: `main` `0b378f4` (#504). Live run `wf-1798333125655`: complete seat-scoped run with picks R26/R38/R46 returned no `verified` field and logged false `verification_rejected` warnings.
- [x] Architect: seat-scoped branch (`runSeatScopedSynthesis`) bypassed `runDeepAnalysisVerification` and returned no verification status; index `repairedCleanPass` required `workflowLifecycleResult.success === true`, so clean seat-scoped picks fell through as unverified/rejected while reconcile defaulted `verificationApproved: false`.
- [x] Codesmith: `seatScope.ts` now sets `verified:true`, `criticApproved`, and a detailed `verification` object for seat-scoped critic+manager passes; no-leg/no-critic and guarded zero-pick skips set `verified:false` plus explicit `verificationSkipped`/`verificationSkipReason` and `verification.skipped/skipReason/detail`; index emits `Deep Verification Passed`/`Skipped`, uses finalAnalysis verification state in `repairedCleanPass`/reconcile options, and marks remaining non-morning runs with no verification status as skipped (`deep_analysis_disabled` / `deep_verification_not_run`). `criticAudit.ts` adds `verification_skipped` reconcile reason and does not classify skipped passes as `verification_rejected`; `verificationPipeline.ts` adds verification detail and skip-aware reconcile options. No runtime flag/env/migration/Qdrant/provider change.
- [x] QA: new `src/swarm/engine/seatScopeVerification.test.ts` (3 tests: clean seat-scoped pass verified true + detail + no verification_rejected warning; skipped seat-scoped pass verified false + skip reason + no verification_rejected warning; genuine rejection logs verification_rejected once). Changed-path/related suites pass (criticIntegrity, guarded zero-pick, scorecardMode, seatScope, criticAudit surviving-leg, criticOrdering); `npx tsc --noEmit` exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff); full `npm run test:unit` 3,410 passed / 22 failed / 6 skipped, all failures are pre-existing baseline (20 stale repro/shadow, `dossierCoverageGaps`, `morning/gameBlackboard`; load-sensitive `marketFullSlate` passed this run).
- [ ] Not done: live run, merge, deploy, env/flag change, migration, Qdrant write.

---

## **[A2 Page Packing and Seat Wall Clock | 2026-12-27 | `fix/a2-page-packing-seat-wall-clock`]**
Base: `origin/main` `2606a4d` (#506). Live run `wf-1798335826765` (4 games, 433.2s): a2 ran 4 pages of 1 game, failed over all 4 pages, exhausted its page attempt budget, and logged handled degradation as `[Analyst Fatal Error]`.
- [x] Architect: `analystExecution.ts` accepted the first candidate plan (full system instruction) even when it only fit 1 game per page; a compact/capped plan fit more games. Pages also ran concurrently so provider parks from earlier pages were invisible to later pages, and there was no per-seat wall clock cap or handled-degradation log split.
- [x] Codesmith: `analystExecution.ts` ranks system/lesson candidates by packed games per page (fast relaxed plan) and enforces the strict provider char/token budget only on candidates that can beat the best page count; plans execute sequentially so parked providers are skipped on later pages; adds `SEAT_WALL_CLOCK_BUDGET_MS=300_000` per-seat wall clock with `seat_wall_clock_budget_exhausted` reason, abort signal, deadline passed to `seatToolLoop.ts`, and once-per-seat `[Seat Degraded]` warning (seat/page/reason) instead of fatal logging; keeps `[Analyst Fatal Error]` only for non-handled errors. `promptFitPolicy.ts` keeps every game/row/full dossier and reduces the expensive token-trim range re-search frequency. `seatChainPolicy.ts` explicitly applies the two-failure park rule to timeout/limiter-skip (`slot_wait_timeout`, `call_timeout`) failures. `agent.ts` marks recorded target failures so the page failover layer does not double-count one attempt. No runtime flag/env/migration/Qdrant/provider roster/thinking/token-cap change.
- [x] QA: new `src/swarm/engine/a2PagePackingAndSeatWallClock.test.ts` (5 tests): 4-game rich dossier packs in 1-2 full pages with all games/rows/dossiers; `call_timeout` and `slot_wait_timeout` providers park after two failures and are skipped on later pages; per-seat wall clock stops the seat in-flight and reports `seat_wall_clock_budget_exhausted` with seat/page/reason; handled seat budget degradation logs one `[Seat Degraded]` warning with seat/page/reason and never `[Analyst Fatal Error]`.
- [x] Checks: `npx tsc --noEmit` exit 0; `npm run lint` exit 0; changed-path tests pass (a2PagePackingAndSeatWallClock, l87FullSlatePaging, promptFitPolicy, seatChainPolicy, lessonWholeText, proposerFailoverBudget, fullBoardAllSeats, marketFullSlate, criticPromptBudget: 9 files / 93 tests); `node scripts/generate-architecture-map.mjs` exit 0 (no map diff); full `npm run test:unit` 3,416 passed / 22 failed / 6 skipped, all 22 are the pre-existing baseline failures (20 stale repro/shadow, `dossierCoverageGaps`, `morning/gameBlackboard`).
- [ ] Not done: live provider run, merge, deploy, env/flag change, migration, Qdrant write.

---

## **[False picks_not_critic_approved Warning | 2026-12-27 | `fix/false-picks-not-critic-approved-warning`]**
Base: `origin/main` `e530418` (#507). Live runs `wf-1798339231667` and `wf-1798338974316` had clean seat-scoped 3-leg passes (`verified:true`, `verification.success:true`, `criticApproved:true`) but logged a false `[ManagerReconcile] WARN ... reasonCode=picks_not_critic_approved`.
- [x] Architect: seat-scoped critic review legs were not added to `stage2CriticApprovedRows`, so reconcile saw no critic-approved set; `explainManagerReconcileReason` classified any pick without an allowlist as `picks_not_critic_approved`, and `warnManagerReconcileMismatch` warned on benign pick hydration/verdict normalization even when the manager verdict and accepted picks already matched verification.
- [x] Codesmith: `src/swarm/engine/index.ts` records seat-scoped critic-reviewed rows in `stage2CriticApprovedRows`. `src/swarm/tools/criticAudit.ts` adds one normalized pick-key space (row id, leg id, game/event id + selection) for accepted picks and critic-approved picks; `picks_not_critic_approved` fires when an accepted pick is outside the critic-approved set; zero accepted picks classify as `no_accepted_picks`; `warnManagerReconcileMismatch` suppresses the false warn on clean verified approved passes whose pick set is unchanged. No runtime flag/env/migration/Qdrant/roster/thinking/token-cap change.
- [x] QA: added regressions in `src/swarm/tools/criticAudit.survivingLeg.test.ts` for clean verified approved pass (no `picks_not_critic_approved` warn), unapproved pick (warns once with `picks_not_critic_approved`), and verified zero-pick pass (`no_accepted_picks`, not pick mismatch); strengthened clean seat-scoped test in `src/swarm/engine/seatScopeVerification.test.ts`.
- [x] Checks: changed-path tests 2 files / 33 tests pass; `npx tsc --noEmit` exit 0; `npm run lint` exit 0; `node scripts/generate-architecture-map.mjs` exit 0 (no map diff); full `npm run test:unit` 3,419 passed / 22 failed / 6 skipped, all 22 are the pre-existing baseline failures (20 stale repro/shadow, `dossierCoverageGaps`, `morning/gameBlackboard`).
- [ ] Not done: live provider run, merge, deploy, env/flag change, migration, Qdrant write.

---

## **[Page Size Against Smallest Provider Limit | 2026-12-27 | `fix/page-size-smallest-provider-limit`]**
Base: `main` `22733c7b` (#508). Shadow a2 locked NO_PLAY `all_providers_exhausted` with `content_pages=1 max_page_chars=29202`, above every provider cap; page fitting targeted only the primary and reused an over-cap fallback page across backups.
- [x] Architect: `promptFitPolicy.ts` gains `resolveSeatChainFitBounds` (smallest char/token limit in the chain); `fitSeatContent` accepts `providers`/`bounds`, retries paging at tighter char budgets for token overflow, pages analyst slate after dropping an unsplittable lesson block, and never hands an over-cap analyst page to failover.
- [x] Codesmith: shadow `fitProposerSeatContent` fits against the full proposer chain; `runShadowSwarm` passes primary + fallback providers and re-fits analyst backups per provider when unchanged pages do not fit; `analystExecution.ts` sizes paged analyst plans against the smallest provider in the failover chain; paged scorecard merge keeps all parlay rows. Provider caps (28k/22k/5.6k), roster and thinking stay unchanged.
- [x] QA: added `scripts/shadow-swarm/pageSizeChainFit.test.ts` for exact 29,202-char 4-game split under 5,600, no all-providers-unfit over-cap lock, and lessons-only trim keeping all games/rows; updated stale huge-lesson shadow expectations and limiter fixtures. `npx tsc --noEmit` exit 0; `npm run lint` exit 0; architecture map exit 0 (no diff); shadow `seatModelFit` 21 passed / 1 pre-existing baseline timeout failure; new + engine paging tests pass (3 files / 12 tests).
- [x] QA full suite: `npm run test:unit` 3,422 passed / 22 failed / 6 skipped; all 22 are the pre-existing baseline failures (20 stale repro/shadow, `dossierCoverageGaps`, `morning/gameBlackboard`).
- [ ] Not done yet: commit/PR merge by Tyler, then live 4-game fresh-odds proof of #508 and page fit.

---

## **[Groq Scorecard Schema Required | 2026-12-28 | `fix/scorecard-schema-required`]**
Base: `origin/main` `3c81936` (#513). Live run TPS `67b76e68`: Groq returned HTTP 400 `invalid JSON schema: required is required` on a1 page 1/5.
- [x] Architect: `buildScorecardResponseSchema` only listed every property in `required` when `includeLimits` (primarily Groq) was set; a scorecard schema built for a non-Groq primary and reused on a Groq fallback had subset `required` arrays, so Groq strict structured outputs rejected it.
- [x] Codesmith: every object node in `buildScorecardResponseSchema` now always sets `required` to all of its property keys; `includeLimits` only controls `maxLength`/`maxItems`. Property shape is unchanged. Updated the architecture map note.
- [x] QA: updated the Groq strict schema test to cover limit and non-limit schemas; added a provider-request regression test for Groq, NVIDIA, OpenRouter, Cloudflare, Cohere and Gemini that asserts `required` exists and lists every property on every object node, and that the Groq schema shape passes the strict validator. `npm run lint` exit 0; targeted engine tests 44 passed; providers + proposer tests 280 passed; shadow-swarm suite 160 passed, only the 2 known baseline failures (`seatModelFit` timeout, `shadowSwarm` maxTokens).
- [ ] Not done: merge, deploy, live run. Read-only slate-date report delivered; no date logic change.
