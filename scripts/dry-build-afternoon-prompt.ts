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
import {
  readGameContextFromStore,
  getSupabaseReadOnlyConfig,
  type GameContextStoreReadResult,
  type SupabaseReadOnlyConfig,
  type ValidatedEventContextRow
} from '../src/swarm/morning/gameContext.ts';
import { getSupabaseConfig } from '../src/swarm/morning/supabase.ts';
import {
  resolveTrustedRetrievalScope,
  isValidCalendarDate,
  MAX_RETRIEVAL_GROUPS,
  MAX_UNIQUE_EVENTS,
  type RetrievalContextGroup
} from '../src/swarm/engine/historyScope.ts';
import { loadEnvFiles } from './live-verify/providers.ts';
import type { JudgmentV2 } from '../src/swarm/morning/judgment.ts';
import type { SlateGame } from '../src/swarm/morning/types.ts';

const env = loadEnvFiles(process.cwd());
const requestedDate = process.argv[2] || new Date().toISOString().slice(0, 10);
const requestedSport = process.argv[3]?.trim() || undefined;

if (!isValidCalendarDate(requestedDate)) {
  console.error(`[dry-build] invalid date '${requestedDate}' (expected YYYY-MM-DD)`);
  process.exit(1);
}

function zeroSeatCounts(): Record<string, number> {
  return { a1: 0, a2: 0, critic: 0, manager: 0 };
}

type LiveResult = {
  source: string;
  dataDate: string;
  games: number;
  movedGames: string[];
  promptCharsBefore: number;
  promptCharsAfter: number;
  promptPreview: string;
  fixtureUsed: false;
  resolvedGroups: Array<{ sport: string; eventIds: string[] }>;
  eventIdsResolved: number;
};

type FixtureResult = {
  source: string;
  dataDate: string;
  games: number;
  movedGames: string[];
  promptCharsBefore: number;
  promptCharsAfter: number;
  promptPreview: string;
  fixtureUsed: true;
  fixtureWarning: string;
};

async function fetchDayGroups(
  readCfg: SupabaseReadOnlyConfig,
  date: string,
  sport: string | undefined
): Promise<RetrievalContextGroup[]> {
  const params = new URLSearchParams();
  params.set('game_date', `eq.${date}`);
  if (sport) params.set('sport', `eq.${sport}`);
  params.set('select', 'event_id,sport');
  params.set('order', 'sport.asc,event_id.asc');
  const url = `${readCfg.supabaseUrl}/rest/v1/game_context_current?${params.toString()}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      apikey: readCfg.supabasePublishableKey,
      Authorization: `Bearer ${readCfg.supabasePublishableKey}`,
      Accept: 'application/json'
    }
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`game_context_current query failed [${res.status}]: ${detail.slice(0, 200)}`);
  }
  const raw = await res.json();
  if (!Array.isArray(raw)) return [];
  const bySport = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const row of raw) {
    const eventId = String((row as any)?.event_id ?? '').trim();
    const rowSport = String((row as any)?.sport ?? '').trim();
    if (!eventId || !rowSport || seen.has(eventId)) continue;
    seen.add(eventId);
    const list = bySport.get(rowSport) || [];
    list.push(eventId);
    bySport.set(rowSport, list);
  }
  return Array.from(bySport.entries()).map(([groupSport, eventIds]) => ({
    sport: groupSport,
    date,
    eventIds
  }));
}

function batchGroups(groups: RetrievalContextGroup[]): RetrievalContextGroup[][] {
  const batches: RetrievalContextGroup[][] = [];
  let current: RetrievalContextGroup[] = [];
  let currentEvents = 0;
  const flush = () => {
    if (current.length > 0) {
      batches.push(current);
      current = [];
      currentEvents = 0;
    }
  };
  for (const group of groups) {
    for (let i = 0; i < group.eventIds.length; i += MAX_UNIQUE_EVENTS) {
      const chunk: RetrievalContextGroup = {
        sport: group.sport,
        date: group.date,
        eventIds: group.eventIds.slice(i, i + MAX_UNIQUE_EVENTS)
      };
      if (
        current.length >= MAX_RETRIEVAL_GROUPS ||
        currentEvents + chunk.eventIds.length > MAX_UNIQUE_EVENTS
      ) {
        flush();
      }
      current.push(chunk);
      currentEvents += chunk.eventIds.length;
    }
  }
  flush();
  return batches;
}

function mergeStoreReads(reads: Array<Extract<GameContextStoreReadResult, { status: 'ok' }>>): Extract<GameContextStoreReadResult, { status: 'ok' }> {
  const results: ValidatedEventContextRow[] = [];
  const byEventId = new Map<string, ValidatedEventContextRow>();
  const missingRequiredSectionsByEvent: Record<string, any[]> = {};
  let allReadyForSlim = true;
  const blocks: string[] = [];
  for (const read of reads) {
    for (const row of read.results) {
      if (byEventId.has(row.event_id)) continue;
      results.push(row);
      byEventId.set(row.event_id, row);
    }
    allReadyForSlim = allReadyForSlim && read.allReadyForSlim;
    Object.assign(missingRequiredSectionsByEvent, read.missingRequiredSectionsByEvent);
    if (read.formattedBlock) blocks.push(read.formattedBlock);
  }
  return {
    status: 'ok',
    asOf: reads[0]?.asOf ?? new Date().toISOString(),
    results,
    byEventId,
    allReadyForSlim,
    missingRequiredSectionsByEvent,
    formattedBlock: blocks.join('\n\n')
  };
}

async function tryLive(): Promise<{ result: LiveResult | null; reason: string }> {
  const cfg = getSupabaseConfig(env);
  const readCfg = getSupabaseReadOnlyConfig(env);
  if (!cfg || !readCfg) {
    return { result: null, reason: 'Supabase env is missing (need SUPABASE_URL, read-only publishable key, and service key for morning records)' };
  }
  const groups = await fetchDayGroups(readCfg, requestedDate, requestedSport);
  if (groups.length === 0) {
    return {
      result: null,
      reason: `game_context_current has no events for ${requestedDate}${requestedSport ? ` in sport ${requestedSport}` : ''}`
    };
  }
  const reads: Array<Extract<GameContextStoreReadResult, { status: 'ok' }>> = [];
  for (const batch of batchGroups(groups)) {
    const scopeResult = resolveTrustedRetrievalScope({
      callerAppId: 'duelodds',
      defaultAppId: 'duelodds',
      body: {
        date: requestedDate,
        retrievalContext: {
          version: 1,
          purpose: 'morning',
          groups: batch
        }
      }
    });
    if (!scopeResult.ok) {
      throw new Error(`scope rejected for ${requestedDate}: ${scopeResult.error} (${scopeResult.reason})`);
    }
    const storeRead = await readGameContextFromStore(readCfg, scopeResult.scope);
    if (storeRead.status !== 'ok') {
      return { result: null, reason: `context store read failed (${storeRead.status}): ${(storeRead as any).detail || (storeRead as any).error || 'unknown'}` };
    }
    if (storeRead.results.length > 0) reads.push(storeRead);
  }
  if (reads.length === 0) {
    return { result: null, reason: `live context store returned 0 rows for ${requestedDate}` };
  }
  const storeRead = mergeStoreReads(reads);
  const morningRecords = await fetchAfternoonMorningRecords(cfg, {
    date: requestedDate,
    eventIds: storeRead.results.map((r) => r.event_id)
  });
  if (morningRecords.size === 0) {
    return { result: null, reason: `live context store returned ${storeRead.results.length} game(s), but game_judgments has no morning records for ${requestedDate}` };
  }
  const built = buildAfternoonPromptFromContext({ storeRead, morningRecords, asOf: storeRead.asOf });
  return {
    result: {
      source: `live:supabase game_context_current (${storeRead.results.length} games in ${groups.length} sport group(s)) + morning records`,
      dataDate: requestedDate,
      games: built.gamesIncluded,
      movedGames: built.movedGames,
      promptCharsBefore: storeRead.formattedBlock.length,
      promptCharsAfter: built.promptChars,
      promptPreview: built.prompt.slice(0, 500),
      fixtureUsed: false,
      resolvedGroups: groups.map((g) => ({ sport: g.sport, eventIds: g.eventIds })),
      eventIdsResolved: storeRead.results.length
    },
    reason: ''
  };
}

function fixtureFallback(liveReason: string): FixtureResult {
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
  const fixtureDate = rows[0]?.game_date ?? 'unknown';
  return {
    source: `fixture:fixtures/duelodds_read_game_context_v1.json (FIXTURE DATA; requested ${requestedDate}; ${liveReason})`,
    dataDate: fixtureDate,
    games: built.gamesIncluded,
    movedGames: built.movedGames,
    promptCharsBefore: before,
    promptCharsAfter: built.promptChars,
    promptPreview: built.prompt.slice(0, 500),
    fixtureUsed: true,
    fixtureWarning: `FIXTURE DATA used for requested date ${requestedDate}: ${liveReason}. Results come from fixtures/duelodds_read_game_context_v1.json (${rows.length} fixture rows, dataDate=${fixtureDate}), not live games.`
  };
}

async function main() {
  let result: LiveResult | FixtureResult | null = null;
  let liveReason = '';
  try {
    const live = await tryLive();
    result = live.result;
    liveReason = live.reason;
  } catch (err: any) {
    liveReason = `live path failed: ${err?.message || err}`;
    console.error(`[dry-build] live path failed: ${err?.message || err}`);
  }
  if (!result) {
    result = fixtureFallback(liveReason || 'live Supabase unavailable/no rows');
    console.error(`[dry-build] ${result.fixtureWarning}`);
  }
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
    ...(requestedSport ? { requestedSport } : {}),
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
