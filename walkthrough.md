# L47 Item 2 — TPS Safe Cleanup Batch Walkthrough

## Problem
The structural audit's safe cleanup batch had three issues in `The_Perfect_Swarm`:
- `MemoryCortex.wipeCollection` swallowed persist-file `unlinkSync` errors in an empty catch and returned `true`.
- `useOptimizationRunner.applyBestToSettings` wrote `swarm_settings` directly; the single-model branch bypassed `sanitizeSettingsForStorage` and did not dispatch `storage`.
- Several dead shims/barrels/benchmark/test-only modules still shipped in the tree.

## Base / branch
- Base: `main` `dbe2d7c` (L94 merged, PR #376)
- Branch: `fix/l47-safe-cleanup-batch`

## Changes

### L22 — wipeCollection reports delete failure
`src/swarm/memory/cortex.ts`:
- Replaced the empty catch around the no-appId persist-file removal with a warning that includes the persist path and error message, then `return false`.
- Callers now see `false` when the persist file cannot be removed instead of a false success.
- Regression: `src/swarm/memory/cortexWipe.test.ts` sets `persistPath` to a directory (so `fs.unlinkSync` throws) and asserts `wipeCollection()` returns `false` and logs a warning.

### L23 — shared settings persistence helper
`src/hooks/useSwarmSettings.ts`:
- Added exported `persistSwarmSettings(stg)` which runs `sanitizeSettingsForStorage(stg)`, writes `swarm_settings` to `localStorage`, and dispatches a `storage` event on `window`.

`src/components/optimization/useOptimizationRunner.ts`:
- Both `applyBestToSettings` write paths (full-swarm combo and single-model fallback) now call `persistSwarmSettings(parsed)` instead of writing `localStorage` directly. Both paths now pass through the same sanitizer and dispatch storage.
- Focused test: `src/hooks/persistSwarmSettings.test.ts` (jsdom) verifies provider keys, agent API keys, and `appToken` are stripped, `ephemeralKeys` is forced true, remaining settings are preserved, and one `storage` event is dispatched.

### L16 — dead files deleted
Repo-wide checks across `src`, `scripts`, and `tests` (and the rest of the repo) found no real importers for the listed files. The only importers were the dead shim's own test and the test-only sliding window test, which were deleted with their targets.

Deleted:
- `src/services/profilerService.ts` (shim; only importer was `src/services/profilerService.test.ts`)
- `src/services/profilerService.test.ts`
- `src/swarm/memory/consolidation/index.ts` (barrel; no importers)
- `src/swarm/memory/persistence/index.ts` (barrel; no importers)
- `src/swarm/memory/ranking/index.ts` (barrel; no importers)
- `src/swarm/memory/storage/index.ts` (barrel; no importers)
- `src/swarm/tools/registry.bench.ts` (no references)
- `src/swarm/conversation/slidingWindow.ts` (test-only; only importer was its test)
- `src/swarm/conversation/slidingWindow.test.ts`

Kept from the audit list: none. Root `task.md`, `implementation_plan.md`, and `walkthrough.md` were kept and updated.

## Checks
- `npm run lint` (`tsc --noEmit`) — exit 0.
- Focused tests — 6 files / 22 tests pass (`cortexWipe`, `persistSwarmSettings`, `useSwarmSettings`, `memory-sharing`, `cortexWrites`, `cortexPersistence`).
- Full unit suite — 371 files, 2,865 passed, 6 skipped.
- Portable validation — pass.
- Multi-app simulation — pass.
- Dist import tests (ESM/CJS) — pass.
- CLI tests — pass.
- Server HTTP/SSE tests — pass.
- `npm run build` — exit 0.
- `node scripts/generate-architecture-map.mjs` — exit 0, no tracked diff.

## PR
- Branch `fix/l47-safe-cleanup-batch` pushed; PR #377 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/377
