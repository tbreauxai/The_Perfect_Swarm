# Full Board for Every Slate-Reasoning Seat — Walkthrough

## Problem
On `origin/main` `680fd6c`, several seats did not receive the complete slate:
- Paged analyst rows came from dossier entries, not header options, so rows lost board prices/lines.
- Early Risk Critic, Scorecard Critic, and Scorecard Manager ran over scoped/capped boards; early critic had no paging and scoped tool pulls.
- Normal Manager compile scoped headers/dossiers to proposed games; verification sliced `rawBoard` to 1,600 chars and lifecycle ran a single manager prompt.
- Paging was capped at 10 calls rather than the 64-event board limit.

## Base / Branch
- Base: `origin/main` `680fd6c`
- Branch: `fix/full-board-all-seats`

## Changes

### Shared full-board paging
`src/swarm/engine/fullBoardContext.ts` (new):
- `resolveCriticBoardLimits` / `resolveManagerBoardLimits` derive provider-specific char/token limits (Groq manager 18,000 chars / 5,800 input tokens).
- `planFullBoardPages` wraps full-slate planning with `maxPages: MAX_SLATE_EVENTS` (64).
- `formatFullBoardCompactText`, `pageBoardText`, `promptContainsFullBoard`.
- `mergeClassicCriticPages`, `mergeClassicSeatPages`, `mergeCriticScorecardPages`, `mergeScorecardSeatPages`, `mergeManagerResponses` preserve picks/verdicts/coverage across pages; critic merger unions plan-covered and tool-covered event ids.

`src/swarm/engine/fullSlatePaging.ts`:
- `rowsWithBoardPrices` formats every game header option with id, market, side, line, and price; `buildFullBoardEntries` enriches every header entry.
- Planner cap raised to `MAX_SLATE_EVENTS` (64 pages max); paged dossiers keep full team names and price-complete rows. 37 games → 6 pages (7,7,7,7,7,2); 64 games → 10 pages (9×7,1).

### Proposers and early Risk Critic
`src/swarm/engine/analystExecution.ts`:
- a1/a2 classic and scorecard paging uses full headers, full dossier entries, and price-complete rows; merged result/visibility reports all games and rows.
- Early Risk Critic parses full headers, builds full-board entries/page plans, computes per-page proposed-pick summaries from header options + dossier rows + per-pick `resolveSelectedGameIds`, and plans pages for both classic and scorecard modes.
- Classic paged critic carries `priorEvidenceItems` from prior tool runs; tool pulls are scoped only to the page's audit target event ids. Final instruction uses `Audit all N proposed leg(s)` on pages with proposed picks and a pass/no-picks review otherwise.

### Scorecard blackboard, critic, and manager
`src/swarm/engine/blackboard.ts`, `scorecardCritic.ts`, `scorecardManager.ts`, `index.ts`:
- Blackboard stores full `boardHeaders`/`boardEntries` and a full compact board up to 64 events; `boardTable`/`compactSlateBoard` default to all rows/events.
- Scorecard Critic renders the full board + cited rows, keeps `"Audit the analysts' picks against these rows"`, paginates when the single prompt does not fit, and merges per-page scorecards/coverage.
- Scorecard Manager paginates the full board across manager pages and sends all pages through `executeManagerSynthesis`; page results merge into one response.

### Normal manager and verification/lifecycle
`src/swarm/engine/synthesisPipeline.ts`:
- Compile builds full game slate + unified full dossier; if the single prompt does not cover/fit the full board (or exceeds the manager token ceiling), it plans full-board pages, refuses truncated fallback if paging fails, and sets `fullBoardPromptPages`.
- Oversize tool evidence trims whole EVENT blocks with `[evidence trimmed]` before generic trimming; paging evidence compaction preserves the trim marker. Single-game prompts use the existing trim path.
- `executeManagerSynthesis` sends/merges all `promptPages` (fit per provider ceiling); single normal manager prompts still trim safely.

`src/swarm/engine/verificationPipeline.ts`, `src/swarm/lifecycle.ts`:
- Verification passes full compact `fullBoard`, `rawBoard`, `dataSample`, all headers, and `fullBoardPages` to lifecycle.
- Lifecycle applies per-page directives and Groq limits, executes all manager pages, merges page JSON, and uses the full board for deterministic audits/grounding.

## Before / After Coverage (37-game / 222-row fixture)
| Seat | Before | After |
|---|---|---|
| a1 Quant Proposer | Up to 10 calls, rows missing header prices | 37 games / 222 rows with prices; 6 parts, max 4,805 chars / 1,755 tokens |
| a2 Market Proposer | Same price gap | 37 games / 222 rows; 6 parts, max 4,936 chars / 2,004 tokens |
| Early Risk Critic | Scoped to audit targets (2–3 games) | 37/37; classic 13 parts max 3,177 chars / 1,250 tokens; scorecard 10 parts max 3,704 / 1,448; pulls target-scoped |
| Scorecard Critic | Capped 24-row/24-event single prompt | 37/37; 12 parts max 3,792 chars / 1,493 tokens |
| Scorecard Manager | Capped 24-row/24-event single prompt | 37/37; 6 parts max 13,841 chars / 5,360 tokens |
| Normal Manager Node | Scoped to proposed games (17-game test: 3 games ≤9,000 chars) | 37/37; compile 6 parts max 13,053 / 5,007; execute 6 parts max 13,674 / 5,290 |
| Verification / lifecycle | 1,600-char sliced rawBoard; single manager prompt | Full 37-game compact board + 6 manager pages; verification pages max 5,429 chars / 2,313 tokens |

All prompt sizes are under their provider/seat caps (Groq analyst/critic ≤5,600 chars; Groq manager ≤18,000 chars and ≤5,800 tokens). Per-page critic splits are 10–13 parts for 37 games because critic budgets reserve verdict instructions; the 64-page max allows a 37-game critic board without dropping games.

## Regression Tests
`src/swarm/engine/fullBoardAllSeats.test.ts`:
- 37-game/222-row and 64-game/384-row planner coverage, no drop/repeat, fields/prices, prompt caps.
- a1 classic and a2 scorecard: every game/field/row once, visibility covers all 37.
- Early Risk Critic classic + scorecard: full board pages, scoped/empty tool pulls; exact audit phrase co-exists with full board.
- Scorecard Critic: all 37 games across pages, legacy audit phrase retained.
- Scorecard Manager: all 37 games across pages within char/token caps.
- Normal Manager compile + execute: all 37 games across pages at Groq limits.
- Verification + lifecycle: `rawData.fullBoard`/`rawBoard`/`dataSample` contain all 37 games/fields/prices; `fullBoardPages` forwarded; lifecycle sends/merges every page.

Updated obsolete scoping tests in: `criticScopedEvidence.test.ts`, `runNov20.repro.test.ts`, `runNov20f.repro.test.ts`, `wf1795307844843.repro.test.ts`, `wf1795376977763.p1.repro.test.ts`, `wf1795448851648.consolidated.repro.test.ts`, `criticPromptBudget.test.ts`, `scorecardMode.test.ts`, `synthesisPipeline.test.ts`, `marketFullSlate.test.ts`, `scorecardMode.server.test.ts`.

## Checks
- `npm run lint` — exit 0.
- Focused tests — pass.
- `npm run test:unit` — 372 files, 2,874 passed, 6 skipped.
- `npm test` — exit 0: unit 372 files / 2,874 passed / 6 skipped; portable, simulation, dist, CLI, and server suites all pass.
- `npm run build` — exit 0 (client + swarm bundles + d.ts).
- `node scripts/generate-architecture-map.mjs` — not run; no architecture-map change required by this change.

## Tyler Notes
- Every seat now sees all games/rows/fields, with prices restored from header options and paging used only to stay inside free-provider caps; no game, row, or field is dropped.
- Early critic / scorecard critic may make more pages than analysts (10–13 for 37 games) because their verdict/scorecard instructions reserve budget; each page still stays inside the critic provider cap.
- Tool pulls for critics stay scoped to proposed/target event ids even though the prompt shows the full board.
- No paid models, new providers, env/flag changes, or schema/DB changes.
- PR #381 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/381
