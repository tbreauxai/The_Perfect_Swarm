# L91 Guarded Zero-Pick Short-Circuit Walkthrough

## Problem
When both proposer seats `a1` and `a2` return zero picks, the current flow still calls the Risk Critic and Manager even though there is no proposed ticket to audit or synthesize. The legacy `evaluateEarlyExit` path skips synthesis for high-confidence predictions, but its output format is the old `ui_title`/`components` shape and is not a safe `verdict_v1` result.

## Guard
`isGuardedZeroPickShortCircuit` fires only when all of these are true:
- `isSwarmVerdictV1Enabled()` is true (`SWARM_VERDICT_V1` is `1` or `shadow`).
- The run is not `morning_judge`.
- Analyst seats with ids `a1` and `a2` are both present and neither is degraded.
- Both seats returned at least one valid report (no `_placeholder`, `unstructured`, `parseFailed`, or scorecard `unstructured`).
- Every non-critic analyst report has zero picks across `picks`, `scorecard.pick`, `scorecard.picks`, `scorecard.parlay.rows`, and `scorecards[].pick/picks/parlay.rows`.

Any other state (one analyst with picks, missing/degraded seat, extra non-critic picks, verdict_v1 off, morning run) keeps the current flow.

## Behavior before
1. Cluster runs proposer seats; if critic seats are in the analyst roster, stage-1 critic runs next.
2. Engine extracts reports/scorecards and runs `executeScorecardSynthesis`, `runDeepAnalysisVerification`, or `executeManagerSynthesis`.
3. Critic and Manager provider calls run even when both analysts returned zero picks.

## Behavior after
1. In the engine, after critic/non-critic reports are extracted, the guard sets `guardedZeroPickShortCircuit` when active.
2. Before synthesis, the engine builds a `verdict_v1`-compatible zero-pick analysis and skips `executeScorecardSynthesis`, `runDeepAnalysisVerification`, and `executeManagerSynthesis`:
   - `ui_title: "NO PLAY — No Analyst Picks"`
   - `picks: []`, `pass: true`, `status: "no_play"`, `wageringPass: true`, `criticApproved: false`
   - `verdict_v1: { picks: [], vetoedLegs: [], criticApproved: false, wageringPass: true, contractVersion: 1 }`
   - `zeroPickShortCircuit: true`
3. A `Zero-Pick Short-Circuit — Critic and Manager Skipped` event is logged.
4. The scorecard critic audit block does not mark the intentionally skipped critic as failed; the final critic integrity guard excludes the guarded path from `criticRequired`, so the run completes with `status: "complete"` and `partial: false`; `attachStructuredPassResult` still reports `allSpecialistsPassed: true`.
5. In the cluster single-chunk path, when a critic seat is in the agent roster, the same guard skips stage-1 critic execution and logs `Zero-Pick Short-Circuit — Critic Skipped`.
6. Legacy `earlyExit` is untouched: `src/swarm/engine/earlyExit.ts` and `evaluateEarlyExit` behavior/output remain unchanged; when `earlyExitTriggered` is true, the engine still uses `clusterResult.earlyFinalAnalysis` before any guarded path.

## Regression coverage
`src/swarm/engine/guardedZeroPickShortCircuit.integration.test.ts` (4 tests):
1. Both `a1` and `a2` return zero picks with `SWARM_VERDICT_V1=1` → Critic/Manager call counts stay 0, zero-pick verdict fields and `verdict_v1` envelope are correct, `passResult.allSpecialistsPassed` is true.
2. Critic seat included in the agent roster with both analysts zero and verdict_v1 active → Critic/Manager call counts stay 0 and verdict is correct.
3. One analyst has picks with verdict_v1 active → Critic and Manager still run and approved picks reach `verdict_v1`.
4. Verdict_v1 off with both analysts zero → Critic and Manager still run, current NO PLAY behavior holds, and `verdict_v1` is not attached.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests — guardedZeroPickShortCircuit 4, criticIntegrity 12, criticPromptBudget, scorecardMode, scorecardPassResult: 5 files / 33 tests pass.
- `npm run test:unit` — 369 files, 2,863 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (no tracked diff).

## PR
- Branch `fix/l91-guarded-zero-pick-short-circuit` pushed; PR #375 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/375
