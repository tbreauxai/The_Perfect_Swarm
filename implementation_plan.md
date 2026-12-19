# L87 — Full-slate Paging & Analyst-Failure Guard Plan

## Goal
1. Make full-slate paging cover large slates up to `MAX_SLATE_EVENTS = 64`, remove the 28-game ceiling (4 pages × 7 games), keep per-call provider budgets, existing truncation refusal, and bounded work/run deadlines.
2. Make the fail-closed critic guard report critic degradation only when the critic seat failed/degraded; when analysts fail and the critic is ok, log/report the analyst cause and keep fail-closed NO PLAY.

## Base / Branch
- Base: `main` `b391bb72` (PR #371 merged)
- Branch: `fix/l87-full-slate-paging-critic-guard`
- PR: #372 https://github.com/tbreauxai/The_Perfect_Swarm/pull/372 (open, do not merge)

## Root Causes
- `FULL_SLATE_PAGE_MAX_CALLS = 4`: `planFullSlatePages` maxPages 4 × default 7 games/page = 28 games. A 37-game slate has no valid plan; both analyst seats throw `Full-slate paging required but no valid page plan fit provider budget; refusing truncated single-prompt fallback.` before provider calls. 64 games needs 10 pages.
- When both analysts fail and the critic seat returns ok: `clusterPipeline` produces only a critic report; `allPlaceholderOrDataRequest` builds the placeholder final analysis; scorecard `blackboard.critic` is never set by `executeScorecardSynthesis`, so `index.ts` sets `stage2CriticAuditFailed = true` in the `else if (deepAnalysisRequested)` branch. The guard sees `criticUnavailable` true and logs `Risk Critic failed or is degraded (critic); failing closed with NO PLAY.` even though the critic scorecard is parsed/ok.

## Changes
1. `src/swarm/engine/fullSlatePaging.ts`
   - `FULL_SLATE_PAGE_MAX_CALLS = Math.ceil(MAX_SLATE_EVENTS / 7)` = 10 (import `MAX_SLATE_EVENTS` from `../contract/wireContract.ts`). Default `maxGamesPerPage` stays 7: 37 -> 6 pages, 64 -> 10 pages.
   - Keep per-page `maxPromptChars`/`maxInputTokens` checks and truncation refusal (`formatted.truncated`/partial sections return null); keep total-token trimming/fallback behavior already used by `analystExecution`.
   - Fix page-label fit validation for two-digit page totals (`Full Slate Part 10/10`): validate candidates with a two-digit placeholder label when needed; retry strict validation if a found plan has 10+ pages.
   - No run deadline/seat budget changes.
2. `src/swarm/engine/index.ts`
   - Stage-2 scorecard critic check: if `blackboard.critic` is absent but `blackboard.scorecards` has a parsed critic scorecard (critic ran as a seat), treat the critic as ok (approve/blanket-veto handling) instead of setting `stage2CriticAuditFailed = true`.
   - Final guard: compute degraded analyst labels and non-critic final reports; define `criticSeatOk = criticParsed && !scCriticUnavailable && degradedCriticLabels.length === 0 && workflowLifecycleResult?.criticAuditFailed !== true && !stage2CriticAuditFailed`; define `analystUnavailable = finalNonCriticReports.length === 0 && degradedAnalystLabels.length > 0 && criticSeatOk`.
   - When `analystUnavailable`: keep fail-closed NO PLAY (`picks: []`, `pass: true`, `status: 'no_play'`, `wageringPass: true`, `criticApproved: false`, NO PLAY title/reason/summary/analysis), include failed seat labels and last analyst error, mark partial if needed, delete stale critic-unavailable fields, and emit event `Analyst Failure — Fail Closed (NO PLAY)` with analyst cause. Do not emit the critic-degraded message/event. Critic failure path unchanged.
3. Regression tests
   - New `src/swarm/engine/l87FullSlatePaging.test.ts`: uses a live-shape fixture (6 rows/game; 37 games = 222 rows; 64 games = 384 rows); asserts planner plan covers all games and each page fits seat budget/truncation refusal; executes a Groq scorecard analyst and asserts all games reach analyst calls exactly once, dossier coverage complete, and visibility reports page count/game count; asserts 37 -> 6 pages [7,7,7,7,7,2] and 64 -> 10 pages [7×9,1].
   - `src/swarm/engine/criticIntegrity.integration.test.ts`: both analyst providers throw the full-slate paging error, critic returns ok scorecard; assert partial NO PLAY, analyst cause in final reason/event, no `Risk Critic failed or is degraded` prompt/event, `criticStatus` not unavailable.

## Checks
- [x] `npx tsc --noEmit`
- [x] Focused tests: new L87 + `criticIntegrity.integration.test.ts` 2 files / 16 tests pass; full unit includes `marketFullSlate.test.ts`, `partialResult.test.ts`
- [x] `npm run test:unit` — 367 files, 2,851 passed, 6 skipped
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs`

## Results
- 37-event slate (222 rows): 6 pages, per-page games `[7,7,7,7,7,2]`.
- 64-event slate (384 rows): 10 pages, per-page games `[7,7,7,7,7,7,7,7,7,1]`.
- Both plans cover every game with full dossier, zero truncation, and reach mocked Groq analyst calls with all row IDs.

## Assumptions
- 37-event live request uses scorecard/full-slate paging path with Groq/Gemini seats; page count 6 at 7 games/page is the reported default plan.
- Removing total-TPM cap relaxation is not requested; existing `analystExecution` relaxTotalTokens fallback remains for slates whose total page tokens exceed the per-minute cap.
- No live/staging run is available in this workspace; route/workflow regression uses mocked providers.
