# L83 — Manager synthesis timeout and failover

Base: `main` `2f030b90` (PR #361 merged).
Branch: `fix/l83-manager-synthesis-failover`.

## Stage 1 — Architect
- [x] Verify base `2f030b90`, create branch, and trace `manager_synthesis` through `executeManagerSynthesis`, scorecard synthesis, and verification lifecycle.
- [x] Confirm provider failover behavior for NVIDIA lightning and diagnose the stale `[Market Proposer]` timeout attribution.

## Stage 2 — Codesmith
- [x] Add bounded `runManagerSynthesisCall` with 25s per-call timeout, 90s total failover cap, and 15s run-deadline reserve.
- [x] Use the bounded helper in `executeManagerSynthesis` (normal and scorecard paths) and `AnalysisLifecycle` manager synthesis.
- [x] Emit `Failed execution` when `Agent.run` aborts so streaming clears stale `inFlightSeats` entries instead of reporting an old analyst seat.
- [x] Aggregate repeated `[HistoryContextStore]` unresolved 32-hex warnings without changing scope resolution.

## Stage 3 — QA Engineer
- [x] Add L83 regression tests for hung NVIDIA lightning synthesis failing over and finishing, plus hung primary + hung backup capped at the total deadline with specialist recovery.
- [x] Add aggregated unresolved-hex warning test without changing scope behavior.
- [x] Run tsc, focused tests, full unit tests, build, and architecture map.

## Stage 4 — Scribe
- [x] Update `task.md`, `implementation_plan.md`, `walkthrough.md`, and append L83 to `plans/fix-queues.md`.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #362 against `main` `2f030b90`; do not merge. https://github.com/tbreauxai/The_Perfect_Swarm/pull/362
