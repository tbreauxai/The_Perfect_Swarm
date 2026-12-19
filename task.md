# L88 — Stale router and provider default model IDs

Base: `main` `9fb4fba4` (L87 merged).
Branch: `fix/l88-stale-router-defaults`.

## Stage 1 — Architect
- [x] Pulled latest main `9fb4fba4`; created branch.
- [x] Live check: no provider keys in workspace env; Render `/api/models/live` returns 401 without caller token. Public live checks: OpenRouter `/api/v1/models` (retires `meta-llama/llama-3.1-8b-instruct:free` and `meta-llama/llama-3.3-70b-instruct:free`; confirms `nvidia/nemotron-3.5-lightning:free`), NVIDIA `/v1/models` (confirms `nvidia/nemotron-3.5-lightning-30b-a3b`, `nvidia/nemotron-3.5-super-vl-120b-a12b`; no llama 3.1/3.3). Docs checks: Gemini pricing.md (free: `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.8-flash`, `gemini-3.6-flash`; no `gemini-2.5-flash`), Groq models docs (lists `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `llama-3.3-70b-versatile`), Cloudflare Workers AI docs (lists `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`, `@cf/qwen/qwen3.8-27b`; excludes llama-3.1 8b / qwen2.5 72b).
- [x] Contract: update only stale defaults; keep provider seats, fallback order, timeouts, budgets; OpenRouter models end `:free`; preserve NVIDIA defaults.

## Stage 2 — Codesmith
- [x] `src/swarm/router.ts`: Gemini 2.5 -> `gemini-3.5-flash-lite` / `gemini-3.8-flash`; Groq `llama-3.1-8b-instant` -> `openai/gpt-oss-20b`; OpenRouter `meta-llama/llama-3.1-8b-instruct:free` -> `nvidia/nemotron-3.5-lightning:free`; add NVIDIA/Cloudflare cases; unknown fallback -> `gemini-3.8-flash`.
- [x] `src/swarm/server/modelsProvider.ts`: Cloudflare default -> `@cf/meta/llama-3.3-70b-instruct-fp8-fast`; Cloudflare model list current.
- [x] `src/swarm/server/liveModels.ts`: Cloudflare fallback list current.
- [x] `src/swarm/engine/morningProviders.ts`: OpenRouter replacements -> `nvidia/nemotron-3.5-lightning:free` (`:free`).
- [x] `src/hooks/useSwarmSettings.ts`: default `gemini-3.5-flash` -> `gemini-3.5-flash-lite`.
- [x] `src/components/optimization/optimizationCaches.ts`: `gemini-3.5-flash` -> `gemini-3.1-flash-lite`.
- [x] `README.md`: current free-tier lineup text.
- [x] `src/swarm/l88RouterDefaults.test.ts` (new): non-stale defaults, OpenRouter `:free`, fallback chains resolve, no blacklist.
- [x] Updated `router.test.ts`, `morningProviders.test.ts`, `morningNoGroqPrimary.test.ts`.

## Stage 3 — QA Engineer
- [x] `npx tsc --noEmit` — exit 0.
- [x] Focused tests — 8 files, 92 tests pass.
- [x] `npm run test:unit` — 368 files, 2,857 passed, 6 skipped.
- [x] `npm run build` — exit 0.
- [x] `node scripts/generate-architecture-map.mjs` — exit 0 (no tracked diff).

## Stage 4 — Scribe
- [x] Update `walkthrough.md`, `plans/fix-queues.md`, `implementation_plan.md`, `task.md`.

## Stage 5 — Git Master
- [x] Commit `ccee10d`, push `fix/l88-stale-router-defaults`, open PR #373 against main; not merged.
- PR: https://github.com/tbreauxai/The_Perfect_Swarm/pull/373
