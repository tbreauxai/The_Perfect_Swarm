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

# Mainline Record (merged from 302bd953)

# Shadow CLV/Odds Parity with DuelOdds — Structural Audit Item 4

No schema, Qdrant, env, or flag changes.

- [x] Architect: compared TPS `scripts/shadow-swarm/grade.ts` computeClv + `daily.ts` odds helpers with DuelOdds `src/math/clv.ts` `clvPct` + `src/math/odds.ts`; found raw implied-points CLV, one-sided close requirement, rounded decimal, push/void CLV samples, missing stake crash
- [x] Codesmith: added `scripts/shadow-swarm/gradingMath.ts` (pinned DuelOdds formulas, Shin devig, stake-return percent `clvPct`); wired `daily.ts` conversions and `grade.ts` CLV to it; added two-way close inputs (`closingOddsOther`), `void` result, null CLV for push/void, finite stake fallback
- [x] Codesmith: added `scripts/shadow-swarm/clvParity.test.ts` with pinned DuelOdds reference copy and regression note; updated `dailyLoop.test.ts` fixtures for two-way close
- [x] QA: `npx vitest run scripts/shadow-swarm` 4 files / 41 tests PASS (clvParity 6); `npx tsc --noEmit` exit 0; `npm run test:unit` 374 files / 2889 passed / 6 skipped; `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0
- [x] Git Master: branch `test/shadow-clv-odds-parity`, commit `6dc4283` pushed; PR **#380** opened against `The_Perfect_Swarm` main; Jarvis structural audit plan updated
