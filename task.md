# L47 Item 2 — TPS Safe Cleanup Batch

Base: `main` `dbe2d7c` (L94 merged, PR #376).
Branch: `fix/l47-safe-cleanup-batch`.

**[Stage 1 | Persona: Architect]**
- [x] Fetched latest `main` `dbe2d7c`; created branch `fix/l47-safe-cleanup-batch`.
- [x] Located L22 empty catch in `wipeCollection`, L23 direct `swarm_settings` writes in `useOptimizationRunner`, and shared sanitizer in `useSwarmSettings.ts`.
- [x] Confirmed dead-file importers across `src`, `scripts`, `tests`; only shim/test-only importers exist for profiler shim and sliding window.
- [x] Scoped fix: return `false` with warning on unlink failure; add `persistSwarmSettings` helper; delete confirmed dead files and test-only tests.

**[Stage 2 | Persona: Codesmith]**
- [x] Fixed `wipeCollection` persist-file delete failure reporting (`src/swarm/memory/cortex.ts`).
- [x] Added shared `persistSwarmSettings` helper (`src/hooks/useSwarmSettings.ts`) and used it in both `applyBestToSettings` paths (`src/components/optimization/useOptimizationRunner.ts`).
- [x] Added regression test `src/swarm/memory/cortexWipe.test.ts` and focused test `src/hooks/persistSwarmSettings.test.ts`.
- [x] Deleted confirmed dead files: `src/services/profilerService.ts`, `src/services/profilerService.test.ts`, `src/swarm/memory/consolidation/index.ts`, `src/swarm/memory/persistence/index.ts`, `src/swarm/memory/ranking/index.ts`, `src/swarm/memory/storage/index.ts`, `src/swarm/tools/registry.bench.ts`, `src/swarm/conversation/slidingWindow.ts`, `src/swarm/conversation/slidingWindow.test.ts`.

**[Stage 3 | Persona: QA Engineer]**
- [x] `npm run lint` — exit 0.
- [x] Focused tests — 6 files / 22 tests pass.
- [x] Full unit suite — 371 files, 2,865 passed, 6 skipped.
- [x] Portable, simulation, dist, CLI, server suites — all pass.
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.

**[Stage 4 | Persona: Scribe]**
- [x] Updated `walkthrough.md`, `implementation_plan.md`, `plans/fix-queues.md`, `task.md`.

**[Stage 5 | Persona: Git Master]**
- [x] Commit, push branch, open PR against `main`; not merged.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/377
