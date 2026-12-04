# The_Perfect_Swarm — Grounded Modularization Plan

**Generated:** 2026-12-04  
**Source of Truth:** `docs/ARCHITECTURE_MAP.md`, `package.json`, and direct `src/swarm/` inspection  
**Status:** Plan Only (No Code Changes)

---

## 1. Verified Codebase Baseline

- **Runtime:** Node.js (`server.ts` via `--experimental-strip-types`, built to `dist/server.mjs`) and Edge-compatible Hono app (`src/swarm/server/app.ts`).
- **Source Footprint (from `docs/ARCHITECTURE_MAP.md`):** 317 non-test source files under `src/` (`src/swarm/server/`, `src/swarm/engine/`, `src/swarm/tools/`, `src/swarm/providers/`, `src/swarm/memory/`, etc.).
- **Actual Monoliths Verified on Disk:**
  - `src/swarm/engine/index.ts` — **1,452 lines** (`executeSwarmWorkflow()`)
  - `src/swarm/agent.ts` — **1,106 lines** (`Agent` class: failover, circuit/limiter checks, timeout selection, telemetry)
  - `src/swarm/types.ts` — **313 lines** (core shared types)
- **Cache Subsystems (Distinct, Not Duplicates):**
  - `src/swarm/cache/` — `gameQueryCache.ts`, `payloadCache.ts`, `semanticVectorCache.ts`, `semanticBaselineCache.ts`, `semanticSimilarityEngine.ts`
  - `src/swarm/tieredCache/` — `tieredCache.ts`, `selectiveSnapshotter.ts`, `vectorQuantizer.ts` (actively wired in `cachingPipeline.ts`, `fastPath.ts`, `learningPipeline.ts`, `engine/index.ts`, and `server/routes/models.ts`)

> Note: An earlier draft of this report referenced non-existent directories (`client/`, `core/`, `knowledgeGraph/`, `lifecycle/`, `router/`, `tools/nativeTools/`) and non-existent cache files (`l1Cache.ts`, `l2Cache.ts`, `l3Cache.ts`). Those have been removed.

---

## 2. Scoped Refactor Plan (High-ROI Only)

### Phase 1: Decompose `src/swarm/agent.ts` (1,106 lines)
1. **Extract failover & pre-check helpers** (e.g., `src/swarm/agentFailover.ts` or `src/swarm/engine/agentFailover.ts`):
   - `checkTargetLimits`, `hasHealthyFastAlternative`, `resolveTargetModelName`, dead-model/cooldown skip telemetry.
2. **Extract per-seat/provider timeout & config resolution**:
   - `targetTimeoutMs` rules (`isA1HydrogenTarget`, `isA1GeminiTarget`, `isQuantNvidiaTarget`, `isProposerGeminiTarget`) and `effectiveCallConfig` (`thinkingLevel`, `reasoning_effort`).
3. **Keep `Agent` class API and `src/swarm/index.ts` exports unchanged.**
   - **Verify:** `npx tsc --noEmit`, `npx vitest run src/swarm/agent.fallbackOrder.test.ts src/swarm/engine/managerChain.test.ts`.

### Phase 2: Thin `src/swarm/engine/index.ts` (1,452 lines)
1. **Extract Hop-1 dossier/triage bootstrap** (lines ~375–710) into a dedicated helper module (e.g., `src/swarm/engine/hop1Bootstrap.ts`) so `executeSwarmWorkflow()` orchestrates stages cleanly rather than mixing SSE wiring, dossier assembly, and final reconciliation inline.
2. **Extract final reconciliation & verdict wiring** (lines ~1195–1360) into a stage helper alongside `verificationPipeline.ts`.
3. **Keep `executeSwarmWorkflow()` signature and `SwarmWorkflowResult` unchanged.**
   - **Verify:** `npx tsc --noEmit`, `npx vitest run src/swarm/engine/triagePipeline.test.ts src/swarm/tools/verdictV1.test.ts src/swarm/contract/wireContract.test.ts`.

### Phase 3: Clarify `cache/` vs `tieredCache/` Boundaries (No Blind Merge)
1. Keep `tieredCache/` (`TieredCache`, `SelectiveSnapshotter`, `VectorQuantizer`) and `cache/` (`GameQueryCache`, `PayloadCache`, `SemanticVectorCache`) separate by responsibility, or document their distinct roles in `docs/ARCHITECTURE_MAP.md` / `src/swarm/cache/` so future agents do not confuse them.
2. Only consolidate shared helper utilities if an actual duplication is verified via `rg -n`.

---

## 3. Guardrails & Verification Checklist
- Node 22 strip-only TypeScript: no `enum` or `namespace`; use `export type` / `import type` for type-only re-exports.
- Do **not** modify `src/swarm/contract/wireContract.ts`, `fixtures/wire_contract_v1.json`, `fixtures/wire_contract_v1.sha256`, or `render.yaml`.
- After any phase:
  - `npx tsc --noEmit`
  - Targeted `npx vitest run ...` suites for touched modules
  - `node scripts/smoke-start.mjs`
  - `node scripts/generate-architecture-map.mjs` (never commit `docs/ARCHITECTURE_MAP.md`)
