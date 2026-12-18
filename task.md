# L80 — Fix L39c critic compaction swap check

Base: `main` `a96faad9` (L78 PR #368 merged).
Branch: `fix/l80-l39c-compaction-swap`.

## Stage 1 — Architect
- [x] Verified latest main `a96faad9`, created branch, read AGENTS.md and checks.ts/checks.test.ts/sse.ts/README.
- [x] No `Jarvis/` folder exists in this workspace; no L80 entry in `plans/fix-queues.md`.
- [x] Root cause: L39c requires `systemSwapped:true` and `fits:true` on every critic compaction event; a later retry after the first compaction has `systemSwapped:false` and false-fails.
- [x] Plan: require first compaction event `systemSwapped:true`; require all compaction events `fits:true`; allow later retries `systemSwapped:false`; add regression tests; update README/queue/docs.

## Stage 2 — Codesmith
- [x] Update L39c compaction check in `scripts/live-verify/checks.ts`.
- [x] Add regression tests in `scripts/live-verify/checks.test.ts`.
- [x] Update README, queue, task/plan/walkthrough.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` pass.
- [x] Focused tests (`checks.test.ts`, `sse.test.ts`) 2 files / 28 tests pass.
- [x] Full unit tests: 365 files, 2,839 passed / 6 skipped.
- [x] `npm run build` pass.

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md`, `implementation_plan.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #369 against `main` `a96faad9`; do not merge.
