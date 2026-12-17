# Shadow Swarm (manual pilot)

Standalone manual tool that runs the real scorecard-mode seat prompts directly from this repo
(instead of separate Freebuff chats) against an exported DuelOdds Shadow Analyst Pilot Phase A
snapshot. It does not change the live swarm pipeline, prompts, roster, verdict format, paid
models/tiers, or Qdrant, and it never calls the deployed swarm API or Supabase.

## Run

```bash
npm run shadow:swarm -- --snapshot <path> --out <dir>
```

Options:

- `--snapshot <path>` — exported DuelOdds snapshot JSON, or a raw The_Perfect_Swarm request JSON (required)
- `--out <dir>` — output directory for the run report (default `.shadow-swarm`, gitignored)
- `--timeout-ms <ms>` — overall run abort timeout (default `240000`)
- `--help`

Exit code is `0` for `ok`/`no_play`, `1` for `failed` or an input snapshot error. Stdout prints a
short summary of seats, models, final status, picks, and the report path.

## Env keys

Loaded from the environment or `.env` via `dotenv/config`. Keys are used only from env/settings;
API keys found inside the snapshot are stripped.

- `GEMINI_API_KEY` — default a1 Quant Proposer and Manager
- `GROQ_API_KEY` — default a2 Market Proposer
- `OPENROUTER_API_KEY` — default Risk Critic (must start with `sk-or-v1-`)
- Optional fallbacks used by the existing resolver when keys exist: `MISTRAL_API_KEY`,
  `NVIDIA_API_KEY`, `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` (or `CLOUDFLARE_WORKERS_AI_TOKEN` / `CF_ACCOUNT_ID`)
- `JUDGMENT_SCHEMA_V2` — optional; when `1`/`true`, the live `scorecardV2()` path is used (default off, v1 `edge`)

No Supabase, Qdrant, or deployed API credentials are needed or read.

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
injuries, guardrails) are included as `Snapshot Context` for the proposers only. The shadow tool
always runs the scorecard seat flow even if the exported request had `scorecardMode: false`
(recorded in the report snapshot summary as `scorecardMode`).

## Seat logic reused from `src/swarm`

- Proposers: `ANALYST_SYSTEM_INSTRUCTION` (or `settings.systemPrompts` override, plus
  `UNCERTAIN_QUESTIONABLE_RULE` when absent), `partitionTaskAndContract`/`formatUserTaskSection`,
  the engine's Quant/Market role emphasis and distinct-game rule, compact slate, and
  `renderScorecardInstruction(seat, scorecardV2())`. Config: JSON response, `groqMode: 'chat'`,
  `maxTokens`/`maxTokensCap = scorecardAnalystMaxTokens(settings)` (default 800), `bypassCache`.
- Risk Critic: `SCORECARD_CRITIC_SYSTEM_INSTRUCTION`, `renderCriticPrompt(blackboard, scorecardV2())`
  (brief + analyst scorecards + cited rows only), config `maxTokens: 2000`, reasoning disabled.
  Picked from `dedicatedCriticAgent` or `selectScorecardCritic`.
- Manager: `MANAGER_SYSTEM_INSTRUCTION` (or `settings.managerInstruction`/`systemPrompts`, plus
  `NO_ROUNDED_PPG_RULE` when absent), `renderScorecardManagerPrompt(blackboard)` (analyst
  scorecards + critic scorecard + cited rows + board), `ManagerResponseSchema` via `zodSchema` and
  `guardManagerResponse`.
- Validators/schemas: `validateScorecard` with `AnalystScorecardSchema` / `CriticScorecardSchema`
  (v2 twins when `JUDGMENT_SCHEMA_V2` is on), `scorecardToAnalystReport`, `buildBlackboard`,
  `ManagerResponseSchema`.

## Validation and fail-closed behavior

- Each analyst/critic reply is validated by the real scorecard validator. An invalid scorecard
  gets one repair call on the same seat with the validation error; still invalid, or a provider
  call failure, marks that seat failed.
- If either proposer (`a1` or `a2`) fails, Risk Critic and Manager are **not** called.
- If Risk Critic fails, Manager is **not** called.
- Manager runs only after both analyst scorecards and the critic scorecard are valid, and receives
  only the blackboard inputs (brief, scorecards, critic scorecard, cited rows, board).
- If the Manager fails or its response is invalid/unusable, the run ends `failed` with no fallback
  verdict. Valid runs end `ok` or `no_play` (no picks / `wageringPass` / `pass` / `status: no_play`).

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
  (`ok`/`invalid`/`error`/`skipped`), `attempts[]` (each attempt's model, duration, raw text,
  parsed JSON, validation, error), and `error` when failed
- `finalStatus` (`ok`/`no_play`/`failed`), `finalManagerResult` (guarded ManagerResponse or null)
- `errors[]`: `{ seat?, role?, attempt?, message }`

`rawText` is the text available from `Agent.run`: with JSON mode a successful reply is returned as
a parsed object, so `rawText` is that object serialized as JSON; failed/parse-error attempts retain
the returned raw string where available. `attempts[]` keeps every initial/repair call.

## Pairing with DuelOdds snapshot export and later audit/grading

1. Export one DuelOdds Shadow Analyst Pilot Phase A snapshot (snapshot id/metadata + `request_body`,
   the exact payload sent to The_Perfect_Swarm).
2. Run `npm run shadow:swarm -- --snapshot <export.json> --out <dir>`.
3. Keep the report JSON beside the snapshot for the later audit/grading step: `snapshotId` matches
   the export, `finalManagerResult` is the shadow Manager output, and each seat's `parsedJson`,
   `rawText`, attempts, model/provider, and validation result let an auditor compare the shadow
   chain with the live swarm run and grade picks against the snapshot's later outcomes.
