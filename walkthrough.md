# L94 ControlPlaneStore Read Path Walkthrough

## Problem
The four control-plane tables live in Supabase for DuelOdds, and `ControlPlaneStore` already provides typed read methods, but the engine never imported or called it. Guardrails came only from in-memory/Qdrant failure reflections, and skill packs had no engine consumer.

## Live table check
- `get_project_url` via Supabase MCP confirmed project `uthqgfryvdyccvhosfpu` at `https://uthqgfryvdyccvhosfpu.supabase.co`.
- `list_tables`/`execute_sql` via Supabase MCP returned `Unauthorized. Please provide a valid access token...`; workspace env has no Supabase credentials; unauthenticated REST returned 401. Live row counts for `swarm_guardrails`, `swarm_skill_packs`, `swarm_learning_promotions`, and `swarm_eval_runs` were not obtainable here.

## Read path
`src/swarm/engine/controlPlaneReadPath.ts` calls `loadControlPlanePromptContext({ appId, domain })`:
- Reads `store.listGuardrails(appId, { status: 'live' })` and `store.listSkillPacks({ appId, status: 'live' })` in parallel.
- Applies the existing domain semantics: generic persona profiles (`sports_analytics`, `general`, `general_tabular`, etc.) cover app guardrails; specific domains match same domain or generic guardrails. Skill packs match on `domains` (empty domains = all) with the same semantics and app scope must include the app or `global`.
- Candidate/retired rows are never applied.
- Emits a bounded prompt block:
  - `=== DISTILLED DOMAIN GUARDRAILS (LEARNED FROM PAST ERRORS) ===`
  - `=== CONTROL-PLANE SKILL PACKS (LIVE) ===` with `skill_id@version` and capped `playbook_markdown`.
- No writes: only `listGuardrails` and `listSkillPacks` (GET) are called.
- If Supabase is not configured, a table is empty, or a read fails, the returned context is empty and the workflow continues unchanged.

## Application points
- **Analysts and cluster critic**: appended to `baseInstruction` after persona/guardrails; included in compact/tight and paged first-page system candidates.
- **Manager (non-scorecard)**: included in betting prompt after context counts and in non-betting universal section.
- **Verification critic**: appended to historical baselines in `runDeepAnalysisVerification`.
- **Scorecard critic and manager**: rendered in `renderCriticPrompt` and `renderScorecardManagerPrompt` from `Blackboard.controlPlanePromptBlock`.
- **Fast path**: appended to the fast analyst system instruction before the provider call.
- Existing distilled memory/Qdrant guardrail behavior, verdict reconciliation, routing, and critic/manager decision logic are left unchanged.

## Regression coverage
- `src/swarm/engine/controlPlaneReadPath.test.ts` (4 tests): stored live guardrail + skill pack applied with GET-only reads; candidate/retired/other-domain rows ignored; empty tables safe default; unconfigured env safe default; read failure safe default.
- `src/swarm/engine/controlPlaneReadPath.integration.test.ts` (2 tests): engine applies live stored rows to analyst/critic/manager prompts with GET-only Supabase calls; empty tables complete normally with no control-plane block.
- Existing `runDebugPersist.test.ts` adjusted to assert no `swarm_run_debug` calls when persist is off, since configured Supabase runs now also read control-plane tables.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests — 4 files / 20 tests pass.
- `npm run test:unit` — 371 files, 2,869 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (no tracked diff).

## PR
- Branch `fix/l94-control-plane-read-path` pushed; PR #376 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/376
