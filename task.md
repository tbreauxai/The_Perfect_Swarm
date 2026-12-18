# L76 — Close learning/morning eval and live-verify coverage gap

Base: `main` `263b6b67` (L75 PR #366 merged).
Branch: `fix/l76-learning-morning-eval`.

## Stage 1 — Architect
- [x] Verified base `263b6b67`, created branch, inspected `accuracyEval.ts`, `tests/eval/fixtures/duelodds.json`, `scripts/live-verify/*`, and morning/learning paths.
- [x] No `Jarvis/` folder exists in this workspace; no L76 entry in `plans/fix-queues.md`.
- [x] Gap: `duelodds.json` covers triage/recorded outcomes/output contracts only; live-verify covers interactive stream only, with no learning/morning probes.
- [x] Plan: add deterministic moment/learning path probes (`morning_context`, `morning_calibration`) to eval fixtures + tests; add read-only live-verify `L76` learning/morning probes (`/calibrate`, `/cortex/diagnostics`, `/apps/self/profile`, `/capabilities`) + tests + README.

## Stage 2 — Codesmith
- [x] Add `EVAL_LEARNING_MORNING_CONTRACT` and learning path probes in `src/swarm/eval/accuracyEval.ts`.
- [x] Add two cases to `tests/eval/fixtures/duelodds.json`.
- [x] Add live-verify `L76` probed via `scripts/live-verify/serviceProbes.ts`, wired in `checks.ts` and `run.ts`.
- [x] Add regression tests in `tests/eval/accuracyEval.test.ts`, `scripts/live-verify/checks.test.ts`, `scripts/live-verify/serviceProbes.test.ts`.
- [x] Update README, queue, task/plan/walkthrough.

## Stage 3 — QA Engineer
- [x] Run tsc, focused tests, eval:accuracy, full unit tests, build: all pass.

## Stage 4 — Scribe
- [x] Update docs and walkthrough.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #367 against `main` `263b6b67`; do not merge.
