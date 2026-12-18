# L78 Walkthrough — Explicit scorecard win probability and live ensemble pooling

## Root Cause
- Live scorecards returned only top-level `confidence` (for example a1 `0.675`, a2 `0.68`) and no win-probability field. `AnalystScorecardSchema`/prompts had no `win_probability`, and `predictionEnsemble.ts` did not read `report.scorecard.picks` or `win_probability` aliases.
- Because scorecard picks lack `eventId`/`side`, per-row pooling and scalar seat weights also needed the board row map to resolve event ids and sides (including compact-slate fixture abbreviations like `CH`/`LC`).
- Result: `perRowEnsemble.rows` was empty, `calibratedEnsemble.seatWeights` had no probabilities, verdict picks lacked `ensembleProb`/`ensembleSide`/`seatVotes`, and consensus output had no side/`Home=`/`Away=` line. L65 was only unit-verified and live ensemble pooling never ran.

## Changes
- **`src/swarm/types.ts`**
  - `AnalystScorecardSchema` picks accept optional `win_probability` (0..1), plus optional top-level fallback; `confidence` remains separate.
- **`src/swarm/engine/scorecard.ts`**
  - `buildScorecardResponseSchema` exposes pick/top-level `win_probability`.
  - Full, compact and tight scorecard instructions request a per-pick `win_probability` (win probability, not confidence); compact prompt kept within L77 paging headroom.
  - `validateScorecard` normalizes pick/top-level aliases and percentage strings, propagates top-level probability to picks missing one, and keeps confidence-only cards probability-free.
  - `scorecardToAnalystReport` adds explicit win-probability insight when present.
- **`src/swarm/engine/predictionEnsemble.ts`**
  - Added row lookup types and side resolution from row text (team name/mascot/initials/ESPN abbr, `TOT O/U`) and `eventId` from the row entry.
  - `seatPicks` now includes `report.scorecard.picks`; `pickProbability` and scalar extraction accept `win_probability` / camelCase aliases plus optional scorecard top-level fallback.
  - `computePerRowCalibratedEnsemble` resolves row side/eventId from lookup; `computeCalibratedEnsemble`/`extractSeatProbabilityAndEdge` take the lookup and populate scalar seat probabilities.
- **`src/swarm/engine/consensusPipeline.ts` / `src/swarm/engine/index.ts`**
  - `extractAnalystConsensus` builds the row lookup from slate text/headers and passes it into per-row pooling; conflict and pillar consensus include `r.scorecard.picks`.
  - Verdict `ensembleSignals` in `index.ts` passes `rowMapForReconcile`.
- **`scripts/live-verify/sse.ts`, `checks.ts`, `checks.test.ts`, `README.md`**
  - Summary now records scorecard `winProbabilityCount` and a compact `consensus` block (per-row counts, side/Home/Away counts, calibrated seat probability count/side/Home/Away).
  - Added `L78` check (main): scorecard win probabilities present, per-row rows populated with side and Home/Away, calibrated seat probabilities populated, and analyst-backed `verdict_v1.picks` carry `ensembleProb`, `ensembleSide`, and non-empty `seatVotes`.
  - Added L78 quick-mode path rules, three check tests, and README documentation (12 checks).
- **Tests**
  - `predictionEnsemble.perRow.test.ts`: live compact-slate scorecard flow verifies keys `nba-401910118::R1/R2`, side home/away, pooled probability/Home/Away complements, scalar seat weights, consensus block `(HOME)`/`(AWAY)` + `Home=.., Away=..` lines, verdict signals; confidence-only scorecards still yield zero rows.
  - `scorecard.test.ts`: prompt/schema field, alias/percentage/top-level normalization, report insight.
  - `scorecardMode.test.ts`: end-to-end workflow consensus ensemble + verdict ensemble fields.
  - `scripts/live-verify/checks.test.ts`: L78 pass/fail and quick-mode mapping.
- **`plans/fix-queues.md`, `task.md`, `implementation_plan.md`**: updated for L78.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (6 files, 93 tests) — pass.
- `npm run test:unit` — 365 files, 2,839 passed / 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — no diff.
- Live-verify `L78` remote stream run — not run (no live credentials/proxy invocation in this workspace); summary/check logic covered by `checks.test.ts`.

## Not Changed
- Provider rosters, Supabase/Qdrant data or schema, live stream fixtures, paid tiers, verdict contract version.
- Confidence is still not used as win probability (L53).

## Assumptions
- No `Jarvis/` folder or `.live-verify/l65-live-1` evidence exists in this workspace; L78 was reconstructed from the request symptoms and code.
- Live scorecard models follow the updated prompt/schema to include `win_probability`.

## PR
#368 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/368 (open, against `main` `3aa87f7f`, branch `fix/l78-scorecard-win-probability`; do not merge).
