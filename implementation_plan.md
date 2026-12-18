# L75 Implementation Plan — Separate team form and pick correctness

## Goal
Stop `morning/supabase.ts` team history from mixing pick correctness with team form. Compute team form from team performance, track pick correctness separately, and prevent either signal from polluting the other. Add regression tests for both cases, run checks, and open an unmerged PR against `main` `f79245fd`.

## Base / Branch
- Base: `main` `f79245fd`
- Branch: `fix/l75-team-history-form`
- PR: #366 (https://github.com/tbreauxai/The_Perfect_Swarm/pull/366), open, do not merge

## Root Cause
`fetchPregameLearningContext` built one `teamHistory` block from settled `game_judgments` rows:
- `wins`/`losses` came from `r.result.outcome`, which after F1 holds **prediction correctness**, not the team's actual win/loss.
- Actual team performance (`home_score`/`away_score`, `result.margin`, `result.home_win`) was used only for model margin error, not team form.
- `avgBrier`, `meanSpreadErrorHomePerspective`, and model notes (`P(Home)`, projected margin, pick outcome, Brier) were presented together with team W/L under `Team Calibration History`, mixing model accuracy with team form.

## Design
1. `src/swarm/morning/supabase.ts`
   - Add `TeamFormHistory` (`sampleCount`, `wins`, `losses`, `pushes`, `avgMargin`, `recentNotes`) and `PickCorrectnessHistory` (`sampleCount`, `wins`, `losses`, `pushes`, `avgBrier`, `meanSpreadErrorHomePerspective`, `recentNotes`).
   - `PregameLearningContext` now has `teamHistory` and `pickCorrectness`.
   - Helpers:
     - `storedHomeMargin(result)` from scores or margin.
     - `teamPerformanceFromStoredResult(result, targetIsHome)` from scores/margin/home_win only; never reads `result.outcome`.
     - `pickCorrectnessFromStoredResult(result)` from `result.outcome` only; never reads team scores/home_win.
   - Resolve whether the matched team was home or away in each historical row; compute team outcome/margin from that perspective.
   - Team form only counts rows with team performance; pick correctness only counts rows with prediction correctness or calibration metrics.
   - Format separate blocks: `Team Form History (...)` and `Model Pick Correctness (...)`.
2. `src/swarm/morning/index.ts`: initialize `pickCorrectness: null`.
3. `src/swarm/morning/gameBlackboard.ts`: fallback facts split into `pregame_team_form` and `pregame_pick_correctness`.
4. Tests: `src/swarm/morning/learningLoop.test.ts` covers pick correctness not polluting team form (team wins/losses differ from pick outcomes), team performance not polluting pick correctness, and pick-only rows not polluting team form; existing test updated for corrected team W/L.

## Not Changed
- `hydrateCalibrationFromSupabase`, L84 morning seat ordering/precheck, L85 Cohere schema.
- No paid models/tiers, verdict format, Supabase schema, or Qdrant data changes.

## Checks
- `npx tsc --noEmit` — pass.
- Focused tests (6 files, 44 tests) — pass.
- `npm run test:unit` — 364 files, 2,823 passed / 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — no diff.
