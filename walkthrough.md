# L75 Walkthrough — Separate team form from pick correctness

## Summary
`fetchPregameLearningContext` in `src/swarm/morning/supabase.ts` mixed two signals in one `teamHistory` block:
- Team W/L came from `result.outcome`, which after F1 records model **prediction correctness**.
- Team performance data (`home_score`, `away_score`, `margin`, `home_win`) was not used for team form.
- Model calibration (`avgBrier`, mean home-perspective margin error) and model pick notes were shown under `Team Calibration History`.

## Changes
- **`src/swarm/morning/supabase.ts`**
  - Added separate `TeamFormHistory` and `PickCorrectnessHistory` types; `PregameLearningContext` now includes `teamHistory` and `pickCorrectness`.
  - Team form uses only actual team performance (`home_score`/`away_score`, `margin`, `home_win`) from the target team's home/away perspective. It never reads `result.outcome`.
  - Pick correctness uses only `result.outcome` for pick W/L/P, plus `brier` and projected/actual home margin error. It never derives pick wins/losses from team scores or `home_win`.
  - Each signal counts only rows that contain its own data: missing team performance leaves `teamHistory` null; missing pick outcome/calibration leaves `pickCorrectness` null.
  - Recent notes and prompt output are separated into `Team Form History (...)` and `Model Pick Correctness (...)`; existing header remains `[SUPABASE LIVE MARKET STEAM & TEAM CALIBRATION HISTORY]`.
- **`src/swarm/morning/index.ts`**
  - Initializes `pickCorrectness: null` in the empty pregame context.
- **`src/swarm/morning/gameBlackboard.ts`**
  - Fallback blackboard facts are split into `pregame_team_form` (sample/W/L/P/avg margin/team notes) and `pregame_pick_correctness` (sample/W/L/P/Brier/margin error/pick notes).
- **`src/swarm/morning/learningLoop.test.ts`**
  - Added L75 regression test: a winning pick with an actual team loss (and a losing pick with an actual team win) leaves team form at 1W-1L instead of following pick correctness; pick correctness stays 1W-1L with its own notes/metrics.
  - Added L75 regression test: a team-performance-only row (no `outcome`, no calibration fields) populates team form and leaves pick correctness null; a pick-only row (`outcome` with no scores/margin/`home_win`) populates pick correctness and leaves team form null.
  - Existing history test now also asserts separate `pickCorrectness` counts and the two prompt sections.
- **`plans/fix-queues.md`**: added L75 entry.
- **`task.md` / `implementation_plan.md`**: updated for L75.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (`learningLoop.test.ts`, `gameBlackboard.test.ts`, `evidencePlan.test.ts`, `gameContext.test.ts`, `judgmentV2Learning.test.ts`, `onDemandPull.test.ts`) — 6 files / 44 tests pass.
- `npm run test:unit` — 364 files passed; 2,823 tests passed, 6 skipped.
- `npm run build` — pass; swarm TypeScript declarations generated.
- `node scripts/generate-architecture-map.mjs` — no diff.

## Not Changed
- `hydrateCalibrationFromSupabase` / `calibrationOutcomeFromStoredResult` behavior.
- L84 morning seat ordering/precheck, L85 Cohere schema.
- No paid models/tiers, verdict format, Supabase schema, or Qdrant data changes.

## PR
#366 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/366 (open, against `main` `f79245fd`, branch `fix/l75-team-history-form`; do not merge).
