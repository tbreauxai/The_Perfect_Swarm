# L85 Walkthrough — Cohere scorecard parlay schema and repair

## Summary
Cohere scorecard calls now send a Cohere-compatible JSON schema in `response_format.schema` requiring `parlay.rows` as an array and `parlay.targetFit` in `in|near|none`. Repair retries keep the schema and state the parlay shape explicitly. L84 remains queued.

## Root Cause
Cohere JSON mode was requested with only `response_format: { type: 'json_object' }`. Scorecard calls in live `runScorecardSeat` and shadow-swarm `callScorecardAttempt` did not pass a JSON schema, so the optional nested `parlay` object could arrive malformed (`parlay.rows` missing, `parlay.targetFit` invalid). The one repair retry used the same schema-less JSON mode with only the validation error appended, so the malformed `parlay` repeated. Cohere's compatibility API supports schema-constrained JSON via `response_format: { type: 'json_object', schema }`.

## Changes
- `src/swarm/engine/scorecard.ts`
  - Added `buildScorecardResponseSchema` (minimal Cohere-compatible schema; every object has required fields; no unsupported keywords) with required `parlay.rows` array and `parlay.targetFit` enum `in|near|none`.
  - Added `buildScorecardRepairPrompt` with explicit parlay shape guidance.
  - `runScorecardSeat` passes `responseJsonSchema` on initial, repair, and critic failover calls.
- `src/swarm/types.ts`
  - Added optional `responseJsonSchema` to `AgentRunConfig`.
- `src/swarm/providers/baseOpenAi.ts`
  - Added `responseFormat` override to the shared OpenAI-compatible request body.
- `src/swarm/providers/cohere.ts`
  - Sends `response_format: { type:'json_object', schema: responseJsonSchema }` when JSON mode has a schema; existing 400 format rejection retry without `response_format` remains.
- `src/swarm/providers/gemini.ts`
  - Strips `responseJsonSchema` from Gemini request config.
- `scripts/shadow-swarm/run.ts`
  - Passes `responseJsonSchema` in `callScorecardAttempt` and uses `buildScorecardRepairPrompt`.
- Tests
  - `src/swarm/engine/scorecard.test.ts`: Cohere-style malformed parlay (`parlay: { targetFit: 'in|near|none' }`) triggers repair and returns valid `{ rows: ['R12','R40'], targetFit: 'in' }`; initial/repair configs include the schema; schema constraints checked.
  - `scripts/shadow-swarm/shadowSwarm.test.ts`: a1 Cohere-style malformed parlay repairs on retry with schema on both calls.
  - `src/swarm/providers/cohere.test.ts`: adapter sends `response_format.schema` with `parlay.required=['rows','targetFit']` and `targetFit.enum=['in','near','none']`.
  - `src/swarm/providers/gemini.test.ts`: Gemini config omits `responseJsonSchema`.
- `plans/fix-queues.md`
  - Kept L84 queued (morning seat ordering + Mistral precheck); added L85 entry.

## Not Changed
- L84 is not fixed: Cohere/Mistral morning seat ordering and Mistral live-verify precheck remain queued.
- No provider roster, verdict format, paid tiers, or Qdrant data changes.

## Checks
- `npx tsc --noEmit` — pass
- Focused tests — 5 files / 57 tests pass
- `npm run test:unit` — 364 files / 2,819 passed / 6 skipped
- `npm run build` — pass

## PR
- PR #364 (open, unmerged) against `main` `48e927c5`: https://github.com/tbreauxai/The_Perfect_Swarm/pull/364
