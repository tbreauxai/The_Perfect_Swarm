# L94 — ControlPlaneStore read path

Base: `main` `061bf8f5` (L91 merged, PR #375).
Branch: `fix/l94-control-plane-read-path`.

## Live Supabase check
- [x] Supabase MCP `get_project_url` confirmed project `uthqgfryvdyccvhosfpu` (`https://uthqgfryvdyccvhosfpu.supabase.co`).
- [ ] Live table check / row counts blocked: Supabase MCP `list_tables` and `execute_sql` returned `Unauthorized. Please provide a valid access token...`; the workspace has no `SUPABASE_URL` or service key, and unauthenticated REST returned 401. Row counts for `swarm_guardrails`, `swarm_skill_packs`, `swarm_learning_promotions`, and `swarm_eval_runs` were not obtained in this workspace.
- [x] No new tables or migrations added.

**[Stage 1 | Persona: Architect]**
- [x] Fetched latest main `061bf8f5`; created branch `fix/l94-control-plane-read-path`.
- [x] Located `ControlPlaneStore` in `src/swarm/server/controlPlaneStore.ts` (live read methods `listGuardrails`, `listSkillPacks`; no engine imports).
- [x] Confirmed current engine reads only in-memory/Qdrant distilled guardrails via `getDistilledDomainGuardrails` (`src/swarm/feedback/offlineReflection.ts`) and has no skill-pack consumer.
- [x] Chose live-only reads (`status: 'live'`), app/domain scoped, bounded prompt blocks, and fail-open to existing behavior when unconfigured, empty, or failed. No verdict/routing logic changed beyond prompt application.

**[Stage 2 | Persona: Codesmith]**
- [x] Added `src/swarm/engine/controlPlaneReadPath.ts`: reads live guardrails and skill packs through `ControlPlaneStore`; maps live guardrails to `DistilledDomainGuardrail`; formats bounded `=== CONTROL-PLANE ... ===` blocks; isolates read failures and returns an empty context when unconfigured/empty/failing.
- [x] Exported existing guardrail domain matchers from `src/swarm/feedback/offlineReflection.ts` for reuse.
- [x] Wired `controlPlanePromptBlock` through:
  - `src/swarm/engine/index.ts` (parallel read with memory guardrails; passed to cluster, synthesis, verification, scorecard blackboard; also fast path in `fastPath.ts`).
  - `src/swarm/engine/clusterPipeline.ts` → `analystExecution.ts` (appended to seat instructions, including compact candidate/first-page system paths).
  - `src/swarm/engine/synthesisPipeline.ts` (betting and non-betting manager prompts).
  - `src/swarm/engine/verificationPipeline.ts` (critic historical baselines).
  - `src/swarm/engine/blackboard.ts`, `scorecardManager.ts`, `scorecardCritic.ts` (scorecard mode critic/manager prompts).
- [x] Added regression tests:
  - `src/swarm/engine/controlPlaneReadPath.test.ts` (4 tests): live stored rows applied; candidate/retired/unrelated rows ignored; GET-only ControlPlaneStore reads; empty tables safe default; unconfigured safe default; read failure safe default.
  - `src/swarm/engine/controlPlaneReadPath.integration.test.ts` (2 tests): stored live guardrail + skill pack appear in analyst, critic, and manager prompts with GET-only Supabase reads; empty tables run without control-plane blocks.
- [x] Updated `src/swarm/engine/runDebugPersist.test.ts` so the persist-off assertion filters for `swarm_run_debug` calls (enabled Supabase runs now also issue control-plane GET reads).

**[Stage 3 | Persona: QA Engineer]**
- [x] `npx tsc --noEmit` — exit 0.
- [x] Focused tests — `runDebugPersist.test.ts`, `controlPlaneReadPath.test.ts`, `controlPlaneReadPath.integration.test.ts`, `controlPlaneStore.test.ts`: 4 files / 20 tests pass.
- [x] `npm run test:unit` — 371 files, 2,869 passed, 6 skipped.
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0 (no tracked diff).

**[Stage 4 | Persona: Scribe]**
- [x] Updated `walkthrough.md`, `implementation_plan.md`, `plans/fix-queues.md`, `task.md`.

**[Stage 5 | Persona: Git Master]**
- [x] Commit, push `fix/l94-control-plane-read-path`, open PR against main; not merged.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/376
