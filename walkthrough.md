# L48 Fix 3 — TPS Veto Matcher and Implied-Odds Consolidation Walkthrough

## Problem
Structural audit suggested fix 3 for `The_Perfect_Swarm` flagged two duplicate helpers:
- `pickMatchesVetoedTarget` had separate copies in `src/swarm/engine/verificationPipeline.ts` and `src/swarm/tools/claimGrounding/vetoTargets.ts`, so veto matching could differ by stage.
- `americanOddsToImpliedPct` had separate copies in `src/swarm/engine/unifiedDossier.ts` (accepted any non-zero odds) and `src/swarm/tools/claimGrounding/steamParsing.ts` (rejected `|odds| < 100`).

## Base / branch
- Base: `main` `e9219f6` (L47 merged, PR #377)
- Branch: `fix/l48-structural-audit-dedupe`

## L28 — duplicate `pickMatchesVetoedTarget`

### Behavioral comparison
| Difference | `verificationPipeline.ts` copy | `vetoTargets.ts` copy | Winner |
|---|---|---|---|
| RowId conflict with matching team alias | Fell through and matched team alias | Rejected on rowId conflict | `vetoTargets.ts` (strict row identity) |
| EventId conflict | Ignored mismatch; team alias still matched | Rejected on event mismatch | `vetoTargets.ts` (strict event scope) |
| EventId with no rowId/teamAliases | Positive eventId shortcut matched | Never positively matched | `vetoTargets.ts` (event alone does not identify a leg) |
| Pick event fields | `event_id` only | `event_id` and `eventId` | `vetoTargets.ts` (both fields) |
| Pick row fields | `row`/`id` plus embedded `R#` in side | `row`/`Row`/`rowId`/`id`/`ID` exact `R#` only | Combined: all field names plus embedded `R#` |
| Side text fields | First truthy of `side`/`pick`/`selection`/`team` | Joined `side`/`pick`/`selection`/`team`/`Side`/`Pick` | `vetoTargets.ts` (all side fields) |
| Alias matching | Case-sensitive for short aliases; team-aware canonical aliases | Case-insensitive bounded aliases on joined side text | Combined: case-insensitive text + canonical team aliases |
| Target rowId comparison | Uppercased both sides | Case-sensitive against target string | `verificationPipeline.ts` (normalize case/whitespace) |
| Row-only pick resolution | Optional `rowMap` supplied row text, team aliases, eventId | No `rowMap` support | `verificationPipeline.ts` (optional `rowMap` enrichment) |

### Consolidated behavior
`src/swarm/tools/claimGrounding/pickIdentity.ts` now owns pick identifier/alias building. `src/swarm/tools/claimGrounding/vetoTargets.ts` exports the single `pickMatchesVetoedTarget(pk, target, rowMap?)` implementation with the strict row/event guards from the grounding copy and the case normalization/rowMap/team-aware enrichment from the pipeline copy. `src/swarm/engine/verificationPipeline.ts` imports and re-exports it, so both import paths stay working and point to the same function.

Regression: `src/swarm/tools/pickMatchesVetoedTarget.test.ts` (11 tests) asserts both imports are the same function and covers every behavioral difference above.

## L29 — duplicate `americanOddsToImpliedPct`

### Decision
`src/swarm/math/probabilityMath.ts` now exports one strict helper: it returns `undefined` for non-finite values, zero, and impossible American odds with `|odds| < 100`; otherwise it returns the implied probability percentage. Both `src/swarm/engine/unifiedDossier.ts` and `src/swarm/tools/claimGrounding/steamParsing.ts` use it.

The loose copy was used only by `unifiedDossier.extractSharpSteamMetrics`; no existing test or real caller needs it, and that path already gates odds arrows on at least one side having `|odds| >= 100`. Valid fixtures use odds with magnitude >= 100.

Regression: `src/swarm/engine/impliedOddsConsolidation.test.ts` (5 tests) covers helper validation, `steamParsing` extraction for impossible vs valid odds, and dossier contra-steam behavior for impossible vs valid odds.

## Checks
- `npm run lint` (`tsc --noEmit`) — exit 0.
- Focused changed-path tests — 2 files / 16 tests pass; related existing veto/grounding/dossier tests also pass.
- Full unit suite — exit 0.
- Portable, simulation, dist, CLI, and server suites — all pass.
- `npm run build` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.

## PR
- Branch `fix/l48-structural-audit-dedupe` pushed; PR #379 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/379
