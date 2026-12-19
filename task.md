# L89 — Deterministic hard-game follow-up

Base: `main` `1bc2f55e` (L88 merged, PR #373).
Branch: `fix/l89-deterministic-hard-game-followup`.

## Stage 1 — Architect
- [x] Fetched latest main `1bc2f55e`; created branch.
- [x] Located path: `src/swarm/engine/seatToolLoop.ts` `hardGameFollowUpRound`; map computed by `detectHardGames()` in `src/swarm/engine/hardGameFollowup.ts`.
- [x] Confirmed extra LLM call: `runAgentWithDeadline(followUpPrompt, buildToolsConfig(followUpNativeTools))` with `HARD GAME FOLLOW-UP` prompt asking model to pick up to 2 tools; parsed calls filtered to `followUpToolsByGame`/hard games then executed.
- [x] Contract: execute deterministic map calls directly, same 2-call cap/market parameters/tool timeouts/result shape, no other seat/routing/budget changes; O18 anti-pass untouched.

## Stage 2 — Codesmith
- [x] `src/swarm/engine/seatToolLoop.ts`: replaced LLM follow-up selection with deterministic calls from `assessment.followUpToolsByGame` (only games tried in first round, round-robin across hard games, registry-checked, market_type via `resolvePrefetchMarketType` default `all`, cap `HARD_GAME_FOLLOWUP_MAX_CALLS`, `executeCalls` extraCap 2); removed `HARD GAME FOLLOW-UP` LLM prompt/parse, `normalizeKeyFactTool` import, `hardGameFollowUpRan` round bump; strict/morning guards, error handling, tool timeout, and O18 anti-pass unchanged.
- [x] `src/swarm/engine/hardGameFollowup.test.ts`: updated fixtures for exact deterministic tools/no LLM call, cap at 2, prefetch seat 1 LLM call with same tools/evidence/picks; added cap test and multi-hard-game round-robin coverage test.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` — exit 0.
- [x] Focused tests — hardGameFollowup 10, seatToolLoop 22 (incl. O18 anti-pass/morning checks), criticAuditPicks 7, runNov20i 5: 44 pass.
- [x] `npm run test:unit` — 368 files, 2,859 passed, 6 skipped (first run exposed 2 regressions: fixed budget-skipped follow-up and multi-hard-game coverage).
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0 (no tracked diff).

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit `48a5a02`, push `fix/l89-deterministic-hard-game-followup`, open PR #374 against main; not merged.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/374
