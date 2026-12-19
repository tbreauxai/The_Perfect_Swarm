# L89 Deterministic Hard-Game Follow-Up Walkthrough

## Removed call
- **Where:** `src/swarm/engine/seatToolLoop.ts`, `hardGameFollowUpRound`.
- **Call:** `runAgentWithDeadline(followUpPrompt, buildToolsConfig(followUpNativeTools))` with the `HARD GAME FOLLOW-UP` prompt (built by `buildFittedUserPrompt(followUpBody, JSON.stringify(followUpNativeTools))`), followed by `followUpRegistry.parseToolCalls(followUpOutput)` and filtering/slicing.
- **Why it existed:** after the first tool round, `detectHardGames()` computed `hardGameIds`, `followUpToolsByGame`, and `followUpTools` deterministically, then the code still asked the model to choose up to 2 follow-up tool calls from those tools.

## Behavior before
1. Prefetch betting-seat path or normal tool round runs first tools.
2. `detectHardGames()` computes hard games and untried core key-fact tools per game (`get_matchup_fundamentals`, `get_injury_and_roster_delta`, `get_market_movement`).
3. If hard games exist, tools are available, and not strict/morning: an extra LLM call (`HARD GAME FOLLOW-UP` prompt + scoped tool schema) asks the model for up to 2 follow-up calls.
4. Parsed calls are filtered to hard games and `followUpToolsByGame[gameId]`, sliced to `HARD_GAME_FOLLOWUP_MAX_CALLS` (2), then executed with `executeCalls(..., { extraCap: 2 })`.
5. Extra LLM round is counted in `rounds` (normal hard path 3, prefetch hard path 2, prefetch anti-pass 3).

## Behavior after
1. Same first tools and same `detectHardGames()` map.
2. Follow-up eligibility is limited to hard games with a trace entry from the first round; games skipped by `maxToolCalls` stay covered by that cap (keeps `runNov20i` S3 cap=6 fixture).
3. Calls are built directly from `assessment.followUpToolsByGame` in registry-checked round-robin order across hard games, capped at `HARD_GAME_FOLLOWUP_MAX_CALLS` (2):
   - `get_market_movement` uses `{ game_id, market_type: resolvePrefetchMarketType(params.marketTypesByGame?.[gId] ?? params.marketType) }` (default `all`).
   - Other key-fact tools use `{ game_id }`.
4. Calls run through the same `executeCalls(..., { extraCap: 2 })` path, so cache, 1500ms per-tool timeout, result fields, evidence merging, and error returns are unchanged.
5. No `HARD GAME FOLLOW-UP` LLM call or extra LLM round; `rounds` counts LLM rounds only (normal hard path 2, prefetch hard path 1, prefetch anti-pass 2).
6. Strict/morning guards, trace/timeout/error handling, provider seats, routing, budgets, critic prefetch (PR #265), and O18 anti-pass remain unchanged.

## Regression coverage
- `src/swarm/engine/hardGameFollowup.test.ts` (10 tests):
  - hard-game follow-up uses exactly the computed tools, no `HARD GAME FOLLOW-UP` LLM call, only hard game targeted, final pick preserved.
  - deterministic cap at 2 when computed map has more tools.
  - round-robin spread across hard games keeps final picks and tools invoked.
  - hard prefetch betting seat gets deterministic follow-up with 1 LLM call, same tools/evidence/picks.
  - normal games and morning judge runs still skip follow-up.
- Existing fixtures unchanged and passing:
  - `src/__repro__/criticAuditPicks.repro.test.ts` (7 tests): pick coverage unchanged (Pelicans +12.5 preserved, Lobos -8.5/35+ PPG stripped).
  - `src/__repro__/runNov20i.repro.test.ts` (5 tests): Groq `maxToolCalls=6` cap unchanged.
  - `src/swarm/engine/seatToolLoop.test.ts` (22 tests): O18 anti-pass re-run and morning pass acceptance tests pass.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests — hardGameFollowup 10, seatToolLoop 22, criticAuditPicks 7, runNov20i 5: all pass (44 tests).
- `npm run test:unit` — 368 files, 2,859 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (no tracked diff).

## PR
- Branch `fix/l89-deterministic-hard-game-followup` pushed; PR #374 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/374
