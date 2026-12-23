/**
 * Dry build of the AFTERNOON_MORNING_BASE prompt.
 *
 * Live path: when Supabase env is configured, reads today's (or argv date) context-store
 * rows and the stored morning records, then builds the compact prompt.
 * Fallback: when live data is unavailable, uses fixtures/duelodds_read_game_context_v1.json
 * as the priced-slate stand-in and clearly labels the source.
 *
 * This only builds the prompt. No LLM seats are called, so the per-seat drill-down counts
 * from this dry build are zero.
 */
import { readFileSync } from 'node:fs';
import {
  buildAfternoonDrilldownMetrics,
  buildAfternoonPrompt,
  buildAfternoonPromptFromContext,
  fetchAfternoonMorningRecords,
  type AfternoonSlateGame
} from '../src/swarm/morning/afternoonBase.ts';
import { buildMorningRecord } from '../src/swarm/morning/morningRecord.ts';
import { readGameContextFromStore, getSupabaseReadOnlyConfig } from '../src/swarm/morning/gameContext.ts';
import { getSupabaseConfig } from '../src/swarm/morning/supabase.ts';
import { resolveTrustedRetrievalScope } from '../src/swarm/engine/historyScope.ts';
import type { JudgmentV2 } from '../src/swarm/morning/judgment.ts';
import type { SlateGame } from '../src/swarm/morning/types.ts';

const requestedDate = process.argv[2] || new Date().toISOString().slice(0, 10);
const requestedSport = process.argv[3];

function zeroSeatCounts(): Record<string, number> {
  return { a1: 0, a2: 0, critic: 0, manager: 0 };
}

async function tryLive() {
  const env = process.env;
  const cfg = getSupabaseConfig(env);
  const readCfg = getSupabaseReadOnlyConfig(env);
  if (!cfg || !readCfg) return null;
  const scopeResult = resolveTrustedRetrievalScope({
    callerAppId: 'duelodds',
    defaultAppId: 'duelodds',
    body: {
      ...(requestedSport ? { sport: requestedSport } : {}),
      date: requestedDate
    }
  });
  if (!scopeResult.ok) return null;
  const storeRead = await readGameContextFromStore(readCfg, scopeResult.scope);
  if (storeRead.status !== 'ok' || storeRead.results.length === 0) return null;
  const morningRecords = await fetchAfternoonMorningRecords(cfg, {
    date: requestedDate,
    eventIds: storeRead.results.map((r) => r.event_id)
  });
  if (morningRecords.size === 0) return null;
  const built = buildAfternoonPromptFromContext({ storeRead, morningRecords, asOf: storeRead.asOf });
  return {
    source: 'live:supabase context store + morning records',
    dataDate: requestedDate,
    games: built.gamesIncluded,
    movedGames: built.movedGames,
    promptCharsBefore: storeRead.formattedBlock.length,
    promptCharsAfter: built.promptChars,
    promptPreview: built.prompt.slice(0, 500)
  };
}

function fixtureFallback() {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/duelodds_read_game_context_v1.json', import.meta.url), 'utf8'));
  const rows = Array.isArray(fixture?.ready?.results) ? fixture.ready.results : [];
  const games: AfternoonSlateGame[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    const sec = row.sections ?? {};
    const g = sec.game?.items?.[0] ?? sec.game ?? {};
    const oddsItem = Array.isArray(sec.odds?.items) ? sec.odds.items[0] : Array.isArray(sec.odds) ? sec.odds[0] : null;
    const injuryItems = Array.isArray(sec.injuries?.items) ? sec.injuries.items : Array.isArray(sec.injuries) ? sec.injuries : [];
    const weatherItem = sec.weather?.items?.[0] ?? sec.weather ?? null;
    const game: SlateGame = {
      eventId: row.event_id,
      sport: g.sport ?? row.sport,
      league: g.league ?? '',
      homeTeam: g.home_team ?? 'Home',
      awayTeam: g.away_team ?? 'Away',
      commenceTime: g.scheduled_start ?? g.commence_time ?? row.created_at,
      gameDate: row.game_date,
      weatherSnapshot: weatherItem
        ? {
            condition: weatherItem.condition ?? null,
            tempC: weatherItem.temp_c ?? weatherItem.tempC ?? null,
            windKph: weatherItem.wind_kph ?? weatherItem.windKph ?? null,
            precipProb: weatherItem.precip_prob ?? weatherItem.precipProb ?? null,
            domeClosed: weatherItem.dome_closed ?? weatherItem.domeClosed ?? null
          }
        : null,
      oddsSnapshot: oddsItem && (oddsItem.spread_home !== undefined || oddsItem.total !== undefined)
        ? {
            provider: oddsItem.book ?? 'fanduel',
            spread: oddsItem.spread_home ?? oddsItem.spread ?? null,
            overUnder: oddsItem.total ?? null,
            homeMoneyLine: oddsItem.ml_home ?? null,
            awayMoneyLine: oddsItem.ml_away ?? null
          }
        : {
            provider: 'fanduel',
            spread: -2.5 - rowIndex,
            overUnder: 48.5 + rowIndex,
            homeMoneyLine: -140,
            awayMoneyLine: 120
          },
      rawEvent: { injuries: { home: [], away: [] } }
    };
    const spread = Number(game.oddsSnapshot?.spread ?? 0);
    const total = Number(game.oddsSnapshot?.overUnder ?? 45);
    const judgment: JudgmentV2 = {
      schemaVersion: 2,
      eventId: game.eventId,
      sport: game.sport,
      side: 'home',
      projMargin: Math.abs(spread) + 2,
      projTotal: total + 1,
      totalLean: 'over',
      confidence: 0.6,
      reasons: ['Fixture dry-build judgment']
    };
    const record = buildMorningRecord({
      game,
      judgment,
      contextSnapshot: {
        event_id: row.event_id,
        game_date: row.game_date,
        sport: row.sport,
        status: 'ready',
        unavailable_reason: null,
        snapshot_id: row.snapshot_id,
        content_hash: row.content_hash,
        version: row.version,
        schema_ver: 1,
        created_at: row.created_at,
        observed_at: row.observed_at,
        decision_as_of: row.decision_as_of,
        sections: {
          game: {
            event_id: row.event_id,
            sport: g.sport ?? row.sport,
            league: g.league ?? '',
            season: g.season ?? '',
            game_date: row.game_date,
            scheduled_start: game.commenceTime,
            status_at_capture: 'scheduled',
            home_team_id: g.home_team_id ?? 'HOME',
            home_team: game.homeTeam,
            away_team_id: g.away_team_id ?? 'AWAY',
            away_team: game.awayTeam,
            neutral_site: false
          },
          venue: null,
          form: Array.isArray(sec.form?.items) ? sec.form.items : [],
          h2h: Array.isArray(sec.h2h?.items) ? sec.h2h.items : [],
          injuries: injuryItems,
          weather: weatherItem
            ? {
                condition: weatherItem.condition ?? null,
                temp_c: weatherItem.temp_c ?? null,
                wind_kph: weatherItem.wind_kph ?? null,
                wind_dir: weatherItem.wind_dir ?? null,
                precip_prob: weatherItem.precip_prob ?? null,
                humidity_pct: weatherItem.humidity_pct ?? null,
                dome_closed: weatherItem.dome_closed ?? null
              }
            : null,
          odds: oddsItem ? [oddsItem] : []
        },
        source_status: null,
        integrity_source: 'none',
        freshness_violations: [],
        available_sections: []
      },
      now: new Date(row.created_at || row.observed_at || Date.now())
    });
    games.push({
      eventId: game.eventId,
      homeTeam: game.homeTeam,
      awayTeam: game.awayTeam,
      commenceTime: game.commenceTime,
      morningRecord: record,
      current: null
    });
  }
  const built = buildAfternoonPrompt({ asOf: fixture?.ready?.as_of, games });
  const before = JSON.stringify(rows).length;
  return {
    source: `fixture:fixtures/duelodds_read_game_context_v1.json (live Supabase unavailable/no rows for ${requestedDate})`,
    dataDate: rows[0]?.game_date ?? 'unknown',
    games: built.gamesIncluded,
    movedGames: built.movedGames,
    promptCharsBefore: before,
    promptCharsAfter: built.promptChars,
    promptPreview: built.prompt.slice(0, 500)
  };
}

async function main() {
  let result = null;
  try {
    result = await tryLive();
  } catch (err: any) {
    console.error(`[dry-build] live path failed: ${err?.message || err}`);
  }
  if (!result) result = fixtureFallback();
  const metrics = buildAfternoonDrilldownMetrics([], {
    promptCharsBefore: result.promptCharsBefore,
    promptCharsAfter: result.promptCharsAfter,
    slateGames: result.games,
    gamesIncluded: result.games,
    movedGames: result.movedGames
  });
  metrics.drilldownCallsBySeat = { ...zeroSeatCounts(), ...metrics.drilldownCallsBySeat };
  console.log(JSON.stringify({
    requestedDate,
    ...result,
    perSeatDrilldownCounts: metrics.drilldownCallsBySeat,
    gamesWithFullDetail: metrics.gamesWithFullDetail,
    drilldownFieldsReached: metrics.drilldownFieldsReached,
    note: 'dry prompt build only; no LLM seats called'
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
