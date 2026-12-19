# L91 — Guarded zero-pick short-circuit

Base: `main` `a882f941` (L89 merged, PR #374).
Branch: `fix/l91-guarded-zero-pick-short-circuit`.

## Stage 1 — Architect
- [x] Fetched latest main `a882f941`; created branch.
- [x] Located flow: `src/swarm/engine/index.ts` (consensus → critic extraction → `executeScorecardSynthesis` / `runDeepAnalysisVerification` / `executeManagerSynthesis` → reconcile → critic integrity guard → `syncVerdictV1WithFinalAnalysis`); legacy `src/swarm/engine/earlyExit.ts` left unchanged.
- [x] Confirmed guard: `isSwarmVerdictV1Enabled()` (`SWARM_VERDICT_V1=1|shadow`), non-morning run, analysts `a1` and `a2` both present/healthy, and zero picks across every non-critic analyst report. Any other state keeps the current flow.
- [x] Output: verdict-compatible zero-pick analysis (`picks: []`, `pass: true`, `status: 'no_play'`, `wageringPass: true`, `criticApproved: false`, `verdict_v1` envelope), not the legacy `earlyExit` output format.

## Stage 2 — Codesmith
- [x] Added `src/swarm/engine/guardedZeroPickShortCircuit.ts`: guard detection, pick-candidate counting across picks/scorecard/parlay variants, zero-pick `finalAnalysis` builder with `syncVerdictV1WithFinalAnalysis`.
- [x] `src/swarm/engine/index.ts`: guarded branch before synthesis skips Critic and Manager; scorecard critic audit block does not mark skipped critic as failed; `criticRequired` excludes the guarded path; legacy `earlyExit` branch remains unchanged and still takes precedence.
- [x] `src/swarm/engine/clusterPipeline.ts`: skips the stage-1 critic seat in the cluster when the same guarded condition holds (critic included in the agent roster), with a skip event.
- [x] Added `src/swarm/engine/guardedZeroPickShortCircuit.integration.test.ts` (4 tests): both zero + verdict_v1 → zero-pick verdict, Critic/Manager not called; Critic in roster also skipped; one analyst with picks → Critic/Manager still run; verdict_v1 off → current behavior and no `verdict_v1`.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` — exit 0.
- [x] Focused tests — guardedZeroPickShortCircuit (4), criticIntegrity (12), criticPromptBudget, scorecardMode, scorecardPassResult: 5 files / 33 tests pass.
- [x] `npm run test:unit` — 369 files, 2,863 passed, 6 skipped.
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0 (no tracked diff).

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `implementation_plan.md`, `plans/fix-queues.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit, push `fix/l91-guarded-zero-pick-short-circuit`, open PR against main; not merged.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/375
