# L85 — Cohere scorecard parlay schema and repair

Base: `main` `48e927c5` (L82 harness PR #363 merged).
Branch: `fix/l85-cohere-scorecard-parlay`.

## Stage 1 — Architect
- [x] Verify base `48e927c5`, create branch, and trace Cohere fallback scorecard path (live `runScorecardSeat` + shadow-swarm `run.ts`).
- [x] Confirm Cohere JSON mode only sent `{ type: 'json_object' }` and scorecard calls never passed a JSON schema.
- [x] Confirm repair retry repeated schema-less JSON mode with only error text; L84 remains queued.

## Stage 2 — Codesmith
- [x] Add Cohere-compatible scorecard JSON schema (`buildScorecardResponseSchema`) with required parlay.rows/targetFit.
- [x] Pass `responseJsonSchema` from live scorecard and shadow scorecard calls; Cohere sends `response_format: { type:'json_object', schema }`.
- [x] Add explicit parlay repair guidance (`buildScorecardRepairPrompt`) and keep schema on repair/failover calls.
- [x] Exclude `responseJsonSchema` from Gemini request config.
- [x] Add regression tests for Cohere adapter schema, live repair path, shadow repair path, schema constraints, and Gemini exclusion.
- [x] Record L85 in queue docs and keep L84 queued.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` pass.
- [x] Focused tests: 5 files / 57 tests pass.
- [x] `npm run test:unit`: 364 files / 2,819 passed / 6 skipped.
- [x] `npm run build` pass.

## Stage 4 — Scribe
- [x] Update `task.md`, `implementation_plan.md`, `walkthrough.md`, `plans/fix-queues.md`, and architecture map.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #364 against `main` `48e927c5`; do not merge. https://github.com/tbreauxai/The_Perfect_Swarm/pull/364
