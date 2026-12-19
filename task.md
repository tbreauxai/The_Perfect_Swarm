# Shadow CLV/Odds Parity with DuelOdds — Structural Audit Item 4

No schema, Qdrant, env, or flag changes.

- [x] Architect: compared TPS `scripts/shadow-swarm/grade.ts` computeClv + `daily.ts` odds helpers with DuelOdds `src/math/clv.ts` `clvPct` + `src/math/odds.ts`; found raw implied-points CLV, one-sided close requirement, rounded decimal, push/void CLV samples, missing stake crash
- [x] Codesmith: added `scripts/shadow-swarm/gradingMath.ts` (pinned DuelOdds formulas, Shin devig, stake-return percent `clvPct`); wired `daily.ts` conversions and `grade.ts` CLV to it; added two-way close inputs (`closingOddsOther`), `void` result, null CLV for push/void, finite stake fallback
- [x] Codesmith: added `scripts/shadow-swarm/clvParity.test.ts` with pinned DuelOdds reference copy and regression note; updated `dailyLoop.test.ts` fixtures for two-way close
- [x] QA: `npx vitest run scripts/shadow-swarm` 4 files / 41 tests PASS (clvParity 6); `npx tsc --noEmit` exit 0; `npm run test:unit` 374 files / 2889 passed / 6 skipped; `npm run lint` exit 0; `npm run build` exit 0; `node scripts/generate-architecture-map.mjs` exit 0
- [x] Git Master: branch `test/shadow-clv-odds-parity`, commit `6dc4283` pushed; PR **#380** opened against `The_Perfect_Swarm` main; Jarvis structural audit plan updated
