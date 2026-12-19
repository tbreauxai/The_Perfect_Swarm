# Full-slate board event cap — allow 37-event requests (bounded)

Base: `main` `26d4fb1` (PR #370 merged).
Branch: `fix/full-slate-events-cap`.
PR: #371 — https://github.com/tbreauxai/The_Perfect_Swarm/pull/371 (open, do not merge).

## Stage 1 — Architect
- [x] Pulled latest main `26d4fb1`, created branch, read wireContract/historyScope/analyze.ts/slimPayload/gameContext/supabase/engine limits/tests.
- [x] Root cause: `resolveTrustedRetrievalScope` caps root `eventIds` at `MAX_UNIQUE_EVENTS = 20`, so the 37-event DuelOdds full-slate board request returns 400 `event_ids_limit_exceeded` before workflow/provider calls.
- [x] Contract: keep `MAX_UNIQUE_EVENTS = 20` for strict retrieval envelopes (`retrievalContext` groups/snapshotRefs); add `MAX_SLATE_EVENTS = 64` for root full-slate `eventIds` with no retrieval envelope. Absurd payloads above 64 still return 400 `event_ids_limit_exceeded`.
- [x] Plan: update wireContract + fixture pin + historyScope, add resolver/route regressions (37 accepted + reaches workflow, old 20 envelope boundary, 65 rejected), update architecture-map generator, docs, checks.

## Stage 2 — Codesmith
- [x] `src/swarm/contract/wireContract.ts`: add `MAX_SLATE_EVENTS = 64` and expose it in `WIRE_CONTRACT_V1_DESCRIPTOR.caps`.
- [x] `fixtures/wire_contract_v1.json` + `.sha256`: sync descriptor fixture and pin hash.
- [x] `src/swarm/engine/historyScope.ts`: import/re-export `MAX_SLATE_EVENTS`; root `eventIds` cap uses `MAX_SLATE_EVENTS` when no explicit `retrievalContext`, else `MAX_UNIQUE_EVENTS`; unique-events check mirrors that.
- [x] `src/swarm/engine/historyScope.test.ts`: 37-event root scope accepted; 64 accepted / 65 rejected; old 20-event retrieval envelope boundary preserved (20 accepted, 21 rejected).
- [x] `src/swarm/server/fullSlateEvents.test.ts`: stream request with 37 events / 222 rows reaches `executeSwarmWorkflow`; 65 events rejected 400; old 20-event retrieval envelope boundary accepted at 20 / rejected at 21.
- [x] `scripts/generate-architecture-map.mjs`: report `MAX_SLATE_EVENTS` from wireContract source.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` — pass.
- [x] Focused tests (`historyScope.test.ts`, `wireContract.test.ts`, `fullSlateEvents.test.ts`, `capabilitiesAndClient.test.ts`) — 4 files / 22 tests pass.
- [x] `npm run test:unit` — 366 files / 2,846 passed / 6 skipped.
- [x] `npm run build` — pass.
- [x] Run architecture map generator — wrote `docs/ARCHITECTURE_MAP.md` (gitignored).

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md` (L86), `implementation_plan.md`, `task.md`.

## Stage 5 — Git Master
- [x] Code commit `c7b819d` pushed to `fix/full-slate-events-cap`.
- [x] PR #371 opened against `main`; do not merge.
- [ ] Docs commit pushed.
