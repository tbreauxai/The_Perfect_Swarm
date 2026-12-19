# Full-slate Board Event Cap — Implementation Plan

## Goal
Make full-slate board requests with 37 events (222 rows) reach the workflow instead of failing with HTTP 400 `event_ids_limit_exceeded`, while keeping the old retrieval-envelope cap and rejecting absurd payloads.

## Base / Branch
- Base: `main` `26d4fb1` (PR #370 merged)
- Branch: `fix/full-slate-events-cap`
- PR: open, do not merge

## Root Cause
- `resolveTrustedRetrievalScope` rejects `body.eventIds` with more than `MAX_UNIQUE_EVENTS = 20` unique events (`src/swarm/engine/historyScope.ts` line ~471).
- `src/swarm/server/routes/analyze.ts` calls this validator for `/api/swarm/stream` and `/api/swarm/analyze`, so a board request with all 37 games returns 400 before any SSE/workflow/provider call.

## Contract Decision
- Keep `MAX_UNIQUE_EVENTS = 20` for explicit retrieval envelopes (`retrievalContext` groups, `snapshotRefs`, parlay/bet-chat scopes): the old boundary stays.
- Add `MAX_SLATE_EVENTS = 64` for plain full-slate root `eventIds` (no explicit `retrievalContext`): 37 accepted, 64 accepted, 65 rejected with 400 `event_ids_limit_exceeded`.
- Work stays bounded: only the event-id list cap changes for slate roots; retrieval groups, snapshotRefs, entity cap, metadata cap, run deadline (240s), seat deadlines/budgets, and full-slate paging limits are unchanged.

## Changes
1. `src/swarm/contract/wireContract.ts`
   - Export `MAX_SLATE_EVENTS = 64` and add it to `WIRE_CONTRACT_V1_DESCRIPTOR.caps`.
2. `fixtures/wire_contract_v1.json` + `fixtures/wire_contract_v1.sha256`
   - Sync the wire contract pin with the descriptor caps; recompute sha256.
3. `src/swarm/engine/historyScope.ts`
   - Import and re-export `MAX_SLATE_EVENTS`.
   - Root `eventIds` limit: `hasExplicitRetrievalContext ? MAX_UNIQUE_EVENTS : MAX_SLATE_EVENTS`.
   - Unique events across groups limit mirrors that; envelope paths keep `MAX_UNIQUE_EVENTS`.
4. Tests
   - `src/swarm/engine/historyScope.test.ts`: 37-event root slate accepted; max slate boundary accepted/rejected; old 20-event retrieval envelope boundary preserved (20 accepted, 21 rejected).
   - `src/swarm/server/fullSlateEvents.test.ts`: 37 events / 222 rows POST `/api/swarm/stream` returns 200 SSE and calls `executeSwarmWorkflow` with 37 scoped eventIds; 65 events rejected 400 `event_ids_limit_exceeded`; 21-event retrievalContext rejected 400.
   - `src/swarm/contract/wireContract.test.ts`: assert `MAX_SLATE_EVENTS` constant (keep 20-game sample fixture coverage).
5. `scripts/generate-architecture-map.mjs`
   - Extract caps from `wireContract.ts` and render `MAX_SLATE_EVENTS` in the scope caps line.

## Not Changed
- Run timeouts (`DEFAULT_RUN_DEADLINE_MS`, `OFFLINE_RUN_DEADLINE_MS`) and seat deadlines/budgets.
- Full-slate paging caps (`FULL_SLATE_PAGE_MAX_CALLS`), provider limits, and analyst prompts.
- Retrieval envelope caps (`MAX_UNIQUE_EVENTS = 20`, `MAX_UNIQUE_ENTITIES = 40`, `MAX_ENVELOPE_METADATA_BYTES = 4096`, snapshotRefs).
- DuelOdds repo/proxy code (not in this workspace); only the in-repo wire contract fixture/pin changes.

## Checks
- [x] `npx tsc --noEmit` — pass.
- [x] Focused tests: `historyScope.test.ts`, `wireContract.test.ts`, `fullSlateEvents.test.ts`, `capabilitiesAndClient.test.ts` — 4 files / 22 tests pass.
- [x] `npm run test:unit` — 366 files / 2,846 passed / 6 skipped.
- [x] `npm run build` — pass.
- [x] `node scripts/generate-architecture-map.mjs` — pass (`docs/ARCHITECTURE_MAP.md`, gitignored).

## PR
- #371 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/371 (open, do not merge).

## Assumptions
- Full-slate board requests arrive as plain root `eventIds` (slim-v1 or full task/data) without a strict retrieval envelope; live evidence shows the rejection at root `body.eventIds`.
- DuelOdds proxy code is not in this repository; if the proxy enforces its own 20-event cap, a matching DuelOdds change is needed (report in PR/final answer).
- Remote live verification is not available in this workspace.
