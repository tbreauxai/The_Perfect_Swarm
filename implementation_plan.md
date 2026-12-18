# L78 Implementation Plan — Explicit scorecard win probability and live ensemble pooling

## Goal
Fix live scorecard runs returning only `confidence` with no win-probability field, which left `perRowEnsemble.rows` empty, `calibratedEnsemble` without seat probabilities, verdict picks without `ensembleProb`/`ensembleSide`/`seatVotes`, and consensus output without side/`Home=`/`Away=` lines. Add regression coverage and live-verify coverage, run checks, and open an unmerged PR against `main` `3aa87f7f`.

## Base / Branch
- Base: `main` `3aa87f7f`
- Branch: `fix/l78-scorecard-win-probability`
- PR: #368 (https://github.com/tbreauxai/The_Perfect_Swarm/pull/368), open, do not merge

## Root Cause
- `AnalystScorecardSchema`, scorecard prompts and `buildScorecardResponseSchema` only requested top-level `confidence`; there was no explicit win-probability field for picks.
- `predictionEnsemble.ts` read `report.picks`/`report.scorecards`, but not `report.scorecard.picks`, and `pickProbability`/scalar extraction did not recognize `win_probability`/`win_probability`-style aliases.
- Scorecard picks carry only `row`/`note` (no `eventId`/`side`), so per-row pooling and scalar seat weights needed the board row map (`extractRowOptions`/`parseGameHeaders`) to resolve event id and home/away side, including compact-slate abbreviations in live fixtures.
- `extractAnalystConsensus` and the verdict `ensembleSignals` call did not pass a row lookup into ensemble pooling; `detectOpposingSeatConflicts` and `computePillarWeightedConsensus` also omitted `r.scorecard.picks`.
- No live-verify check asserted scorecard win probabilities, populated ensemble rows/seat probabilities, or verdict ensemble fields.

## Design
1. `src/swarm/types.ts`, `src/swarm/engine/scorecard.ts`
   - Add optional `win_probability` (0..1) on scorecard picks and top-level scorecard; keep `confidence` separate.
   - Add the field to `buildScorecardResponseSchema` and full/compact/tight analyst scorecard instructions; keep compact prompt inside the L77 paging token headroom.
   - Normalize pick/top-level aliases (`win_probability`, `winProbability`, `trueWinProbability`, percentage strings) in `validateScorecard`; propagate top-level probability to picks missing one.
   - Include explicit win probabilities in `scorecardToAnalystReport` insights; do not derive probability from `confidence`.
2. `src/swarm/engine/predictionEnsemble.ts`
   - Export `EnsembleRowLookupEntry`/`EnsembleRowLookup`.
   - `seatPicks` includes `report.scorecard.picks`; `pickProbability` reads `win_probability` aliases.
   - Resolve `eventId` and `side` from the row lookup using team names, mascots, initials, ESPN abbreviations, and total `TOT O/U` rows; compact-slate fixture abbreviations such as `CH`/`LC` resolve to home/away.
   - Scalar `extractSeatProbabilityAndEdge` falls back to explicit scorecard pick probabilities; `computeCalibratedEnsemble`/`computePerRowCalibratedEnsemble` accept optional row lookup.
3. `src/swarm/engine/consensusPipeline.ts`, `src/swarm/engine/index.ts`
   - Build row lookup once from slate text/headers and pass it into `computePerRowCalibratedEnsemble`.
   - Pass `rowMapForReconcile` into the verdict ensemble signals call.
   - Include `r.scorecard.picks` in seat-conflict and pillar-weighted consensus extraction so consensus side/Home/Away lines render.
4. `scripts/live-verify/sse.ts`, `checks.ts`, `checks.test.ts`, `README.md`
   - Extract compact `consensus` summary (per-row counts, side/Home/Away counts, calibrated seat probabilities, scalar side/Home/Away) and scorecard `winProbabilityCount`.
   - Add `L78` check on `main`: scorecard win probabilities present; per-row ensemble rows populated with side and Home/Away; calibrated seat probabilities populated; analyst-backed `verdict_v1.picks` carry `ensembleProb`, `ensembleSide`, and non-empty `seatVotes`.
   - Add `L78` quick-mode path rules and tests; update README to 12 checks.
5. Regression tests
   - `predictionEnsemble.perRow.test.ts`: live compact-slate scorecard flow with explicit probabilities -> per-row rows, side/Home/Away, scalar seat weights, rendered consensus block with `(HOME)`/`(AWAY)` and `Home=`/`Away=`, verdict signals; confidence-only scorecards still produce zero rows.
   - `scorecard.test.ts`: prompts/schema include `win_probability`; alias/percentage/top-level normalization; report insight.
   - `scorecardMode.test.ts`: end-to-end scorecard workflow produces populated consensus ensemble and verdict ensemble fields.
   - `scripts/live-verify/checks.test.ts`: L78 pass/fail cases and quick-mode path mapping.

## Not Changed
- App runtime rosters, providers, Supabase/Qdrant writes, paid tiers, live stream fixtures, verdict format conversion.
- Confidence scoring semantics; confidence is never used as a win probability (L53 preserved).

## Checks
- `npx tsc --noEmit` — pass.
- Focused tests (6 files, 93 tests) — pass.
- `npm run test:unit` — 365 files, 2,839 passed / 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — no diff.
- Live-verify L78 remote run — not run in this workspace (no live credentials/proxy invocation); check logic is unit-tested in `checks.test.ts`.

## Assumptions
- No `Jarvis/` plan folder or `.live-verify/l65-live-1` evidence exists in this workspace; L78 root cause and acceptance criteria were reconstructed from the request and code.
- Live scorecard models follow the updated prompt/schema; ensemble only uses explicit win probabilities, never `confidence`.
