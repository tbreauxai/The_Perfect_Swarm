# L76 Implementation Plan — Learning/morning eval and live-verify coverage

## Goal
Close the evaluation and live-verification coverage gap for learning/morning paths in `tests/eval/fixtures/duelodds.json` and `scripts/live-verify/checks.ts`; add regression tests, run checks, and open an unmerged PR against `main` `263b6b67`.

## Base / Branch
- Base: `main` `263b6b67`
- Branch: `fix/l76-learning-morning-eval`
- PR: #367 (https://github.com/tbreauxai/The_Perfect_Swarm/pull/367), open, do not merge

## Root Cause
- `tests/eval/fixtures/duelodds.json` + `src/swarm/eval/accuracyEval.ts` only covered triage/dossier replay, recorded manager digests, and the `verdict_v1` output contract. They had no deterministic probe for the morning pregame learning block (`fetchPregameLearningContext`, L75 team form vs pick correctness) or morning/learning calibration outcome helpers.
- `scripts/live-verify` only ran interactive `/stream` fixtures and checked stream behavior. It had no live read-only probe for learning endpoints (`/calibrate`, `/cortex/diagnostics`) or morning readiness (`/apps/self/profile`, `/capabilities`).
- No `Jarvis/` folder is present in this workspace; the queue had no L76 entry.

## Design
1. `src/swarm/eval/accuracyEval.ts`
   - Export `EVAL_LEARNING_MORNING_CONTRACT` pinning morning prompt/block labels, line steam, team form, pick correctness, calibration outcomes, and team margins.
   - Add `LearningPathProbe` (`morning_context`, `morning_calibration`) and `expect.learningPath` cases.
   - `morning_context` probe calls `fetchPregameLearningContext` with a local fetch stub: verifies line steam, team form from actual performance, pick correctness/calibration separately, separation of notes/blocks, and L75 anti-pollution.
   - `morning_calibration` probe exercises `calibrationOutcomeFromStoredResult`, `teamPerformanceFromStoredResult`, and `pickCorrectnessFromStoredResult` for scores/home_win vs prediction outcome, pushes, and missing-signal isolation.
   - Export `runLearningPathProbe` so tests can prove drift fails.
2. `tests/eval/fixtures/duelodds.json`: add `duelodds-morning-pregame-learning-context` and `duelodds-learning-calibration-outcomes` cases with `learningPath` expectations.
3. `scripts/live-verify/serviceProbes.ts`: add read-only probes:
   - `GET /calibrate` -> `currentWeights` object + numeric `totalGradedOutcomes >= 0`.
   - `GET /cortex/diagnostics` -> `learningTelemetry.calibration`, `seatAccuracy` array, `brierTrend` array.
   - `GET /apps/self/profile` -> `profile.capabilities.morning === true`.
   - `GET /capabilities` -> `features.morningV2 === true` and `POST /api/swarm/morning` listed.
   - Redact secrets from errors; no writes/morning execution.
4. `scripts/live-verify/checks.ts`: add `L76` check consuming `learningMorning` probe summary, with quick-mode path rules for morning/learning source files.
5. `scripts/live-verify/run.ts`: run learning/morning probes when `L76` selected; include in report/CheckInput.
6. README: document 11 checks, L76 row, read-only probes, quick path mapping.
7. Tests: add eval fixture/contract/drift tests; add service probe success/failure/redaction tests; add L76 check pass/fail/quick path tests.

## Not Changed
- App runtime behavior, provider rosters, Supabase/Qdrant writes, live stream fixtures, paid tiers, verdict format.
- No morning POST execution in live-verify.

## Checks
- `npx tsc --noEmit` — pass.
- Focused tests (3 files, 32 tests) — pass.
- `npm run eval:accuracy` — 2/2 ainvestor + 6/6 duelodds pass; gate ok.
- `npm run test:unit` — 365 files, 2,830 passed / 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — no diff.
