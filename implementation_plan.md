# L88 — Stale Router and Provider Defaults Plan

## Goal
Update stale default model IDs in TPS router/provider config/rosters to current verified models. Keep provider seats, fallback chains, timeouts, and budgets unchanged. OpenRouter defaults stay `:free`. Add regression tests that defaults are non-stale and fallback chains resolve.

## Base / Branch
- Base: `main` `9fb4fba4` (L87 merged)
- Branch: `fix/l88-stale-router-defaults`

## Live Check Findings
- Workspace env has no provider API keys. Render live-model endpoints return `401 Unauthorized` without caller auth; no Render API key/token is available. Keyed provider `/models` checks (Gemini, Groq, Mistral, Cohere, Cloudflare) therefore could not run.
- Public live API checks (no key):
  - OpenRouter `GET https://openrouter.ai/api/v1/models` (200): `meta-llama/llama-3.1-8b-instruct:free` absent; `meta-llama/llama-3.3-70b-instruct:free` absent; `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-super-vl:free`, `openrouter/free`, `google/gemma-4-31b-it:free` present.
  - NVIDIA `GET https://integrate.api.nvidia.com/v1/models` (200): `nvidia/nemotron-3.5-lightning-30b-a3b` and `nvidia/nemotron-3.5-super-vl-120b-a12b` present; `meta/llama-3.1-8b-instruct`, `meta/llama-3.3-70b-instruct`, `nvidia/llama-3.1-nemotron-ultra-550b-v1` absent.
- Official docs checks:
  - Gemini pricing `pricing.md.txt`: `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.8-flash`, `gemini-3.6-flash` free of charge; `gemini-2.5-flash` not listed; repo already remaps/excludes 2.0/2.5.
  - Groq model docs: `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `llama-3.3-70b-versatile` listed; `llama-3.1-8b-instant` legacy enterprise listing.
  - Cloudflare Workers AI docs: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`, `@cf/qwen/qwen3.8-27b` listed; `@cf/meta/llama-3.1-8b-instruct` and `@cf/qwen/qwen2.5-72b-instruct` absent.

## Stale -> Replacement Mapping
- `gemini-2.5-flash-lite` -> `gemini-3.5-flash-lite` (repo default, Gemini docs free tier)
- `gemini-2.5-flash` -> `gemini-3.8-flash` (Gemini docs free tier; live logs use it)
- `llama-3.1-8b-instant` (Groq) -> `openai/gpt-oss-20b` (already `getRecommendedModel('groq','instant')`, Groq docs)
- `meta-llama/llama-3.1-8b-instruct:free` (OpenRouter) -> `nvidia/nemotron-3.5-lightning:free` (live OpenRouter API, `:free`)
- `meta-llama/llama-3.3-70b-instruct:free` (OpenRouter morning replacements) -> `nvidia/nemotron-3.5-lightning:free` (live OpenRouter API, `:free`)
- `@cf/meta/llama-3.1-8b-instruct` (Cloudflare default/fallbacks) -> `@cf/meta/llama-3.3-70b-instruct-fp8-fast` (Cloudflare docs, already used across repo)
- `@cf/qwen/qwen2.5-72b-instruct` (Cloudflare fallback) -> `@cf/qwen/qwen3.8-27b` (Cloudflare docs)
- `gemini-3.5-flash` (non-existent; UI defaults/optimizer list) -> `gemini-3.5-flash-lite` / `gemini-3.1-flash-lite`

## Changes
1. `src/swarm/router.ts`: current Gemini/Groq/OpenRouter defaults; add NVIDIA/Cloudflare cases; unknown fallback `gemini-3.8-flash`.
2. `src/swarm/server/modelsProvider.ts`, `src/swarm/server/liveModels.ts`: Cloudflare default and fallback model lists current.
3. `src/swarm/engine/morningProviders.ts`: OpenRouter replacement model current `:free`.
4. `src/hooks/useSwarmSettings.ts`, `src/components/optimization/optimizationCaches.ts`: remove non-existent `gemini-3.5-flash` defaults.
5. `README.md`: current free-tier lineup text.
6. Tests: update `router.test.ts`, `morningProviders.test.ts`, `morningNoGroqPrimary.test.ts`; new `src/swarm/l88RouterDefaults.test.ts`.
7. No timeout, budget, fallback order, or provider seat changes.

## Checks
- [x] `npx tsc --noEmit`
- [x] Focused tests (8 files, 92 tests pass)
- [x] `npm run test:unit` — 368 files, 2,857 passed, 6 skipped
- [x] `npm run build`
- [x] `node scripts/generate-architecture-map.mjs`
