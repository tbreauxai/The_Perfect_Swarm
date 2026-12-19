# L91 — Guarded Zero-Pick Short-Circuit Plan

## Goal
Skip Critic and Manager LLM calls when both proposer analysts `a1` and `a2` return zero picks, only through a guarded `verdict_v1` path. Return a correct zero-pick verdict (`picks: []`, `criticApproved: false`, `wageringPass: true`) with the `verdict_v1` envelope. Do not use or modify the legacy `earlyExit` output format/path.

## Base / Branch
- Base: `main` `a882f941` (L89 merged, PR #374)
- Branch: `fix/l91-guarded-zero-pick-short-circuit`

## Investigation
- `verdict_v1` gate: `isSwarmVerdictV1Enabled()` in `src/swarm/tools/criticAudit.ts` returns true for `SWARM_VERDICT_V1=1|shadow`.
- Envelope sync: `syncVerdictV1WithFinalAnalysis(finalAnalysis)` builds `picks`, `vetoedLegs`, `criticApproved` (never true with zero picks or `wageringPass: true`), `wageringPass` (true with zero picks), `contractVersion: 1`.
- Legacy early exit: `src/swarm/engine/earlyExit.ts` (`evaluateEarlyExit`) returns `earlyFinalAnalysis` with old `ui_title`/`components` shape and only triggers when `optimizationSettings.enableEarlyExit` and confidence thresholds pass. Left unchanged.
- Main flow: `src/swarm/engine/index.ts` extracts `flatReports` / `criticReports` / `nonCriticReports`, then calls `executeScorecardSynthesis` (blackboard + optional critic + manager), `runDeepAnalysisVerification` (deep analysis critic + manager), or `executeManagerSynthesis`. Final critic integrity guard marks critic required for scorecard deep analysis and fails closed if critic is missing; guarded path must bypass that requirement.
- Cluster flow: `src/swarm/engine/clusterPipeline.ts` single-chunk branch runs proposer seats first, then stage-1 critic seats with a proposed-picks audit context. If both proposers return zero picks, stage-1 critic can be skipped using the same guard.
- Seat identity: reports correspond to `analysts` by index; default proposer ids are `a1` (Quant Proposer) and `a2` (Market Proposer). Critic seats are identified with `isCriticSeatLabel`.

## Changes
1. `src/swarm/engine/guardedZeroPickShortCircuit.ts` (new):
   - `countReportPickCandidates(report)` counts picks across `picks`, `scorecard.pick/picks/parlay.rows`, and `scorecards[].pick/picks/parlay.rows`.
   - `isGuardedZeroPickShortCircuit({ analysts, allAnalystReports, degraded, isMorningJudgeRun, env })` requires verdict_v1 active, non-morning run, `a1` and `a2` present/not degraded, both with >=1 valid report, every non-critic analyst report zero picks and valid; extra non-critic reports with picks or degraded seats block the skip.
   - `buildGuardedZeroPickFinalAnalysis()` returns the zero-pick NO PLAY analysis and calls `syncVerdictV1WithFinalAnalysis` so the `verdict_v1` envelope exists immediately.
2. `src/swarm/engine/index.ts`:
   - Computes `guardedZeroPickShortCircuit` after `flatReports`/`nonCriticReports`; guarded branch before synthesis builds zero-pick `finalAnalysis`, logs the skip event, skips critic/manager.
   - Scorecard critic audit block skips the missing-critic audit failure when guarded; final critic integrity guard sets `criticRequired` false for the guarded path so the run is complete (not partial).
   - Legacy `earlyExitTriggered` branch unchanged and still checked first.
3. `src/swarm/engine/clusterPipeline.ts`: after proposer reports, checks the same guard and skips stage-1 critic execution if active.
4. `src/swarm/engine/guardedZeroPickShortCircuit.integration.test.ts` (new): 4 regression tests covering both-zero skip, critic-in-roster skip, one-analyst-with-picks still running critic/manager, and verdict_v1 off current behavior.

## Checks
- [x] `npx tsc --noEmit`
- [x] Focused tests — 5 files / 33 tests pass (new L91 4 tests, criticIntegrity 12, criticPromptBudget, scorecardMode, scorecardPassResult)
- [x] `npm run test:unit` — 369 files, 2,863 passed, 6 skipped
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs` (no tracked diff)
