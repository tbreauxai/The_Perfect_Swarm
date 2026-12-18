# L75 — Separate team form from pick correctness in morning history

Base: `main` `f79245fd` (L84 PR #365 merged).
Branch: `fix/l75-team-history-form`.

## Stage 1 — Architect
- [x] Verify base `f79245fd`, create branch, and trace team history in `src/swarm/morning/supabase.ts`.
- [x] Found `wins`/`losses` read `result.outcome` (prediction correctness after F1), while team actual performance lives in scores/margin/home_win; Brier/margin error and model notes were mixed into the same `Team Calibration History` block.
- [x] Planned separate `teamHistory` (team performance: W/L/P, avg margin, team notes) and `pickCorrectness` (prediction outcome W/L/P, Brier, margin error, pick notes); update formatted block and blackboard fallback.

## Stage 2 — Codesmith
- [x] Split `PregameLearningContext` into `teamHistory` and `pickCorrectness`.
- [x] Compute team form from team performance only (home/away perspective); compute pick correctness from `result.outcome` and calibration metrics only.
- [x] Keep team form and pick correctness isolated when one signal is missing; update formatting and blackboard fallback.
- [x] Add regression tests for both pollution directions.
- [x] Update queue entry and walkthrough.

## Stage 3 — QA Engineer
- [x] Run tsc, focused tests, full unit tests, build: all pass.

## Stage 4 — Scribe
- [x] Update `task.md`, `implementation_plan.md`, `walkthrough.md`, `plans/fix-queues.md`.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #366 against `main` `f79245fd`; do not merge.
