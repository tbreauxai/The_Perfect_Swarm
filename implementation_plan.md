# L84 Implementation Plan — Morning seat ordering, manager seat, Mistral precheck

## Goal
Fix the morning seat plan so the manager seat is used, provider order matches the intended morning pool (Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Mistral -> Gemini -> Groq, Cohere ahead of Mistral), and Mistral is included in the live-verify precheck. Add regression tests for the morning plan seat list and provider precheck. Open an unmerged PR against `main` `49a4f65b`.

## Base / Branch
- Base: `main` `49a4f65b`
- Branch: `fix/l84-morning-seat-order`
- PR: #365 (open, unmerged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/365

## Root Cause
1. `buildDefaultAgents` only added the manager seat when `MISTRAL_API_KEY` was set; `COHERE_API_KEY` only added a manager when no standard seats existed. With Gemini/Groq/OpenRouter plus Cohere but no Mistral, the morning plan had no manager seat. When both Cohere and Mistral were keyed, Mistral was chosen ahead of Cohere.
2. `buildMorningSeatPlan` skipped the manager in the first pass (`if (isManagerSeat(a)) continue;`), so the manager's configured seat did not reserve its provider/model. The manager was then reassigned from the replacement list after analysts/critic, landing on OpenRouter while Cohere/Mistral stayed unused.
3. `PRECHECK_PROVIDERS` in `scripts/live-verify/providers.ts` omitted Mistral even though `/models/live` and `discoverLiveModels` support Mistral.

## Design
1. `src/swarm/morning/index.ts`
   - Build the manager seat when `COHERE_API_KEY` is set (Cohere `command-a-03-2025`), else `MISTRAL_API_KEY` (Mistral `mistral-small-latest`), independent of whether other standard seats exist.
2. `src/swarm/engine/morningProviders.ts`
   - Keep the pool/replacement order exact: Cloudflare -> NVIDIA -> OpenRouter -> Cohere -> Mistral -> Gemini -> Groq.
   - Include the manager in the keep/reserve pass when its configured provider is not Groq/OpenRouter; duplicate manager seats rotate through judge candidates. Skip already-planned seats in the replacement pass.
3. `scripts/live-verify/providers.ts` and README
   - Add `'mistral'` to `PrecheckProvider` and `PRECHECK_PROVIDERS`; document Mistral (and Cohere) in precheck/env notes.
4. Tests
   - `src/swarm/engine/morningProviders.test.ts`: L84 test asserts exact pool/replacement order, all-provider seat list (manager Cohere), Cohere-only manager without Mistral, and Cohere ahead of Mistral; update L73/e2e expectations for manager seat retention.
   - `src/swarm/engine/morningNoGroqPrimary.test.ts`: exact pool order and manager Mistral in all-provider plan.
   - `scripts/live-verify/providers.test.ts`: precheck count 7 and Mistral probe/PASS coverage.

## Not Changed
- L85 Cohere scorecard schema/repair remains as merged.
- No paid models/tiers, verdict format, Supabase/Qdrant data, or roster size changes.

## Checks
- `npx tsc --noEmit` pass
- Focused tests: 9 files / 78 tests pass (`morningProviders.test.ts`, `morningNoGroqPrimary.test.ts`, `server/morning.test.ts`, `morningJudgmentAnalyze.test.ts`, `morningCacheBypass.test.ts`, `live-verify/providers.test.ts`, `seatBriefs.test.ts`, `slateMemoryFlag.test.ts`, `slateMemoryBudget.test.ts`)
- `npm run test:unit`: 364 files / 2,821 passed / 6 skipped
- `npm run build` pass
