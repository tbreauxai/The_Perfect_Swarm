# L84 Walkthrough — Morning seat ordering, manager seat, Mistral precheck

## Summary
The morning plan now uses the manager seat and keeps the intended provider pool order `cloudflare -> nvidia -> openrouter -> cohere -> mistral -> gemini -> groq`, with Cohere ahead of Mistral. Mistral is included in the live-verify provider precheck. L85 remains merged on `main` `49a4f65b`.

## Root Cause
1. `buildDefaultAgents` added the manager seat only when `MISTRAL_API_KEY` existed; `COHERE_API_KEY` only added a manager when no standard seats existed. With Gemini/Groq/OpenRouter plus Cohere but no Mistral, the morning plan had no manager seat. With both Cohere and Mistral keyed, Mistral was selected ahead of Cohere for the manager.
2. `buildMorningSeatPlan` skipped the manager in the reserve pass (`if (isManagerSeat(a)) continue;`), so its configured seat did not reserve its provider/model. The manager was reassigned after the other seats, landing on OpenRouter while Cohere/Mistral stayed unused.
3. `PRECHECK_PROVIDERS` in `scripts/live-verify/providers.ts` excluded Mistral, even though `/models/live` and `discoverLiveModels` support Mistral.

## Changes
- `src/swarm/morning/index.ts`
  - Default manager seat uses Cohere `command-a-03-2025` when `COHERE_API_KEY` is set, else Mistral `mistral-small-latest` when `MISTRAL_API_KEY` is set, regardless of other standard seats.
- `src/swarm/engine/morningProviders.ts`
  - Exact pool order remains Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Mistral -> Gemini -> Groq (and both replacement lists carry that order).
  - Manager now participates in the reserve pass when its configured provider is not Groq/OpenRouter; duplicate manager seats rotate through judge candidates. The replacement pass skips seats already planned.
- `scripts/live-verify/providers.ts`
  - Added `'mistral'` to `PrecheckProvider` and `PRECHECK_PROVIDERS` (now 7 providers).
- `scripts/live-verify/README.md`
  - Documented Mistral and Cohere in the provider precheck and env notes.
- Tests
  - `src/swarm/engine/morningProviders.test.ts`: L84 covers exact pool and replacement-list order, all-provider seat list with manager `cohere`, Cohere-only manager without Mistral, and Cohere ahead of Mistral. Existing L73/e2e expectations updated for manager seat retention.
  - `src/swarm/engine/morningNoGroqPrimary.test.ts`: exact pool order and manager Mistral in the all-provider plan.
  - `scripts/live-verify/providers.test.ts`: precheck count 7, Mistral included in `PRECHECK_PROVIDERS`, and Mistral probed through `/models/live` with PASS result.
- `plans/fix-queues.md`
  - Updated L84 evidence, fix branch, fix, regression, checks, expected behavior, and assumptions.

## Not Changed
- L85 Cohere scorecard schema/repair (merged in PR #364).
- No paid models/tiers, roster size, verdict format, Supabase/Qdrant data, or interactive chat routing changes.

## Checks
- `npx tsc --noEmit` — pass
- Focused tests — 9 files / 78 tests pass
- `npm run test:unit` — 364 files / 2,821 passed / 6 skipped
- `npm run build` — pass

## PR
- PR #365 (open, unmerged) against `main` `49a4f65b`: https://github.com/tbreauxai/The_Perfect_Swarm/pull/365
