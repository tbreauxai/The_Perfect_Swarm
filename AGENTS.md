# AGENTS.md

Guidance for agents working in The_Perfect_Swarm. Read this before you scan the repo.

## Stack
- TypeScript, ESM, Node + `tsx` to run TS directly, Vite + React for the client.
- Hono server (`server.ts`) with SSE streaming; the core library is published as `@perfect-swarm/core` from `src/swarm`.
- Data: Supabase (Postgres + RPC), Qdrant for the shared lesson cortex. LLM calls go through `@google/genai`.

## Commands
- Dev server: `npm run dev` (`tsx server.ts`)
- Type check only: `npm run lint` (`tsc --noEmit`)
- Unit tests: `npm run test:unit` (`vitest run`)
- Full suite: `npm test` (unit + portable + simulation + dist + cli + server)
- Single deep test: `npm run test:portable`, `npm run test:simulation`, `npm run test:dist`
- Build: `npm run build` (client + swarm bundle)
- RPC drift check against DuelOdds: `npm run check:rpc-drift` (add `--live` only with Supabase env set)
- Architecture map: `node scripts/generate-architecture-map.mjs`

## Layout
- `src/swarm/` - the portable core. It ships in the npm package; keep it framework-free.
- `server.ts`, `conductor/` - Hono app, routes, SSE plumbing.
- `fixtures/` - pinned DuelOdds contracts: RPC signatures (`duelodds_tool_rpc_signatures_v1.json`) and pinned response shapes.
- `supabase/` - SQL migrations. Add new timestamped files; never edit an applied migration.
- `scripts/` - maintenance and generators. `bin/cli.js` - the `perfect-swarm` CLI.

## Rules
- Do not import Node-only APIs (`fs`, `child_process`) into `src/swarm`. The core must also run in a Worker or a browser.
- Treat `fixtures/` as generated. When a DuelOdds RPC changes, update the pin and re-run the drift check. Do not hand-edit a fixture to make a test pass.
- Never commit real keys. `.env.example` shows the shape; real values live in `.env` or in deploy secrets.
- Keep `MEMORY.md` short and factual. It is the project's own note, not a log.
- After adding, deleting or renaming files or routes, run the architecture map generator before you finish.
- Run `npm run test:unit` before you claim a change works. Run the full `npm test` for anything touching the core or the server.
