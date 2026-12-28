# Shadow Swarm (manual pilot)

Standalone manual tool that runs the real scorecard-mode seat prompts directly from this repo
(instead of separate Freebuff chats) against an exported DuelOdds Shadow Analyst Pilot Phase A
snapshot. It does not change the live swarm pipeline, prompts, roster, verdict format, paid
models/tiers, or Qdrant, and it never calls the deployed swarm API. Free providers only. The
post-lock comparison does a read-only Supabase lookup of the actual swarm bet/recommendation; it
never writes to Supabase and never feeds the actual pick back into shadow prompts.

It also supports the daily Jarvis lessons loop: `run` (seats + report), `pick` (lock one 3-leg
parlay or record no-play, then auto-compare post-lock), `no-play` (record a clear no-play when
the noon swarm trigger fails), `compare` (post-lock comparison with the actual swarm bet),
`grade` (settle the locked pick and retry pending legs), and `audit` (structured audit JSON +
readable lessons/audit log update). See [Daily flow](#daily-flow).

## Run

```bash
npm run shadow:swarm -- --snapshot <path> --out <dir> [--lessons <path>]
```

Daily modes:

```bash
npm run shadow:swarm -- pick --snapshot <path> --date <YYYY-MM-DD> [--runs-dir shadow-runs] [--lessons <path>] [--timeout-ms <ms>] [--bet-id <id>] [--skip-compare]
npm run shadow:swarm -- no-play --date <YYYY-MM-DD> --reason <text> [--runs-dir shadow-runs] [--lessons <path>]
npm run shadow:swarm -- compare --date <YYYY-MM-DD> [--runs-dir shadow-runs] [--bet-id <id>] [--out <comparison.json>]
npm run shadow:swarm -- compare --pick <pick.json> [--bet-id <id>] [--out <comparison.json>]
npm run shadow:swarm -- grade --date <YYYY-MM-DD> --outcomes <path> [--runs-dir shadow-runs] [--retry-pending]
npm run shadow:swarm -- grade --pick <pick.json> --outcomes <path> [--retry-pending] [--out <grade.json>]
npm run shadow:swarm -- audit --date <YYYY-MM-DD> --lessons <path> [--runs-dir shadow-runs] [--out <audit.json>]
npm run shadow:swarm -- audit --pick <pick.json> --grade <grade.json> --lessons <path> [--out <audit.json>]
```

Options:

- `--snapshot <path>` — exported DuelOdds snapshot JSON, or a raw The_Perfect_Swarm request JSON (required for `run`/`pick`)
- `--out <dir|file>` — run report output directory (default `.shadow-swarm`, gitignored); grade/audit/compare JSON path override
- `--lessons <path>` — optional Jarvis lessons markdown; on TBro use `Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md`
- `--date <YYYY-MM-DD>` — daily slate date; pick/grade/audit read/write `<runs-dir>/<date>/`
- `--runs-dir <dir>` — daily records root (default `shadow-runs`, gitignored)
- `--pick <path>` — explicit `pick.json` override for grade/audit
- `--grade <path>` — explicit `grade.json` override for audit
- `--outcomes <path>` — outcomes JSON contract for grade (required)
- `--retry-pending` — re-run grading for pending late games (idempotent; increments attempts)
- `--bet-id <id>` — actual swarm bet or recommendation id for post-lock comparison (`bets.id`, `ai_recommendations.id`, or a nested recommendation item id); auto-finds the same-day swarm parlay when omitted
- `--skip-compare` — skip the automatic post-lock comparison in `pick` mode
- `--reason <text>` — required no-play reason for `no-play` mode
- `--timeout-ms <ms>` — overall run abort timeout (default `240000`)
- `--help`

Exit code is `0` for `ok`/`no_play` and successful daily commands, `1` for `failed`, an input
snapshot/outcomes error, or an attempted overwrite of a locked pick. Stdout prints a short summary
of seats, models, final status, picks, and the report path (or leg results, CLV, and updated rules
for grade/audit).

## Env keys

Loaded from the environment or `.env` via `dotenv/config`. Keys are used only from env/settings;
API keys found inside the snapshot are stripped.

- `GEMINI_API_KEY` — default a1 Quant Proposer and Manager
- `GROQ_API_KEY` — default a2 Market Proposer
- `OPENROUTER_API_KEY` — default Risk Critic (must start with `sk-or-v1-`)
- Optional fallbacks used by the existing resolver when keys exist: `COHERE_API_KEY`,
  `NVIDIA_API_KEY`, `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (or `CLOUDFLARE_WORKERS_AI_TOKEN` / `CF_ACCOUNT_ID`)
- `JUDGMENT_SCHEMA_V2` — optional; when `1`/`true`, the live `scorecardV2()` path is used (default off, v1 `edge`)
- `SHADOW_ADAPTIVE_LEG_COUNT` — optional; default on. When fewer than 3 approved legs pass, the Manager target and lock adapt 3 -> 2 -> 1 with `legCountReason: "adaptive_leg_count"`. Set `0`/`false`/`off`/`no` to keep the fixed 3-leg requirement.
- `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — optional; used read-only by `compare` (and auto-compare after `pick`) to look up the actual same-day swarm bet/recommendation. Missing keys record `skipped_lookup_error` in `comparison.json`; the shadow pick is still locked.

No deployed swarm API credentials are needed or read. Supabase is read for the post-lock
comparison and, when configured, for calibration restore. Qdrant (`QDRANT_URL` + `QDRANT_API_KEY`)
is optional; when set, `run`/`pick` restore learning outcomes for calibration and `grade` persists
settled shadow outcomes to the `swarm_learning` collection. Without Qdrant, settled outcomes stay
in memory only and do not survive to the next run.

## Seats and models

Order: `a1` Quant Proposer + `a2` Market Proposer in parallel -> Risk Critic -> Manager.

The snapshot request's sanitized `settings.agents` select the roster (filtered to a1, a2, critic,
manager). If the request has no agents, the default free pilot roster matches
`scripts/live-verify/fixtures.ts`:

| Seat | Role | Provider | Model |
| --- | --- | --- | --- |
| `a1` | Quant Proposer | gemini | `gemini-3.5-flash-lite` |
| `a2` | Market Proposer | groq | `openai/gpt-oss-120b` |
| `critic` | Risk Critic | openrouter | `nvidia/nemotron-3.5-lightning:free` |
| `manager` | GodView Compiler | gemini | `gemini-3.5-flash-lite` |

Seat resolution reuses `resolveSwarmAgents` from `src/swarm/engine/agentResolution.ts`, so provider
clients, model normalization, fallbacks, provider health/limiter, and keys follow the app's current
free routing. No paid models are configured by this tool.

### Critic provider-capacity fallback

`adapter.ts` exports `DEFAULT_SHADOW_CRITIC_BACKUP_PROVIDERS` in provider roster order
(`gemini`, `groq`, `cohere`, `cloudflare`, `nvidia`, excluding the OpenRouter primary), and
`withDefaultShadowCriticBackups` appends any missing defaults to every critic seat (explicit
snapshot fallbacks stay first). `resolveSwarmAgents` keeps only entries with a provider key, so
the live Render keys yield at least three backups: Gemini, Groq, and Cohere.

A 429 or quota/rate-limit error is a **provider capacity failure**, not a seat failure. The critic
seat loop retries the seat on its backups in roster order, sending the same primary-fitted seat
content (no data trimming, no shorter prompt, no capability downgrade; a backup that cannot take
the content unchanged is skipped as unfit). Every attempt logs
`[ShadowSeatProvider] seat=critic provider=... model=... status=... attempt=...`; when a backup
answers it logs `answeredBy=<provider>/<model>` and records `answeredBy`/`triedCriticSeats[]`.
Non-429 hard 4xx/auth/billing errors fail fast with no backup attempts. A seat fails only when
every provider is exhausted (429/quota/unfit); it then reports `errorCode: all_providers_exhausted`,
`providerFailures[]` (provider, model, status, attempt, kind, reason), and a named
`all_providers_exhausted: seat=critic ...` error with every reason. A failed daily pick uses that
named reason instead of the generic `seat run ended failed...` message.

### Manager provider-capacity fallback

`adapter.ts` also exports `DEFAULT_SHADOW_MANAGER_BACKUP_PROVIDERS` in provider roster order
(`groq`, `openrouter`, `cohere`, `cloudflare`, `nvidia`, excluding the Gemini primary; OpenRouter
uses the free `nvidia/nemotron-3.5-lightning:free` model), and `withDefaultShadowManagerBackups`
appends missing defaults to every manager seat. `withDefaultShadowSeatBackups` injects both critic
and manager defaults without changing the snapshot summary. `resolveSwarmAgents` keeps only
entries with a provider key, so the live Render keys yield at least three manager backups: Groq,
OpenRouter, and Cohere.

The manager seat loop owns provider retries. Every backup gets the same primary-fitted prompt/pages,
system instruction, `ManagerResponseSchema`, and `maxTokens`; a backup that cannot take the primary
pages unchanged is skipped as unfit with no trimming, shorter prompt, or data loss. A 503 or other
non-hard provider failure retries the next backup; a 429/quota failure is a provider capacity
failure and retries the next backup; non-429 hard 4xx/auth/billing errors fail fast with no backup
attempts. Logs use `[ShadowSeatProvider] seat=manager provider=... model=... status=...
attempt=...` and `answeredBy=<provider>/<model>` for the answering provider. When every manager
provider fails (capacity/error/unfit), the seat reports `errorCode: all_providers_exhausted`,
`providerFailures[]` with each provider's reason, and a named `all_providers_exhausted: seat=manager
...` error; the daily pick uses that named reason.

## Input format

Accepted JSON shapes:

1. Exported DuelOdds snapshot: `{ "snapshot_id": "...", "metadata": {...}, "request_body": { ... } }`
   where `request_body` may be a JSON string or object. The snapshot id is read from
   `snapshot_id`/`snapshotId`/`id` (top-level or `metadata`), then `request_body`.
2. Raw swarm request: `{ "task": "...", "eventIds": [...], "data": "...", "settings": {...}, ... }`.

Required fields inside the request/body: non-empty `task` (string) and non-empty `data` (string).
Missing fields give a clear adapter error and exit 1. `eventIds` falls back to compact-slate
`event_id=` lines in `data` when absent.

Sanitized settings passed through: `agents` (top-level request `agents` overrides
`settings.agents`), `systemPrompts` (string entries, used for role/system prompt overrides),
`managerInstruction`, `scorecardAnalystMaxTokens`, `disableFallback`, and `critic`. API keys and
other secret fields are never copied.

Slate data is extracted with the live `parseGameHeaders`/`renderHeaders` helpers. Every compact
slate line and row option is preserved, and non-slate extra sections already in `data` (intel,
injuries, guardrails) are included as `Snapshot Context` for the proposers only. Snapshot injury
lines with no real rows (`None reported`, zero-out counts, or metadata-only summaries) normalize to
`Injury status: unknown` with a named reason; genuine injury rows stay available with the full
list. The shadow tool
always runs the scorecard seat flow even if the exported request had `scorecardMode: false`
(recorded in the report snapshot summary as `scorecardMode`).

## Seat logic reused from `src/swarm`

- Proposers: `ANALYST_SYSTEM_INSTRUCTION` (or `settings.systemPrompts` override, plus
  `UNCERTAIN_QUESTIONABLE_RULE` when absent), `partitionTaskAndContract`/`formatUserTaskSection`,
  the engine's Quant/Market role emphasis and distinct-game rule, compact slate, and
  `renderScorecardInstruction(seat, scorecardV2())`. Config: JSON response, `groqMode: 'chat'`,
  `maxTokens`/`maxTokensCap = scorecardAnalystMaxTokens(settings)` (default 800), `bypassCache`.
- Risk Critic: shadow-specific `SHADOW_CRITIC_VERDICT_SYSTEM_INSTRUCTION` and prompt built from the
  full board + analyst scorecards plus a server-enumerated `Critic task`: one entry per exact
  cited row with `row`, bound `market`, `side`, `label`, the analyst reason(s), and a deterministic
  `line check` binding the row placed line (`label`) to the snapshot `Market` source and its
  `as of` stamp.   `line check` status is `matched` (row line matches fresh snapshot source),
  `stale_line_date` (source marked STALE, after event start, or >24h before event),
  `stale_line_age_unavailable` (line time missing or unparseable),
  `stale_line_mismatch` (row line not in snapshot source), or `stale_line_missing` (no source).
  The Critic judges line movement only between the row placed line and its fresh snapshot source;
  if `matched` has no movement against the pick, a movement-only veto/risk is cleared to `approve`
  and recorded in `criticLineGuardAdjustments`; a movement-only note on a stale source is relabeled
  with the named `stale_line_*` reason. Any `approve` on `stale_line_date` (freshness-stale),
  `stale_line_age_unavailable`, `stale_line_mismatch`, or `stale_line_missing` is forced to `veto`
  with the named reason. Other concrete defects in a note keep the verdict strict.
  The model returns `{ seat, verdicts: [{ row, verdict: "approve" | "veto" | "risk", note }] }`
  and must match the exact cited rows in the exact order; it never picks free row ids. Config
  `maxTokens: 2000`, reasoning disabled, `strictJsonSchema: true`: the strict verdict schema is sent
  as `response_format: { type: "json_schema", json_schema: { name: "swarm_response", strict: true,
  schema } }` on OpenAI-compatible providers (base adapter downgrades to `json_object` then no format
  on a 400 format rejection). Picked from `dedicatedCriticAgent` or `selectScorecardCritic`. Enumerated
  verdict critics are excluded from the legacy scorecard system swap during provider budget
  compaction, and the enumerated `Critic task` plus `CRITIC VERDICT OUTPUT FORMAT` chunks are kept
  verbatim by `Agent` compaction.
- Manager: `MANAGER_SYSTEM_INSTRUCTION` (or `settings.managerInstruction`/`systemPrompts`, plus
  `NO_ROUNDED_PPG_RULE` when absent), `renderScorecardManagerPrompt(blackboard)` (analyst
  scorecards + critic scorecard + cited rows + board), `ManagerResponseSchema` via `zodSchema` and
  `guardManagerResponse`.
- Validators/schemas: `validateScorecard` with `AnalystScorecardSchema` / `CriticScorecardSchema`
  (v2 twins when `JUDGMENT_SCHEMA_V2` is on), `scorecardToAnalystReport`, `buildBlackboard`,
  `ManagerResponseSchema`.

## Line freshness contract

Every slate row carries `lineFreshness` metadata: placed line, `asOf`, age in minutes at row build time,
`ageStatus`, source date, slate date, stale flag, reason, and the shared threshold. The default reference
is `Date.now()`; callers can pass `now`/`referenceTimeMs` and `slateDate`. The CLI passes an explicit
`now` and slate date for `run` and `pick`; `buildLockedPick` computes freshness against its own
lock-time clock (or passed `now`) and never reuses the report reference. The report and CLI summary show
the reference time used (`freshness.referenceTime`). Line timestamps accept `Z` and every ISO-8601
offset (`+00:00`, `-05:00`, `+0000`, and so on). Missing or unparseable `asOf` yields `age_unavailable`
with `stale: true` and the named rejection `stale_line_age_unavailable`, never a silent fresh age. One
constant `SHADOW_LINE_FRESHNESS_MAX_AGE_MINUTES` in `scripts/shadow-swarm/lineFreshness.ts` is
shared by proposers, the Critic gate, and lock/report code. It reuses the engine 6-hour stale-line
constant `ENGINE_LINE_STALE_MINUTES` (360) from `scripts/shadow-swarm/engineVeto.ts`.

Proposer prompts show the line age on every row and the rule to skip stale rows; the server also drops
freshness-stale proposal picks and parlay rows before the Critic (an all-stale board is still sent to the
Critic audit so every cited row gets a named veto). Critic line checks use the same freshness builder and
return `stale_line_date` with the named `stale_age`/`stale_date`/`stale_market` reason, or
`stale_line_age_unavailable` for an unavailable line time; an approve verdict on a freshness-stale row,
`stale_line_age_unavailable`, `stale_line_mismatch`, or `stale_line_missing` is forced to veto with that
named reason. The lock (`pick`) refuses any stale leg with
`stale_leg_line: <leg> age=<age> status=<status> (<reason>)`, and rejects `stale_line_mismatch`,
`stale_line_missing`, and `stale_line_age_unavailable` from both the snapshot source and the reported
Critic task. Each seat report entry has `freshness` (threshold, rows in board, `droppedForFreshness`,
dropped row ids, proposal rows dropped, oldest/newest line age for all and eligible rows,
age-unavailable rows); the report top level also records a freshness summary with `referenceTime`,
`staleRowIds`, `ageUnavailableRowIds`, and named `staleReasons`.

## Engine veto rules for the pick lock

`scripts/shadow-swarm/engineVeto.ts` mirrors the engine rule set (DuelOdds
`scripts/shadow-engine-veto.ts`) using the frozen `row_math` exported in the snapshot and the
snapshot dossier signals. Before a pick locks, the same code checks 6-hour line freshness, fresh
computed contra-steam against the picked side (`isFreshContraSteamMovement` from `lineMovement.ts`:
`steam === true`, `steamAgainstLeg === true`, and no `steamUnavailableReason`, the same rule the
report uses), the moneyline `pFinal` floor, and the dynamic edge hurdle from
`enginePolicy.ts` (`baseMinEdgeForMarket`, `computeDynamicEdgeHurdle`, `edgeGate`). Failures return
the named no-play reason (`stale_leg_line`, `contra_steam_leg`, `p_final_below_min`,
`edge_below_min`, and the other engine edge reasons). An `edge_withheld === model_disagrees_market`
row hard-fails `edge_below_min` even when its EV or pFinal is missing or positive. When
`ev_percentage` is missing, EV% is computed from `p_final` and the American price; a computed
negative EV hard-fails `edge_below_min`. Only a row that truly cannot be priced (`p_final` or
price missing) skips the edge check and records the same field name as DuelOdds,
`skippedChecks: ["pFinal"]` or `["edge"]`, on the leg in `pick.json` and comparison output. Proposer and Critic prompts carry the precomputed
engine result instead of restating thresholds; the Critic guard vetoes rows with an engine veto
failure. Stale, undated, or unavailable dossier `Steam:` text and the manager
`isSteamMove`/`steamDirection` flags never veto a pick without fresh computed steam movement.
The pick is still locked, including its reasoning and `skippedChecks`, before the actual
bet lookup and comparison run.

## Proposer row shortlist (gate-aware)

`scripts/shadow-swarm/proposerShortlist.ts` gives both proposer seats (`a1` and `a2`) the same
gate-aware row shortlist before the prompt is built. The 2026-12-27 failure (132 rows / 22 events,
both seats citing different rows) is fixed by narrowing only the pickable slate shown to both seats
to rows that pass the gate. Context text, dossier `Rows:` lines, and the freshness block stay on the
full board, exactly as before. No cap, no ranking, and no threshold change: every gate-passing row is
offered in R# order and both seats get the same list.

A row is offered only when all of these hold:

- `row_math.market` is an approved market (`h2h`/`moneyline`, `spread`, or `total`) and matches the
  row label market.
- `edge_withheld` is not `model_disagrees_market`.
- `ev_percentage` is finite and used as percentage points (never multiplied by 100), or it can be
  computed in code from `p_final` and `price_american`; a row that truly cannot be priced is dropped.
- `price_american` is finite and nonzero, and the row label carries American odds.
- `engineVeto` has no failure, and `skippedChecks` holds only `pFinal`.
- The row is not stale under the shared freshness contract.
- The existing heavy-chalk gate and its `>5%` waiver still decide `price_too_short` through
  `engineVeto`; no new cutoff is added.

Every gate-passing row is offered; there is no row cap. Dropped rows record
`{ rowId, reason, detail? }` (`market_not_approved`, `market_mismatch`, `edge_withheld`,
`ev_missing` with detail `ev_unpriceable: missing finite p_final and price_american inputs`,
`price_missing`, `label_odds_missing`, `engine_veto`, `skipped_check_not_pFinal`, `stale_line`,
`row_math_missing`).

When `row_math` is absent, the shortlist is bypassed (`bypassed: true`,
`bypassReason: 'row_math_missing'`) and the legacy full slate is kept so raw requests and existing
tests still pass. When `row_math` is present and zero rows qualify, the shortlist is empty with
`bypassReason: 'no_gate_eligible_rows'`; the full board is never reused. `prompts.ts` uses the
shortlist to narrow only the pickable slate in `buildSlateSection` and `buildProposerSeatPrompt`.
Context text, dossier `Rows:` lines, gap lines, the freshness block, and
`buildPagedSnapshotContextMap` stay on the full board. Critic and Manager still receive the full
board.

The paged proposer path (`fitProposerSeatContent` in `seatContent.ts`) uses the same shortlist.
Every page still carries the full board in the Game Slate headers, dossier `Rows:` lines, snapshot
context, and freshness block. Each page also carries a plain `Pickable Slate` block that lists only
gate-passing rows in R# order with no cap, and states that rows outside that list are context only
and not pickable. Both `a1` and `a2` get the same offered list. When `row_math` is absent, paging
keeps the legacy full-slate prompt. When zero rows pass the gate, `runShadowSwarm` returns
`finalStatus: 'no_play'` with reason `no_gate_eligible_rows` before any seat call, and the pick
builder keeps that named reason.

## Opening/current line movement and steam

Every board row also carries `lineMovement`: `opening` and `current` quotes (line, value, `asOf`,
`asOfStatus`, `source`, status/missing), `delta` (`current - opening` in the market's own units:
points or American odds), `direction` (`up`/`down`/`flat`/`unknown`), and current line age copied
directly from the freshness contract (`currentAgeMinutes`/`currentAgeStatus`; no second age
calculation). A missing opening line is the named `opening_missing` state with null value/as-of/source,
never zero and never the current line. Opening/current quotes keep their own as-of and source.

One module `scripts/shadow-swarm/lineMovement.ts` owns the named constants
`SHADOW_STEAM_MOVE_THRESHOLD_POINTS = 1.0`, `SHADOW_STEAM_MOVE_THRESHOLD_MONEYLINE = 20`,
`SHADOW_STEAM_WINDOW_MINUTES = 30`, and `steamThresholdForKind`. A row is steam only when
`|delta| > threshold` (strict) within the shared window, and the move needs a real, usable opening
timestamp plus a later current line timestamp. If the opening timestamp is missing, unusable, or
older than the freshness limit, the row is not steam and records a named `steamUnavailableReason`
(`steam_unavailable_missing_opening_time`, `steam_unavailable_unusable_opening_time`,
`steam_unavailable_stale_opening_time`, or `steam_unavailable_missing_current_time`) in the
movement, freshness prompt, and report summaries (`steamUnavailableCount`, `steamUnavailableRowIds`,
`steamUnavailableReasons`). `steamForLeg` and `steamAgainstLeg` mark the
side relative to the row: positive spread/moneyline delta moves against the row, negative moves for
it; totals use over=up/under=down.

Proposer prompt rows show opening, current, delta, direction, and steam (missing openings use the
compact `[om]` legend that names `opening_missing`/`delta=missing`/`steam=false` so the 7-game
Gemini raw prompt still fits without paging). Critic task rows carry the same movement fields with
as-of/source; a fresh computed steam move against the cited leg returns line check status
`steam_against_leg` with the named reason (stale, undated, or unavailable steam never reports
movement against the leg), and the deterministic line guard forces `approve`/`risk` to `veto` with that reason
(`vetoed_steam_against_leg`) instead of silent approval. The report records a `steam` summary
(`thresholdPoints`, `thresholdMoneyline`, `windowMinutes`, `steamCount`/`steamRowIds`,
`steamForLegCount`/`steamForLegRowIds`, `steamAgainstLegCount`/`steamAgainstLegRowIds`,
`steamUnavailableCount`/`steamUnavailableRowIds`/`steamUnavailableReasons`,
`missingOpeningLineCount`/`missingOpeningLineRowIds`); freshness summaries also include
`steamCount`, `steamUnavailableCount`/`steamUnavailableReasons`, and `missingOpeningLineCount`, and
daily catalog rows/locked legs carry `lineMovement`.

## Model capability fit

A seat is model agnostic. Seat prompts are built once without provider/model input (the
proposer prompt builder has no provider argument). One profile per provider/model in
`src/swarm/providers/profiles/` holds per-provider context size, max input/output tokens, tools, JSON
schema support, prompt chars, and manager ceilings. `src/swarm/promptFitPolicy.ts` fits the same
seat content to the configured model:

- `none`: the raw prompt fits; behavior is unchanged.
- `paged`: the existing full-slate or full-board paging path splits the content across pages
  within the model's char/token caps (proposers use the compact paged scorecard delivery;
  managers use the shared manager frame plus board-only pages).
- `trimmed`: defined trim order (critic structured compaction; then low-value blocks; then
  slate/dossier tail) when paging is unavailable.
- `unfit`: named fit result; the seat stops without calling a provider or switching provider.

Every executed shadow seat record carries
`fit: { strategy, droppedBlocks, pages, originalChars, sentChars }`. The CLI prints a
`seat-fit <seat>:` line after the seat line. Prompt size never causes a provider switch or a
`prompt_exceeds_provider_limit` fallback; only a hard provider error, timeout, or invalid
output after one repair moves to the next provider or seat.

The 37-game / 222-row 2026-12-19 sized replay shows:

```text
  seat-fit a1: strategy=paged droppedBlocks=none pages=6 originalChars=69817 sentChars=29927
  seat-fit a2: strategy=paged droppedBlocks=none pages=6 originalChars=69805 sentChars=28420
  seat-fit critic: strategy=trimmed droppedBlocks=critic_prompt_compaction pages=1 originalChars=30530 sentChars=14187
  seat-fit manager: strategy=paged droppedBlocks=none pages=6 originalChars=36885 sentChars=74999
```

a2 stays on `groq / openai/gpt-oss-120b` for all 6 pages; `degradedDiversity` is `false`.

## Provider quota accounting and route status

The shadow report top level carries `providerReport` from
`globalProviderLimiter.getProviderReport()`: per-provider `calls`, `callsLastMinute`,
`callsToday`, `capHits`, `rateLimitHits`, `dailyCapHits`, `lastFailureReason`, `skipReason`,
`dailyResetBoundary`, `dailyResetAt`, `limits` (RPM/RPD/TPM/input), and `cooldowns` with named
`kind`/`reason` (`daily_cap_reached`, `rate_limited`, `auth_failure`, `billing_failure`,
`circuit_open`, `model_dead`, `model_cooldown`). Each provider also carries a named route status:
The report lists only registered providers. Cohere stays on the roster with `unreliable` status
(`unreliable_cohere_route`) so calls stop wasting requests. Removed providers (Mistral) are not
registered, never selectable, and never listed in the report. The CLI prints a `provider` line for
providers with calls, cap hits, cooldowns, or non-active status.

Request counters are per provider and per `provider::model` for requests per minute and per day and
increment before the provider call, so a reached cap skips with `daily_cap_reached` or
`rate_limited` instead of eating a 429. Daily resets use provider-specific boundaries: Gemini
resets at `gemini_pacific_midnight` (America/Los_Angeles); the UTC-reset providers name their own
`<provider>_utc_midnight` boundary. Daily-cap 429 responses cool only until the provider reset and
never open the 5-minute breaker; short 429s cool the model for 60s (`rate_limited`), never until
tomorrow. HTTP 401/402/403 set run-scoped `auth_failure`/`billing_failure` with the provider name
and no timed 30-minute retry.

## Validation and fail-closed behavior

- Each analyst reply is validated by the real scorecard validator. An invalid scorecard
  gets one repair call on the same seat with the validation error; still invalid, or a provider
  call failure, marks that seat failed. The shadow Critic uses the strict verdict schema
  (`CriticVerdictScorecardSchema`): one `approve`/`veto`/`risk` verdict + short note per enumerated
  row. Extra, missing, duplicate, or reordered rows violate the contract (`UNCITED_ROW`,
  `MISSING_ROW_VERDICT`, `DUPLICATE_ROW_VERDICT`, `VERDICT_ROW_ORDER_MISMATCH`). A legacy `picks`
  reply (no `verdicts` array) is coerced deterministically onto the enumerated rows when every
  referenced row id (picks, `row_risks`, parlay rows/legs) is cited: picked rows become `approve`,
  non-picked cited rows with a risk note become `risk`, and remaining cited rows become `veto`;
  uncited or malformed row ids fail with `LEGACY_ROW_MISMATCH`. The coercion is recorded as
  `coercedFromLegacy: true` on the seat and attempt. One repair prompt repeats the exact expected
  rows in order and the verdict shape. If the primary critic seat still fails validation after
  repair (or errors), the runner tries the next reachable free critic seat from the existing
  resolved fallback chain (same original prompt, system instruction, schema, and repair prompt),
  never a paid model, without changing roster config values. Capacity failures (429/quota) use the
  same primary-fitted prompt/system/schema unchanged and skip backups that would require trimming.
  Failed critic attempts record `rawPicks`, `rawVerdicts`, and `violationCodes` on the seat report,
  attempts, and errors; the final critic seat records `answeredBy`, `triedCriticSeats[]`, and
  `providerFailures[]`, with `errorCode: all_providers_exhausted` when every provider is exhausted.
- Critic `approve` and `risk` verdicts enter the Manager allowlist; `veto` rows are rejected. A
  `risk` row keeps its caveat in the pick reasoning and prompts. A veto/risk note must cite a specific defect in that row; slate-level caution does not veto
  rows individually. A blanket veto (no approved rows or `status: no_play`) still forces NO PLAY
  with the explicit reason `No Critic-approved rows are available; NO_PLAY.` when the Manager did
  not try to pick rejected rows, and `consensus.criticBlanketVeto` is recorded with
  `criticVerdictCounts` (`approve`/`veto`/`risk`) and `criticBlanketVetoReasonCounts`
  (`stale_line`, `line_movement`, `heavy_chalk`, `bare_exception`, `injury_health`, `other`) so
  the NO_PLAY is explainable without reading every verdict. The same-game side-signal guard
  applies; the Critic verdict card is converted to the internal scorecard shape for those checks.
  Critic prompt compaction keeps `Full Board` slate headers and cited dossiers first, keeps
  Market price/line source before Steam/Divergence/As-of, and keeps every snapshot price segment
  (`ML`, `SPR`, `TOT`, Open/Current) instead of only the first segment.
- Manager makes one final decision with the target leg count (3 for the shadow daily parlay; parsed
  from the task when `>= 3`, or passed by the CLI). With `SHADOW_ADAPTIVE_LEG_COUNT` on (default),
  the target is `min(requestedLegs, approvedRowCount)` after Critic approval, so 2 approved rows lock
  a 2-leg pick and 1 approved row locks a 1-leg pick with `legCountReason: "adaptive_leg_count"`;
  rejected unapproved Manager picks still fail as `manager_unapproved_pick`. With the flag off, the
  fixed 3-leg requirement remains. The Manager response schema and prompt require
  one top-level `winProbability` (0 to 1): its honest estimate that the selected parlay wins (not
  confidence; `null` when passing). The single-call and paged Manager prompts include that short
  instruction. The Manager prompt receives the exact same
  server-enumerated `approvedRowIds` list the contract enforces: only those rows are pickable, and
  the full board is included as context clearly marked `CONTEXT ONLY — NOT PICKABLE` (the same
  shared frame and board note are used for paged Manager calls). Paged Manager calls never union
  picks from every page: the final page decision with the exact target leg count is selected (or
  the last non-empty page); summary, analysis, and components come only from the chosen page. The
  locked pick reasoning names only the selected leg row ids; if the chosen page summary is thin or
  names other rows, it is built from the selected legs and their Critic notes. The enforced
  response has exactly the target legs, chosen and ordered from Critic-approved rows, each with
  hydrated side/market/line, odds, and a reason. A Manager pick outside the Critic-approved list is
  rejected and recorded in `rejectedPickIds` (`{ row, reason }`) on `finalManagerResult`,
  `metadata.shadowContract`, and `consensus`; it is an `errors[]` entry and never appears in
  reasoning or components. If rejected unapproved picks leave fewer legs than the target, the
  result is a named `manager_unapproved_pick` NO_PLAY (remaining legs stay recorded in `picks` and
  `consensus.managerSelectedRowIds`; `consensus.noPlayCause` is `manager_unapproved_pick`), not a
  silent short ticket. If fewer approved rows exist than the target (only possible with adaptive
  count off or zero approved rows), the result is a named
  `insufficient_approved_legs: N approved row(s) available; <target> legs required` NO_PLAY instead of a
  silent pass. After the contract, stored Manager summary/analysis/reasoning, pick reasons, and
  components name only the legs that remain (rejected row ids are scrubbed or rows/insights are
  dropped). `consensus` records `approvedRowCount`, `managerSelectedLegCount`,
  `managerSelectedRowIds`, `targetLegCount`, `requestedLegCount`, `adaptiveLegCount`,
  `legCountReason`, and `rejectedPickIds`. The locked pick and no-play pick output also record
  `legsOffered`, `legsPassed`, and `legCountReason`.
- Zero or low proposer row overlap is a normal outcome and is never an `errors[]` entry. The
  report exposes `consensus` with `overlap`, `level` (`none`/`low`/`full`), and `reason`. The
  Manager may pick any Critic-approved row, even when every approved row comes from one proposer,
  and must not invent rows or claim analyst consensus/agreement at 0 overlap. A false consensus
  claim at 0 overlap is flagged in `metadata.shadowContract` and `consensus`, not in `errors[]`,
  and does not block other valid approved picks.
- If either proposer (`a1` or `a2`) fails, Risk Critic and Manager are **not** called.
- If Risk Critic fails, Manager is **not** called.
- Manager runs only after both analyst scorecards and the critic scorecard are valid, and receives
  only the blackboard inputs (brief, scorecards, critic scorecard, cited rows, board).
- If the Manager fails or its response is invalid/unusable, the run ends `failed` with no fallback
  verdict. Manager provider failures retry backups in roster order with the same primary-fitted
  pages/schema/maxTokens; unfit backups are skipped without trimming, and all-exhausted lists each
  provider reason under `all_providers_exhausted`. Valid runs end `ok` or `no_play` (no picks /
  `wageringPass` / `pass` / `status: no_play`). A valid manager `no_play` keeps its own `status` and
  `reason` word for word in the locked pick's `noPlayReason` and `reasoning`; the generic `no valid
  ManagerResponse` text is used only when the Manager did not answer or its response was invalid.
- Provider failover for hard failures (provider error, timeout, invalid output after one repair)
  is unchanged, but any fallback is audited on the run report and the seat report: `fallbacks[]`
  and first-trigger `fallback` carry `{ seat, attempt, kind,
  originalProvider, originalModel, fallbackProvider, fallbackModel, status, error, reason,
  trigger }` (`kind`: `initial`/`repair`/`manager`; `trigger` is the status like `429`, `timeout`,
  or the provider reason/error). Seat attempts also carry the fallback record that fired during
  that attempt.
- When proposing seats `a1` and `a2` both finish on the same actual model, the report sets
  `degradedDiversity: true` and `degradedDiversityDetail` (`degraded: true`, `reason` stating
  `degraded diversity` and the overlapping model/seats, and `overlaps[]`). The run is **not**
  blocked and `errors[]` is unchanged.

Differences from the live swarm: the live pipeline may keep an unstructured/degraded analyst seat
and still run the manager with guards, and has additional recovery/verification paths. This pilot
is intentionally strict and stops at the first failed required seat so a shadow report is either a
complete real-seat chain or a recorded fail-closed result.

## Output format

One JSON file per run in `--out`, named
`shadow-swarm-<snapshotId>-<startedAt>-<runId>.json`. Top-level fields:

- `tool`, `runId`, `snapshotId`, `inputKind` (`snapshot_export` or `raw_request`)
- `startedAt`, `finishedAt`, `durationMs`
- `seatOrder`, `parallelGroups`
- `snapshot`: safe summary (`task`, `eventIds`, `dataBytes`, `games`, `rows`, `scorecardMode`,
  `allowParlay`, `allowSameGame`, `domain`/`domains`, sanitized `agents`; no raw data or secrets)
- `seats[]`: `seat`, `role`, `order`, actual `provider`/`model` (from the completed provider call,
  fallback to configured), `configuredProvider`/`configuredModel`, `startedAt`/`finishedAt`/`durationMs`,
  `rawText`, `parsedJson`, `validation` (`ok`, `error`, `synthesized`), `repaired`, `status`
  (  `ok`/`invalid`/`error`/`skipped`), `fit`
  (`{ strategy, droppedBlocks, pages, originalChars, sentChars }`), `attempts[]` (each
  attempt's model, duration, raw text, parsed JSON, validation, error), and `error` when failed;
  failed seats also include `errorCode` (`all_providers_exhausted` when every provider failed) and
  `providerFailures[]` (`seat`, `provider`, `model`, `status`, `attempt`, `kind`, `reason`);
  critic seats/attempts also include
  `citedRows` (seat), `criticTask` (seat, server-enumerated row task), `rawPicks`, `rawVerdicts`,
  `violations`, and `violationCodes`; critic seats also include `coercedFromLegacy` when legacy
  picks were coerced, `criticRequest` (digest of the exact shipped request: `source`
  `provider`/`agent`/`planned`, provider/model/maxTokens, `bodySha256`, `shortDigest`,
  `bodyBytes`, system/user prompt `chars`/`sha256`/`preview` (user also `tail`), exact
  `responseFormat` plus `responseFormatType`/`responseFormatName`/`responseFormatStrict`,
  `responseSchemaSha256`, `schemaRowEnum`/`schemaVerdictEnum`, `taskPresent`, `taskRows`,
  `verdictOutputFormatPresent`, `legacyScorecardFormatPresent`, `enumeratedSystemInstruction`),
  `answeredBy`, and `triedCriticSeats[]`; manager seats also include `answeredBy` (the provider and
  model that answered); each critic attempt carries `criticRequest` and
  `coercedFromLegacy`; seats and attempts include `fallbacks[]` and `fallback` when a provider
  fallback fired
- `fallbacks[]`: `{ seat, attempt, kind, originalProvider, originalModel, fallbackProvider,
  fallbackModel, status, error, reason, trigger }` for every fallback across seats and attempts
- `consensus`: `{ overlap, overlapRows, a1Rows, a2Rows, level, reason, approvedRowIds,
  approvedRowsByProposer: { a1Only, a2Only, both }, criticBlanketVeto, criticVerdictCounts,
  criticBlanketVetoReasonCounts, criticLineGuardAdjustments, approvedRowCount,
  managerSelectedLegCount, managerSelectedRowIds, targetLegCount, requestedLegCount,
  adaptiveLegCount, legCountReason, rejectedPickIds (array of `{ row, reason }`), managerOutcome, noPlayCause
  (`no_approved_rows`/`insufficient_approved_legs`/`manager_unapproved_pick`/`manager_pass`),
  noPlayReason, managerConsensusClaimRejected, managerConsensusClaim }` when both
  proposer scorecards were valid; zero/low overlap is a structured outcome, not an error
- `degradedDiversity`: `true` when proposing seats share an actual model; `degradedDiversityDetail`
  has `{ degraded: true, reason, overlaps[] }` (run still completes normally)
- `finalStatus` (`ok`/`no_play`/`failed`), `finalManagerResult` (guarded ManagerResponse or null)
- `steam`: `{ thresholdPoints, thresholdMoneyline, windowMinutes, rowsInBoard, steamCount, steamRowIds,
  steamForLegCount, steamForLegRowIds, steamAgainstLegCount, steamAgainstLegRowIds,
  steamUnavailableCount, steamUnavailableRowIds, steamUnavailableReasons,
  missingOpeningLineCount, missingOpeningLineRowIds }`; `freshness` also carries `steamCount`,
  `steamUnavailableCount`/`steamUnavailableReasons`, and `missingOpeningLineCount`, plus `thresholdMinutes`, `referenceTime`, `rowsInBoard`,
  `droppedForFreshness`, `staleRowIds`, `ageUnavailableRowIds`, `staleReasons[]` (`{ rowId, ageStatus,
  reason }`), and age range fields
- `lessons`: `{ path, provided, hash, version, ruleCount, observationCount, rulesApplied[], observationsApplied[], rulesOmitted[], observationsOmitted[], promptSeats[] }` when `--lessons` was used (otherwise `provided: false`); `rulesApplied`/`observationsApplied` list only ids actually rendered in seat prompts, and omitted rules/observations are recorded in `rulesOmitted`/`observationsOmitted`
- `probabilityCalibration`: `{ rawProbability, calibratedProbability, calibrationVersion,
  sampleSize, status, reason? }` for the Manager-selected parlay; `status` is `calibrated` or
  `calibration_unavailable` with a named reason (`missing_win_probability`,
  `win_probability_out_of_range`, `calibration_state_missing`, `calibration_sample_too_small`)
- `errors[]`: `{ seat?, role?, attempt?, message, errorCode?, providerFailures? }`

`rawText` is the text available from `Agent.run`: with JSON mode a successful reply is returned as
a parsed object, so `rawText` is that object serialized as JSON; failed/parse-error attempts retain
the returned raw string where available. `attempts[]` keeps every initial/repair call.

## Jarvis lessons file

`--lessons <path>` is optional and configurable. On TBro point it at
`Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md`. The shadow tool parses this markdown before
the seats run and adds a `Jarvis Shadow Lessons` block to the `a1`, `a2`, and `manager` prompts
(not the critic). Each seat is told to cite applicable ids such as `[RULE-001]` or `[OBS-001]` in
its reason/summary when a lesson influenced a choice.

Supported markdown shapes (mixed together is fine):

- Structured rules: `### RULE-001: Title` with bullet fields `- status:`, `- rule:`, `- games:`,
  `- wins:`, `- losses:`, `- pushes:`, `- applied:` (comma/space separated dates). Unknown fields
  are preserved when the block is rewritten.
- Generic rules: any bullet under `## Rules` (or `## Lessons`/`## Current Rules`), optionally
  prefixed with an explicit id like `- RULE-ABC: text`. Generated ids are `RULE-AUTO-001`.
- Observations: bullets under `## Observations` (or `## Notes`), in either order:
  `- [2026-12-16] [OBS-001] text` or `- [OBS-001] [2026-12-16] text`. A missing id gets
  `OBS-001`-style numbering.
- Rule records: generic rules keep games/W-L/pushes/applied dates in a managed
  `## Rule Records` ledger between `<!-- SHADOW-RULE-RECORDS:START/END -->` markers. Structured
  blocks are updated in place.

The prompt block includes only active rules (`status: active`, `validated`, or `candidate`);
`inactive`, `killed`, `demo`, and unknown-status rules are excluded. Active rules and observations
are ordered by newest applied/updated date first, then id, and at most 12 lessons are rendered in
total; the header carries a counted line (`Lessons: N applied, M omitted`) and when more are
available a final line also notes the omitted count. Prompt lines keep the
`[RULE-...]` / `[OBS-...]` format used by citation parsing. When the rendered block does not fit
the seat provider budget, the fit layer splits it whole at lesson boundaries into numbered pages
with continuation markers and gives every page to the seat in order; lesson pages never cut or
drop a lesson. A block that still cannot fit fails the seat with a named reason that includes the
block name and size (for example `block "lessons" size=... chars`); a seat whose lesson block is
trimmed or cannot fit has those ids left out of `rulesApplied`/`observationsApplied` and recorded
in `rulesOmitted`/`observationsOmitted`.

Paged proposer pages carry the same substantive snapshot context as the unpaged prompt: per-event
MATCHUP/INJURIES context and `Snapshot Data Gaps` lines go on the page with that event, and global
sections (verified public history, pass-2 delta, calibration, active portfolio) are spread across
the slate events so each line reaches one page and nothing is dropped. Page size stays inside the
provider limit by splitting games across more pages.

The lesson set has a SHA-256 `hash` (`sha256:...`) and a 12-char `version`. `run` stores the
full summary in report `lessons` (`rulesApplied`, `observationsApplied`, `rulesOmitted`,
`observationsOmitted`, `promptSeats`, hash, version). `pick` stores `lessonsHash`, `lessonsVersion`, `lessonsApplied` (ids the manager
actually cited in its response, or the full prompt context when a report has no manager
citation evidence), and `lessonCitations` (structured citations extracted from the manager output).

## Daily pick mode

```bash
npm run shadow:swarm -- pick --snapshot <snapshot.json> --date 2026-12-17 \
  --lessons Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md
```

- Runs exactly one snapshot through the real shadow seats with the current lessons in context.
- Builds one locked pick from the guarded manager result: unique legs from distinct events (3 legs by default, adapting to 2 or 1 when fewer approved legs pass with `SHADOW_ADAPTIVE_LEG_COUNT` on),
  each with its original slate option text, market/selection/line, original American and decimal
  odds, event/matchup, pick reason, stake (manager `metadata.stakeUnits`, default `1`), confidence
  (manager `metadata.confidence`, or scorecard average, default `0.5`; never treated as a win
  probability), the required top-level `winProbability` (0..1; legacy
  `metadata.winProbability`/`win_probability` aliases still read), reasoning,
  parlay odds, lesson citations, and lesson set hash/version. The Manager contract applies
  TPS app-level logit calibration once to that parlay probability and records
  `probabilityCalibration` (`rawProbability`, `calibratedProbability`, `calibrationVersion`,
  `sampleSize`, `status`, and `reason` when unavailable) in both the run report and the pick;
  a second application is a no-op. A Manager-supplied `probabilityCalibration` marker is not trusted: it cannot supply the win probability or bypass app calibration. When calibration state is missing or has fewer than 8 samples,
  the raw number is kept with `status: "calibration_unavailable"`, the sample size, and a named `reason` (`calibration_state_missing` or `calibration_sample_too_small`). When the
  Manager omits the probability or returns a value outside 0..1, the contract does not invent one:
  it records `status: "calibration_unavailable"` with reason `missing_win_probability` or
  `win_probability_out_of_range`, and the lock fails as `no_play` with named `noPlayReason`
  `win_probability_missing` or `win_probability_out_of_range`, empty legs, zero stake, and the
  `probabilityCalibration` marker kept on the pick for audit. `run` and `pick` restore calibration observations from
  Qdrant and Supabase before the run (app namespace `duelodds`, override with
  `SHADOW_CALIBRATION_APP_ID`). Calibration does not change staking, odds maths or leg selection.
- If the run failed, the manager passed/`no_play`, the Manager output has no stated win
  probability in 0..1, there are not exactly the target picks (3 by default), a row is unknown,
  a row is duplicated, two legs resolve to the same canonical event id + market + selection
  (duplicate leg, ignoring case/whitespace), or two legs are from the same event, the record is
  written with `status: "no_play"`, empty `legs`, a clear `noPlayReason`, and zero stake. The tool
  never invents or substitutes legs. Exception: an incomplete snapshot (compact slate only, empty
  context sections, or missing/unusable per-event dossier `Fundamentals`/`Market` context) is an
  input error. It exits non-zero before any seat runs and does not write `pick.json`. The pick
  builder also runs the same snapshot validator before it writes any locked pick or fallback
  `no_play`, so an incomplete snapshot throws instead of recording a clean result.
- Writes the run report and the locked pick deterministically to
  `<runs-dir>/<date>/pick.json` (default `shadow-runs/<date>/pick.json`). If `pick.json` already
  exists, the command exits non-zero before calling the seats; the file is written with an
exclusive `wx` flag and is never overwritten. Report files also land in `<runs-dir>/<date>/`.
- Appends a concise entry to `## Daily Pick Log` in the lessons markdown, wrapped in a per-date
  `<!-- SHADOW-PICK:<date>:START/END -->` block so re-locking is safe to reject and the log does not
  duplicate. Without `--lessons`, the log goes to `<runs-dir>/<date>/pick-log.md`.
- After `pick.json` is locked, `pick` automatically runs the post-lock comparison (use
  `--skip-compare` to skip, or `--bet-id <id>` to pin the actual swarm bet). The actual swarm
  pick is never passed into any shadow prompt and is only read after `pick.json` exists.

## No-play mode

```bash
npm run shadow:swarm -- no-play --date 2026-12-17 --reason "swarm trigger failed: ..."
```

Locks a clear `no_play` record at `<runs-dir>/<date>/pick.json` (empty legs, zero stake,
`noPlayReason` set, logged to the daily pick log) without running shadow seats. The DuelOdds
`shadow:noon` orchestrator uses this when the fresh swarm parlay trigger fails or no fresh
snapshot with events appears. Like `pick`, it refuses to overwrite an existing `pick.json`.

## Post-lock comparison mode

```bash
npm run shadow:swarm -- compare --date 2026-12-17 [--bet-id <id>] [--out comparison.json]
```

- Runs only against an already-locked `pick.json` (it never runs before lock and never writes to
  the locked pick; `comparison.json` records `lockedPickUnmodified: true`).
- Lookup order with `--bet-id`: `bets.id`, then `ai_recommendations.id`, then a nested
  `recommendations[].id` in recent recommendation rows. Without `--bet-id`: auto-find the latest
  same-day (`America/Chicago` date) parlay record in `bets` or `ai_recommendations` whose
  `aiModel` contains `Swarm` (parlay = `market: "parlay"`, `eventId: "evt-swarm-parlay"`, or a
  legs array of 2+).
- Writes `<runs-dir>/<date>/comparison.json` (or `--out`) with: both picks, leg matching
  (`sameLegs`, `shadowOnly`, `actualOnly`, counts), odds, confidence, shadow `winProbability`,
  `winProbabilitySource`, and `probabilityCalibration`, reasoning, data used/missed
  (shadow `managerReported` vs actual stored fields), and a short `logicDifferenceTrace` plus a
  one-line `comparisonObservation`.
- If no same-day actual swarm parlay exists, the file is still written with
  `status: "skipped_no_actual_swarm_bet"`, `actualSwarmRan: false`, and a clear `skipReason`. A
  shadow `no_play` records `skipped_shadow_no_play`; a lookup/credential failure records
  `skipped_lookup_error`. Skipped/failed lookups never fail the locked pick.
- The comparison is an observation only. Audit may append it to `OBS-AUDIT-<date>` and the audit
  JSON/markdown, but it never changes rule text, rule status, or rule counts from one comparison.

## Grading mode

The script does not call Supabase, Qdrant, or live scoring APIs. The TBro runner writes an
outcomes JSON file and passes it with `--outcomes <path>` (or it can reuse the same contract from
existing grading code). Contract:

```json
{
  "asOf": "2026-12-18T00:05:00Z",
  "events": {
    "nba-1": {
      "completed": true,
      "homeTeam": "Charlotte Hornets",
      "awayTeam": "LA Clippers",
      "homeScore": 112,
      "awayScore": 108,
      "closingOdds": { "R1": -105 },
      "closingOddsOther": { "R1": -115 }
    }
  },
  "legs": {
    "R4": { "result": "loss", "closingOdds": -115, "closingOddsOther": -105 },
    "R7": { "result": "pending" }
  }
}
```

- `events`: object keyed by snapshot `eventId` (or array with `eventId`/`event_id`/`id`). Fields:
  `completed: true` (or `final: true` / `status: "final"`), `homeScore`/`awayScore` (or snake_case),
  `homeTeam`/`awayTeam` (or snake_case), optional `homeAbbr`/`awayAbbr`, optional
  `closingOdds`/`closing_odds` keyed by row id (picked side), and optional
  `closingOddsOther`/`closing_odds_other` keyed by row id (opposite side of the same close).
  Scores alone settle `SPR`, `ML`, and `TOT` legs:
  spread margin = picked score - opponent score + line; moneyline tie is a push; total uses `O`/`U`
  and the line; exact line/total is a push. Team names match on normalized full name, prefix, known
  abbreviation, or a surname word; table-row catalog entries use the live `getEventIdForPick`
  mapping when an event/header id must be resolved.
- `legs`: object keyed by row id (or array with `rowId`/`row`) with `result: "win" | "loss" |
  "push" | "void" | "pending"` (aliases `won`/`lost`/`tie`/`voided`/`canceled`/`cancelled`/`open`
  are accepted) and optional `closingOdds`, `closingOddsAmerican`, or `closingPrice` for the picked
  side, plus `closingOddsOther`, `closingOddsAmericanOther`, or `closingPriceOther` for the
  opposite side. An explicit leg result always takes precedence over event-score settlement.
  Unsupported markets stay `pending` unless an explicit leg result exists.
- A missing event, incomplete event/status, missing final score, missing spread/total line, or
  unmatched team stays `pending` with a reason such as `event_not_completed`, `event_not_found`,
  or `team_not_matched_to_event`.
- CLV is the DuelOdds stake-return percent: `(closingDevigProb * placedDecimal - 1) * 100`,
  where `closingDevigProb` is the Shin two-way de-vig (`DEVIG_METHOD = 'shin'`) of the closing
  prices and `placedDecimal` is the decimal form of the pick's American odds. It is rounded to 2
  decimals in `clvPercent`; `clvProbability` is `clvPercent / 100`.
- CLV needs both closing prices: the picked side (`closingOdds`) and the opposite side
  (`closingOddsOther`). If either side is missing or invalid (zero, non-finite, or `|odds| < 100`),
  CLV is null. Push and void legs have null CLV (no CLV sample), matching DuelOdds
  `classifyClvRow`.
- Shadow grading math is pinned to DuelOdds `src/math/odds.ts` and `src/math/clv.ts` (`clvPct`,
  `DEVIG_METHOD = 'shin'`). `scripts/shadow-swarm/gradingMath.ts` mirrors those formulas, and
  `scripts/shadow-swarm/clvParity.test.ts` holds a pinned reference copy plus parity tests. If
  DuelOdds changes its odds or CLV math, update `gradingMath.ts` and the reference copy in
  `clvParity.test.ts` together, then re-run `npx vitest run scripts/shadow-swarm/clvParity.test.ts`.

A settled locked grade (`win`/`loss`/`push`) also writes one outcome record to the shared learning
store (`SwarmKnowledgeRepository.recordOutcome` -> Qdrant collection `swarm_learning`, point kind
`outcome`, `appId` = `SHADOW_CALIBRATION_APP_ID` or `duelodds`, `workflowId` = `shadow-swarm:<pickId>`)
with `feedbackProcessed: true`, `outcome`/`probabilityOutcome`, optional `predictedProbability` from
the pick's `winProbability` (0..1), and `metrics.accuracyScore` (1/0/0.5). Pending and no-play
grades are not recorded; re-grading updates the same deterministic record id. The next `run`/`pick`
restores that outcome through `restoreLearningState()` -> `queryOutcomes({ appId })` ->
`hydrateFromOutcomeRecords`, so shadow results feed probability calibration and the feedback
learning input (`calibrateFromKnowledgeRepository`) without changing any live threshold.

Output is `<date-dir>/grade.json` by default (`--out` overrides the file). It records each leg's
result, basis (`explicit`/`event_score`/`pending`), reason, odds/line, closing odds and CLV, plus
`parlayResult` (`win`/`loss`/`push`/`pending`/`no_play`), `parlay` counts (including `voids`),
`pendingLegs`, `pendingEventIds`, `attempts`, `firstGradedAt`, and `retryPending`. A `void` leg
settles like a push refund (stake returned) and is recorded in `parlay.voids`. A parlay with a
loss is a loss; otherwise any pending leg keeps it pending; all wins is a win; all pushes/voids is
a push; wins with pushes or voids is a win. Re-running grading (for example at 3am with
`--retry-pending` and an updated outcomes file) overwrites only `grade.json`, increments
`attempts`, preserves `firstGradedAt`, and never edits `pick.json`.

## Audit mode

```bash
npm run shadow:swarm -- audit --date 2026-12-17 \
  --lessons Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md
```

- Reads the locked `pick.json` and its `grade.json` (or explicit `--pick`/`--grade`) and checks the
  grade belongs to the same pick id. The locked pick file is read-only; audit records its
  `lockedPickHash` and `lockedPickUnmodified: true` and never writes to it.
- Writes `<date-dir>/audit.json` with: `result` (parlay/leg results, reasons, stake, confidence,
  grade attempts), `processVsLuck` (a heuristic label/summary comparing result with available CLV:
  e.g. `process_good_result_unlucky`, `result_luck_possible`, `process_good_result_good`,
  `pending`, `no_play`), `clv` (per-leg + average, or `available: false`), `dataThatDrovePick`
  (reasoning, legs with original odds, cited lessons), `dataIgnored`, `missingData` (manager
  reported missing data plus pending event ids), `confidenceBrier` (confidence, explicit
  `winProbability`/`winProbabilitySource` when the pick has one, outcome score 1/0/0.5, `available`,
  `reason`, and calibration note; Brier is `(winProbability - outcomeScore)^2` only when an explicit
  calibrated win probability exists, otherwise `brier: null` and `available: false` with a clear
  reason because confidence is not a win probability; also null while pending/no-play),
  `nextChanges`, `lessonCitations`, `comparison` (summary read from a sibling `comparison.json`,
  or `null` when absent), and `lessonsUpdate` (hash/version before and after, observation id,
  applied rule ids, rule W-L update records, unmatched citations). A present comparison is added
  to the observation line and audit markdown block as an observation only; rule counts are never
  changed by a comparison.
- Updates the lessons markdown: structured rule blocks are rewritten in place; generic rules update
  their managed `## Rule Records` row; a readable `### <date> — Shadow Daily Audit` entry is
  written under `## Daily Audit Log` between `<!-- SHADOW-AUDIT:<date>:START/END -->` markers; and a
  one-game observation line `[OBS-AUDIT-<date>]` is added/updated under `## Observations` (wrapped
  in the managed observation log, separate from rules).
- Rule records count the audited game only for rules the manager actually cited on that pick
  (`lessonCitations`). If a legacy pick has no citation data, audit falls back to rule entries in
  `lessonsApplied`. For each counted rule: games +1, W/L/push +1, and the date appended to
  `applied`. Pending or `no_play` grades do not increment rule records; they only log
  the observation/audit entry. Observations are never promoted to rules automatically.
- Re-running audit for the same date replaces the observation line and audit block instead of
  duplicating them, and skips already-applied dates so W-L counts do not double-count. Rule text
  and the locked pick are never hindsight-edited; changes go into the observation and audit log.

## Daily flow

1. **Noon — pick.** From DuelOdds, `npm run shadow:noon` checks `swarm_input_snapshots` for
   today's fresh parlay snapshot (>=1 event with game context, not compact-slate-only); if none,
   it triggers a real swarm parlay run for today's slate through the DuelOdds->TPS proxy (which
   captures the snapshot), waits, then exports that exact snapshot id and runs this `pick` command
   with `--bet-id` support. Triggered exports include matchup/injuries context and a game dossier
   (`Fundamentals`, `Injuries`, `Market`) for every event, with batched context lookups capped at
   20 events per request. Incomplete snapshots fail as errors; if the trigger fails or no fresh
   snapshot with events appears, `shadow:noon` runs `no-play --date ... --reason ...` (never an
   older day's snapshot). Or run `pick` manually after exporting:
   ```bash
   npm run shadow:swarm -- pick --snapshot <slate-snapshot.json> --date 2026-12-17 \
     --lessons Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md
   ```
   This writes `shadow-runs/2026-12-17/pick.json` (locked, 3 legs by default or adaptive 2/1, or no-play) plus the run report,
   appends the pick entry to the lessons log, and then writes `comparison.json` (post-lock actual
   swarm comparison; skipped clearly if the actual swarm did not run). Once present, `pick.json`
   is never overwritten.
2. **Midnight — grade.** Write the outcomes JSON for completed games and run:
   ```bash
   npm run shadow:swarm -- grade --date 2026-12-17 --outcomes <outcomes-midnight.json>
   ```
   Each leg is win/loss/push/void/pending and the parlay result is recorded in `grade.json`.
3. **3am — retry pending.** If late games were pending, refresh the outcomes JSON and run:
   ```bash
   npm run shadow:swarm -- grade --date 2026-12-17 --outcomes <outcomes-0300.json> --retry-pending
   ```
   Only `grade.json` changes; attempts increments and pending legs settle.
4. **Audit — update lessons.** After grading is final (or pending, for a deferred observation):
   ```bash
   npm run shadow:swarm -- audit --date 2026-12-17 \
     --lessons Jarvis/Plans/Cross-Repo/Shadow-Analyst-Lessons.md
   ```
   Writes `audit.json` and updates the Jarvis lessons markdown (rules, observation, readable audit
   entry). The next noon `pick` reads that updated markdown and includes the lessons in prompts.

Default daily files: `shadow-runs/<date>/pick.json`, `shadow-runs/<date>/comparison.json`,
`shadow-runs/<date>/grade.json`, `shadow-runs/<date>/audit.json`, plus the run report named
`shadow-swarm-<snapshotId>-<startedAt>-<runId>.json`. `shadow-runs/` is gitignored; the TBro runner
can point `--runs-dir` and `--lessons` at its own paths.

## Pairing with DuelOdds snapshot export and later audit/grading

1. Export one DuelOdds Shadow Analyst Pilot Phase A snapshot (snapshot id/metadata + `request_body`,
   the exact payload sent to The_Perfect_Swarm).
2. Run `npm run shadow:swarm -- --snapshot <export.json> --out <dir>` for a manual report, or use
   the daily `pick` flow above.
3. Keep the report JSON beside the snapshot for the later audit/grading step: `snapshotId` matches
   the export, `finalManagerResult` is the shadow Manager output, and each seat's `parsedJson`,
   `rawText`, attempts, model/provider, and validation result let an auditor compare the shadow
   chain with the live swarm run and grade picks against the snapshot's later outcomes.
