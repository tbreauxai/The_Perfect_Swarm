# L94 — ControlPlaneStore Read Path Plan

## Goal
Wire the read path for stored guardrails and skill packs through `ControlPlaneStore` where the engine currently reads none. Read path only: no write path, no new tables or migrations, and no verdict/routing changes beyond applying stored guardrails and skill packs. Missing config, empty tables, and read failures keep the existing safe behavior.

## Base / Branch
- Base: `main` `061bf8f5` (L91 merged, PR #375)
- Branch: `fix/l94-control-plane-read-path`

## Live table check
- Supabase MCP `get_project_url` returned `https://uthqgfryvdyccvhosfpu.supabase.co` for project `uthqgfryvdyccvhosfpu`.
- `list_tables` and `execute_sql` returned `Unauthorized. Please provide a valid access token...`. No Supabase credentials are present in this workspace environment or `.env`, and an unauthenticated PostgREST probe returned 401.
- Row counts for `swarm_guardrails`, `swarm_skill_packs`, `swarm_learning_promotions`, and `swarm_eval_runs` could not be fetched here. No new tables or migrations were added.

## Investigation
- `ControlPlaneStore` (`src/swarm/server/controlPlaneStore.ts`) already exposes read-only live-capable methods: `listGuardrails(appId, { domain?, status?, fresh? })` and `listSkillPacks({ appId?, status?, fresh? })`, using existing `getSupabaseConfig()` env and service-role PostgREST. It is exported from `src/swarm/server/index.ts` but no engine file imports it.
- Existing engine guardrails: `src/swarm/engine/index.ts` loads `getDistilledDomainGuardrails` from `src/swarm/feedback/offlineReflection.ts` (in-memory + Qdrant), gates it on a universal frame / memory retrieval, and passes `distilledGuardrailsBlock` to personas/manager prompts.
- No engine skill-pack consumer exists.
- Prompt sinks: cluster analyst/critic seat system instructions (`clusterPipeline.ts` → `analystExecution.ts`, including compact/paged candidate paths), manager synthesis (`synthesisPipeline.ts`, betting and non-betting prompts), deep verification critic (`verificationPipeline.ts`), scorecard critic/manager (`scorecardCritic.ts`, `scorecardManager.ts`, `blackboard.ts`), and fast-path analyst (`fastPath.ts`).

## Changes
1. `src/swarm/engine/controlPlaneReadPath.ts` (new):
   - Creates `ControlPlaneStore` from existing Supabase env (or injected test store/fetch/env).
   - Reads only live guardrails and live skill packs for `targetAppId` in parallel; applies existing domain matching (`sports_analytics`/general profiles match app guardrails; specific domains match same/general).
   - Maps live guardrail rows to `DistilledDomainGuardrail`; formats bounded `=== DISTILLED DOMAIN GUARDRAILS ... ===` and `=== CONTROL-PLANE SKILL PACKS (LIVE) ===` blocks (max 4 guardrails, 3 packs, 1,600 chars/playbook, 4,000 chars total).
   - Candidate/retired rows, out-of-scope apps, and unrelated domains are ignored. Missing config, empty tables, or failed reads return the empty context without throwing. No write methods are called.
2. Prompt wiring:
   - `engine/index.ts`: reads control-plane context in parallel with memory guardrails (independent of `hasUniversalFrame`/`disableMemoryRetrieval`), passes `controlPlanePromptBlock` to cluster pipeline, synthesis, verification, blackboard, and fast path.
   - `clusterPipeline.ts` / `analystExecution.ts`: appends the block to seat directives after persona/guardrails and keeps it in compact/tight/first-page system instruction candidates.
   - `synthesisPipeline.ts`: adds block to betting manager prompt and non-betting universal section.
   - `verificationPipeline.ts`: appends block to critic historical baselines.
   - `blackboard.ts` / `scorecardManager.ts` / `scorecardCritic.ts`: renders block in scorecard critic and manager prompts.
   - `fastPath.ts`: appends block to fast-path analyst system instruction.
   - `feedback/offlineReflection.ts`: exports existing `guardrailDomainKey`, `isGenericGuardrailRequest`, `matchesGuardrailDomain` for reuse; behavior unchanged.
3. Tests:
   - `src/swarm/engine/controlPlaneReadPath.test.ts` (4): stored live rows + filtering; GET-only reads; empty tables; unconfigured env; read failure safe fallback.
   - `src/swarm/engine/controlPlaneReadPath.integration.test.ts` (2): stored rows reach analyst, critic, manager prompts; empty tables produce no control-plane block while workflow completes.
   - `src/swarm/engine/runDebugPersist.test.ts`: persist-off assertion now filters for `swarm_run_debug` because configured Supabase runs also fetch control-plane tables.

## Checks
- [x] `npx tsc --noEmit`
- [x] Focused tests — 4 files / 20 tests pass
- [x] `npm run test:unit` — 371 files, 2,869 passed, 6 skipped
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs` (no tracked diff)
