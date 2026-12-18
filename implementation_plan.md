# L83 Implementation Plan — Manager synthesis timeout and failover

## Goal
Prevent manager synthesis from consuming the 240s run budget when a provider hangs, fail over to another provider/model within the chain, and keep timeout diagnostics/recovery intact.

## Base / Branch
- Base: `main` `2f030b90`
- Branch: `fix/l83-manager-synthesis-failover`
- PR: #362 (open, unmerged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/362

## Root Cause
- `executeManagerSynthesis` (normal and scorecard paths) and the deep-verification `AnalysisLifecycle` called `managerAgent.run` with no explicit per-call or total synthesis deadline. Per-target failover exists in `Agent.run`, but the manager chain includes many providers, each with 18–25s provider timeouts (NVIDIA lightning gets 18s per request and one adapter timeout retry), plus Gemini timeout retries and Groq TPM waits. A hung primary plus slow/failed backups could keep the chain busy past the 240s `run_timeout`.
- The timeout's `[Market Proposer]` label was a streaming diagnostics artifact: an analyst call aborted by the seat/run deadline threw `AbortError` out of `Agent.run` before any `Failed execution` event, leaving its entry in `inFlightSeats`; the timeout handler then reported the oldest stale seat instead of the active `Manager Node` synthesis call.

## Design
1. `src/swarm/engine/synthesisPipeline.ts`
   - Export `MANAGER_SYNTHESIS_CALL_TIMEOUT_MS = 25_000`, `MANAGER_SYNTHESIS_TOTAL_TIMEOUT_MS = 90_000`, `MANAGER_SYNTHESIS_RUN_RESERVE_MS = 15_000`, and `resolveManagerSynthesisTimeoutMs`.
   - Add `runManagerSynthesisCall`: injects a bounded per-call `timeoutMs` (capped at 25s; existing provider fast caps stay active), combines the run signal with a local deadline controller, and races the provider call against a hard total deadline (90s, reduced by remaining run deadline minus 15s reserve). Timeout aborts the active call and rejects as `manager_synthesis_timeout` so existing specialist recovery/partial fallback runs before 240s.
   - Use it in `executeManagerSynthesis`; honor smaller variant `timeoutMs` values, never let them exceed the cap.
2. `src/swarm/lifecycle.ts`
   - Route the deep-verification manager synthesis call through `runManagerSynthesisCall` so that path is also bounded.
3. `src/swarm/agent.ts`
   - On abort/AbortError, emit a terminal `Failed execution` event before rethrowing so streaming `inFlightSeats` is cleared and timeout diagnostics do not report stale analyst seats.
4. `src/swarm/morning/gameContext.ts`
   - Collect unresolved 32-hex IDs and emit one aggregated warning (`count` + up to three sample IDs) when multiple IDs are skipped; keep the original single-ID message and skip behavior unchanged.

## Tests
- `src/swarm/engine/synthesisPipeline.test.ts`: L83 hung NVIDIA lightning synthesis fails over to Cloudflare and completes within the per-call timeout; hung primary plus hung backup stops at the total manager deadline (<240s) and recovers critic-approved specialist picks.
- `src/swarm/morning/gameContext.test.ts`: 12 unresolved 32-hex event IDs produce one aggregated warning (`count=12`) and are still skipped.

## Checks
- `npx tsc --noEmit` pass
- Focused tests: 5 files / 54 tests pass; gameContext + contract store tests 2 files / 15 tests pass after log-format compatibility fix
- `npm run test:unit` 364 files / 2,812 passed / 6 skipped
- `npm run build` pass
- `node scripts/generate-architecture-map.mjs` no diff
