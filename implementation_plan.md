# L89 — Deterministic Hard-Game Follow-Up Plan

## Goal
Remove the extra LLM tool-selection call in the hard-game follow-up path and execute the follow-up tools from the already-computed deterministic `followUpToolsByGame` map. Keep the same follow-up tool coverage/cap, result shape, error handling, timeouts, seats, routing, budgets, O18 anti-pass behavior, and critic prefetch (PR #265).

## Base / Branch
- Base: `main` `1bc2f55e` (L88 merged, PR #373)
- Branch: `fix/l89-deterministic-hard-game-followup`

## Investigation
- Path: `src/swarm/engine/seatToolLoop.ts`, `hardGameFollowUpRound` (called from the prefetch betting-seat path and the normal post-tool-round path).
- `detectHardGames()` in `src/swarm/engine/hardGameFollowup.ts` computes `followUpToolsByGame` deterministically: for each hard game, untried core key-fact tools from registry order (`get_matchup_fundamentals`, `get_injury_and_roster_delta`, `get_market_movement`), excluding traced/successful tools. `followUpTools` is the union.
- Before: after computing the map, `hardGameFollowUpRound` built a `HARD GAME FOLLOW-UP` prompt and called `runAgentWithDeadline(followUpPrompt, buildToolsConfig(followUpNativeTools))` to ask the model to choose up to `HARD_GAME_FOLLOWUP_MAX_CALLS` (2) follow-up calls; parsed output was filtered to the hard games/allowed tools and then executed via `executeCalls(..., { extraCap: 2 })`.
- After: filter hard games to those actually tried in the first round (`toolCallTrace`), so games skipped by `maxToolCalls` stay covered by that cap (preserves `runNov20i` S3 cap=6 fixture). Build follow-up calls directly from `assessment.followUpToolsByGame`, round-robin across hard games, cap at `HARD_GAME_FOLLOWUP_MAX_CALLS`, set `get_market_movement` `market_type` with `resolvePrefetchMarketType(params.marketTypesByGame?.[gId] ?? params.marketType)` and other tools `{ game_id }`, then execute with `executeCalls(..., { extraCap: 2 })` as before. Spreading calls across hard games keeps per-game market/injury coverage and pick output stable on the `criticAuditPicks` fixture. No `HARD GAME FOLLOW-UP` LLM call and no extra LLM round.
- Preserved: strict-run early return, morning-schema early return, assessment guard, 1500ms per-tool timeout/cache in `executeToolWithCacheAndTimeout`, 2-call extra cap, result fields (`toolEvidence`, `toolEvidenceItems`, `toolCallsExecuted`, `toolCallTrace`, `marketToolRecords`, `coveredEventIds`), and normalized `rounds` (now counts LLM rounds only: prefetch hard path 1, anti-pass 2; normal hard path 2).
- O18 anti-pass remains unchanged in `seatToolLoop.ts`; existing tests in `seatToolLoop.test.ts` cover a2 anti-pass re-run and morning pass acceptance.

## Changes
1. `src/swarm/engine/seatToolLoop.ts`: deterministic follow-up selection; remove LLM follow-up prompt/parse and `normalizeKeyFactTool` import; remove `hardGameFollowUpRan` round increment.
2. `src/swarm/engine/hardGameFollowup.test.ts`: update fixtures for no LLM follow-up call, exact computed tools (`market_type: all` for market), cap at 2, same tool coverage/evidence/picks; prefetch fixture expects 1 LLM call and same tools invoked; multi-hard-game round-robin coverage test added. Existing `criticAuditPicks` and `runNov20i` fixtures pass with unchanged pick coverage and maxToolCalls cap.

## Checks
- [x] `npx tsc --noEmit`
- [x] Focused tests — hardGameFollowup 10, seatToolLoop 22 (incl. O18 anti-pass/morning checks), criticAuditPicks 7, runNov20i 5: 44 pass
- [x] `npm run test:unit` — 368 files, 2,859 passed, 6 skipped
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs`
