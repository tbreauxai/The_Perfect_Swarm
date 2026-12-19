# Full-slate Board Event Cap Walkthrough

## Root Cause
- `resolveTrustedRetrievalScope` in `src/swarm/engine/historyScope.ts` rejected root `body.eventIds` with more than `MAX_UNIQUE_EVENTS = 20` unique events (`event_ids_limit_exceeded`).
- Both `/api/swarm/stream` and `/api/swarm/analyze` validate the request through this function before starting the workflow.
- A DuelOdds full-slate board request with all 37 games (222 rows) therefore returned HTTP 400 in ~2.7 s, with no SSE stream, workflow, or provider call.

## Contract Decision
- Keep `MAX_UNIQUE_EVENTS = 20` for explicit retrieval envelopes (`retrievalContext` groups, `snapshotRefs`, parlay/bet-chat scopes): the old boundary stays bounded.
- Add `MAX_SLATE_EVENTS = 64` for plain full-slate root `eventIds` (no explicit `retrievalContext`). A 37-event request is accepted; 64 accepted; 65 rejected with HTTP 400 `event_ids_limit_exceeded`.
- No change to run timeouts (240 s default), seat deadlines/budgets (75 s, paging caps, provider budgets), or retrieval limits (`MAX_RETRIEVAL_GROUPS`, `MAX_UNIQUE_ENTITIES`, metadata bytes, snapshotRefs).

## Changes
- **`src/swarm/contract/wireContract.ts`**
  - Exported `MAX_SLATE_EVENTS = 64` and added it to `WIRE_CONTRACT_V1_DESCRIPTOR.caps`.
- **`fixtures/wire_contract_v1.json` + `fixtures/wire_contract_v1.sha256`**
  - Added `MAX_SLATE_EVENTS: 64` to the pinned wire contract fixture and refreshed its sha256.
- **`src/swarm/engine/historyScope.ts`**
  - Imported/re-exported `MAX_SLATE_EVENTS`.
  - Root `eventIds` cap: `hasExplicitRetrievalContext ? MAX_UNIQUE_EVENTS : MAX_SLATE_EVENTS`.
  - Unique event ids across groups cap mirrors the same selection; explicit envelopes keep the old 20-event error.
- **`src/swarm/engine/historyScope.test.ts`**
  - Existing caps test now asserts the old retrieval-envelope boundary explicitly (20 accepted, 21 rejected).
  - New test: 37-event full-slate root scope accepted; `MAX_SLATE_EVENTS` accepted; `MAX_SLATE_EVENTS + 1` rejected 400; 21 events in an explicit retrieval envelope still rejected.
- **`src/swarm/contract/wireContract.test.ts`**
  - Pins `MAX_SLATE_EVENTS = 64` alongside the existing 20-game sample/scope checks.
- **`src/swarm/server/fullSlateEvents.test.ts`** (new)
  - POST `/api/swarm/stream` with 37 events / 222 rows returns 200 SSE, reaches `executeSwarmWorkflow` once, and passes 37 scoped eventIds.
  - Old 20-event retrieval envelope boundary: 20 accepted and reaches workflow; 21 rejected 400 `event_ids_limit_exceeded`.
  - 65-event full-slate payload rejected 400 before workflow.
- **`scripts/generate-architecture-map.mjs`**
  - Reads caps from `wireContract.ts` and renders `MAX_SLATE_EVENTS` in the scope caps line.
- **`plans/fix-queues.md`, `task.md`, `implementation_plan.md`, `walkthrough.md`**: record L86 and PR.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (`historyScope.test.ts`, `wireContract.test.ts`, `fullSlateEvents.test.ts`, `capabilitiesAndClient.test.ts`) — 4 files / 22 tests pass.
- `npm run test:unit` — 366 files, 2,846 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (`docs/ARCHITECTURE_MAP.md`, generated file is gitignored).

## Not Changed
- Run deadlines/seat budgets, full-slate paging limits, provider prompt budgets, retrieval caps for explicit envelopes, DuelOdds proxy code (not in this repository).
- No live staging/production request was sent in this workspace.

## DuelOdds Proxy
- The DuelOdds proxy source is not in this repository. If the proxy validates `eventIds` with its own 20-event cap, it needs a matching change (align to the new 37/64-event full-slate contract or forward root `eventIds` unchanged). TPS now accepts up to 64 root eventIds for full-slate requests and keeps the 20-event cap only for explicit retrieval envelopes.

## PR
- #371 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/371 (open against `main` `26d4fb1`, branch `fix/full-slate-events-cap`; do not merge).
