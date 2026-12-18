# L76 Walkthrough — Learning/morning eval and live-verify coverage

## Root Cause
- `tests/eval/fixtures/duelodds.json` and `src/swarm/eval/accuracyEval.ts` covered triage replay, recorded manager digests, and the `verdict_v1` output contract, but had no deterministic probe for morning pregame learning context (L75 team form vs pick correctness) or morning/learning calibration outcome helpers.
- `scripts/live-verify` only ran interactive `/stream` fixtures; it had no read-only live probes for learning calibration/diagnostics or morning readiness.
- No `Jarvis/` folder exists in this workspace and `plans/fix-queues.md` had no L76 entry; L76 was added to the queue.

## Changes
- **`src/swarm/eval/accuracyEval.ts`**
  - Added `EVAL_LEARNING_MORNING_CONTRACT` pinning morning header/block labels, line steam, team form, pick correctness/calibration, calibration outcomes, and team margins.
  - Added `LearningPathProbe` (`morning_context`, `morning_calibration`) and `expect.learningPath` handling in `runEvalCase`.
  - `morning_context` probe runs `fetchPregameLearningContext` with a local fetch stub: verifies home-steam line movement, team form from actual performance, separate pick correctness/calibration metrics, separate notes/blocks, and no cross-pollution.
  - `morning_calibration` probe exercises `calibrationOutcomeFromStoredResult`, `teamPerformanceFromStoredResult`, and `pickCorrectnessFromStoredResult`: calibration uses scores/`home_win`, prediction correctness uses `result.outcome`, pushes and missing-signal isolation hold.
  - Exported `runLearningPathProbe` so contract drift can be tested.
- **`tests/eval/fixtures/duelodds.json`**
  - Added `duelodds-morning-pregame-learning-context` and `duelodds-learning-calibration-outcomes` cases with `learningPath` expectations.
- **`tests/eval/accuracyEval.test.ts`**
  - Added L76 tests: both fixture cases pass, contract values are pinned, drift in team-form/pick-correctness/calibration expectations fails, and unknown probe kind fails.
- **`scripts/live-verify/serviceProbes.ts`** (new)
  - Read-only authenticated `GET` probes: `/calibrate` (`currentWeights`, `totalGradedOutcomes`), `/cortex/diagnostics` (`learningTelemetry.calibration`, `seatAccuracy`, `brierTrend`), `/apps/self/profile` (`capabilities.morning`, `learning.calibrate`), `/capabilities` (`features.morningV2`, `POST /api/swarm/morning` endpoint). Errors redact tokens/secrets; no writes or morning POST.
- **`scripts/live-verify/checks.ts` / `run.ts`**
  - Added `L76` check consuming `learningMorning` probe summary, with quick-mode path rules for morning/learning source files.
  - Runner executes the probes when `L76` is selected and records `learningMorning` in `summary.json`; `L76` needs no live stream fixture.
- **`scripts/live-verify/README.md`**: 11 checks, `L76` row, learning/morning probe section, quick path mapping.
- **Tests**: `scripts/live-verify/serviceProbes.test.ts` (probe auth/URLs, success, HTTP/malformed/missing capability failures, redaction, endpoint method/path); `scripts/live-verify/checks.test.ts` (L76 pass/fail and quick mapping).
- **`plans/fix-queues.md`, `task.md`, `implementation_plan.md`**: updated for L76.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (`tests/eval/accuracyEval.test.ts`, `scripts/live-verify/checks.test.ts`, `scripts/live-verify/serviceProbes.test.ts`) — 3 files / 32 tests pass.
- `npm run eval:accuracy` — ainvestor 2/2, duelodds 6/6, gate ok.
- `npm run test:unit` — 365 files passed; 2,830 tests passed, 6 skipped.
- `npm run build` — pass; swarm TypeScript declarations generated.
- `node scripts/generate-architecture-map.mjs` — no diff.

## Not Changed
- App runtime behavior, provider rosters, Supabase/Qdrant data or schema, live stream fixtures, paid tiers, verdict format.
- No `POST /api/swarm/morning` execution in live-verify.

## Assumptions
- No `Jarvis/` folder is present in this cloud workspace; the queue had no L76 entry, so the gap was closed from the request and existing L51/L57/L75 patterns.
- Live-verify `L76` covers learning/morning paths through read-only authenticated routes; it does not run a live morning slate because that writes Supabase rows and consumes hosted inference.

## PR
#367 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/367 (open, against `main` `263b6b67`, branch `fix/l76-learning-morning-eval`; do not merge).
