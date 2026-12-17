# The_Perfect_Swarm Fix Queues

Base: `main` `c2093204` (live build header `d72da51f2c97`, workflow `wf-1797498235474`).

## Live-verified on main
- [x] L40b — paged planner overhead and safe single-prompt fallback (PR #312).
- [x] L27c — tight-slate Market price, Steam, Divergence, Health Balance.
- [x] L40 — a2 full-slate dossier paging on heavy rows.
- [x] L31 — stale lesson R# sanitization.
- [x] L30 — passResult proposal accounting.

## Open
- [ ] L27 — residual a1 visibility on 20-game / 131-row full slate.
  - Evidence: a1 prompt had rIdCount 120, omitted seventh-option rows (e.g. R7, R28, R42, R63, R77), and only 10/20 full `=== GAME DOSSIER: <event_id> ===` sections; a2 paged calls saw 20 games / 131 rows / 20 dossiers.
  - Fix branch: `fix/l27-a1-visibility` (off `main` `c2093204`). PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/313 (open, unmerged).
  - Fix: single-prompt large-slates use compact all-game dossiers when they fit; coverage gate now requires all full dossier sections, every slate R# row, and provider char/token budget, otherwise L40b paging takes over; header rendering allows all options per game; single-seat telemetry counts R# rows across headers + dossier.
  - Regression: `marketFullSlate.test.ts` L27d (a1/NVIDIA, 20 games / 131 rows -> 3 pages, rIdCount 131, 20/20 full dossiers, all Health Balance/Market signals, per-call char/token limits).
  - Checks: focused 4 files / 24 tests pass; `npx tsc --noEmit` pass; `npm run test:unit` 354 files / 2,609 pass / 6 skipped.
  - Live verification: pending staging/live run of the same 20-game workflow; expect a1 `rIdCount: 131`, `dossierSectionsIncluded: 20`, `dossierFullSectionsIncluded: 20`, `dossierTruncated: false`, all 20 dossier headers and all 131 rows present within NVIDIA limits.
- [ ] L39 — critic prompt size exceeds provider limits (Groq fallback skipped after OpenRouter circuit open).
  - Evidence: 20-game/131-row fixture `wf-1797501891750` and single-game `wf-1797502248909`; stage-1 critic skipped Groq with `prompt_exceeds_provider_limit` (2 skips main / 1 single) and fell through to slow Cloudflare (10,550 ms main; one malformed JSON after 67.8 s).
  - Fix branch: `fix/l39-critic-prompt-size` (off `main` `8d9f867`).
  - Fix: critic limits resolve from the first usable critic chain target (OpenRouter circuit-open -> Groq 5,600 chars / 1,500 input tokens + compact verdict instruction); tight critics get focused headers, rationale-free proposed-pick summaries, cited-row/Health Balance/Market compact dossiers, and a section-aware hard fit check (char + token) before send; `Agent.run` skips providers that reject the size and structure-compacts prompts only when no later target fits. OpenRouter critic reasoning stays disabled (L26).
  - Regression: `src/swarm/engine/criticPromptBudget.test.ts` (20-game/131-row OpenRouter-open-circuit critic call lands on Groq within 5,600 chars / 1,500 tokens, keeps R3/R43/R95 picks + target slate/dossier/evidence, no Groq `prompt_exceeds_provider_limit`, reasoning disabled; scorecard output contract also fits).
  - Checks: `npx tsc --noEmit` pass; `npm run test:unit` pass; `npm run build` pass.
  - Live verification: pending staging/live run; expect Groq critic call within 1,500 input tokens with zero `prompt_exceeds_provider_limit` skips, OpenRouter still circuit-open, and Cloudflare critic avoided when Groq succeeds.
