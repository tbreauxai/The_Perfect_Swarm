# L83 Walkthrough — Manager synthesis timeout and failover

## Summary
Manager synthesis now has a bounded per-call timeout, a total failover deadline below the 240s run deadline, and stale-seat diagnostics are cleared on aborted calls. The repeated unresolved-hex warning is aggregated without changing scope resolution.

## Root Cause
- `manager_synthesis` had no explicit per-call or total deadline at the synthesis call site. Provider failover in `Agent.run` worked per target, but a hung primary plus multiple slow/failing fallbacks (18–25s each, NVIDIA lightning retry included) could exhaust the 240s run budget before recovery.
- `[Market Proposer] (nvidia / nvidia/nemotron-3.5-lightning-30b-a3b)` was a stale streaming attribution: an aborted analyst call exited `Agent.run` without emitting `Failed execution`, so the timeout handler selected the oldest `inFlightSeats` entry instead of the active `Manager Node` call.

## Changes
- `src/swarm/engine/synthesisPipeline.ts`
  - Added `MANAGER_SYNTHESIS_CALL_TIMEOUT_MS` (25s), `MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS` (90s), `MANAGER_SYNTHESIS_RUN_RESERVE_MS` (15s), `resolveManagerSynthesisTimeoutMs`, and `runManagerSynthesisCall`.
  - `executeManagerSynthesis` now calls through the bounded helper; active calls are aborted on total deadline and flow into existing specialist recovery/partial fallback.
- `src/swarm/lifecycle.ts`
  - Deep-verification manager synthesis uses the same bounded helper.
- `src/swarm/agent.ts`
  - Aborted provider calls emit `Failed execution` before rethrow, clearing stale `inFlightSeats` entries in SSE timeout diagnostics.
- `src/swarm/morning/gameContext.ts`
  - Aggregates multiple unresolved 32-hex IDs into one warning (`count=N sample=...`); single-ID warning text and skip behavior remain unchanged.
- Tests
  - `src/swarm/engine/synthesisPipeline.test.ts`: L83 hung NVIDIA lightning fails over to backup and completes; hung primary + hung backup hits the total deadline before 240s and recovers critic-approved specialist picks.
  - `src/swarm/morning/gameContext.test.ts`: 12 unresolved 32-hex IDs produce one aggregated warning and are still skipped.

## Not Changed
- Provider selection/assigned roster, morning seat policy, verdict format, paid models, scope validation/resolution behavior, and Qdrant data.
- The exact `[Payload Scope] alias_missing` / `[History Context] alias_missing` log strings were not found in this repository; the analogous `[HistoryContextStore]` unresolved-hex spam was reduced.

## Checks
- `npx tsc --noEmit` — pass
- Focused tests — 5 files / 54 tests pass; gameContext + contract tests 2 files / 15 tests pass
- `npm run test:unit` — 364 files / 2,812 passed / 6 skipped
- `npm run build` — pass
- `node scripts/generate-architecture-map.mjs` — no diff

## PR
- PR #362 (open, unmerged) against `main` `2f030b90`: https://github.com/tbreauxai/The_Perfect_Swarm/pull/362
