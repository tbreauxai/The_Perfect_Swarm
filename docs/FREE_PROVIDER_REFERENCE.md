2026-12-28

# Free LLM Provider Reference for The_Perfect_Swarm

## How to use this
- **Gemini:** analyst/manager/critic; keep `quotaId` read and retry or fail over on 429/503.
- **NVIDIA Build:** analyst/manager/critic fallback; non-proposer Super fallback timeout is sized from the profile thinking reserve and observed rate, bounded by the remaining seat window (about 200–360s).
- **Groq:** cheap parsing or one small critic seat; keep prompt ≤8,000 chars / about 2,200 input tokens (repo token cap 2,350). The adapter defaults unconfigured seats to `reasoning_effort: "medium"` and keeps `include_reasoning: false`; change it only when a seat explicitly configures that.
- **OpenRouter:** one critic or manager backup seat; keep within 50 free RPD account-wide and use Super VL for strict schema.
- **Mistral:** no free seat; do not re-enable without paid API or self-host.
- **Cohere:** backup/evaluation seat; send the `json_schema` wrapper, not the documented `json_object` schema shape.
- **Cloudflare Workers AI:** paged analyst/critic/manager fallback; count Neurons, not calls, and reject malformed JSON.
- **Hugging Face:** no free seat; paid only.
- **GitHub Models:** retired; keep removed.
- **Local Ollama on TBro:** offline backup only if TBro has ≥24 GiB VRAM and `OLLAMA_CONTEXT_LENGTH` fits the prompt.
- **Cerebras:** no recurring free seat; paid trial/backup only.

As of **2026-12-28**. Scope: free or potentially free providers the swarm uses or could use. Values marked **verified today** were read from official provider docs today. Values marked **uncertain** were not printed by the provider or conflict between sources. No endpoints were load-tested; failures come from our own logs and published docs.

**Sizing rule used below:** the 48k-char critic prompt is roughly **12k–16k input tokens** depending on formatting. It does **not** fit any current repo seat cap, which are much smaller. “Whole prompt” below means both the model’s native context and the repo’s current seat-fit cap.

**Repo seat caps at time of reading:** Gemini 32k chars / 8k input tokens (manager 32k chars); Groq critic 8k chars / 2,350 input tokens (about 2,200), manager ~18k chars / 5.8k tokens; NVIDIA ~28k / 8k; Cohere ~28k / 8k; OpenRouter free Nemotron 28k / 7k (other/unknown free models ~22k / 6k); Cloudflare ~22k / 6k.

**Call estimate used below:** a 37-game / 222-row full-board run with one provider on all seats is about **30–60 calls** (6 pages per analyst/critic plus 6–10 manager pages plus retries); one seat is about **6–12 calls**. A 64-game board can roughly double this. Morning slate plus one bet-chat run = roughly **60–120 calls** if one provider serves everything, **12–24** if it holds one seat in both runs. Adjust with actual logs.

---

## 1. Google Gemini API (free models)

### Limits and access — verified today unless noted
| Item | Value |
|---|---|
| Free quota | Limits are **per project, per model**, not per API key. Public docs no longer print per-model free RPM/TPM/RPD; active limits are in the AI Studio rate-limit dashboard. Sample third-party measurements on 2026-12-19: 3.5/3.1 Flash-Lite ~15 RPM / 500 RPD; 3.8/3.6 Flash, 4 Hydrogen, 4 Helium ~5 RPM / 20 RPD; Gemma 4 ~30 RPM / 14,400 RPD. **Uncertain / non-official.** Repo counter is per model: Flash-Lite 15 RPM / 500 RPD; Flash/4 5 RPM / 20 RPD; unknown models 5 RPM / 20 RPD. |
| Scope / reset | Per project and per model. RPD resets midnight Pacific (08:00 UTC in winter). A second key in the same project shares the quota. |
| At the limit | HTTP 429 `RESOURCE_EXHAUSTED`; body includes `quotaId` (`GenerateRequestsPerMinutePerProjectPerModel-FreeTier` or `...PerDay...`) and `retryDelay`. Also HTTP 503 `UNAVAILABLE` under load. Read `quotaId`: minute limit clears in seconds; daily limit clears only at Pacific midnight. |
| Card needed | No for the free tier. Needs an active project, no billing account. |
| Concurrency | Docs list **1 concurrent active session** for Free tier; repo concurrency is 1. Per-project limits shown in AI Studio. |
| TPM / max tokens | Per-model free TPM shown in AI Studio; model context up to **1,048,576** tokens; max output **65,536** tokens on current Flash/Hydrogen/Helium. |

### Capabilities
- **JSON / schema:** JSON MIME mode and schema structured output.
- **Tools / streaming / vision:** Supported; vision depends on model.
- **Reasoning:** 3.x and 4.x have thinking levels. The repo defaults unconfigured seats to `MEDIUM` and clamps explicit Gemini 4 `MINIMAL` to `LOW`; 3.5 Flash-Lite defaults minimal upstream; 3.8 Flash has low/medium/high (default medium upstream); 4 Hydrogen has low/medium/high/xhigh (default high upstream); Helium minimal–xhigh. Hidden thinking tokens count against output/paid cost.
- **Seed / temperature:** Temperature/top-P generally not supported on 3.6+/4.x models; seed support is model-dependent. **Uncertain.**
- **Response norms:** Free-tier 429 and 503 common under multi-seat load; normal successful calls seconds, but slow first calls can hit repo timeouts. Repo adapter uses 30s default timeout, retries a timeout once.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Paid price in/out per 1M | Verification |
|---|---|---|---|---|---|---|
| Critic / manager | `gemini-4-hydrogen` | 1,048,576 | 65,536 | Not published | $1.50 / $7.50 | Model ID and specs from docs; free RPD uncertain (~20/day) |
| Critic / manager | `gemini-4-helium` | 1,048,576 (128K default sync; up to 1M) | 65,536 | Not published | $1.50 / $7.50 | Same |
| Critic / manager | `gemini-3.8-flash` | 1,048,576 | 65,536 | Not published | **$0.75 / $3.75 promo through 2026-12-31**, then $1.50 / $7.50 | Verified pricing; free RPM/RPD uncertain |
| Critic / manager | `gemini-3.6-flash` | 1,048,576 | 65,536 | Not published | Same promo: $0.75 / $3.75 → $1.50 / $7.50 | Verified pricing |
| Analyst / cheap parse | `gemini-3.5-flash-lite` | 1,048,576 | 65,536 | Not published | $0.30 / $2.50 | Repo live seat model |
| Cheap parse / backup | `gemini-3.1-flash-lite` | 1,048,576 | 65,536 | Not published | $0.25 / $1.50 (audio $0.50) | Verified pricing |
| Cheap parse if enabled | Gemma 4 26B/31B (`gemma-4-26b-a4b-it`, `gemma-4-31b-it`) | 262,144 | 32,768 | 26B / 31B-class | $0.08/$0.23 and $0.20/$0.40 (OpenRouter listed) | Free access via Gemini API **uncertain**; not in repo roster |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| `429 RESOURCE_EXHAUSTED` with `quotaId ...PerMinute...` and `retryDelay` | RPM/TPM exceeded | Read `quotaId` and `retryDelay`; cool down for the short window, do not mark as daily exhausted. |
| `429 ...PerDay...` / manager page 10 429 | Per-project, per-model RPD exhausted | Skip until midnight Pacific; fail over to NVIDIA/Cloudflare; use another model in the same project only if it has separate quota. Do not retry the same model. |
| `503 UNAVAILABLE` / “model is experiencing high traffic” | Free-tier load | Retry once with backoff, then fail over to non-Gemini. Repo L42/L43b moves off Gemini siblings before another Gemini model burns the seat budget. |
| `seat_timeout` / Gemini timeout | Short timeout or slow first call | Retry once with same bounded timeout; then skip Gemini siblings and use Groq/NVIDIA/Cloudflare. Repo adapter marks `retryAttempted` / `reason=timeout`. |
| “Gemini proxy first-call failure” (reported external issue) | First call through a proxy fails before first output (`fetch failed`, 502/504, connection closed). Causes: streaming upload incompatible with an applet proxy, cold proxy, or short timeout on non-streaming `generateContent`. SDK retry can miss a stream that returns 200 then closes before its first chunk. | Retry once before any output with jittered backoff; use generous timeout; health-check/prewarm the proxy; avoid chunked/duplex streaming upload through an applet-proxy. Repo coverage: L42 timeout retry + non-Gemini failover. **Not directly reproduced in repo logs today.** |
| Free-tier 429/503 after “first call works” | Free limits are per project/model, not per key | Do not create extra keys in the same project expecting more quota; raise project quota only through AI Studio or paid tier. |

### Fit for The_Perfect_Swarm
- **Seats:** analyst scoring, manager synthesis, critic fallback. Best all-round free provider when it has quota.
- **Whole prompt:** repo cap 32k chars / 8k tokens. Native 1M context can hold 48k chars; **repo cap pages it**. Repo first-chunk stream timeout is 120s (15s chunk-idle).
- **48k-char critic prompt:** **No under current repo budget; yes natively** if seat budget is raised to ~16k+ input tokens.
- **Calls/day:** per-model repo quotas: Flash-Lite 500 RPD; Flash/4 20 RPD. Flash-Lite holds more; premium models hold about one full-run share. Not enough for all seats plus retries on premium models.
- **Best fallback:** NVIDIA Build (Lightning/Super) or Cloudflare for analyst seats; Groq gpt-oss-120b for tight/small pages. Avoid falling through to another Gemini sibling before a non-Gemini backup.

---

## 2. NVIDIA Build (build.nvidia.com)

### Limits and access
| Item | Value |
|---|---|
| Free quota | All models free to prototype. **Up to 40 RPM for most models**, no per-token billing. Exact per-account RPM and model access shown in dashboard top-right. No published RPD, TPM, or daily reset. Repo counter uses 40 RPM and an internal guard of 1,000 RPD (not a published provider limit). **Daily limit uncertain / not official.** |
| Scope | Per account/API key; NIM free endpoint. |
| At the limit | HTTP 429 (exact body not published in the docs pages read). Repo treats 429 as either short rate limit or daily cap based on state. |
| Card needed | No card for free prototype key; NVIDIA Developer account required. Phone verification reported by third parties, **uncertain**. |
| Concurrency | Not published. |
| Max tokens | Nemotron 3.5 family advertises context up to 1M; API max completion for Super is 131,072. |

### Capabilities
- **JSON / schema:** Supported (structured output listed on model pages).
- **Tools / streaming / vision:** Tools supported; Super VL accepts text, image, video; Lightning is text-only. Streaming per OpenAI-compatible endpoint.
- **Reasoning:** Supported; hidden reasoning counts toward max tokens. Disable with `chat_template_kwargs: { enable_thinking: false }`; Super also accepts `reasoning_effort: "none"`.
- **Seed / temperature:** Supported; model cards recommend temperature 1.0 / top_p 0.95 for Lightning. Seed supported on Super/Ultra per OpenRouter metadata and repo usage; **verify per endpoint**.
- **Response norms:** Lightning can answer sub-second–seconds; Super/Ultra reasoning can take 30–90s. Repo timeouts: Ultra 75s (60–90s behavior); non-proposer Super fallback is single-attempt with timeout from the thinking reserve and observed rate, bounded by the remaining seat window (about 200–360s); first-chunk stream timeout 120s.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Paid price | Verification |
|---|---|---|---|---|---|---|
| Critic / manager | `nvidia/nemotron-3-ultra-550b-a55b` | 1M | Not printed on NVIDIA page; OpenRouter variant 65,536 | ~550B total / ~55B active | Free on NVIDIA Build; OpenRouter paid endpoint ~$0.30 / $1.20 | Params/active and output partly uncertain |
| Critic / manager / vision | `nvidia/nemotron-3.5-super-vl-120b-a12b` | 1,048,576 | 131,072 (repo cap 24,576) | 120B total / 12B active | Free on NVIDIA Build; OpenRouter paid ~$0.15 / $0.47 | Verified model page + research page |
| Analyst / cheap parse | `nvidia/nemotron-3.5-lightning-30b-a3b` | 262,144 | 32,768 | 30B total / 3B active | Free; OpenRouter paid endpoints ~$0.02–0.03 / $0.096–0.15 | Verified |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| `seat_timeout` on non-proposer Super fallback | Super fallback timeouts were fixed too low for its thinking reserve | Non-manager/non-critic Super fallback now sizes its timeout from the profile thinking reserve and observed thinking rate, bounded by the remaining seat window (about 200–360s), single attempt. Repo L42. |
| `[EMPTY_COMPLETION] nvidia/nemotron-3.5-super-vl-120b-a12b finish_reason=length completion_tokens=4096 reasoning_tokens=4096` | All 4,096 completion tokens spent on hidden reasoning; zero visible content | Retry once with `chat_template_kwargs.enable_thinking=false`; lower `reasoning_effort` or set `none`; raise max tokens only if time permits. Repo L42. |
| Long Super/Ultra thinking consumes seat deadline | Reasoning is hidden but billed against `max_completion_tokens` | Give manager/critic thinking seats 60–90s only; keep analyst fallback on Lightning or Super with thinking off. |
| 404/model unavailable on a free key | Key issued but model not enabled or endpoint retired | Use exact ID from current build.nvidia.com page; check model availability and personal dashboard. |
| 429 after burst | 40 RPM ceiling / personal limit | Respect per-key limiter; back off; fail over to Gemini/Cloudflare. No published daily cap to rely on. |

### Fit for The_Perfect_Swarm
- **Seats:** analyst scoring, critic, manager fallback; Ultra/Super for harder reasoning, Lightning for cheap pages.
- **Whole prompt:** repo cap ~28k chars / 8k tokens; native 1M context (Super-VL 1,048,576; Lightning 262,144). **48k-char critic prompt:** no under repo cap, **yes natively**.
- **Calls/day:** repo uses an internal guard of 1,000 RPD, not a published provider limit (official RPD unprinted). 40 RPM is enough for paged runs; holds many seat-runs unless account dashboard says lower. Best free provider for mass paging after Gemini.
- **Best fallback:** Gemini for other long-context calls; Cloudflare for another large-context paged path; Groq for small cheap pages. Repo L43 adds NVIDIA Super as analyst safety fallback.

---

## 3. Groq

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | **10 RPM, 100 RPD, 8,000 TPM, 200,000 TPD per model** on the Free plan for `openai/gpt-oss-120b`, `openai/gpt-oss-20b`, and `qwen/qwen3.8-27b`. Each model has its own bucket. |
| Scope | Per organization, per model. Repo `src/swarm/providers/profiles/` scopes the published 10 RPM / 100 RPD / 8,000 TPM / 200,000 TPD tier per model (`gpt-oss-120b`, `gpt-oss-20b`, `qwen3.8-27b`, unknown fallback); `llama-3.3-70b-versatile` keeps its 12,000 TPM override. The limiter enforces a 7,000 TPM tested safety floor (`effectiveTpm`). |
| At the limit | HTTP 429 with `retry-after`; RPM/TPM/RPD/TPD can each trigger. Repo logs show 429/TPM waits and RPD 100/100. Daily reset timing is **not published**; third-party observation says gradual refill (~1 request per 14m24s), so do not hard-code UTC midnight without confirming. |
| Card needed | No. |
| Concurrency | Not published. Repo concurrency is 1; repo enforced floor is 7,000 TPM (`effectiveTpm`), below the published 8,000 TPM ceiling. |
| Max tokens | 131,072 context; 65,536 max output for gpt-oss-120b/20b; 16,384 for qwen3.8-27b. |

### Capabilities
- **JSON / strict schema:** Strict structured outputs supported on gpt-oss-120b/20b and qwen3.8-27b, **but streaming and tool use are not supported together with Structured Outputs**. `gpt-oss` uses a separate `reasoning` field; `include_reasoning: false` hides it; `reasoning_format: "raw"` is forbidden with JSON/tool use.
- **Reasoning:** gpt-oss uses `reasoning_effort` low/medium/high, default medium. Reasoning tokens count inside `max_completion_tokens`; default 1,024 is too low for long JSON. Repo output cap is 4,608.
- **Tools:** Supported, but not in the same strict structured-output request.
- **Vision:** qwen3.8-27b lists vision (preview); gpt-oss text-only.
- **Seed / temperature:** Supported on gpt-oss; qwen preview may differ. Verify per model.
- **Response norms:** Very fast (hundreds–1,000+ tok/s), but 8k TPM and small prompt caps dominate. Repo uses 30s timeout.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Paid price in/out per 1M | Free limits per model |
|---|---|---|---|---|---|---|
| Critic/manager/analyst | `openai/gpt-oss-120b` | 131,072 | 65,536 | 120B total / 5.1B active | **$0.33 / $0.71** (current Groq model page; earlier $0.15/$0.60 figure is stale) | 10 RPM / 100 RPD / 8K TPM / 200K TPD |
| Analyst / vision preview | `qwen/qwen3.8-27b` | 131,072 | 16,384 | 27B | $0.80 / $4.00 | Same |
| Cheap parse / small pages / backup | `openai/gpt-oss-20b` | 131,072 | 65,536 | 20B total / ~3.6B active | $0.17 / $0.36 | Same |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| `gpt-oss-120b` JSON parse failure, truncated/empty JSON, `[PARSE_FAILED:max_tokens]` | Reasoning tokens consume `max_completion_tokens`; default/medium reasoning can spend the whole budget before any JSON | Keep the medium-thinking default unless a seat explicitly configures another `reasoning_effort`; set `include_reasoning: false`; keep output schema small; ensure `max_completion_tokens` includes reasoning plus visible JSON (repo cap 4,608); use strict JSON schema; do not request streaming or tools with strict schema; reject empty/quoted JSON and fail over. |
| `prompt_exceeds_provider_limit` on critic | Repo critic cap is 8,000 chars / 2,350 input tokens (about 2,200); full critic prompt is far larger | Page/compact critic prompt; swap to `COMPACT_CRITIC_VERDICT_SYSTEM_INSTRUCTION`; split 37-game board into 6 pages; do not send full 48k-char critic prompt. |
| 429 `rate_limit_reached_error` / TPM waits | 8,000 TPM per model, 100 RPD; long prompts eat TPM | Honor `retry-after`; enforce the 7,000 TPM tested floor (`effectiveTpm`); skip Groq promptly when TPM budget is 0 (repo L43 `skipped_tpm_wait`); fail over to NVIDIA/Cloudflare/Gemini. |
| RPD 100/100 in logs | Repo now scopes 10 RPM / 100 RPD / 8,000 TPM / 200,000 TPD per model | Keep per-model buckets so 120b/20b/qwen do not share one RPD count; `llama-3.3-70b-versatile` keeps its 12,000 TPM override. |
| Long critic prompt still skips even after compaction | Prompt+system exceeded input token cap | Use per-target fit check; compact system and prompt together; fall back to another provider rather than retrying the same oversized request. |

### Fit for The_Perfect_Swarm
- **Seats:** cheap parsing, analyst scoring, one critic fallback, small-prompt manager only. Not the manager for full boards.
- **Whole prompt:** critic 8,000 chars / 2,350 tokens (about 2,200); manager ~18k chars / 5,800 tokens. Native 131k. First-chunk stream timeout 20s (15s chunk-idle).
- **48k-char critic prompt:** **No**; must page/compact to ~3–5% of that size.
- **Calls/day:** 100 calls/model/day, so up to 300/day across the three chat models, but 8k TPM prevents heavy concurrent use. One full run of 30–60 calls consumes most of one model’s daily calls; hold **one seat per model**, not the whole swarm. Morning + bet-chat can exhaust one bucket.
- **Best fallback:** NVIDIA Lightning/Super or Cloudflare gpt-oss for capacity; Gemini Flash-Lite for something Groq cannot fit. Groq is the fast fallback for tight prompts.

---

## 4. OpenRouter

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | Free `:free` models: **20 RPM and 50 RPD account-wide** if lifetime credits purchased are **under $10**. With **≥$10 lifetime credits**, **20 RPM / 1,000 RPD**. Effective threshold is about 9 credits due rounding. |
| Scope | Per account, shared across all free models. Paid/free? Free variant needs no card. |
| At the limit | HTTP 429 JSON: `{"error":{"code":429,"message":"Rate limit exceeded","metadata":{"error_type":"rate_limit_exceeded"}}}`. Free daily errors appear as `free-models-per-day`; response includes `X-RateLimit-*` headers. Daily free reset is 00:00 UTC. Negative balance returns 402 and blocks even free models. |
| Card needed | No for `:free` models. Card needed only to buy credits / raise free cap to 1,000 RPD. |
| Concurrency | Not published. Repo cap 20 RPM / 50 RPD (account-level). No published TPM. First-chunk stream timeout 120s (15s chunk-idle). |

### Capabilities
- **JSON / strict schema:** Supported per model via `response_format` / `structured_outputs`. Check each free endpoint’s `supported_parameters`; **Nemotron 3.5 Lightning free endpoint does not list `response_format`/`structured_outputs`**, while Super VL does.
- **Tools / streaming / vision:** Tools on all main Nemotron free models; Super VL accepts text/image/video; Lightning text-only; streaming supported.
- **Reasoning:** `reasoning` / `include_reasoning` parameters; reasoning tokens count toward `max_tokens`; can disable or exclude reasoning. Some models enable reasoning by default.
- **Seed / temperature:** Supported on main Nemotron free endpoints (`seed`, `temperature`, `top_p` listed for Lightning; Super lists temperature/seed/top_p).
- **Response norms:** Variable by upstream; OpenRouter free routes can return 429/503 quickly or take long (repo saw 67.8s malformed Cloudflare-style JSON only on Cloudflare, not OpenRouter). Repo reasoning timeouts: a1 360s, a2 300s, critic/manager 180s, clipped to the remaining seat window; first-chunk stream timeout 120s (15s chunk-idle).

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Free context | Max output | Params | Paid price in/out per 1M | Verification |
|---|---|---|---|---|---|---|
| Critic / manager / vision / strict JSON | `nvidia/nemotron-3.5-super-vl:free` | 1,000,000 | 131,072 | 120B total / 12B active | ~$0.15 / $0.47 | Verified endpoint metadata |
| Critic / manager | `nvidia/nemotron-3-ultra-550b-a55b:free` | 1,000,000 | 65,536 | ~550B total / ~55B active | ~$0.30 / $1.20 (paid endpoint 262K context) | Mostly verified; params partly uncertain |
| Analyst / cheap parse | `nvidia/nemotron-3.5-lightning:free` | 1,000,000 | 65,536 | 30B total / 3B active | ~$0.02–0.03 / $0.096–0.15 (paid endpoints 262K context) | Verified endpoint; **no response_format listed on free endpoint** |
| Other free models (volatile) | `z-ai/glm-5.3:free`, `prime-intellect/intellect-4:free`, `scaledown/toolcall:free`, etc. | 1.05M / 1M | 944K / 131K | Varies | GLM ~$0.07/$1.40; Intellect ~$0.10/$0.40 | Free list changes weekly; verify before use |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| Daily 429 until `2026-12-20T00:00Z`; `free-models-per-day` | 50 RPD account-wide cap shared across every `:free` model | Mark `daily_cap_reached` until 00:00 UTC; do not retry free models same day; fail over to Gemini/NVIDIA/Cohere or buy $10 credits if you want 1,000 RPD. |
| 429 on critic ends full run (`no valid ManagerResponse`) | Free daily cap is provider-wide, not per seat | Treat 429 as capacity failure; retry backup seats/providers with same fitted prompt; repo PR #416 adds roster-order critic backups. |
| Reasoning model returns empty content | `max_tokens` spent on hidden reasoning | Retry once with reasoning disabled/excluded; raise max tokens; reject empty completion. Repo openrouter adapter retries once with reasoning disabled on length failure. |
| Lightning free fails strict schema | Free endpoint lacks `response_format` in `supported_parameters` | Use Super VL for schema-constrained calls, or prompt JSON + strict parser on Lightning; do not assume OpenRouter free model supports strict schema. |
| Model ID 404 | Free list rotates; provider-specific ID differs from NVIDIA direct ID | Verify `/api/v1/models/.../endpoints`; use exact `:free` ID; repo falls back to `openrouter/free` on 404 for NVIDIA model. |
| Free context shorter than paid | Some endpoints cap free context below the model headline | Check free endpoint `context_length`; for the three Nemotron free models here endpoints list 1M; other models may differ. |

### Fit for The_Perfect_Swarm
- **Seats:** critic/manager backup or single-seat primary; Super VL best for critic reasoning with strict schema; Lightning good for cheap one-seat work.
- **Whole prompt:** free Nemotron models 28k chars / 7k tokens with explicit 1M context entries; other/unknown free models keep ~22k chars / 6k tokens. Native 1M for main free Nemotron models.
- **48k-char critic prompt:** **No under repo cap; yes natively** on 1M free models.
- **Calls/day:** 50 calls/day account-wide free. One full paged run is 30–60 calls, so **less than one full run**; typically holds **one seat** or acts as failover. With ≥$10 lifetime credits (1,000 RPD), holds 8–15 full runs.
- **Best fallback:** Gemini Flash-Lite/Pro, NVIDIA direct, Cohere after schema fix; for critic backup, Gemini then Groq/Cohere/Cloudflare/NVIDIA (repo order).

---

## 5. Mistral

> **Mistral audit check:** The “Swarm fixes queue” chat was **not accessible** from this workspace; only this chat folder exists and no Mistral audit file/branch was found. I did not repeat that audit. This section uses the repo record: `task.md` “Remove Mistral from Provider Roster” (PR **#405**) and the 2026-12-19 live verification notes. PR #405 removed Mistral from the active roster after live `402 subscription` failures and because the repo capped it at 2,000 input tokens.

### Limits and access — verified today
| Item | Value |
|---|---|
| Free API quota | **None today.** Mistral docs: Free mode includes Vibe/Studio monthly allowance but **no API usage**. API keys can be created, but model requests fail HTTP 402 code 2314: “You need a subscription to access this API.” |
| Card / paid requirement | To use the API: enable pay-as-you-go with prepaid credits (card), or move to Pro/Team plan that includes API usage. Old “Experiment” free plan (verified phone, no card) is legacy/contradicted by current docs and reports of removal; do not plan on it. |
| Scope / limits (paid) | Organization-level across workspaces and keys: RPS (concurrency), TPM, tokens/month; exact limits in Admin Panel → API → Rate limits. Reset monthly for monthly usage; spending caps return 402 code 2300. |
| At the limit | 402 billing code (2314 no API plan, 2308 out of credits, 2303 budget exhausted, 2302 payment failed); paid tiers return 429 when RPS/TPM/monthly cap exceeded. |
| Concurrency | Paid RPS limit; **no free concurrency**. |
| Max tokens | Small 4: 256K context; Large 4: 1M context. Max output not printed on model cards read — **uncertain**. |

### Capabilities (paid/self-host models)
- **JSON / schema:** JSON mode and custom structured outputs (JSON Schema) supported.
- **Tools / streaming / vision:** Tools and streaming; vision on Large 4, Small 4, Large 3, Medium 3.1, Small 3.2, Ministral 3.
- **Reasoning:** Small 4 supports `reasoning_effort` (`none`/`high` per model card/HF; some docs list low/medium/high for Large 4; Large 4 default high). Hidden reasoning counts against output tokens.
- **Seed / temperature:** Temperature supported; seed support **uncertain**.
- **Open-weight:** Small 4 is Apache 2.0, 119B total / 6.5B active; can self-host at ~60GB GPU memory at FP4 (~238GB BF16), so not a TBro local fallback unless hardware is large.

### Models ranked best → worst for our jobs (paid only)
| Rank / use | Model ID | Context | Max output | Params | Paid price in/out per 1M | Verification |
|---|---|---|---|---|---|---|
| Critic / manager | `mistral-large-4-0` | 1M | Not printed — **uncertain** | 1,050B total / 52B active | $0.70 / $2.10 (cached input $0.07) | Verified from model page; max output missing |
| Critic / manager / analyst | `mistral-small-4-0-26-03` (`mistral-small-latest`) | 256K | Not printed — **uncertain** | 119B / 6.5B active | $0.15 / $0.60 | Verified model card |
| Cheap parse / backup | `ministral-14b-2512` / `ministral-8b-2512` / `ministral-3b-2512` | 256K class | Not printed | 14B / 8B / 3B | ~$0.20/$0.20; $0.15/$0.15; $0.10/$0.10 | Prices from earlier docs read; **verify current page** |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| HTTP 402 code 2314 “You need a subscription to access this API” | Free mode has no API usage; no pay-as-you-go enabled | Enable pay-as-you-go with positive prepaid credits or buy Pro/Team API plan. No setting makes the free mode work. |
| Repo removed Mistral after PR #405 | 402 subscription failure plus 2,000 input-token repo cap left no usable seat | Keep Mistral out of roster (`REMOVED_PROVIDERS`); anything resolving Mistral fails with named `no_remaining_provider`; do not add it back without a paid plan and a new adapter/cap entry. |
| Legacy “Experiment” plan phone verification | Old help page described free API after phone verification; current docs say no API usage | Ignore old articles; treat any current Experiment-plan signup claim as **unverified/unsupported**. |
| Self-host path cost | Small 4 needs ~60GB at FP4 (119B/6.5B) | Only use if a GPU host has that memory; otherwise not a free local option for TBro. |

### Fit for The_Perfect_Swarm
- **Seats:** none today. **Removed from repo**; Cohere and other providers unchanged by PR #405.
- **Whole prompt:** native 48k chars fits Small 4/Large 4; **not usable free**.
- **48k-char critic prompt:** yes natively if paid/self-hosted; not relevant while removed.
- **Calls/day:** **0 free calls**; paid depends on plan and monthly budget.
- **Best fallback:** none in free roster. If Tyler later wants Mistral, budget for pay-as-you-go or Pro/Team and re-add with proper input caps; do not rely on an Experiment free tier.

---

## 6. Cohere

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | Trial key: **20 chat requests/min per model**, **1,000 API calls/month total** across trial endpoints. No published trial TPM/RPD. |
| Scope | Trial key per account; monthly limit is account/trial total. Production key billed pay-as-you-go; some newer models (Command A Reasoning, A+ etc.) still have trial-like monthly limits even on production per docs note — contact sales for production use. |
| At the limit | Repo enforces the 1,000 calls/month trial quota (`requestsPerMonth`), not per day. HTTP 429 body e.g. `You are using a Trial key, which is limited to 1000 API calls / month...` or per-minute `...limited to 20 API calls / minute...`. Headers: `x-trial-endpoint-call-limit`, `x-trial-endpoint-call-remaining`, `x-endpoint-monthly-call-limit`. Per-minute clears within a minute; monthly clears at month boundary (exact reset timestamp **not documented**). |
| Card needed | No card for trial key. Trial keys are **not permitted for production/commercial use**. |
| Concurrency | Not published. Repo spaces Cohere calls 3,000 ms. |
| Max tokens | `command-a-03-2025`: 256K context / 8K output. `command-a-plus-05-2026`: 128K context / 64K output. |

### Capabilities
- **JSON / schema:** Cohere Structured Outputs and JSON mode. Compatibility API docs show `response_format: {"type":"json_object","schema":{...}}`, but **repo live test got HTTP 422 on that documented shape**; repo now sends OpenAI-style `{"type":"json_schema","json_schema":{"name":"swarm_response","schema":{...}}}` and it worked. `baseOpenAi` downgrades 400: `json_schema` → `json_object` → no `response_format`.
- **Tools / streaming / vision:** Tools supported; streaming supported; vision on Command A Vision / Command A+.
- **Reasoning:** Command A Reasoning / Command A+ reasoning; hidden reasoning may count as output. Model default in repo is non-reasoning `command-a-03-2025`.
- **Seed / temperature:** Temperature supported for Command A; seed support **not confirmed**.
- **Response norms:** Repo uses 30s default; Cohere answered after schema fix in live runs, but marked route status `unreliable` because of the schema mismatch and monthly trial cap.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Paid price in/out per 1M | Verification |
|---|---|---|---|---|---|---|
| Critic / manager / vision / reasoning | `command-a-plus-05-2026` | 128K (Cohere docs; OpenRouter shows 192K) | 64K | 218B total / 25B active | Trial/prod pricing confusing: third parties list **$0.30 / $1.50** on Cohere/OpenRouter; official pricing page describes trial limits and paid production pricing separately — **treat exact price uncertain**. | Model specs verified; price uncertain |
| Critic reasoning | `command-a-reasoning-08-2025` | 256K | 32K | 111B class | Contact sales / not clearly listed | Context/output verified; price uncertain |
| Manager / analyst / live repo default | `command-a-03-2025` | 256K | 8K | 111B | $2.50 / $10 | Verified pricing |
| Vision | `command-a-vision-07-2025` | 128K | 8K | 112B | Not checked today | Docs verified |
| Cheap parse / small | `command-r7b-12-2024` | 128K | 4K | 7B | Contact sales/older pricing | Docs verified |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| HTTP 422 on documented `response_format: {"type":"json_object","schema":{...}}` | Cohere Compatibility API docs/actual behavior mismatch; repo observed live 422 on the documented shape | Send `response_format: {"type":"json_schema","json_schema":{"name":"swarm_response","schema":{...}}}` (repo `cohere.ts`); on 400 let `baseOpenAi` downgrade to `json_object`, then no schema; add regression tests (repo `cohere.test.ts`). |
| Cohere rejects `json_schema` too on some endpoints/models | Compatibility layer version/model mismatch | Fallback chain: `json_schema` → `json_object` → plain JSON prompt; validate strictly and fail over on parse failure. |
| Trial 429 “limited to 1000 API calls / month” | Trial key monthly cap | Stop calling Cohere for the month; route to Gemini/NVIDIA/Cloudflare. For production/commercial use, get a production key; do not use trial for live product. |
| 20 RPM 429 | Per-model trial minute cap | Honor headers; repo uses 3,000 ms spacing; retry after minute window, not until next month. |
| Command A+ pricing/limits confusion | Cohere pricing page and third-party listings differ; production keys may still be trial-like on newer models | Verify account pricing in dashboard before relying on it; keep repo default `command-a-03-2025` until A+ is explicitly approved. |

### Fit for The_Perfect_Swarm
- **Seats:** manager/analyst/critic backup only; repo keeps it as morning manager only when key exists, and marks route `unreliable`.
- **Whole prompt:** repo cap ~28k chars / 8k tokens; Command A+ 128K context; 256K native for Command A. First-chunk stream timeout 30s (15s chunk-idle).
- **48k-char critic prompt:** no under repo cap; **yes natively** on 256K models.
- **Calls/day:** 1,000 calls/month ≈ **33/day**. A 37-game paged run using Cohere for many seats (30–60 calls) burns 3–6% of the month in one run; **one or two seats/day** is realistic. Not a daily backbone.
- **Best fallback:** Gemini or NVIDIA for manager/critic; Cloudflare/Groq for small analyst pages.

---

## 7. Cloudflare Workers AI

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | **10,000 Neurons/day** (not 10,000 requests) across all Workers AI models. Workers Free plan. |
| Scope / reset | Per Cloudflare account; resets **00:00 UTC** daily. |
| RPM | **300 requests/min** default text generation on free-access models; paid-only models have separate 20/50 RPM limits. |
| At the limit | HTTP 429 code **3036**: “You have used up your daily free allocation of 10,000 neurons. Please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.” Also HTTP 429 code **3040** “Capacity temporarily exceeded, please try again.” Timeout code 3007 HTTP 408. |
| Card needed | No card for Workers Free; account ID + API token required. |
| TPM / concurrency | Not published. Requests normally queue for capacity; `rejectIfBusy` fails fast. Repo timeout 30s; first-chunk stream timeout 30s (15s chunk-idle). |

### Capabilities
- **JSON / schema:** JSON mode on models; gpt-oss/qwen support structured outputs/tools. Repo sends JSON mode and strict parsing.
- **Tools / reasoning:** gpt-oss-120b/20b and qwen3.8 have function calling and reasoning (gpt-oss levels low/medium/high, default medium); qwen has vision; llama-3.3-70b has function calling and JSON mode but no reasoning.
- **Seed / temperature:** qwen and gpt-oss support sampling parameters; seed listed for qwen. Verify per model.
- **Response norms:** Most calls seconds; llama/gpt-oss can be slow under load. Repo saw one malformed JSON after 67.8s from Cloudflare; timeout currently 30s.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Paid price in/out per 1M | Notes |
|---|---|---|---|---|---|---|
| Critic / manager / analyst | `@cf/openai/gpt-oss-120b` | 128,000 | Up to 128K class; verify model page | 120B / 5.1B active | $0.35 / $0.75 | Reasoning low/medium/high; tools; JSON. |
| Analyst / vision / cheap parse | `@cf/qwen/qwen3.8-27b` | 262,144 | Verify page | 27B | $0.45 / $3.20 (+$0.05 cached) | Tools, reasoning, vision, seed/temperature. |
| Cheap parse | `@cf/openai/gpt-oss-20b` | 128,000 | Verify page | 20B / ~3.6B active | $0.20 / $0.30 | Tools, reasoning. |
| Analyst short pages only | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` | **24,000** | Verify page | 70B | $0.293 / $2.253 | **Short context**; JSON mode, function calling; no reasoning. |

**Neuron math (approx.):** 10,000 neurons ≈ $0.11/day. For gpt-oss-120b, that is roughly 314k input tokens **or** 147k output tokens per day (mixed less). A 6-call seat at ~6k input + 1.5k output per call uses ~1.8k neurons, so **~5–6 gpt-oss-120b seat-runs/day** or ~2–4 llama-70B seat-runs. A full run with Cloudflare on all seats can burn the whole day. Repo capability row no longer invents a 10,000 request/day cap; quota is enforced when Cloudflare returns HTTP 429 code 3036/4006, mapped to `daily_cap_reached` until 00:00 UTC.

**Model ID rule:** Use `@cf/openai/gpt-oss-120b`, never bare `openai/gpt-oss-120b`. On `/accounts/{id}/ai/v1/chat/completions`, a bare `author/model` is an AI Gateway third-party model and returns HTTP 402 payment error without prepaid credits.

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| Daily 429 | 10,000 Neurons/day account cap | Mark daily cap until 00:00 UTC; fail over to NVIDIA/Gemini; track Neurons, not calls. Do not retry same day. |
| One malformed JSON after 67.8s; “partial” JSON | Long generation or capacity stall; strict parser needed | Set timeout ≤30s; reject malformed/quoted/truncated JSON; repair only once, then fail over; do not accept repaired null fields (repo L44). |
| Llama-3.3-70b truncation / too large prompt | Model context is only **24,000 tokens** | Use only short single-game/paged pages; prefer gpt-oss/Qwen for multi-page boards. |
| `3007` timeout / `3040` capacity 429 | Cloudflare request timeout or capacity queue | Retry with backoff or fail over; do not treat 3040 as daily quota. |
| Repo `modelCapabilities` RPD=10,000 | Code treats calls as Neurons | Fix reporting/limiter to count Neurons or label unit correctly; keep 300 RPM as request cap. |

### Fit for The_Perfect_Swarm
- **Seats:** analyst, critic, manager failover; good large-context paged work on gpt-oss/Qwen.
- **Whole prompt:** repo cap ~22k chars / 6k tokens; per-model context entries: qwen 262,144, gpt-oss-120b/20b 128,000, llama-3.3-70b 24,000 (normalized IDs strip `@cf/`). Native: gpt-oss 128K, qwen 262K, llama 24K.
- **48k-char critic prompt:** no under repo cap; **yes natively** on gpt-oss/qwen and technically llama 24K (12–16k tokens leaves little output room). Repo pages at 6k tokens.
- **Calls/day:** governed by Neurons, not calls. Roughly **5–6 gpt-oss-120b seat-runs/day** or **2–4 llama-70B seat-runs**; a full mixed run can consume the daily 10,000 Neurons. Not enough for all seats plus retries.
- **Best fallback:** NVIDIA Build or Gemini for long-context, Groq for small/fast calls.

---

## 8. Hugging Face Inference Providers

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | **No monthly Inference Providers credits for free users today.** Official pricing states free users do not receive the monthly credits; you must buy credits or have PRO/Team ($2/month included credits). |
| Scope | Per account; provider pass-through rate limits. |
| At the limit | Pass-through 429 from the routed inference provider; exact body/headers depend on provider. |
| Card needed | Yes to buy credits or PRO; free account alone cannot run inference providers meaningfully. |
| Concurrency / max tokens | Provider-dependent; model context shown per model; no single HF limit. |

### Capabilities
- OpenAI-compatible router; tools, structured outputs, streaming, and vision depend on model/provider. No free live seat quota to rely on.

### Models ranked best → worst for our jobs
| Rank / use | Model ID | Context | Max output | Params | Price | Verification |
|---|---|---|---|---|---|---|
| Not a free option | Any hosted model (e.g., `openai/gpt-oss-120b`, `Qwen/...`) | Model-dependent | Model-dependent | Model-dependent | Paid credits/PRO | Official pricing verified; free credits removed |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| 402/403 or “insufficient credits” | Free monthly credits no longer granted | Buy credits or PRO, or use another free provider; do not add HF to free fallback chain. |
| 429 | Upstream provider rate limit passed through | Back off; no fixed HF RPM/RPD to configure. |

### Fit for The_Perfect_Swarm
- **Seats:** none on free. Paid backup only.
- **Whole prompt / 48k-char prompt:** depends on chosen model; not relevant free.
- **Calls/day:** **0 free**.
- **Best fallback:** none; use Gemini/NVIDIA/Cloudflare.

---

## 9. GitHub Models

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | **Retired.** GitHub Models was fully retired on **2026-07-30**; no free tier remains. |
| Scope / card / limits | N/A. Repo gates it: `GITHUB_MODELS_RETIRED=true`; adapter disabled and removed from registry. |
| At the limit | N/A / 404/410 retired response. |

### Capabilities / Models / Fit
- No live models. Repo route status is `retired`. It cannot hold any seat or serve the 48k-char prompt.
- **Known issue fix:** keep the retired gate; do not re-enable GitHub Models; replace any old workflow references with Gemini, NVIDIA, or Cloudflare.
- **Best fallback:** N/A.

---

## 10. Local Ollama on TBro

### Limits and access
| Item | Value |
|---|---|
| Free quota | **Unlimited locally**; only hardware limits (VRAM, CPU, disk, electricity). No card, no API quota. |
| Scope | Local machine / `localhost:11434`. |
| At the limit | No provider 429; failures are OOM, timeout, or context truncation. |
| Concurrency | Hardware-dependent; typically one request at a time per GPU is practical. |
| Context | Default depends on VRAM: **<24 GiB → 4k; 24–48 GiB → 32k; ≥48 GiB → 256k**. Override with `OLLAMA_CONTEXT_LENGTH=64000` or `num_ctx` in Modelfile/request. |
| Card needed | No; supported NVIDIA/AMD GPU recommended. TBro GPU/VRAM **not verified**. |

### Capabilities
- OpenAI-compatible API at `http://localhost:11434/v1`.
- JSON mode and JSON Schema (`format` / `response_format`), tools, streaming, vision models, seed, temperature, reasoning control (model-dependent).
- Hidden reasoning consumes completion budget like hosted models; response time depends on GPU/CPU and model size.

### Models ranked best → worst for our jobs
| Rank / use | Model ID / pull tag | Disk / VRAM guidance | Context | Params | Price | Verification |
|---|---|---|---|---|---|---|
| Critic / manager if big GPU | `gpt-oss:120b` | ~65 GB download; ~60 GB+ VRAM/unified memory | 128K | 120B | $0 | Ollama library + OpenAI guide |
| Analyst / critic on 16 GB+ GPU | `gpt-oss:20b` | ~14 GB download; ≥16 GB VRAM | 128K | 20B | $0 | Ollama library verified |
| Cheap parse if small GPU | `qwen3.5:4b`, `llama3.2:3b`, etc. | 2–4 GB download | Model/layer-dependent | Small | $0 | Guide-level; exact tags change; verify on TBro |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| 48k-char prompt truncated or silent context loss | Default context is 4k when VRAM <24 GiB; context must fit prompt + output | Set `OLLAMA_CONTEXT_LENGTH=64000` (or `num_ctx`) and ensure VRAM/RAM can hold model + KV cache; if <24 GiB, do not expect whole 48k prompt. |
| OOM / very slow generation | Model size exceeds VRAM and spills to CPU | Use smaller model (`gpt-oss:20b` needs ~16 GB VRAM; 120b needs ~60 GB+); monitor `ollama ps` for GPU/CPU split. |
| Timeout on large model | CPU/partial offload too slow for 30s seat budget | Use local only for single-page/cheap seats, or raise seat timeout; do not put it in live critical path without measuring TBro. |
| Model tag missing / renamed | Ollama library changes tags | Check `ollama list` / library page; pin exact tag. |

### Fit for The_Perfect_Swarm
- **Seats:** offline/private backup for cheap parsing, analyst, or critic if TBro has ≥24 GiB VRAM and `OLLAMA_CONTEXT_LENGTH` raised.
- **Whole prompt:** depends on configured context. With default 4k, no; with 32k/64k and adequate VRAM, 48k chars (~12–16k tokens) fits.
- **48k-char critic prompt:** **only if configured** to ≥32k context and model + KV cache fit; **TBro hardware unknown, so unverified**.
- **Calls/day:** effectively unlimited, but throughput/hardware-bound. Not a fast failover unless benchmarked.
- **Best fallback:** cloud Gemini/NVIDIA/Cloudflare when local times out or context is short.

---

## 11. Cerebras

### Limits and access — verified today
| Item | Value |
|---|---|
| Free quota | **Not a recurring free tier.** One-time **$5 Free Trial credits** after adding a **verified payment method**; credits expire **30 days** after grant. Then API pauses unless you buy credits. |
| Scope | Per account/organization. |
| At the limit | HTTP 429 with token-estimate reservation (if `max_completion_tokens` is unset, default output reservation can be ~16K tokens, causing false 429s); continuous token bucket replenishment. |
| Card needed | **Yes** to activate trial credits. |
| Concurrency / TPM | Trial limits below; no published concurrency; token bucket. |

### Capabilities
- JSON mode, strict structured outputs, tools, streaming, vision on qwen/inkling, reasoning with `reasoning_effort`.
- Seed/temperature supported on paid/trial models per API metadata (qwen/inkling list seed; gpt-oss supports sampling).
- Very fast inference (~1,500–3,000 tok/s); response norm seconds.

### Models ranked best → worst for our jobs (trial only)
| Rank / use | Model ID | Free context | Max output | Params | Paid price in/out per 1M | Trial limits |
|---|---|---|---|---|---|---|
| Critic / manager / vision | `inkling-2-small` (preview through ~2027-01-13) | 64K (262K paid) | 32K (40K paid) | 594B / 17B active | $0.19 / $1.50 | 15 RPM, 30K uncached TPM, 150K total TPM, 1M TPH, 1M TPD |
| Analyst / vision / fast | `qwen-3.8-27b` | 64K (128K paid) | 32K (40K paid) | 27B | $0.99 / $1.49 | 300 RPM, 150K uncached TPM, 750K total TPM, no hourly/daily cap |
| Cheap/analyst | `gpt-oss-120b` | 65K (131K paid) | 32K (40K paid) | 120B | $0.35 / $0.75 | 5 RPM, 30K uncached TPM, 90K total TPM, 1M TPH, 1M TPD |

### Known issues and fixes
| Error / symptom | Why | Exact fix |
|---|---|---|
| “Card required” / no trial credits | Trial requires verified payment method | Add a card if you accept paid-eligible trial; otherwise do not rely on Cerebras as free. |
| 429 despite apparent budget | Default output token reservation if `max_completion_tokens` omitted | Always set `max_completion_tokens`; retry after short window. |
| Credits vanish / API pauses after 30 days | $5 trial credits expire | Treat as paid backup; budget credits or drop from free roster. |
| Free 64K context limits 48k-char prompt room | Trial context is 64K/65K, leaving little output room after 12–16k input | Fits whole 48k prompt but leaves constrained output; better for paged prompts. |

### Fit for The_Perfect_Swarm
- **Seats:** none recurring free. Fast paid trial/backup only.
- **Whole prompt:** 64–65K context can physically hold 48k chars; repo has no Cerebras adapter.
- **48k-char critic prompt:** **yes natively** in 64K trial context with limited output room.
- **Calls/day:** only until $5 expires; no ongoing free daily allowance.
- **Best fallback:** Gemini/Cloudflare free; Cerebras only if Tyler buys credits.

---

# Final Ranking

## Reliable for live seats today
1. **Google Gemini API** — best all-round free backbone for analyst/manager/critic, but only with `quotaId` handling, timeout retry, and non-Gemini failover. Free per-model RPD is the main risk.
2. **NVIDIA Build** — strongest free capacity (40 RPM, no published RPD, 1M context), good manager/critic/analyst with Super/Ultra/Lightning. Requires thinking-off/timeout settings for Super fallback and empty-reasoning handling.
3. **Cloudflare Workers AI** — good paged analyst/critic/manager failover with daily 10,000 Neurons; track Neurons, not calls, and guard malformed JSON. Fine for one or a few seats, not all seats.
4. **Groq** — reliable and fast within tiny per-model limits (10 RPM / 100 RPD / 8k TPM / 200k TPD); good for cheap parsing and one small-prompt seat. Repo profile scopes quotas per model with a 7,000 TPM tested floor; keep prompts ≤8k chars / about 2.2k tokens for critic, and control reasoning tokens.

## Good for backup
5. **OpenRouter** — excellent free model list (Nemotron 3.5 Super VL/Ultra/Lightning) but 50 RPD account-wide free means it cannot be a daily backbone; best single-seat backup or paid-$10 limit raise. Super VL is the best free-model pick for strict-schema critic work.
6. **Cohere** — works after the `json_schema` wrapper fix, but 1,000 calls/month and trial-only terms make it backup/evaluation only; route status `unreliable`.
7. **Local Ollama on TBro** — free and private, but fit is **unverified** until TBro VRAM and context are known. Use only with `OLLAMA_CONTEXT_LENGTH` sized for 48k chars and benchmarked speed.

## Drop from the free roster
8. **Mistral** — no free API today; 402 code 2314 unless you pay or self-host. Repo already removed it in PR #405.
9. **Hugging Face Inference Providers** — no monthly free credits today; needs paid credits or PRO.
10. **GitHub Models** — fully retired 2026-07-30.
11. **Cerebras** — $5 trial only, card required, expires in 30 days; paid backup at best.

**Conditional adds:** Cerebras if Tyler wants a fast paid backup; Mistral Large 4/Small 4 if Tyler buys API credits or has a GPU host that can run Small 4.

---

# What I Read

**Repo files and logs (read-only):**
- Provider adapters and config: `src/swarm/providers/{gemini,groq,nvidia,cohere,openrouter,cloudflare,github,baseOpenAi,adapter,registry,limiter}.ts`, `src/swarm/providers/profiles/`.
- Routing and seat fit: `src/swarm/seatChainPolicy.ts`, `src/swarm/promptFitPolicy.ts`, `src/swarm/server/modelsProvider.ts`, `scripts/shadow-swarm/adapter.ts`.
- Tests and docs: `src/swarm/providers/cohere.test.ts`, `plans/fix-queues.md` (L39/L42/L43/L43b/L44/L48/L85), `task.md` (provider failure notes; live verification 2026-12-19; quota accounting 2026-12-21; Mistral PR #405; post-deploy 2026-12-23), `walkthrough.md`.
- Mistral record: `task.md` “Remove Mistral from Provider Roster” and PR **#405**; the “Swarm fixes queue” audit chat itself was not accessible.

**Official provider docs read today:**
- Gemini: rate limits, API errors, troubleshooting, pricing, model pages (`gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3.8-flash`, `gemini-3.6-flash`, `gemini-4-hydrogen`, `gemini-4-helium`).
- Groq: rate limits, supported models, reasoning, structured outputs, model pages (`openai/gpt-oss-120b`, `openai/gpt-oss-20b`, `qwen/qwen3.8-27b`).
- NVIDIA Build: FAQ, Nemotron 3.5 Super/Lightning pages, research pages, NIM docs.
- OpenRouter: limits, model/endpoint API metadata, structured outputs/reasoning.
- Mistral: usage/rate limits, subscriptions, error glossary, model cards/pricing pages.
- Cohere: rate limits, compatibility API, structured outputs, models, pricing.
- Cerebras: rate limits, model catalog/pages, account-billing, pricing.
- Cloudflare Workers AI: pricing, limits, errors, model pages.
- Hugging Face: pricing.
- Ollama: context length, structured outputs, Windows requirements, gpt-oss library pages.
- GitHub Models: retirement changelog/docs.

Context7 was not used for quota facts because the questions are provider/service limits, not SDK library syntax; official provider docs were the primary source. Third-party figures are clearly marked as non-official.

# What I Could Not Verify

- **Gemini per-model free RPM/TPM/RPD** are no longer printed in public docs; they appear only in AI Studio per project. Third-party measurements are indicative only.
- **Gemini proxy first-call failure** was not reproduced from repo logs today; external docs/community reports show proxy/streaming failure patterns. Repo timeout retry and failover cover the observed Gemini timeout/503 behavior.
- **NVIDIA** exact per-account RPD/TPM/concurrency/reset and exact 429 body; phone-verification requirement is reported by third parties, not confirmed on official pages read. Ultra max output on the direct NVIDIA API is not clearly printed.
- **Groq** daily reset timing and exact 429 body; observed gradual refill is third-party. Repo now tracks the per-model 10 RPM / 100 RPD / 8,000 TPM / 200,000 TPD counters.
- **OpenRouter** concurrency/TPM limits; free-model list changes frequently; Lightning free endpoint does not list `response_format` while other free models do.
- **Cohere** exact monthly reset timestamp, concurrency, trial RPD, and current Command A+ official price; compatibility API `response_format` docs conflict with live repo 422 behavior.
- **Cloudflare** TPM/concurrency and exact Neuron consumption per request (varies by model/input/output); repo’s RPD=10,000 is a unit mismatch.
- **Mistral** audit chat was unreachable, current free API is confirmed absent, but exact Small 4/Large 4 max output tokens and some prices were not printed clearly. Old Experiment plan details are legacy/contradicted.
- **Cerebras** trial availability can change; Inkling 2 Small preview is time-limited (through ~2027-01-13).
- **TBro Ollama** hardware/VRAM, actual context setting, speed, and whether it can serve 48k-char prompts are unknown.
- **Exact paid prices and free-model rosters** change; the doc reflects what was published/read on 2026-12-23.

# Change Statement

**Nothing was changed:** no repo file, environment variable, flag, table, roster, config, or external resource was modified. No paid API calls were made, and no provider endpoints were load-tested or hammered. This document is the only output.
