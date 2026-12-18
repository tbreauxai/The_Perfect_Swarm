# L78 Follow-up Implementation Plan — Scorecard manager prompt consensus block

## Goal
Make the scorecard-mode manager prompt render the cross-analyst consensus block when consensus data exists, so the manager sees side/Home=/Away=, Pooled Probability, Brier-Calibrated, and 95% Credible Band lines without blowing the prompt budget or changing non-scorecard behavior. Add regression tests, run checks, and open an unmerged PR against latest `main`.

## Base / Branch
- Base: `main` `27d3bf1` (L80 merged)
- Branch: `fix/l78-scorecard-manager-consensus-prompt`
- PR: #370 (https://github.com/tbreauxai/The_Perfect_Swarm/pull/370), open, do not merge

## Root Cause
- `extractAnalystConsensus` already populated `workflowConsensus.perRowEnsemble`, calibrated seat probabilities, and the rendered consensus block, but `renderScorecardManagerPrompt` only read blackboard fields and never called `renderPromptConsensusBlock`.
- `buildBlackboard` runs before consensus synthesis, and `workflowConsensus` was not attached to the scorecard blackboard, so the scorecard manager could not see the L78 data. Live `main.sse` and `single.sse` had zero consensus block lines in the manager prompt.

## Design
1. `src/swarm/engine/blackboard.ts`
   - Add optional `consensus?: AnalystConsensusDigest` to `Blackboard`.
2. `src/swarm/engine/index.ts`
   - After `extractAnalystConsensus`, set `blackboard.consensus = workflowConsensus` when the scorecard blackboard exists. Non-scorecard runs have no blackboard and stay unchanged.
3. `src/swarm/engine/scorecardManager.ts`
   - Import and call `renderPromptConsensusBlock(bb.consensus)` when present.
   - Cap the block at `SCORECARD_CONSENSUS_PROMPT_MAX_CHARS = 4000` by keeping whole lines and adding a trim marker, so the scorecard manager prompt stays bounded.
   - Insert the block after the analyst shortlist and before the board. When `bb.consensus` is absent, the prompt is unchanged.
4. Regressions
   - `src/swarm/engine/scorecardMode.test.ts`: L78 end-to-end test asserts the live manager prompt contains `[Cross-Analyst Consensus & Arbitration`, `Brier-Calibrated Log-Odds Ensemble (per event/row)`, `nba-401910118::R1/R2` with `(HOME)`/`(AWAY)`, `Pooled Probability=`, `Home=`/`Away=`, `95% Credible Band`, and the board; direct render tests cover present/absent consensus and the 4,000-char cap.
   - `scripts/live-verify/sse.ts` + `sse.test.ts`: extract scorecard manager prompt presence, consensus header, Brier-Calibrated, and line counts for Pooled Probability, side, Home/Away, and Credible Band.
   - `scripts/live-verify/checks.ts` + `checks.test.ts`: L78 now covers `main` and `single`, asserts the manager prompt consensus lines, fails when they are missing, and quick-mode paths include `scorecardManager.ts` and `blackboard.ts`.
   - `scripts/live-verify/README.md`: update L78 row and quick-mode note.

## Not Changed
- Non-scorecard synthesis prompt path (`compileSynthesisPrompt` already renders the consensus block).
- `consensusPipeline.ts` rendering/threshold logic and L78 probability calculations.
- L80/L39c, L48, provider fallback, verdict, and scorecard schema behavior.
- No files added/removed/renamed; architecture map unchanged.

## Checks
- `npx tsc --noEmit` — pass.
- Focused tests (`scorecardMode.test.ts`, `blackboard.test.ts`, `scripts/live-verify/checks.test.ts`, `scripts/live-verify/sse.test.ts`) — 4 files / 42 tests pass.
- `npm run test:unit` — 365 files, 2,842 passed / 6 skipped.
- `npm run build` — pass.

## Assumptions
- Live-verify remote run was not executed in this workspace (no live credentials/proxy run).
- Manager SSE "Completed execution" events carry the full fitted scorecard manager prompt, so prompt line extraction works on unique SSE prompts.
