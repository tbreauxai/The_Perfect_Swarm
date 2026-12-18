# L82 Harness Walkthrough — L39c all-no-play acceptance

## Summary
L39c now accepts legitimate all-no-play runs with structured `no_play` and unstructured analyst seats when no analyst proposed a leg and the critic returns a consistent `no_play`. Real blanket vetoes and inconsistent critic `no_play` output still fail. L84 is recorded in the queue without a fix.

## Root Cause
L39c required every analyst scorecard to be structured (`!card.unstructured`) and have no picks to set `allAnalystPass`. A legitimate single run with a1 structured `no_play`, a2 unstructured with no structured picks, and critic `no_play` (no cited rows) therefore failed as if analysts had proposed legs, requiring cited rows and zero blanket veto.

## Changes
- `scripts/live-verify/checks.ts`
  - `allNoPlayAnalysts`: no analyst cited rows; scorecards present; every card has no picks/parlay rows and is either unstructured or structured `no_play`.
  - `criticNoPlayConsistent`: critic present, status `no_play`, no picks.
  - `allAnalystPass`: `allNoPlayAnalysts && cited.length === 0 && criticNoPlayConsistent`.
  - Blanket-veto failure still applies when an analyst proposed a leg or cited rows exist (`blanketVetoCount > 0` fails).
- `scripts/live-verify/checks.test.ts`
  - Added regression for single all-no-play with structured a1 `no_play` and unstructured a2 (passes).
  - Added regression for analyst pick + cited row + unstructured a2 + blanket veto (fails).
  - Added regression for all-no-play analysts with critic `no_play` carrying picks (fails).
  - Updated existing all-pass test title to include all-no-play.
- `scripts/live-verify/README.md`
  - Documented all-no-play acceptance in the L39c check row.
- `plans/fix-queues.md`
  - Recorded L84: Cohere and Mistral are not assigned in the morning plan because OpenRouter ranks ahead of Cohere and the morning seat plan skips the manager seat; Mistral is excluded from live-verify precheck. Queued only; not fixed.

## Not Changed
- No app logic, production engine code, provider roster, live-verify fixtures, or L84 behavior changed.
- No L84 fix was made.

## Checks
- `npx tsc --noEmit` — pass
- Focused tests — 3 files / 28 tests pass
- `npm run test:unit` — 364 files / 2,814 passed / 6 skipped
- `npm run build` — pass

## PR
- PR #363 (open, unmerged) against `main` `5a3aec62`: https://github.com/tbreauxai/The_Perfect_Swarm/pull/363
