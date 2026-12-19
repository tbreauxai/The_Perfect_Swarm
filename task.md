# L48 Fix 3 — TPS Veto Matcher and Implied-Odds Consolidation

Base: `main` `e9219f6` (L47 merged, PR #377).
Branch: `fix/l48-structural-audit-dedupe`.

**[Stage 1 | Persona: Architect]**
- [x] Fetched latest `main` `e9219f6`; created branch `fix/l48-structural-audit-dedupe`.
- [x] Compared both `pickMatchesVetoedTarget` copies line by line (`verificationPipeline.ts` vs `claimGrounding/vetoTargets.ts`).
- [x] Compared both `americanOddsToImpliedPct` copies (`unifiedDossier.ts` vs `claimGrounding/steamParsing.ts`).
- [x] Scoped fix: one shared matcher with strict row/event guards plus team-aware identity enrichment; one shared odds helper rejecting `|odds| < 100`.
- [x] Plan tests covering every behavioral difference and both import paths.

**[Stage 2 | Persona: Codesmith]**
- [x] Add shared pick identity helper and consolidate `pickMatchesVetoedTarget` in `claimGrounding/vetoTargets.ts`; re-export from `verificationPipeline.ts`.
- [x] Add shared `americanOddsToImpliedPct` to `math/probabilityMath.ts`; use it in `unifiedDossier.ts` and `steamParsing.ts`.
- [x] Add focused regression tests for matcher differences and odds validation/callers.

**[Stage 3 | Persona: QA Engineer]**
- [x] `npm run lint` (`tsc --noEmit`).
- [x] Focused changed-path tests — 2 files / 16 tests pass; related veto/grounding/dossier tests pass.
- [x] Full unit suite — exit 0.
- [x] Portable, simulation, dist, CLI, server suites — all pass.
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.

**[Stage 4 | Persona: Scribe]**
- [x] Update `walkthrough.md`, `implementation_plan.md`, `plans/fix-queues.md`, `task.md`.

**[Stage 5 | Persona: Git Master]**
- [x] Commit, push branch, open PR against `main`; do not merge.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/379
