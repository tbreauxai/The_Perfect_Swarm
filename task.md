# L78 — Add explicit scorecard win probability for live ensemble pooling

Base: `main` `3aa87f7f` (L76 PR #367 merged).
Branch: `fix/l78-scorecard-win-probability`.

## Stage 1 — Architect
- [x] Verified base `3aa87f7f`, created branch, inspected `types.ts`, `scorecard.ts`, `predictionEnsemble.ts`, `consensusPipeline.ts`, `index.ts`, `criticAudit.ts`, and live-verify harness.
- [x] No `Jarvis/` folder and no `.live-verify/l65-live-1` exist in this workspace; L78 was reconstructed from the live symptoms in the request.
- [x] Root cause: scorecard prompts/schema returned only top-level `confidence`, while `seatPicks`/`pickProbability`/`extractSeatProbabilityAndEdge` ignored `report.scorecard.picks` and `win_probability`; row side/event ids were also unavailable without the board row map.
- [x] Plan: add optional per-pick (and top-level fallback) `win_probability` separate from `confidence`; teach ensemble extraction to read scorecard picks and resolve row eventId/side; pass row lookup into consensus and verdict ensemble calls; add live-verify L78 coverage and regression tests.

## Stage 2 — Codesmith
- [x] Add `win_probability` to `AnalystScorecardSchema` and `buildScorecardResponseSchema`; update full/compact/tight scorecard prompts.
- [x] Normalize pick/top-level win-probability aliases and percentages in `validateScorecard`; expose win-probability insight in `scorecardToAnalystReport`.
- [x] Extend `predictionEnsemble` (`seatPicks`, `pickProbability`, `extractSeatProbabilityAndEdge`, `computeCalibratedEnsemble`, `computePerRowCalibratedEnsemble`) with scorecard picks, `win_probability` aliases and row-map side/event resolution.
- [x] Pass row lookup from `extractAnalystConsensus` and `index.ts` verdict ensemble signals; include `r.scorecard.picks` in seat conflicts and pillar consensus.
- [x] Add L78 live-verify summary extraction, check, path rules, README and tests.
- [x] Add regression tests in `predictionEnsemble.perRow.test.ts`, `scorecard.test.ts`, `scorecardMode.test.ts`, and `scripts/live-verify/checks.test.ts`.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` pass.
- [x] Focused tests (6 files / 93 tests) pass.
- [x] Full unit tests: 365 files, 2,839 passed / 6 skipped.
- [x] `npm run build` pass; architecture map no diff.
- [ ] Live-verify L78 remote run (not run here: no live credentials/proxy invocation).

## Stage 4 — Scribe
- [x] Update `plans/fix-queues.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`, live-verify README.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #368 against `main` `3aa87f7f`; do not merge.
