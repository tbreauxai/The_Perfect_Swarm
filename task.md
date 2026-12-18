# L84 — Morning seat ordering, manager seat, and Mistral precheck

Base: `main` `49a4f65b` (L85 PR #364 merged).
Branch: `fix/l84-morning-seat-order`.

## Stage 1 — Architect
- [x] Verify base `49a4f65b`, create branch, and trace morning seat selection and precheck.
- [x] Found `buildDefaultAgents` only added manager with Mistral key (or Cohere when no other seats), and `buildMorningSeatPlan` skipped the manager's own seat in the keep pass, so manager was reassigned to OpenRouter and Cohere/Mistral stayed unused.
- [x] Found `PRECHECK_PROVIDERS` excluded Mistral even though `/models/live` supports Mistral.

## Stage 2 — Codesmith
- [x] Build the default manager seat with Cohere ahead of Mistral, including when Mistral is not keyed.
- [x] Keep the manager's configured non-Groq/non-OpenRouter seat in the morning plan reserve pass; use the intended pool order.
- [x] Add Mistral to the live-verify provider precheck list and docs.
- [x] Add regression tests for exact morning plan pool/seat list and Mistral precheck.
- [x] Update queue entry and walkthrough.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` pass.
- [x] Focused tests: 9 files / 78 tests pass.
- [x] `npm run test:unit`: 364 files / 2,821 passed / 6 skipped.
- [x] `npm run build` pass.

## Stage 4 — Scribe
- [x] Update `task.md`, `implementation_plan.md`, `walkthrough.md`, `plans/fix-queues.md`, and architecture map check.

## Stage 5 — Git Master
- [x] Commit, push branch, open PR #365 against `main` `49a4f65b`; do not merge. https://github.com/tbreauxai/The_Perfect_Swarm/pull/365
