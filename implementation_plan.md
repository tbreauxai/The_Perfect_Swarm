# L82 Harness Implementation Plan — L39c all-no-play acceptance

## Goal
Fix the L39c live-verify check false failure on legitimate all-no-play single runs where a1 returns structured `no_play`, a2 is unstructured with no structured picks, and the critic returns `no_play` with no cited rows. Record L84 in the queue without fixing it.

## Base / Branch
- Base: `main` `5a3aec62`
- Branch: `fix/l84-l39c-all-no-play`
- PR: #363 (open, unmerged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/363

## Root Cause
`scripts/live-verify/checks.ts` computed `allAnalystPass` with `!card.unstructured` on every scorecard. An unstructured a2 card with no picks made `allAnalystPass` false, so L39c required nonempty cited rows and zero blanket veto even though no analyst proposed a leg and the critic's `no_play` was consistent with the empty cited rows.

## Design
1. `scripts/live-verify/checks.ts` L39c
   - Compute `allNoPlayAnalysts` when analyst cited rows are empty and every scorecard has no picks/parlay rows and is either unstructured or a structured `no_play`.
   - Require `cited.length === 0`, critic present, critic status `no_play`, and critic picks empty for a consistent all-no-play run.
   - Treat only that consistent all-no-play case as `allAnalystPass` so zero cited rows and empty `row_risks` are accepted.
   - Real blanket vetoes still fail: if any analyst proposes a leg (cited rows present), `allAnalystPass` is false and `blanketVetoCount > 0` fails. Inconsistent critic `no_play` with picks present also fails.
2. `scripts/live-verify/checks.test.ts`
   - Regression: single all-no-play with a1 structured `no_play` and a2 unstructured passes L39c.
   - Regression: single run with analyst proposal + cited row + unstructured a2 + `blanketVetoCount=1` still fails.
   - Regression: all-no-play analysts with critic `no_play` carrying picks still fails.
3. `scripts/live-verify/README.md`
   - Document all-no-play acceptance.
4. `plans/fix-queues.md`
   - Append L84: Cohere and Mistral unassigned in morning plan (OpenRouter ranks ahead of Cohere; morning seat plan skips manager seat) and Mistral excluded from live-verify precheck. Queued only; no fix now.

## Checks
- `npx tsc --noEmit` pass
- Focused tests: 3 files / 28 tests pass (`checks.test.ts`, `sse.test.ts`, `providers.test.ts`)
- `npm run test:unit`: 364 files / 2,814 passed / 6 skipped
- `npm run build` pass
