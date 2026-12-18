# L80 Implementation Plan — L39c critic compaction retry swap

## Goal
Fix the live-verify L39c harness check so a later critic retry after compaction can legitimately report `systemSwapped:false`, while the first compaction event must prove the system swap and all compaction events must fit. Add regression tests, run checks, and open an unmerged PR against `main` `a96faad9`.

## Base / Branch
- Base: `main` `a96faad9`
- Branch: `fix/l80-l39c-compaction-swap`
- PR: #369 (https://github.com/tbreauxai/The_Perfect_Swarm/pull/369), open, do not merge

## Root Cause
- `scripts/live-verify/checks.ts` L39c asserted `event.systemSwapped === true && event.fits === true` on every `Critic Prompt Compacted for Provider Budget` event.
- After the first compaction swaps in the compact critic system, a second retry does not need another swap and can log `systemSwapped:false`, so the harness false-failed even when the swap succeeded and fit.

## Design
1. `scripts/live-verify/checks.ts`
   - Treat the first compaction event in chronological order as the swap proof: require `systemSwapped === true`.
   - Require `fits === true` on every compaction event, including later retries.
   - Allow later retry events after the first compaction to have `systemSwapped:false` or `true`.
   - Keep zero compaction events as a pass (not-triggered).
   - A missing/false swap on the first event still fails.
2. `scripts/live-verify/checks.test.ts`
   - Keep single-event `systemSwapped:false` failure.
   - Add regression: first missing swap + later swap fails; first swap + later `systemSwapped:false` with `fits:true` passes; later retry not fitting fails; no compaction passes.
3. `scripts/live-verify/README.md`: document first-event swap proof and later retry behavior.
4. `plans/fix-queues.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`: record L80 root cause, fix, checks, PR #369.

## Not Changed
- Runtime critic compaction/swap logic in `Agent`/scorecard execution.
- L48 behavior (already merged in PR #330; live fallback check remains with the audit chat).
- No files added/removed/renamed; architecture map unchanged.

## Checks
- `npx tsc --noEmit` — pass.
- Focused tests (`scripts/live-verify/checks.test.ts`, `scripts/live-verify/sse.test.ts`) — 2 files / 28 tests pass.
- `npm run test:unit` — 365 files, 2,839 passed / 6 skipped.
- `npm run build` — pass.

## Assumptions
- No `Jarvis/` folder exists in this workspace; L80 was reconstructed from the request and existing L39c code/tests.
- `criticCompactions` summary order matches SSE frame order (pushed as events are read).
