# The_Perfect_Swarm Fix Queues

Base: `main` `c2093204` (live build header `d72da51f2c97`, workflow `wf-1797498235474`).

## Live-verified on main
- [x] L40b — paged planner overhead and safe single-prompt fallback (PR #312).
- [x] L27c — tight-slate Market price, Steam, Divergence, Health Balance.
- [x] L40 — a2 full-slate dossier paging on heavy rows.
- [x] L31 — stale lesson R# sanitization.
- [x] L30 — passResult proposal accounting.

## Open
- [ ] L27 — residual a1 visibility on 20-game / 131-row full slate.
  - Evidence: a1 prompt had rIdCount 120, omitted seventh-option rows (e.g. R7, R28, R42, R63, R77), and only 10/20 full `=== GAME DOSSIER: <event_id> ===` sections; a2 paged calls saw 20 games / 131 rows / 20 dossiers.
  - Fix branch: `fix/l27-a1-visibility` (off `main` `c2093204`). PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/313 (open, unmerged).
  - Fix: single-prompt large-slates use compact all-game dossiers when they fit; coverage gate now requires all full dossier sections, every slate R# row, and provider char/token budget, otherwise L40b paging takes over; header rendering allows all options per game; single-seat telemetry counts R# rows across headers + dossier.
  - Regression: `marketFullSlate.test.ts` L27d (a1/NVIDIA, 20 games / 131 rows -> 3 pages, rIdCount 131, 20/20 full dossiers, all Health Balance/Market signals, per-call char/token limits).
  - Checks: focused 4 files / 24 tests pass; `npx tsc --noEmit` pass; `npm run test:unit` 354 files / 2,609 pass / 6 skipped.
  - Live verification: pending staging/live run of the same 20-game workflow; expect a1 `rIdCount: 131`, `dossierSectionsIncluded: 20`, `dossierFullSectionsIncluded: 20`, `dossierTruncated: false`, all 20 dossier headers and all 131 rows present within NVIDIA limits.
