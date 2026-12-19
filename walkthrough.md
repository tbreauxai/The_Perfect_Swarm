# L88 Stale Router & Provider Defaults Walkthrough

## Live Model Check
- Workspace env: no provider API keys present (only shell/system vars).
- Render env: `https://the-perfect-swarm.onrender.com/api/models/live?provider=...&refresh=true` and `/api/swarm/config` return `401 Unauthorized`; no Render API key/token is available here. Keyed `/models` checks (Gemini, Groq, Mistral, Cohere, Cloudflare) could not run.
- Public live API checks (no key):
  - OpenRouter `GET https://openrouter.ai/api/v1/models` (200): `meta-llama/llama-3.1-8b-instruct:free` and `meta-llama/llama-3.3-70b-instruct:free` are absent (stale/retired). Live free models include `nvidia/nemotron-3.5-lightning:free`, `nvidia/nemotron-3.5-super-vl:free`, `nvidia/nemotron-3-ultra-550b-a55b:free`, `google/gemma-4-31b-it:free`, `openrouter/free`.
  - NVIDIA `GET https://integrate.api.nvidia.com/v1/models` (200): `nvidia/nemotron-3.5-lightning-30b-a3b` and `nvidia/nemotron-3.5-super-vl-120b-a12b` are present; `meta/llama-3.1-8b-instruct`, `meta/llama-3.3-70b-instruct`, and `nvidia/llama-3.1-nemotron-ultra-550b-v1` are absent.
- Official docs checks:
  - Gemini pricing `pricing.md.txt`: `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.8-flash`, `gemini-3.6-flash` free of charge; `gemini-2.5-flash` not listed; repo already remaps/excludes 2.0/2.5 IDs.
  - Groq model docs: `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`, `llama-3.3-70b-versatile` listed; `llama-3.1-8b-instant` legacy enterprise listing.
  - Cloudflare Workers AI docs: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `@cf/openai/gpt-oss-20b`, `@cf/qwen/qwen3.8-27b` listed; `@cf/meta/llama-3.1-8b-instruct` and `@cf/qwen/qwen2.5-72b-instruct` absent.

## Stale -> Replacement Mapping
| Stale default | Where | Replacement | Evidence |
| --- | --- | --- | --- |
| `gemini-2.5-flash-lite` | `src/swarm/router.ts` | `gemini-3.5-flash-lite` | Gemini docs free tier, repo default, live logs |
| `gemini-2.5-flash` | `src/swarm/router.ts` | `gemini-3.8-flash` | Gemini docs free tier, live logs |
| `llama-3.1-8b-instant` | `src/swarm/router.ts` | `openai/gpt-oss-20b` | Groq docs, existing Groq instant recommendation |
| `meta-llama/llama-3.1-8b-instruct:free` | `src/swarm/router.ts` | `nvidia/nemotron-3.5-lightning:free` | Live OpenRouter API |
| `meta-llama/llama-3.3-70b-instruct:free` | `src/swarm/engine/morningProviders.ts` | `nvidia/nemotron-3.5-lightning:free` | Live OpenRouter API |
| `@cf/meta/llama-3.1-8b-instruct` | `modelsProvider.ts`, `liveModels.ts` | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | Cloudflare docs, already used across repo |
| `@cf/qwen/qwen2.5-72b-instruct` | `liveModels.ts` | `@cf/qwen/qwen3.8-27b` | Cloudflare docs |
| `gemini-3.5-flash` (non-existent) | `useSwarmSettings.ts` | `gemini-3.5-flash-lite` | Existing remap target |
| `gemini-3.5-flash` (non-existent) | `optimizationCaches.ts` | `gemini-3.1-flash-lite` | Gemini docs free tier |

## Changes
- **`src/swarm/router.ts`**: current Gemini instant (`gemini-3.5-flash-lite`) and standard (`gemini-3.8-flash`) defaults; Groq instant `openai/gpt-oss-20b`; OpenRouter `nvidia/nemotron-3.5-lightning:free`; added NVIDIA and Cloudflare recommendation cases; unknown-provider fallback `gemini-3.8-flash`; tiered fast offload uses current models.
- **`src/swarm/server/modelsProvider.ts`**: Cloudflare default `@cf/meta/llama-3.3-70b-instruct-fp8-fast`; Cloudflare model list now `llama-3.3-70b-fp8-fast`, `@cf/openai/gpt-oss-20b`, `@cf/qwen/qwen3.8-27b`.
- **`src/swarm/server/liveModels.ts`**: Cloudflare fallback list updated to current docs-verified models.
- **`src/swarm/engine/morningProviders.ts`**: OpenRouter replacement entries use `nvidia/nemotron-3.5-lightning:free`.
- **`src/hooks/useSwarmSettings.ts`**: default manager/a1 use `gemini-3.5-flash-lite`.
- **`src/components/optimization/optimizationCaches.ts`**: working model list uses `gemini-3.1-flash-lite` instead of non-existent `gemini-3.5-flash`.
- **`README.md`**: current free-tier lineup text.
- **Tests**: new `src/swarm/l88RouterDefaults.test.ts` (5 tests) checks all provider/tier recommendations are non-stale, OpenRouter defaults end `:free`, provider maps/rosters/working models have no stale IDs, fallback chains resolve with current defaults (Manager chain + `resolveSwarmAgents` + morning policy), and user-supplied stale IDs are not blacklisted. Updated `router.test.ts`, `morningProviders.test.ts`, `morningNoGroqPrimary.test.ts`.

## Not Changed
- Provider seats and fallback order; timeouts; token budgets; paid tiers; `isValidModel` remains non-empty check; user-configured models are never overridden.

## Checks
- `npx tsc --noEmit` — pass (exit 0).
- Focused tests (8 files: `router`, `l88RouterDefaults`, `morningProviders`, `morningNoGroqPrimary`, `managerChain`, `modelsProvider`, `liveModels`, `useSwarmSettings`) — 92 tests pass.
- `npm run test:unit` — 368 files, 2,857 passed, 6 skipped.
- `npm run build` — pass.
- `node scripts/generate-architecture-map.mjs` — pass (no tracked diff).

## PR
- Branch `fix/l88-stale-router-defaults` pushed; PR #373 open against `main` (not merged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/373
