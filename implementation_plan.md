# L48 Fix 3 — TPS Veto Matcher and Implied-Odds Consolidation Plan

## Goal
Complete structural audit suggested fix 3 for `The_Perfect_Swarm`:
1. L28: consolidate the two `pickMatchesVetoedTarget` copies into one shared function with one behavior.
2. L29: consolidate the two `americanOddsToImpliedPct` copies into one shared helper with strict American-odds validation.

No other behavior changes, new dependencies, or env/migration/flag changes.

## Base / Branch
- Base: `main` `e9219f6` (L47 merged, PR #377)
- Branch: `fix/l48-structural-audit-dedupe`
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/379 (open, not merged)

## Investigation

### L28 — duplicate `pickMatchesVetoedTarget`
Copy A (`src/swarm/engine/verificationPipeline.ts`):
- Builds pick identity from `row`/`id` or raw side, resolves `rowId` from embedded `R#`, looks up optional row text/event, derives team aliases with `matchTeamByLabel` plus stripped text.
- On rowId mismatch with target aliases, falls through to team-alias matching.
- EventId only matched positively; no event-mismatch rejection; ignores `pk.eventId`, `pk.Row`, `pk.rowId`, `pk.ID`; takes only the first truthy side field.
- RowId target comparison uppercases both sides; short alias regex was case-sensitive.

Copy B (`src/swarm/tools/claimGrounding/vetoTargets.ts`):
- Reads `row`/`Row`/`rowId`/`id`/`ID` only when the exact trimmed value is `R#`; returns strict rowId equality and rejects conflicts.
- Rejects a target when `target.eventId` conflicts with `pk.event_id`/`pk.eventId`.
- Joins all side fields (`side`, `pick`, `selection`, `team`, `Side`, `Pick`) and uses case-insensitive bounded alias matching.
- No rowMap enrichment, no team-aware canonical alias resolution, no lowercase target rowId normalization; eventId alone never positively matches.

Chosen unified behavior:
- Strict Copy B guards win: conflicting rowIds reject (no alias fallback); conflicting eventIds reject; eventId alone does not identify a leg; all row field names and all side fields are read; alias matching is case-insensitive across the joined side text.
- Copy A correctness retained: rowId comparisons normalize case/trim; rowId extraction accepts embedded `R#`; optional rowMap supplies row text/event/team enrichment; `matchTeamByLabel` canonical aliases still match shorthand/canonical team names.
- `verificationPipeline.ts` re-exports the shared matcher so both import paths stay working and use the same function.

### L29 — duplicate `americanOddsToImpliedPct`
- `src/swarm/engine/unifiedDossier.ts` accepted any finite non-zero odds, including impossible American odds with `|odds| < 100`.
- `src/swarm/tools/claimGrounding/steamParsing.ts` rejected `|odds| < 100` and returned `undefined`.
- No existing test or real caller needs the loose validation; `unifiedDossier.extractSharpSteamMetrics` already gates arrows on at least one side having `|odds| >= 100`, and valid fixtures all use odds with magnitude >= 100.
- Chosen behavior: shared helper in `src/swarm/math/probabilityMath.ts` returns `undefined` for non-finite, zero, or `|odds| < 100`; returns implied percentage otherwise. Both callers use it.

## Changes
1. `src/swarm/tools/claimGrounding/pickIdentity.ts`: shared pick identifier/alias builder.
2. `src/swarm/tools/claimGrounding/vetoTargets.ts`: one consolidated `pickMatchesVetoedTarget(pk, target, rowMap?)`.
3. `src/swarm/engine/verificationPipeline.ts`: remove duplicate matcher/builder; import and re-export shared matcher; keep feedback extraction behavior.
4. `src/swarm/math/probabilityMath.ts`: add strict `americanOddsToImpliedPct`.
5. `src/swarm/engine/unifiedDossier.ts` and `src/swarm/tools/claimGrounding/steamParsing.ts`: use shared helper; remove local copies.
6. Tests:
   - `src/swarm/tools/pickMatchesVetoedTarget.test.ts`: covers rowId conflict, event mismatch, event-only non-match, rowId field variants/case, side field aggregation, alias case/team resolution, rowMap enrichment, and both import paths.
   - `src/swarm/engine/impliedOddsConsolidation.test.ts`: covers helper validation, `steamParsing` extraction, and dossier contra-steam behavior for impossible vs valid odds.

## Checks
- [x] `npm run lint` (`tsc --noEmit`)
- [x] Focused changed-path tests — 2 files / 16 tests pass; related veto/grounding/dossier tests pass
- [x] Full test suite — unit, portable, simulation, dist, CLI, server all pass
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs` — no tracked diff
