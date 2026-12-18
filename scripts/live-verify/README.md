# Repeatable Live Verification Harness

Tooling-only live regression checks for The Perfect Swarm. It sends fixed fixtures through the live DuelOdds Pages proxy to the Render swarm stream, saves raw SSE plus a compact summary, and prints PASS/FAIL per check. It does not change app logic, roster, verdict format, paid tiers, Supabase/Qdrant data, or deploy anything.

## Exact run commands

Run from `The_Perfect_Swarm/`:

```bash
# Full regression: all 12 checks (main + single fixtures + learning/morning probes)
npm run live:verify -- --mode full

# Quick mode: only checks triggered by changed paths vs origin/main
npm run live:verify -- --mode quick

# Quick mode against another base ref
npm run live:verify -- --mode quick --base origin/main

# Explicit check subset
npm run live:verify -- --checks L39c,L41
```

Optional flags: `--out <dir>`, `--url <proxy-swarm-base-url>`, `--timeout-ms <ms>`, `--help`.

## Fixed fixtures

Fixtures are built by `fixtures.ts` and used unchanged for every live run:

| Fixture | Games | Rows | Data bytes | Request JSON body bytes | Scope |
| --- | ---: | ---: | ---: | ---: | --- |
| `single` | 1 | 7 | 660 | 1,351 | 1 NBA game |
| `main` | 20 | 131 | 8,096 | 9,364 | 20 games across NBA/NCAAB/NFL/NHL |

The runner validates these counts before any live call. The proxy may add a `note` field to the forwarded body; `x-duelodds-body-bytes` can therefore be slightly larger than the base body bytes.

Default agents: `a1` Gemini `gemini-3.5-flash-lite`, `a2` Groq `openai/gpt-oss-120b`, `critic` OpenRouter `nvidia/nemotron-3.5-lightning:free`, `manager` Gemini `gemini-3.5-flash-lite`. Scorecard mode is on, parlay is allowed, same-game is off.

## Checks

| Check | Fixtures | Assertions |
| --- | --- | --- |
| `L42` | main | No `run_timeout`, `run_deadline_exceeded`, or `All analysts failed`; elapsed, `diagnostics.totalMs`, and seat timings within 240,000 ms. |
| `L39c` | main, single | When analysts cite rows: cited rows are nonempty valid `R#` ids covering analyst scorecard rows; zero blanket veto when cited legs are clean; critic `row_risks` valid (main nonempty). All-pass/all-no-play analyst runs allow zero cited rows and empty `row_risks`; all-no-play accepts unstructured seats with no structured picks when the critic returns `no_play` with no picks and no cited rows. When critic compaction events exist, the first compaction event has `systemSwapped:true` and all compaction events have `fits:true`; later retries after compaction may have `systemSwapped:false` (or no event); critic recovery exists when critic failure signals are present; critic not unavailable/degraded. |
| `L41` | single | a2 keeps the full single-game dossier: dossierChars > 0, 1 dossier section/full section, not truncated, rIdCount 7, slate headers present, inputChars >= dossierChars + slateChars and <= 5600 (Groq seat prompt budget), inputTokens > 0 and <= 6200 (Groq 7,000 TPM budget minus 800 min completion tokens). Does not pin baseline dossier size or prompt token/char snapshots, so lesson-text growth stays valid. |
| `L27d` | main | a1 rIdCount 131, 20 dossier sections/full sections, 3 pages / 20 games, no truncation. |
| `L40b` | main | a2 3 pages / 20 games / 131 rows / 20 full dossier sections (fixture counts), total inputTokens <= 6600 (Groq paging budget), total inputChars <= 16800 (3 x 5600 seat prompt budget), zero a2 `prompt_exceeds_provider_limit` skips. |
| `L27c` | main | a2 compact dossier keeps 3 pages / 20 games / 131 rows / 20 full dossier sections, no truncation. |
| `L31` | main, single | Lessons blocks present with zero `R#` ids; any prior-slate lesson lines carry zero `R#` ids. Does not require a fixed baseline lesson text or prior-slate marker to be present. |
| `L30` | main, single | `passResult` seat/proposal/pass counts match analyst scorecards; `allSpecialistsPassed` and `passReason` consistent; final picks imply at least one specialist proposal. |
| `L40` | main | a2 3 pages / 20 games, structured a2 scorecard present, a2 not degraded. |
| `L44` | main | No manager output repaired to null/empty picks; final picks non-empty valid `R#` ids backed by analyst or critic rows (no fixed row IDs); `wageringPass:false`; `criticApproved:true`; `verdict_v1` present with matching picks and consistent flags; `verdict_v1.vetoedLegs` excludes side-mismatch vetoes for rows outside final picks and analyst/critic proposed rows; if manager recovery ran, picks come from analyst scorecards and summary states recovery. |
| `L78` | main, single | Analyst scorecard picks carry explicit `win_probability`; `consensus.perRowEnsemble.rows` is populated with side attribution and Home/Away probabilities; `consensus.calibratedEnsemble.seatWeights` carry raw/picked probabilities with Home/Away; the scorecard manager prompt includes the `[Cross-Analyst Consensus & Arbitration]` block with Brier-Calibrated, side/Home=/Away=, Pooled Probability, and 95% Credible Band lines on main and single; `verdict_v1.picks` carry `ensembleProb`, `ensembleSide`, and non-empty `seatVotes` for every final pick. |
| `L76` | live probes | Learning/morning read-only probes: `GET /calibrate` returns `currentWeights` object and numeric `totalGradedOutcomes >= 0`; `GET /cortex/diagnostics` returns `learningTelemetry.calibration` with `seatAccuracy` and `brierTrend` arrays; `GET /apps/self/profile` advertises `capabilities.morning:true` and `learning.calibrate:true`; `GET /capabilities` advertises `features.morningV2:true` and lists `POST /api/swarm/morning`. |

The runner only executes fixtures needed by selected checks; for example, an `L41`-only run executes `single` only. Checks assert their own signals rather than requiring a fully complete run; the live run status and `degraded` seats are printed in the results and saved in `summary.json` so a partial manager/provider run stays visible.

## Quick mode path mapping

`--mode quick` runs `git diff --name-only <base>` plus untracked files, then selects checks whose path rules match. Rules are conservative (for example engine paging files trigger `L41`, `L27d`, `L40b`, `L27c`, `L40`, `L78`; lesson/memory files trigger `L31`; pass accounting files trigger `L30`; manager recovery/verdict files trigger `L44`; ensemble/scorecard/scorecard-manager files trigger `L78`; morning and learning/feedback files trigger `L76`). If no changed path matches, all checks are skipped and overall is PASS. If git diff fails, checks are skipped and overall is FAIL. Use `--checks` to override.

## Learning/morning probes

When `L76` is selected (full mode, or quick mode matched on morning/learning paths), the harness performs read-only authenticated `GET` probes through the same proxy base URL:

- `GET <url>/calibrate` — learning calibration state (`currentWeights`, `totalGradedOutcomes`).
- `GET <url>/cortex/diagnostics` — learning telemetry (`learningTelemetry.calibration`, `seatAccuracy[]`, `brierTrend[]`).
- `GET <url>/apps/self/profile` — caller profile (`capabilities.morning`, `learning.calibrate`).
- `GET <url>/capabilities` — feature manifest (`features.morningV2`, endpoint list with `POST /api/swarm/morning`).

The probes do not call `POST /api/swarm/morning` and do not write Supabase or Qdrant. `L76` does not require live stream fixtures; selecting it alone skips fixture runs. Probe errors redact tokens and provider secrets the same way as provider precheck.

## Provider precheck

Before live calls, the script probes Gemini, Nvidia, Cloudflare, Groq, OpenRouter, Cohere, and Mistral through the live Pages proxy:

`GET <url>/models/live?provider=<provider>&refresh=true`

It uses the E2E Supabase session and the server-side provider keys on Render. Secrets and tokens are never printed or written to `summary.json`.

- `PASS`: HTTP 200, `keyConfigured:true`, `models.length > 0`, `source` includes `live_api`.
- `WARN`: Cloudflare `keyConfigured:true` with `workers_ai_catalog` fallback only (live API not confirmed).
- `FAIL`: missing key, no models, fallback/unconfigured source, HTTP/proxy error, or timeout.

Overall precheck: `PASS` if all pass; `WARN` if some pass/warn and some fail (live runs continue); `FAIL` if all fail or auth/proxy fails (selected checks are skipped and overall is FAIL).

## Environment

Loaded automatically from `.env`, `../DuelOdds/.env`, and `../DuelOdds/.env.e2e` (process env overrides files):

- `SUPABASE_URL` or `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY` or `SUPABASE_ANON_KEY`
- `E2E_EMAIL`
- `E2E_PASSWORD`
- Optional: `LIVE_VERIFY_BASE_URL` (default `https://duelodds.pages.dev/api/proxy/swarm`)

Provider keys stay on the live server: `GEMINI_API_KEY`, `NVIDIA_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `COHERE_API_KEY`, `MISTRAL_API_KEY`, and Cloudflare account/token variables. They are not needed locally.

## Output

Default directory: `.live-verify/<timestamp>/` (gitignored).

- `main.sse` and/or `single.sse`: raw SSE response from the live proxy.
- `summary.json`: selected/skipped checks, provider precheck results (without token), fixture validation, compact run summaries, assertions, and overall PASS/FAIL.

## Limits and scope

- Read-only against live services/workflows: no deploy, no Supabase/Qdrant writes, no app/roster/verdict-format changes. Live stream POSTs still consume proxy quota and run hosted inference on Render.
- Fixtures run sequentially to avoid provider TPM/rate-limit contention, so full mode takes about the sum of both live runs plus provider probes.
- Quick mode is only as accurate as the path rules; use `--mode full` before merge or when path rules are uncertain.
- The L43 residual analyst fallback ordering/timeout finding stays queued in plans; this harness does not fix it.
- Provider precheck is a model-catalog reachability probe, not a chat-completion smoke test; a provider can pass `/models/live` and still rate-limit or time out during generation.
