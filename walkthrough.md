# L87 Full-Slate Paging & Analyst-Failure Guard Walkthrough

## Root Cause
- `FULL_SLATE_PAGE_MAX_CALLS = 4` in `src/swarm/engine/fullSlatePaging.ts` capped a plan at 4 pages × 7 games per page = 28 games. A 37-game slate had no valid plan, so `planFullSlatePages` returned `null` and both analyst seats failed at `src/swarm/engine/analystExecution.ts:1868` with `Full-slate paging required but no valid page plan fit provider budget; refusing truncated single-prompt fallback.` before any provider prompt.
- When both analysts failed and the Risk Critic returned an ok scorecard, the critic seat report landed in `blackboard.scorecards` but `blackboard.critic` was never set. `index.ts` hit the stage-2 `else if (deepAnalysisRequested)` branch, set `stage2CriticAuditFailed = true`, and the final guard emitted `Risk Critic failed or is degraded (critic); failing closed with NO PLAY.` instead of the analyst cause.

## Changes
- **`src/swarm/engine/fullSlatePaging.ts`**
  - `FULL_SLATE_PAGE_MAX_CALLS = Math.ceil(MAX_SLATE_EVENTS / 7)` = 10 (imports `MAX_SLATE_EVENTS = 64` from wire contract). Default 7 games/page retained.
  - Added two-digit page-label validation for 10-page plans (`Full Slate Part 10/10`) with strict retry if a found plan reaches 10 pages; one-digit label path unchanged.
  - Kept per-page char/token budgets, truncation refusal, total-token trimming, and bounded backtracking.
- **`src/swarm/engine/index.ts`**
  - Stage-2 scorecard check treats a parsed critic scorecard in `blackboard.scorecards` as a healthy critic (approval/blanket-veto handling) instead of `stage2CriticAuditFailed`.
  - Final guard computes `criticSeatOk`, degraded analyst labels, and non-critic final reports; when all analysts failed and the critic is parsed/healthy, emits fail-closed NO PLAY fields (`picks: []`, `pass: true`, `status: 'no_play'`, `wageringPass: true`, `criticApproved: false`, NO PLAY title/reason/summary/analysis), removes stale critic-unavailable fields, includes failed seat labels and the last analyst error, emits `Analyst Failure — Fail Closed (NO PLAY)`, and marks the run partial via `analystIntegrityUnavailable`. Critic failure/degradation path is unchanged.
- **`src/swarm/engine/l87FullSlatePaging.test.ts`** (new)
  - Pins `FULL_SLATE_PAGE_MAX_CALLS = 10`.
  - 37-event / 222-row slate: direct plan covers all 37 in 6 pages `[7,7,7,7,7,2]`, zero truncation, all pages within Groq budget; Groq scorecard analyst reaches 6 calls, each game appears once with its dossier, all 222 row IDs visible, `fullSlateParts: 6`, `fullSlateGames: 37`.
  - 64-event / 384-row slate: direct plan covers all 64 in 10 pages `[7,7,7,7,7,7,7,7,7,1]`, zero truncation; Groq scorecard analyst reaches 10 calls with all 64 games/dossiers and 384 rows.
  - Oversized single-page floor still returns `null` (truncation refusal).
- **`src/swarm/engine/criticIntegrity.integration.test.ts`**
  - Added L87 test: both analysts throw the paging error, critic returns ok scorecard; expects partial NO PLAY with analyst-cause reason (`Analyst seats failed (a1, a2)... Full-slate paging required...`), `Analyst Failure — Fail Closed (NO PLAY)` event, no `Risk Critic failed or is degraded` event/prompt, no `Critic Unavailable` event, `criticStatus`/`criticUnavailable` not set, `analystUnavailable: true`.

## 37-Event Page Plan
- Page count: **6**
- Per-page sizes (games): **[7, 7, 7, 7, 7, 2]** (222 rows, 6 rows/game)
- 64-event plan: **10** pages, sizes **[7, 7, 7, 7, 7, 7, 7, 7, 7, 1]** (384 rows)

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused suites (`l87FullSlatePaging.test.ts`, `criticIntegrity.integration.test.ts`) — 2 files / 16 tests pass after final edit; full unit suite includes `marketFullSlate.test.ts` and `partialResult.test.ts` (all pass).
- `npm run test:unit` — 367 files, 2,851 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (no tracked diff).

## Not Changed
- Run deadlines (240 s), seat deadlines/budgets, per-call provider token/char budgets, truncation refusal, explicit retrieval envelope cap (20 events), verdict format, paid tiers/models, DuelOdds proxy (not in repository).
- No live staging/production request was sent in this workspace.

## PR
- #372 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/372 (open against `main` `b391bb72`, branch `fix/l87-full-slate-paging-critic-guard`; do not merge).
