import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  AFTERNOON_MORNING_BASE_FLAG,
  buildAfternoonDrilldownMetrics,
  buildAfternoonPrompt,
  buildAfternoonPromptFromContext,
  isAfternoonMorningBaseEnabled,
  fetchAfternoonMorningRecords,
  type AfternoonSlateGame
} from './afternoonBase.ts';
import { buildMorningRecord, morningRecordFromJudgmentRow } from './morningRecord.ts';
import { fetchOnDemandSupabaseContext, upsertGameJudgmentV2 } from './supabase.ts';
import type { SlateGame } from './types.ts';
import type { JudgmentV2 } from './judgment.ts';
import type { GameContextStoreReadResult, ValidatedEventContextRow } from './gameContext.ts';
import { mergeAfternoonMorningBaseData, registerAnalyzeRoutes } from '../server/routes/analyze.ts';
import { getGameContextTool } from '../tools/gameContextTool.ts';

const game: SlateGame = {
  eventId: 'nfl-1',
  sport: 'americanfootball_nfl',
  league: 'NFL',
  homeTeam: 'Kansas City Chiefs',
  awayTeam: 'Buffalo Bills',
  commenceTime: '2025-11-06T20:15:00.000Z',
  gameDate: '2025-11-06',
  weatherSnapshot: { condition: 'clear', tempC: 12, windKph: 14, precipProb: 0.05, domeClosed: false },
  oddsSnapshot: { provider: 'fanduel', spread: -2.5, overUnder: 48.5, homeMoneyLine: -140, awayMoneyLine: 120 }
};

const judgmentV2: JudgmentV2 = {
  schemaVersion: 2,
  eventId: 'nfl-1',
  sport: 'americanfootball_nfl',
  side: 'home',
  projMargin: 4,
  projTotal: 50,
  totalLean: 'over',
  confidence: 0.62,
  reasons: ['Home pass rush', 'Buffalo secondary injuries']
};

function contextRow(
  eventId = 'nfl-1',
  opts: { freshness_violations?: ValidatedEventContextRow['freshness_violations']; sectionsOverride?: Record<string, any> } = {}
): ValidatedEventContextRow {
  const base: ValidatedEventContextRow = {
    event_id: eventId,
    game_date: '2025-11-06',
    sport: 'americanfootball_nfl',
    status: 'ready',
    unavailable_reason: null,
    snapshot_id: `snapshot-${eventId}`,
    content_hash: 'h',
    version: '1',
    schema_ver: 1,
    created_at: '2025-11-06T17:50:00.000Z',
    observed_at: '2025-11-06T17:52:00.000Z',
    decision_as_of: '2025-11-06T17:55:00.000Z',
    sections: {
      game: {
        event_id: eventId,
        sport: 'americanfootball_nfl',
        league: 'NFL',
        season: '2025',
        game_date: '2025-11-06',
        scheduled_start: '2025-11-06T20:15:00.000Z',
        status_at_capture: 'scheduled',
        home_team_id: 'KC',
        home_team: 'Kansas City Chiefs',
        away_team_id: 'BUF',
        away_team: 'Buffalo Bills',
        neutral_site: false
      },
      venue: null,
      form: [],
      h2h: [],
      injuries: [],
      weather: { condition: 'clear', temp_c: 12, wind_kph: 14, wind_dir: null, precip_prob: 0.05, humidity_pct: null, dome_closed: false },
      odds: [
        {
          book: 'fanduel',
          captured_at: '2025-11-06T17:50:00.000Z',
          is_opening: false,
          spread_home: -2.5,
          spread_away: 2.5,
          spread_price_home: -110,
          spread_price_away: -110,
          total: 48.5,
          over_price: -110,
          under_price: -110,
          ml_home: -140,
          ml_away: 120,
          draw_price: null
        }
      ],
      ...(opts.sectionsOverride ?? {})
    },
    source_status: {
      game: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' },
      venue: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'espn' },
      form: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
      h2h: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
      injuries: { status: 'ok', observed_at: '2025-11-06T15:00:00.000Z', source_ref: 'nfl_inj' },
      weather: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'meteo' },
      odds: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' }
    },
    integrity_source: 'none',
    freshness_violations: opts.freshness_violations ?? [],
    available_sections: ['game', 'odds', 'form', 'h2h', 'injuries', 'weather']
  };
  return base;
}

function storeWithRows(rows: ValidatedEventContextRow[]): Extract<GameContextStoreReadResult, { status: 'ok' }> {
  return {
    status: 'ok',
    asOf: '2025-11-06T18:00:00.000Z',
    results: rows,
    byEventId: new Map(rows.map((r) => [r.event_id, r])),
    allReadyForSlim: false,
    missingRequiredSectionsByEvent: {},
    formattedBlock: '[IMMUTABLE GAME CONTEXT SNAPSHOTS] full unfiltered feed'
  };
}

function buildRecord(overrides: Record<string, any> = {}, now = new Date('2025-11-06T10:00:00.000Z')) {
  return buildMorningRecord({
    game: { ...game, ...(overrides.game ?? {}) },
    judgment: (overrides.judgment ?? judgmentV2) as JudgmentV2,
    pregame: overrides.pregame,
    contextSnapshot: overrides.contextSnapshot,
    critic: overrides.critic,
    now
  });
}

describe('morning fixed-schema record', () => {
  it('requires every field and stores its own timestamp', () => {
    const record = buildRecord({
      pregame: {
        lineMovement: {
          snapshotsCount: 2,
          openingSpread: -1.5,
          currentSpread: -2.5,
          spreadDelta: -1,
          openingTotal: 47.5,
          currentTotal: 48.5,
          totalDelta: 1,
          openingMlHome: -120,
          currentMlHome: -140,
          currentMlAway: 120,
          book: 'fanduel',
          latestSnapshot: { book: 'fanduel', spread: -2.5, total: 48.5, mlHome: -140, mlAway: 120 },
          steamDirection: 'home_steam'
        },
        teamHistory: {
          sampleCount: 3,
          wins: 2,
          losses: 1,
          pushes: 0,
          avgMargin: 2.1,
          recentNotes: ['KC 27-20 LV']
        },
        pickCorrectness: null,
        formattedBlock: ''
      }
    });
    expect(record.schemaVersion).toBe(1);
    expect(record.recordedAt).toBe('2025-11-06T10:00:00.000Z');
    expect(record.verdict).toMatchObject({ side: 'home', likelyWinner: 'Kansas City Chiefs' });
    expect(record.confidence).toBe(0.62);
    expect(record.reasons).toEqual(['Home pass rush', 'Buffalo secondary injuries']);
    expect(record.keyNumbers).toMatchObject({
      fanDuelPrice: {
        book: 'fanduel',
        spreadHome: -2.5,
        spreadAway: 2.5,
        total: 48.5,
        mlHome: -140,
        mlAway: 120
      },
      spread: -2.5,
      total: 48.5,
      injuries: { home: [], away: [], source: 'unavailable' },
      ratings: { source: 'snapshot_form_margin', home: 2.1, away: 2.1 },
      form: { source: 'pregame_team_history', recent: ['KC 27-20 LV'] },
      weather: { condition: 'clear', tempC: 12, windKph: 14, precipProb: 0.05, domeClosed: false, source: 'game_snapshot' },
      publicMoney: { source: 'unavailable', homePercent: null, awayPercent: null }
    });
  });

  it('shows critic dissent in the afternoon morning line', () => {
    const record = buildRecord({ critic: { agreed: false, reason: 'line moved against home' } });
    expect(record.critic_agreed).toBe(false);
    expect(record.critic_reason).toBe('line moved against home');
    const built = buildAfternoonPrompt({
      games: [{ eventId: 'nfl-1', homeTeam: 'Kansas City Chiefs', awayTeam: 'Buffalo Bills', morningRecord: record }]
    });
    expect(built.prompt).toContain('critic: DISSENT (line moved against home)');
  });

  it('updates the record when a judgment is re-run', () => {
    const first = buildRecord({}, new Date('2025-11-06T10:00:00.000Z'));
    const second = buildRecord(
      {
        judgment: { ...judgmentV2, confidence: 0.81, reasons: ['Line moved toward home'], projMargin: 7 },
        game: { oddsSnapshot: { provider: 'fanduel', spread: -4.5, overUnder: 49.5, homeMoneyLine: -190, awayMoneyLine: 160 } }
      },
      new Date('2025-11-06T15:00:00.000Z')
    );
    expect(second.recordedAt).toBe('2025-11-06T15:00:00.000Z');
    expect(second.recordedAt).not.toBe(first.recordedAt);
    expect(second.confidence).toBe(0.81);
    expect(second.reasons).toEqual(['Line moved toward home']);
    expect(second.keyNumbers.fanDuelPrice.spreadHome).toBe(-4.5);
    expect(second.keyNumbers.form).toBeDefined();
  });

  it('writes the record beside the judgment without adding new columns', async () => {
    const writes: any[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('game_judgments?') && init?.method === 'POST') {
        writes.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 201 });
      }
      return new Response('[]', { status: 200 });
    });
    await upsertGameJudgmentV2(
      { supabaseUrl: 'https://mock.supabase.co', supabaseServiceKey: 's' },
      game,
      judgmentV2,
      { seat_picks: {} },
      'wf-1',
      fetchMock as unknown as typeof fetch,
      []
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toHaveProperty('morning_record');
    expect(writes[0].model_snapshot.morning_record).toMatchObject({
      schemaVersion: 1,
      eventId: 'nfl-1',
      confidence: 0.62,
      verdict: { side: 'home' },
      reasons: ['Home pass rush', 'Buffalo secondary injuries']
    });
    expect(typeof writes[0].model_snapshot.morning_record.recordedAt).toBe('string');
  });

  it('recovers the record from a raw row and keeps older rows readable', () => {
    const stored = buildRecord({}, new Date('2025-11-06T10:00:00.000Z'));
    expect(morningRecordFromJudgmentRow({ event_id: 'nfl-1', model_snapshot: { morning_record: stored } })).toEqual(stored);
    const legacy = morningRecordFromJudgmentRow({
      event_id: 'nfl-legacy',
      game_date: '2025-11-06',
      sport: 'americanfootball_nfl',
      home_team: 'Home',
      away_team: 'Away',
      commence_time: '2025-11-06T20:00:00.000Z',
      status: 'judged',
      likely_winner: 'Home',
      win_prob_home: 0.7,
      win_prob_away: 0.3,
      fair_spread: -3,
      fair_total: 45,
      total_lean: 'over',
      judged_at: '2025-11-06T09:00:00.000Z'
    });
    expect(legacy?.verdict.side).toBe('home');
    expect(legacy?.keyNumbers.weather).toBeDefined();
  });
});

function slateGame(overrides: Partial<AfternoonSlateGame> = {}): AfternoonSlateGame {
  const record = overrides.morningRecord ?? buildRecord();
  return {
    eventId: record.eventId,
    homeTeam: record.homeTeam,
    awayTeam: record.awayTeam,
    commenceTime: record.commenceTime,
    morningRecord: record,
    current: {
      odds: {
        spreadHome: record.keyNumbers.fanDuelPrice.spreadHome,
        total: record.keyNumbers.fanDuelPrice.total,
        mlHome: record.keyNumbers.fanDuelPrice.mlHome,
        mlAway: record.keyNumbers.fanDuelPrice.mlAway
      },
      injuries: record.keyNumbers.injuries,
      weather: record.keyNumbers.weather
    },
    ...overrides
  };
}

describe('afternoon morning-base prompt', () => {
  it('has one line per priced game and never drops unchanged games', () => {
    const gameA = slateGame();
    const gameBRecord = buildRecord(
      {
        game: { eventId: 'nfl-2', homeTeam: 'Dallas Cowboys', awayTeam: 'Philadelphia Eagles' },
        judgment: { ...judgmentV2, eventId: 'nfl-2', side: 'away', confidence: 0.55, reasons: ['Road value'] }
      },
      new Date('2025-11-06T10:05:00.000Z')
    );
    const gameB = slateGame({ eventId: 'nfl-2', homeTeam: 'Dallas Cowboys', awayTeam: 'Philadelphia Eagles', morningRecord: gameBRecord });
    const built = buildAfternoonPrompt({ asOf: '2025-11-06T16:00:00.000Z', games: [gameA, gameB] });

    expect(built.gamesIncluded).toBe(2);
    expect(built.movedGames).toEqual([]);
    expect(built.prompt).toContain('GAME nfl-1 | Buffalo Bills @ Kansas City Chiefs');
    expect(built.prompt).toContain('GAME nfl-2 | Philadelphia Eagles @ Dallas Cowboys');
    expect(built.prompt).toContain('moved=false');
    expect(built.prompt).not.toContain('DELTA nfl-1');
    expect(built.prompt).not.toContain('DELTA nfl-2');
    expect(built.prompt).toContain('get_game_context');
    expect(built.prompt).toContain('full morning record');
    expect(built.prompt).toContain('full detail for any game you intend to put in a parlay or mention in the verdict');
  });

  it('adds a delta block only for moved games', () => {
    const unchanged = slateGame();
    const movedRecord = buildRecord(
      {
        game: {
          eventId: 'nfl-2',
          homeTeam: 'Dallas Cowboys',
          awayTeam: 'Philadelphia Eagles',
          rawEvent: { publicMoney: { homePercent: 55, awayPercent: 45 } }
        },
        judgment: { ...judgmentV2, eventId: 'nfl-2', side: 'away', confidence: 0.55, reasons: ['Road value'] }
      },
      new Date('2025-11-06T10:05:00.000Z')
    );
    const moved = slateGame({
      eventId: 'nfl-2',
      homeTeam: 'Dallas Cowboys',
      awayTeam: 'Philadelphia Eagles',
      morningRecord: movedRecord,
      current: {
        odds: { spreadHome: -4.5, total: 49.5, mlHome: -190, mlAway: 160 },
        injuries: { home: [], away: ['Matt Milano (doubtful: knee)'] },
        publicMoney: { homePercent: 68, awayPercent: 32 },
        weather: { condition: 'rain', tempC: 5, windKph: 25, precipProb: 0.7, domeClosed: false }
      }
    });
    const built = buildAfternoonPrompt({ games: [unchanged, moved] });

    expect(built.gamesIncluded).toBe(2);
    expect(built.movedGames).toEqual(['nfl-2']);
    expect(built.prompt).toContain('GAME nfl-2 | Philadelphia Eagles @ Dallas Cowboys');
    expect(built.prompt).toContain('moved=true');
    expect(built.prompt).toContain('DELTA nfl-2:');
    expect(built.prompt).toContain('line_move:');
    expect(built.prompt).toContain('injury_change:');
    expect(built.prompt).toContain('public_money_shift:');
    expect(built.prompt).toContain('weather_change:');
    expect(built.prompt).not.toContain('DELTA nfl-1');
    expect(built.deltas).toHaveLength(1);
  });

  it('builds from the priced store rows and stored morning records', () => {
    const record = buildRecord();
    const row: ValidatedEventContextRow = {
      event_id: 'nfl-1',
      game_date: '2025-11-06',
      sport: 'americanfootball_nfl',
      status: 'ready',
      unavailable_reason: null,
      snapshot_id: 'snapshot-1',
      content_hash: 'h',
      version: '1',
      schema_ver: 1,
      created_at: '2025-11-06T17:50:00.000Z',
      observed_at: '2025-11-06T17:52:00.000Z',
      decision_as_of: '2025-11-06T17:55:00.000Z',
      sections: {
        game: {
          event_id: 'nfl-1',
          sport: 'americanfootball_nfl',
          league: 'NFL',
          season: '2025',
          game_date: '2025-11-06',
          scheduled_start: '2025-11-06T20:15:00.000Z',
          status_at_capture: 'scheduled',
          home_team_id: 'KC',
          home_team: 'Kansas City Chiefs',
          away_team_id: 'BUF',
          away_team: 'Buffalo Bills',
          neutral_site: false
        },
        venue: null,
        form: [],
        h2h: [],
        injuries: [],
        weather: { condition: 'clear', temp_c: 12, wind_kph: 14, wind_dir: null, precip_prob: 0.05, humidity_pct: null, dome_closed: false },
        odds: [
          {
            book: 'fanduel',
            captured_at: '2025-11-06T17:50:00.000Z',
            is_opening: false,
            spread_home: -2.5,
            spread_away: 2.5,
            spread_price_home: -110,
            spread_price_away: -110,
            total: 48.5,
            over_price: -110,
            under_price: -110,
            ml_home: -140,
            ml_away: 120,
            draw_price: null
          }
        ]
      },
      source_status: {
        game: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' },
        venue: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'espn' },
        form: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
        h2h: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
        injuries: { status: 'ok', observed_at: '2025-11-06T15:00:00.000Z', source_ref: 'nfl_inj' },
        weather: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'meteo' },
        odds: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' }
      },
      integrity_source: 'none',
      freshness_violations: [],
      available_sections: ['game', 'odds', 'form', 'h2h', 'injuries', 'weather']
    };
    const storeRead: Extract<GameContextStoreReadResult, { status: 'ok' }> = {
      status: 'ok',
      asOf: '2025-11-06T18:00:00.000Z',
      results: [row],
      byEventId: new Map([['nfl-1', row]]),
      allReadyForSlim: true,
      missingRequiredSectionsByEvent: {},
      formattedBlock: '[IMMUTABLE GAME CONTEXT SNAPSHOTS] full unfiltered feed'
    };
    const built = buildAfternoonPromptFromContext({ storeRead, morningRecords: new Map([['nfl-1', record]]) });
    expect(built.gamesIncluded).toBe(1);
    expect(built.prompt).toContain('GAME nfl-1 | Buffalo Bills @ Kansas City Chiefs');
  });

  it('keeps every game row id (R1, R2, ...) in the slim afternoon payload', () => {
    const record = buildRecord();
    const row = contextRow();
    const storeRead = storeWithRows([row]);
    const boardData = [
      'event_id=nfl-1 | sport=americanfootball_nfl | Buffalo Bills @ Kansas City Chiefs | rows=R1:SPR BUF +2.5(-110),R2:SPR KC -2.5(-110),R3:TOT O 48.5(-110)'
    ].join('\n');
    const built = buildAfternoonPromptFromContext({
      storeRead,
      morningRecords: new Map([['nfl-1', record]]),
      boardData
    });
    expect(built.gamesIncluded).toBe(1);
    expect(built.prompt).toContain('rows=R1:SPR BUF +2.5(-110), R2:SPR KC -2.5(-110), R3:TOT O 48.5(-110)');
  });

  it('coverage filter keeps only games with a FanDuel line and a fresh snapshot', () => {
    const ok = contextRow('nfl-1');
    const stale = contextRow('nfl-2', { freshness_violations: ['odds'] });
    const noFanDuel = contextRow('nfl-3', {
      sectionsOverride: {
        odds: [
          {
            book: 'draftkings',
            captured_at: '2025-11-06T17:50:00.000Z',
            is_opening: false,
            spread_home: -1.5,
            spread_away: 1.5,
            spread_price_home: -110,
            spread_price_away: -110,
            total: 47.5,
            over_price: -110,
            under_price: -110,
            ml_home: -120,
            ml_away: 100,
            draw_price: null
          }
        ]
      }
    });
    const storeRead = storeWithRows([ok, stale, noFanDuel]);
    const built = buildAfternoonPromptFromContext({ storeRead, morningRecords: {} });
    expect(built.gamesIncluded).toBe(1);
    expect(built.prompt).toContain('GAME nfl-1');
    expect(built.prompt).not.toContain('GAME nfl-2');
    expect(built.prompt).not.toContain('GAME nfl-3');
  });

  it('flag is default off and reads only the exact flag values', () => {
    expect(isAfternoonMorningBaseEnabled({})).toBe(false);
    expect(isAfternoonMorningBaseEnabled({ [AFTERNOON_MORNING_BASE_FLAG]: '0' })).toBe(false);
    expect(isAfternoonMorningBaseEnabled({ [AFTERNOON_MORNING_BASE_FLAG]: '1' })).toBe(true);
    expect(isAfternoonMorningBaseEnabled({ [AFTERNOON_MORNING_BASE_FLAG]: 'true' })).toBe(true);
  });
});

describe('morning record drill-down', () => {
  it('returns the full morning record from the on-demand tool data', async () => {
    const record = buildRecord({}, new Date('2025-11-06T10:00:00.000Z'));
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('game_judgments?')) {
        expect(String(url)).toContain('model_snapshot');
        return new Response(JSON.stringify([{
          event_id: 'nfl-1',
          game_date: '2025-11-06',
          sport: 'americanfootball_nfl',
          home_team: 'Kansas City Chiefs',
          away_team: 'Buffalo Bills',
          status: 'judged',
          judged_at: '2025-11-06T10:00:00.000Z',
          model_snapshot: { morning_record: record }
        }]), { status: 200 });
      }
      if (String(url).includes('line_snapshots?')) return new Response('[]', { status: 200 });
      return new Response('[]', { status: 200 });
    });
    const res = await fetchOnDemandSupabaseContext(
      { supabaseUrl: 'https://mock.supabase.co', supabaseServiceKey: 's' },
      { eventId: 'nfl-1', gameDate: '2025-11-06' },
      fetchMock as unknown as typeof fetch
    );
    expect(res.judgments[0]?.model_snapshot?.morning_record).toEqual(record);
    expect(res.formattedBlock).toContain('MorningRecord=');
    expect(res.formattedBlock).toContain('"eventId":"nfl-1"');
  });


  it('get_game_context drill-down returns the full morning record', async () => {
    vi.stubEnv('SUPABASE_URL', 'https://mock.supabase.co');
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_key');
    const record = buildRecord({}, new Date('2025-11-06T10:00:00.000Z'));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('/canonical_game_aliases')) return new Response('[]', { status: 200 });
      if (u.includes('/rpc/read_game_context_v1')) {
        return new Response(JSON.stringify({ status: 'empty', items: [] }), { status: 200 });
      }
      if (u.includes('/game_judgments?')) {
        return new Response(JSON.stringify([{
          event_id: 'nfl-1',
          game_date: '2025-11-06',
          sport: 'americanfootball_nfl',
          home_team: 'Kansas City Chiefs',
          away_team: 'Buffalo Bills',
          status: 'judged',
          judged_at: '2025-11-06T10:00:00.000Z',
          model_snapshot: { morning_record: record }
        }]), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    });
    const result: any = await getGameContextTool.execute(
      { event_id: 'nfl-1', sport: 'americanfootball_nfl', date: '2025-11-06' },
      { fetchFn: fetchMock as unknown as typeof fetch }
    );
    expect(result.success).toBe(true);
    expect(result.judgments[0].model_snapshot.morning_record).toEqual(record);
    expect(result.summary).toContain('MorningRecord=');
  });

  it('reads morning records for the slate date and filters to requested event IDs', async () => {
    const record = buildRecord();
    const fetchMock = vi.fn(async (url: string) => {
      expect(String(url)).toContain('game_date=eq.2025-11-06');
      return new Response(JSON.stringify([
        { event_id: 'nfl-1', game_date: '2025-11-06', sport: 'americanfootball_nfl', home_team: 'Kansas City Chiefs', away_team: 'Buffalo Bills', status: 'judged', judged_at: '2025-11-06T10:00:00.000Z', model_snapshot: { morning_record: record } },
        { event_id: 'nfl-2', game_date: '2025-11-06', sport: 'americanfootball_nfl', home_team: 'Other', away_team: 'Team', status: 'judged', judged_at: '2025-11-06T10:00:00.000Z', model_snapshot: { morning_record: { ...record, eventId: 'nfl-2' } } }
      ]), { status: 200 });
    });
    const records = await fetchAfternoonMorningRecords(
      { supabaseUrl: 'https://mock.supabase.co', supabaseServiceKey: 's' },
      { date: '2025-11-06', eventIds: ['nfl-1'], fetchFn: fetchMock as unknown as typeof fetch }
    );
    expect(Array.from(records.keys())).toEqual(['nfl-1']);
    expect(records.get('nfl-1')?.verdict.side).toBe('home');
  });
});

describe('afternoon drill-down metrics', () => {
  it('counts per-seat calls, games with full detail, and fields reached', () => {
    const metrics = buildAfternoonDrilldownMetrics(
      [
        { agentRole: 'Quant Proposer', tool: 'get_game_context', prompt: JSON.stringify({ event_id: 'nfl-1', date: '2025-11-06' }) },
        { agentRole: 'Quant Proposer', tool: 'get_market_movement', prompt: JSON.stringify({ game_id: 'nfl-1', market_type: 'spread' }) },
        { agentRole: 'Market Proposer', tool: 'duelodds_supabase_lookup', prompt: JSON.stringify({ eventId: 'nfl-2', table: 'line_snapshots' }) },
        { agentRole: 'Market Proposer', tool: 'get_injury_and_roster_delta', prompt: JSON.stringify({ game_id: 'nfl-2', fields: ['injuries', 'roster'] }) }
      ],
      { promptCharsBefore: 5000, promptCharsAfter: 1200, slateGames: 4, gamesIncluded: 4, movedGames: ['nfl-2'] }
    );
    expect(metrics).toMatchObject({
      promptCharsBefore: 5000,
      promptCharsAfter: 1200,
      slateGames: 4,
      gamesIncluded: 4,
      movedGames: ['nfl-2'],
      drilldownCallsTotal: 4,
      drilldownCallsBySeat: { 'Quant Proposer': 2, 'Market Proposer': 2 },
      gamesWithFullDetailBySeat: { 'Quant Proposer': ['nfl-1'], 'Market Proposer': ['nfl-2'] },
      gamesWithFullDetail: ['nfl-1', 'nfl-2']
    });
    expect(metrics.drilldownFieldsReached).toEqual(
      expect.arrayContaining(['full_game_context', 'spread', 'line_snapshots', 'injuries', 'roster'])
    );
  });
});

describe('afternoon route integration with flag', () => {
  function app() {
    const a = new Hono();
    registerAnalyzeRoutes(a, {
      defaultSettings: {
        appId: 'duelodds',
        agents: [
          { id: 'manager', name: 'Manager Node', role: 'Manager Node', active: true, provider: 'simulated', model: 'simulated-manager' },
          { id: 'analyst-1', name: 'Analyst 1', role: 'Analyst', active: true, provider: 'simulated', model: 'simulated-analyst' },
          { id: 'critic-1', name: 'Critic 1', role: 'Critic', active: true, provider: 'simulated', model: 'simulated-critic' }
        ]
      },
      defaultAi: undefined,
      defaultCortex: undefined,
      swarmBodyLimit: async (_c: any, next: any) => next()
    } as any);
    return a;
  }

  function readyRow(): ValidatedEventContextRow {
    return {
      event_id: 'nfl-1',
      game_date: '2025-11-06',
      sport: 'americanfootball_nfl',
      status: 'ready',
      unavailable_reason: null,
      snapshot_id: 'snapshot-1',
      content_hash: 'a'.repeat(64),
      version: '1',
      schema_ver: 1,
      created_at: '2025-11-06T17:50:00.000Z',
      observed_at: '2025-11-06T17:52:00.000Z',
      decision_as_of: '2025-11-06T17:55:00.000Z',
      sections: {
        game: {
          event_id: 'nfl-1',
          sport: 'americanfootball_nfl',
          league: 'NFL',
          season: '2025',
          game_date: '2025-11-06',
          scheduled_start: '2025-11-06T20:15:00.000Z',
          status_at_capture: 'scheduled',
          home_team_id: 'KC',
          home_team: 'Kansas City Chiefs',
          away_team_id: 'BUF',
          away_team: 'Buffalo Bills',
          neutral_site: false
        },
        venue: null,
        form: [],
        h2h: [],
        injuries: [],
        weather: { condition: 'clear', temp_c: 12, wind_kph: 14, wind_dir: null, precip_prob: 0.05, humidity_pct: null, dome_closed: false },
        odds: [
          {
            book: 'fanduel',
            captured_at: '2025-11-06T17:50:00.000Z',
            is_opening: false,
            spread_home: -2.5,
            spread_away: 2.5,
            spread_price_home: -110,
            spread_price_away: -110,
            total: 48.5,
            over_price: -110,
            under_price: -110,
            ml_home: -140,
            ml_away: 120,
            draw_price: null
          }
        ]
      },
      source_status: {
        game: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' },
        venue: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'espn' },
        form: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
        h2h: { status: 'ok', observed_at: '2025-11-06T12:00:00.000Z', source_ref: 'espn' },
        injuries: { status: 'ok', observed_at: '2025-11-06T15:00:00.000Z', source_ref: 'nfl_inj' },
        weather: { status: 'ok', observed_at: '2025-11-06T17:00:00.000Z', source_ref: 'meteo' },
        odds: { status: 'ok', observed_at: '2025-11-06T17:50:00.000Z', source_ref: 'odds_api' }
      },
      integrity_source: 'none',
      freshness_violations: [],
      available_sections: ['game', 'odds', 'form', 'h2h', 'injuries', 'weather']
    };
  }

  function mockFetch(record: any) {
    return vi.fn(async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes('/canonical_game_aliases')) return new Response('[]', { status: 200 });
      if (u.includes('/rpc/read_game_context_v1')) {
        return new Response(JSON.stringify({ schema_ver: 1, as_of: '2025-11-06T18:00:00.000Z', results: [readyRow()] }), { status: 200 });
      }
      if (u.includes('game_judgments?')) {
        return new Response(JSON.stringify([{
          event_id: 'nfl-1',
          game_date: '2025-11-06',
          sport: 'americanfootball_nfl',
          home_team: 'Kansas City Chiefs',
          away_team: 'Buffalo Bills',
          status: 'judged',
          judged_at: '2025-11-06T10:00:00.000Z',
          model_snapshot: { morning_record: record }
        }]), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    });
  }

  function requestBody() {
    return {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        payload: 'slim-v1',
        task: 'Evaluate KC vs BUF',
        date: '2025-11-06',
        sport: 'americanfootball_nfl',
        eventIds: ['nfl-1'],
        settings: { disableMemoryRetrieval: true },
        retrievalContext: {
          version: 1,
          purpose: 'bet-chat',
          asOf: '2025-11-06T18:00:00.000Z',
          requiredContext: ['game', 'odds'],
          groups: [{ sport: 'americanfootball_nfl', date: '2025-11-06', eventIds: ['nfl-1'] }]
        }
      })
    };
  }

  beforeEach(() => {
    vi.stubEnv('SUPABASE_URL', 'https://mock.supabase.co');
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 's');
    vi.stubEnv('SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_test_key');
    vi.stubEnv('GEMINI_API_KEY', 'AIzaSyTestGeminiKey1234567890');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('reports prompt size and drill-down counts in the run summary', async () => {
    vi.stubEnv('AFTERNOON_MORNING_BASE', '1');
    const record = buildRecord();
    vi.stubGlobal('fetch', mockFetch(record));
    const res = await app().request('/api/swarm/analyze', requestBody());
    expect(res.status).toBe(200);
    const body = await res.json();
    const metrics = body.afternoon_base_metrics;
    expect(metrics).toBeDefined();
    expect(metrics.promptCharsBefore).toBeGreaterThan(0);
    expect(metrics.promptCharsAfter).toBeGreaterThan(0);
    expect(metrics.gamesIncluded).toBe(1);
    expect(metrics.slateGames).toBe(1);
    expect(metrics).toHaveProperty('drilldownCallsBySeat');
    expect(metrics).toHaveProperty('gamesWithFullDetailBySeat');
    expect(metrics).toHaveProperty('drilldownFieldsReached');
    expect(body.finalAnalysis.diagnostics.afternoonBase).toMatchObject({
      promptCharsBefore: metrics.promptCharsBefore,
      promptCharsAfter: metrics.promptCharsAfter
    });
  });

  it('replaces the formatted game-context block instead of keeping both copies', () => {
    const stub = '{"schema":"slim-v1","date":"2025-11-06"}';
    const formattedBlock = '[FULL GAME CONTEXT BLOCK] ' + 'x'.repeat(4000);
    const morningPrompt = '[MORNING BASE] compact morning lines';
    const merged = mergeAfternoonMorningBaseData(`${stub}\n\n${formattedBlock}`, formattedBlock, morningPrompt);
    expect(merged.data).not.toContain(formattedBlock);
    expect(merged.data).toContain(stub);
    expect(merged.data).toContain(morningPrompt);
    expect(merged.promptCharsBefore).toBe(stub.length + formattedBlock.length);
    expect(merged.promptCharsAfter).toBe(stub.length + morningPrompt.length);
    expect(merged.promptCharsAfter).toBeLessThan(merged.promptCharsBefore);
  });

  it('keeps the old afternoon path unchanged when the flag is off', async () => {
    vi.stubEnv('AFTERNOON_MORNING_BASE', '0');
    const record = buildRecord();
    const fetchMock = mockFetch(record);
    vi.stubGlobal('fetch', fetchMock);
    const res = await app().request('/api/swarm/analyze', requestBody());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.afternoon_base_metrics).toBeUndefined();
    expect(body.finalAnalysis.diagnostics?.afternoonBase).toBeUndefined();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('game_judgments?'))).toBe(false);
  });
});
