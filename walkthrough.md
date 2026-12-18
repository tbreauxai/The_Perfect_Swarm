# L80 Walkthrough — L39c critic compaction retry swap

## Root Cause
- L39c `scripts/live-verify/checks.ts` required `systemSwapped === true && fits === true` on every critic compaction event.
- A critic retry after the first compaction already swapped the compact system, so its second compaction event can legitimately log `systemSwapped:false`; the harness treated that as a failure.

## Changes
- **`scripts/live-verify/checks.ts`**
  - L39c now checks `criticCompactions[0].systemSwapped === true` as the swap proof and requires `fits === true` on all compaction events.
  - Later retry events after the first compaction may have `systemSwapped:false` or `true`.
  - No compaction events still passes; a missing/false first swap still fails; later non-fitting retries still fail.
  - Assertion name/detail now labels the first event and preserves all event details.
- **`scripts/live-verify/checks.test.ts`**
  - Added regression cases: first `systemSwapped:false` then `true` fails; first `true` then retry `false` passes; first `true` then retry `fits:false` fails; no compaction passes; existing single-event `false` failure preserved.
- **`scripts/live-verify/README.md`**
  - Updated L39c row: first compaction must have `systemSwapped:true`; all events must fit; later retries may have `systemSwapped:false`.
- **`plans/fix-queues.md`, `task.md`, `implementation_plan.md`**: recorded L80 and PR #369.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (`scripts/live-verify/checks.test.ts`, `scripts/live-verify/sse.test.ts`) — 2 files / 28 tests pass.
- `npm run test:unit` — 365 files, 2,839 passed / 6 skipped.
- `npm run build` — pass.

## Not Changed
- Critic compaction and system-swap runtime code.
- L48 code from PR #330; only the live fallback check remains with the audit chat.

## Assumptions
- No `Jarvis/` folder exists in this workspace; L80 was reconstructed from the request and code.
- Summary `criticCompactions` preserve SSE chronological order.

## PR
#369 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/369 (open, against `main` `a96faad9`, branch `fix/l80-l39c-compaction-swap`; do not merge).
