# L87 — Full-slate paging covers 37-64 events; critic guard reports analyst failures

Base: `main` `b391bb7` (PR #371 merged).
Branch: `fix/l87-full-slate-paging-critic-guard`.
PR: #372 https://github.com/tbreauxai/The_Perfect_Swarm/pull/372 (open, do not merge).

## Stage 1 — Architect
- [x] Pulled latest main `b391bb72`; created branch.
- [x] Root cause 1: `FULL_SLATE_PAGE_MAX_CALLS = 4` in `fullSlatePaging.ts` caps page plans at 4 × 7 = 28 games; 37-event and 64-event slates fail `planFullSlatePages`, so `analystExecution.ts:1868` throws before any provider prompt.
- [x] Root cause 2: when both analysts fail and the critic seat returns ok, the scorecard blackboard has the critic scorecard but no `blackboard.critic`, so `index.ts` marks `stage2CriticAuditFailed = true`; the final guard emits `Risk Critic failed or is degraded (critic); failing closed with NO PLAY.` instead of the analyst cause.
- [x] Contract: raise `FULL_SLATE_PAGE_MAX_CALLS` to 10 (ceil(MAX_SLATE_EVENTS 64 / 7)); keep per-call budgets, truncation refusal, and existing run/seat deadlines. Guard reports critic degradation only when the critic failed/degraded; when all analysts fail and critic is parsed/ok, fail closed NO PLAY with the analyst cause.

## Stage 2 — Codesmith
- [x] `src/swarm/engine/fullSlatePaging.ts`: max calls 10 (derived from `MAX_SLATE_EVENTS`); fix 2-digit page-label validation for 10 pages.
- [x] `src/swarm/engine/index.ts`: do not mark stage-2 critic audit failed when a parsed critic scorecard exists; detect all-analyst failure with healthy critic; emit analyst-failure fail-closed event/reason and NO PLAY fields, no critic-degraded message.
- [x] `src/swarm/engine/l87FullSlatePaging.test.ts` (new): 37-event plan covers all 37 (6 pages `[7,7,7,7,7,2]`) and reaches analyst calls; 64-event plan covers all 64 (10 pages `[7×9,1]`) and reaches analyst calls; per-call budgets and truncation refusal intact.
- [x] `src/swarm/engine/criticIntegrity.integration.test.ts`: both analysts fail + critic ok -> partial NO PLAY with analyst cause, no critic-degraded message/event.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit`
- [x] Focused tests: new L87 + critic suites 2 files / 16 tests pass; full unit covers `marketFullSlate.test.ts` and `partialResult.test.ts`.
- [x] `npm run test:unit` — 367 files, 2,851 passed, 6 skipped.
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs`

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md` (L87), `implementation_plan.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR against main; do not merge.
  - PR #372: https://github.com/tbreauxai/The_Perfect_Swarm/pull/372
