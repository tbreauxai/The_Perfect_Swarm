# L47 Item 2 — TPS Safe Cleanup Batch Plan

## Goal
Complete the three safe cleanup fixes from structural audit L47 item 2 in `The_Perfect_Swarm`:
1. L22: `MemoryCortex.wipeCollection` must report persist-file delete failures instead of hiding them in an empty catch.
2. L23: optimization result application must write `swarm_settings` through the shared sanitizer and dispatch storage in both branches.
3. L16: delete dead files after confirming no real importers in `src`, `scripts`, or `tests`.

No other behavior changes, new dependencies, or env/flag changes.

## Base / Branch
- Base: `main` `dbe2d7c` (L94 merged, PR #376)
- Branch: `fix/l47-safe-cleanup-batch`

## Investigation
- `src/swarm/memory/cortex.ts` `wipeCollection`: no-appId path catches persist-file unlink errors with `catch {}` and returns `true`. Storage adapters return booleans on failure; returning `false` with a warning matches existing failure reporting and lets callers see the failure.
- `src/components/optimization/useOptimizationRunner.ts` `applyBestToSettings`: full-swarm branch writes parsed `swarm_settings` directly and dispatches storage; fallback branch writes directly without dispatch, skipping `sanitizeSettingsForStorage`.
- `src/hooks/useSwarmSettings.ts` already owns `sanitizeSettingsForStorage` and `swarm_settings` persistence.
- Dead-file import check:
  - `src/services/profilerService.ts`: only importer is its shim test `src/services/profilerService.test.ts`; delete both.
  - `src/swarm/conversation/slidingWindow.ts`: only importer is `src/swarm/conversation/slidingWindow.test.ts`; delete both.
  - `src/swarm/memory/{consolidation,persistence,ranking,storage}/index.ts`: no imports in `src`, `scripts`, or `tests`; delete all four.
  - `src/swarm/tools/registry.bench.ts`: no references; delete.
  - Keep root `task.md`, `implementation_plan.md`, `walkthrough.md`.

## Changes
1. `src/swarm/memory/cortex.ts`: log warning and return `false` when persist-file unlink throws.
2. `src/hooks/useSwarmSettings.ts`: add exported `persistSwarmSettings` helper that sanitizes, writes `swarm_settings`, and dispatches `storage`.
3. `src/components/optimization/useOptimizationRunner.ts`: use `persistSwarmSettings` in both full-swarm and single-model write paths.
4. Tests:
   - `src/swarm/memory/cortexWipe.test.ts`: regression test where persist unlink throws (persistPath is a directory) and `wipeCollection` returns `false` with warning.
   - `src/hooks/persistSwarmSettings.test.ts` (jsdom): helper strips keys/tokens, writes sanitized settings, and dispatches storage.
5. Delete confirmed dead files and their shim/test-only tests.

## Checks
- [x] `npm run lint` (`tsc --noEmit`) — exit 0
- [x] Focused changed-path tests — 6 files / 22 tests pass
- [x] Full test suite — unit 371 files / 2,865 passed / 6 skipped; portable, simulation, dist, CLI, and server pass
- [x] `npm run build` — exit 0
- [x] `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff
