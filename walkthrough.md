# L78 Follow-up Walkthrough — Scorecard manager prompt consensus block

## Root Cause
- `renderScorecardManagerPrompt` in `src/swarm/engine/scorecardManager.ts` did not call `renderPromptConsensusBlock`.
- The scorecard blackboard was built before `extractAnalystConsensus` and did not carry `workflowConsensus`, so scorecard-mode manager prompts had no consensus block even though the L78 per-row ensemble and calibrated probabilities were populated. Live `main.sse` and `single.sse` showed zero side/Home=/Away=, Pooled Probability, Brier-Calibrated, or Credible Band lines.

## Changes
- **`src/swarm/engine/blackboard.ts`**
  - Added optional `consensus?: AnalystConsensusDigest` to `Blackboard`.
- **`src/swarm/engine/index.ts`**
  - Attach computed `workflowConsensus` to the scorecard blackboard before `executeScorecardSynthesis`.
- **`src/swarm/engine/scorecardManager.ts`**
  - Imported `renderPromptConsensusBlock`; when `bb.consensus` exists, render it after the analyst shortlist and before the board.
  - Added `SCORECARD_CONSENSUS_PROMPT_MAX_CHARS = 4000` and a line-safe cap with a trim marker, so the block stays bounded and cannot crowd out scorecards or the board. Absent consensus leaves the prompt unchanged.
- **`src/swarm/engine/scorecardMode.test.ts`**
  - L78 e2e captures the manager prompt and asserts the consensus header, per-row Brier-Calibrated lines, `(HOME)`/`(AWAY)`, `Home=`/`Away=`, `Pooled Probability=`, `95% Credible Band`, and the board.
  - Added direct render tests for consensus present/absent and the 4,000-char cap.
- **`scripts/live-verify/sse.ts` + `sse.test.ts`**
  - Extract scorecard manager prompt presence, consensus header, Brier-Calibrated, and counts of Pooled Probability/side/Home-Away/Credible Band lines from SSE prompts.
- **`scripts/live-verify/checks.ts` + `checks.test.ts`**
  - L78 now runs `main` + `single` and asserts the scorecard manager prompt consensus lines on both, failing when missing; quick-mode mapping includes `scorecardManager.ts` and `blackboard.ts`.
- **`scripts/live-verify/README.md`**
  - Updated L78 row and quick-mode description.
- **`plans/fix-queues.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`**: record L78 follow-up and PR #370.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (`scorecardMode.test.ts`, `blackboard.test.ts`, `scripts/live-verify/checks.test.ts`, `scripts/live-verify/sse.test.ts`) — 4 files / 42 tests pass.
- `npm run test:unit` — 365 files, 2,842 passed / 6 skipped.
- `npm run build` — pass.

## Not Changed
- Non-scorecard synthesis prompt path and consensus calculation logic.
- L80/L39c, L48, scorecard schema/verdict behavior.
- No files added/removed/renamed; architecture map unchanged.

## Assumptions
- Live-verify remote run was not executed in this workspace.
- Manager "Completed execution" SSE frames carry the full scorecard manager prompt.

## PR
#370 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/370 (open, against `main` `27d3bf1`, branch `fix/l78-scorecard-manager-consensus-prompt`; do not merge).
