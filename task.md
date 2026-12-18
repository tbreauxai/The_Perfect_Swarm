# L78 follow-up — Scorecard manager prompt consensus block

Base: `main` `27d3bf1` (after L80 PR #369 merged).
Branch: `fix/l78-scorecard-manager-consensus-prompt`.
PR: #370 (open, do not merge).

## Stage 1 — Architect
- [x] Pulled latest main `27d3bf1`, created branch, read scorecardManager/blackboard/index/consensusPipeline, live-verify checks/sse/README, AGENTS.md.
- [x] Root cause: scorecard-mode manager prompt (`renderScorecardManagerPrompt`) never called `renderPromptConsensusBlock`; `workflowConsensus` was computed only after `buildBlackboard` and was not attached to the blackboard. Live main/single manager prompts had 0 consensus/Home=/Away=/Pooled Probability/Brier-Calibrated/Credible Band lines even though L78 data populated.
- [x] Plan: add optional `consensus` to Blackboard, attach `workflowConsensus` in index, render/cap consensus block in scorecard manager prompt, extend regressions and live-verify L78 prompt assertions.

## Stage 2 — Codesmith
- [x] `src/swarm/engine/blackboard.ts`: optional `consensus?: AnalystConsensusDigest`.
- [x] `src/swarm/engine/index.ts`: attach `workflowConsensus` to scorecard blackboard after consensus synthesis.
- [x] `src/swarm/engine/scorecardManager.ts`: call `renderPromptConsensusBlock(bb.consensus)` and cap at `SCORECARD_CONSENSUS_PROMPT_MAX_CHARS` (4,000 chars) by whole lines before the board; absent consensus leaves prompt unchanged.
- [x] `src/swarm/engine/scorecardMode.test.ts`: e2e manager prompt assertions for consensus header, Brier-Calibrated per-row, side/Home=/Away=, Pooled Probability, Credible Band; direct render present/absent and budget-cap tests.
- [x] `scripts/live-verify/sse.ts` + `sse.test.ts`: extract manager prompt consensus fields/lines from SSE prompts.
- [x] `scripts/live-verify/checks.ts` + `checks.test.ts`: L78 checks main + single manager prompt consensus lines and fails when missing; quick-mode path mapping includes scorecardManager/blackboard.
- [x] `scripts/live-verify/README.md`: document L78 manager prompt assertions on main+single.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` pass.
- [x] Focused tests (`scorecardMode.test.ts`, `blackboard.test.ts`, `scripts/live-verify/checks.test.ts`, `scripts/live-verify/sse.test.ts`) 4 files / 42 tests pass.
- [x] Full unit tests: 365 files, 2,842 passed / 6 skipped.
- [x] `npm run build` pass.

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md`, `implementation_plan.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #370 against `main` `27d3bf1`; do not merge.
