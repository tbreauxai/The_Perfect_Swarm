# L85 Implementation Plan — Cohere scorecard parlay schema and repair

## Goal
Ensure a Quant Proposer fallback to Cohere `command-a-03-2025` returns a valid scorecard with `parlay.rows` as an array and `parlay.targetFit` in `in|near|none`, and add a regression test for a Cohere-style malformed response repair path. Keep L84 queued.

## Base / Branch
- Base: `main` `48e927c5`
- Branch: `fix/l85-cohere-scorecard-parlay`
- PR: #364 (open, unmerged): https://github.com/tbreauxai/The_Perfect_Swarm/pull/364

## Root Cause
Cohere JSON mode was requested with only `response_format: { type: 'json_object' }`. Scorecard calls in both `runScorecardSeat` and shadow-swarm `callScorecardAttempt` did not supply a JSON schema. Cohere returned a malformed nested `parlay` object, and the single repair retry used the same schema-less JSON mode with only the validation error appended, so the malformed `parlay` repeated. Cohere's compatibility API supports schema-constrained JSON via `response_format: { type: 'json_object', schema }`.

## Design
1. `src/swarm/engine/scorecard.ts`
   - Add `buildScorecardResponseSchema(schema, v2)` returning a minimal Cohere-compatible schema (no unsupported keywords; every object has required fields) with `parlay` requiring `rows` array and `targetFit` enum `in|near|none`.
   - Add `buildScorecardRepairPrompt(prompt, error)` with explicit parlay shape guidance.
   - In `runScorecardSeat`, pass `responseJsonSchema` on initial, repair, and critic failover calls.
2. `src/swarm/types.ts`, `src/swarm/providers/baseOpenAi.ts`, `src/swarm/providers/cohere.ts`
   - Add optional `responseJsonSchema` config field.
   - Base OpenAI-compatible executor accepts `responseFormat` override.
   - Cohere adapter sends `response_format: { type:'json_object', schema: responseJsonSchema }` when JSON mode has a schema; 400 format fallback still retries without `response_format`.
3. `src/swarm/providers/gemini.ts`
   - Strip `responseJsonSchema` before building Gemini request config.
4. `scripts/shadow-swarm/run.ts`
   - Pass `responseJsonSchema` in `callScorecardAttempt` and use `buildScorecardRepairPrompt` for repair retries.
5. Tests
   - `src/swarm/engine/scorecard.test.ts`: Cohere-style malformed parlay triggers repair, succeeds with valid parlay, and initial/repair configs carry the schema; schema has required parlay rows/targetFit and only Cohere-supported keywords.
   - `scripts/shadow-swarm/shadowSwarm.test.ts`: Cohere-style malformed a1 scorecard repairs on retry with schema on both calls.
   - `src/swarm/providers/cohere.test.ts`: adapter sends `response_format.schema` with parlay requirements.
   - `src/swarm/providers/gemini.test.ts`: Gemini request config omits `responseJsonSchema`.
6. Queue docs
   - Keep L84 queued (morning seat ordering + Mistral precheck); add L85 entry.

## Checks
- `npx tsc --noEmit` pass
- Focused tests: 5 files / 57 tests pass (`scorecard.test.ts`, `cohere.test.ts`, `gemini.test.ts`, `shadowSwarm.test.ts`, `scorecardMode.test.ts`)
- `npm run test:unit`: 364 files / 2,819 passed / 6 skipped
- `npm run build` pass
