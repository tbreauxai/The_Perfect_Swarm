import type { GameContextStoreReadResult, ValidatedEventContextRow } from './gameContext.ts';
import type { MorningRecord } from './morningRecord.ts';
import { morningRecordFromJudgmentRow } from './morningRecord.ts';
import type { SupabaseConfig } from './supabase.ts';
import { querySupabase } from './supabase.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';

export const AFTERNOON_MORNING_BASE_FLAG = 'AFTERNOON_MORNING_BASE';

export function isAfternoonMorningBaseEnabled(env: Record<string, string | undefined> | undefined): boolean {
  const v = String(env?.[AFTERNOON_MORNING_BASE_FLAG] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

export interface AfternoonCurrentSnapshot {
  odds?: {
    book?: string | null;
    spreadHome?: number | null;
    total?: number | null;
    mlHome?: number | null;
    mlAway?: number | null;
  };
  injuries?: { home?: string[]; away?: string[] } | null;
  ratings?: { home?: number | null; away?: number | null } | null;
  weather?: {
    condition?: string | null;
    tempC?: number | null;
    windKph?: number | null;
    precipProb?: number | null;
    domeClosed?: boolean | null;
  } | null;
  publicMoney?: { homePercent?: number | null; awayPercent?: number | null } | null;
}

export interface AfternoonSlateGame {
  eventId: string;
  gameDate?: string;
  sport?: string;
  homeTeam: string;
  awayTeam: string;
  commenceTime?: string;
  /** Board row mappings (R1, R2, ...) for this game, kept so picks tie back to their row. */
  rows?: string;
  morningRecord: MorningRecord | null;
  current?: AfternoonCurrentSnapshot | null;
}

/** Board row mappings by event id from the compact board lines (rows=R1:..., R2:...). */
export function rowsFromBoardData(data: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const header of parseGameHeaders(data)) {
    const rows = (header.options || [])
      .filter((option) => option.id && /^R\d+$/i.test(option.id))
      .map((option) => `${option.id.toUpperCase()}:${String(option.text || '').trim()}`)
      .filter((entry) => !entry.endsWith(':'))
      .join(', ');
    if (rows) out.set(header.eventId, rows);
  }
  return out;
}

function hasFanDuelLine(row: ValidatedEventContextRow): boolean {
  const odds = Array.isArray(row.sections?.odds) ? row.sections!.odds : [];
  return odds.some((entry: any) => {
    if (String(entry?.book || '').toLowerCase() !== 'fanduel') return false;
    const hasNumber = (v: unknown) => v !== null && v !== undefined && v !== '';
    return (
      hasNumber(entry.spread_home) ||
      hasNumber(entry.spread_away) ||
      hasNumber(entry.total) ||
      hasNumber(entry.ml_home) ||
      hasNumber(entry.ml_away) ||
      (Boolean(entry.market) && (hasNumber(entry.line) || hasNumber(entry.american_price)))
    );
  });
}

/** Seat-scope coverage filter: only games with a FanDuel line and a fresh snapshot. */
export function isAfternoonScopeEligible(row: ValidatedEventContextRow): boolean {
  if (row.status === 'unavailable' || !row.sections) return false;
  if ((row.freshness_violations || []).some((v) => String(v).toLowerCase() === 'odds')) return false;
  return hasFanDuelLine(row);
}

export interface AfternoonGameDelta {
  eventId: string;
  reasons: Array<'line_move' | 'injury_change' | 'public_money_shift' | 'weather_change'>;
  lines: string[];
}

export interface AfternoonPromptBuildResult {
  prompt: string;
  promptChars: number;
  gamesIncluded: number;
  movedGames: string[];
  deltas: AfternoonGameDelta[];
}

export interface AfternoonDrilldownMetrics {
  promptCharsBefore: number;
  promptCharsAfter: number;
  slateGames: number;
  gamesIncluded: number;
  movedGames: string[];
  drilldownCallsTotal: number;
  drilldownCallsBySeat: Record<string, number>;
  gamesWithFullDetailBySeat: Record<string, string[]>;
  gamesWithFullDetail: string[];
  drilldownFieldsReached: string[];
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function numChanged(a: number | null | undefined, b: number | null | undefined, epsilon = 0.01): boolean {
  const av = finiteNumber(a);
  const bv = finiteNumber(b);
  if (av === null || bv === null) return false;
  return Math.abs(av - bv) > epsilon;
}

function normalizeStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : String(v ?? '').trim().toLowerCase()))
    .filter(Boolean)
    .sort();
}

function injuryChanged(morning: string[], current: string[] | undefined): boolean {
  if (!Array.isArray(current)) return false;
  const a = normalizeStrings(morning);
  const b = normalizeStrings(current);
  if (a.length === 0 && b.length === 0) return false;
  return a.length !== b.length || a.some((v, idx) => v !== b[idx]);
}

function weatherChanged(
  morning: MorningRecord['keyNumbers']['weather'],
  current: AfternoonCurrentSnapshot['weather'] | null | undefined
): boolean {
  if (!current) return false;
  if ((current.condition ?? null) !== (morning.condition ?? null) && current.condition != null) return true;
  if (numChanged(morning.tempC, current.tempC, 2)) return true;
  if (numChanged(morning.windKph, current.windKph, 5)) return true;
  if (numChanged(morning.precipProb, current.precipProb, 0.15)) return true;
  if (typeof current.domeClosed === 'boolean' && typeof morning.domeClosed === 'boolean' && current.domeClosed !== morning.domeClosed) return true;
  return false;
}

function describeDelta(game: AfternoonSlateGame, current: AfternoonCurrentSnapshot): AfternoonGameDelta {
  const morning = game.morningRecord!;
  const reasons: AfternoonGameDelta['reasons'] = [];
  const lines: string[] = [];
  const mPrice = morning.keyNumbers.fanDuelPrice;
  const cOdds = current.odds;
  if (cOdds) {
    const lineParts: string[] = [];
    if (numChanged(mPrice.spreadHome, cOdds.spreadHome)) lineParts.push(`spread ${mPrice.spreadHome ?? 'N/A'} -> ${cOdds.spreadHome ?? 'N/A'}`);
    if (numChanged(mPrice.total, cOdds.total)) lineParts.push(`total ${mPrice.total ?? 'N/A'} -> ${cOdds.total ?? 'N/A'}`);
    if (numChanged(mPrice.mlHome, cOdds.mlHome, 1)) lineParts.push(`ML home ${mPrice.mlHome ?? 'N/A'} -> ${cOdds.mlHome ?? 'N/A'}`);
    if (numChanged(mPrice.mlAway, cOdds.mlAway, 1)) lineParts.push(`ML away ${mPrice.mlAway ?? 'N/A'} -> ${cOdds.mlAway ?? 'N/A'}`);
    if (lineParts.length > 0) {
      reasons.push('line_move');
      lines.push(`line_move: ${lineParts.join('; ')}`);
    }
  }
  if (current.injuries) {
    if (injuryChanged(morning.keyNumbers.injuries.home, current.injuries.home)) {
      reasons.push('injury_change');
      lines.push(`injury_change: home ${morning.keyNumbers.injuries.home.join(', ') || 'none'} -> ${(current.injuries.home ?? []).join(', ') || 'none'}`);
    }
    if (injuryChanged(morning.keyNumbers.injuries.away, current.injuries.away)) {
      reasons.push('injury_change');
      lines.push(`injury_change: away ${morning.keyNumbers.injuries.away.join(', ') || 'none'} -> ${(current.injuries.away ?? []).join(', ') || 'none'}`);
    }
  }
  if (current.publicMoney) {
    const m = morning.keyNumbers.publicMoney;
    const c = current.publicMoney;
    const moneyParts: string[] = [];
    if (numChanged(m.homePercent, c.homePercent, 3)) moneyParts.push(`home ${m.homePercent ?? 'N/A'}% -> ${c.homePercent ?? 'N/A'}%`);
    if (numChanged(m.awayPercent, c.awayPercent, 3)) moneyParts.push(`away ${m.awayPercent ?? 'N/A'}% -> ${c.awayPercent ?? 'N/A'}%`);
    if (moneyParts.length > 0) {
      reasons.push('public_money_shift');
      lines.push(`public_money_shift: ${moneyParts.join('; ')}`);
    }
  }
  if (weatherChanged(morning.keyNumbers.weather, current.weather)) {
    const m = morning.keyNumbers.weather;
    const c = current.weather!;
    const weatherParts: string[] = [];
    if ((c.condition ?? null) !== (m.condition ?? null) && c.condition != null) weatherParts.push(`condition ${m.condition ?? 'N/A'} -> ${c.condition}`);
    if (numChanged(m.tempC, c.tempC, 2)) weatherParts.push(`temp ${m.tempC ?? 'N/A'}C -> ${c.tempC ?? 'N/A'}C`);
    if (numChanged(m.windKph, c.windKph, 5)) weatherParts.push(`wind ${m.windKph ?? 'N/A'}kph -> ${c.windKph ?? 'N/A'}kph`);
    if (numChanged(m.precipProb, c.precipProb, 0.15)) weatherParts.push(`precip ${m.precipProb ?? 'N/A'} -> ${c.precipProb ?? 'N/A'}`);
    if (typeof c.domeClosed === 'boolean' && typeof m.domeClosed === 'boolean' && c.domeClosed !== m.domeClosed) weatherParts.push(`dome ${m.domeClosed} -> ${c.domeClosed}`);
    reasons.push('weather_change');
    lines.push(`weather_change: ${weatherParts.join('; ') || 'weather changed'}`);
  }
  return { eventId: game.eventId, reasons: Array.from(new Set(reasons)), lines };
}

function fmtNumber(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(Number(value)) ? 'N/A' : String(value);
}

function fmtPercent(value: number | null | undefined): string {
  const n = finiteNumber(value);
  return n === null ? 'N/A' : `${Math.round(n * 100)}%`;
}

function formatForm(record: MorningRecord): string {
  const form = record.keyNumbers.form;
  const side = (f: MorningRecord['keyNumbers']['form']['home']): string =>
    f.wins !== null || f.losses !== null
      ? `${f.wins ?? 0}-${f.losses ?? 0} (${f.sampleCount ?? 0}g, avgMargin ${fmtNumber(f.avgMargin)})`
      : 'N/A';
  return `home ${side(form.home)}; away ${side(form.away)}`;
}

function formatKeyNumbers(record: MorningRecord): string {
  const k = record.keyNumbers;
  const price = k.fanDuelPrice;
  const injuries = `home[${k.injuries.home.join(', ') || 'none'}] away[${k.injuries.away.join(', ') || 'none'}]`;
  const weather = k.weather.source === 'unavailable'
    ? 'N/A'
    : `${k.weather.condition ?? 'N/A'}, ${fmtNumber(k.weather.tempC)}C, wind ${fmtNumber(k.weather.windKph)}kph, precip ${fmtNumber(k.weather.precipProb)}, dome=${k.weather.domeClosed ?? 'N/A'}`;
  return [
    `FanDuel(${price.book}): spread ${fmtNumber(price.spreadHome)}/${fmtNumber(price.spreadAway)}, total ${fmtNumber(price.total)}, ML ${fmtNumber(price.mlHome)}/${fmtNumber(price.mlAway)}`,
    `spread=${fmtNumber(k.spread)}`,
    `total=${fmtNumber(k.total)}`,
    `injuries: ${injuries}`,
    `ratings: home=${fmtNumber(k.ratings.home)} away=${fmtNumber(k.ratings.away)}`,
    `form: ${formatForm(record)}`,
    `weather: ${weather}`
  ].join(' | ');
}

function formatMorningLine(game: AfternoonSlateGame, delta: AfternoonGameDelta | null): string {
  const record = game.morningRecord;
  const teams = `${game.awayTeam} @ ${game.homeTeam}`;
  const start = game.commenceTime || record?.commenceTime || 'TBD';
  const rowsPart = game.rows ? ` | rows=${game.rows}` : '';
  if (!record) {
    return `GAME ${game.eventId} | ${teams} | start=${start}${rowsPart} | morning: unavailable | key: unavailable | moved=${delta ? 'true' : 'false'}`;
  }
  const verdictLabel = record.verdict.side === 'pass'
    ? 'PASS'
    : `${record.verdict.side.toUpperCase()}${record.verdict.likelyWinner ? ` (${record.verdict.likelyWinner})` : ''}`;
  const moved = delta && delta.reasons.length > 0;
  const criticNote = record.critic_agreed === false
    ? ` | critic: DISSENT${record.critic_reason ? ` (${record.critic_reason})` : ''}`
    : record.critic_agreed === true
      ? ' | critic: agreed'
      : record.critic_reason
        ? ` | critic: unavailable (${record.critic_reason})`
        : '';
  return `GAME ${record.eventId} | ${teams} | start=${start}${rowsPart} | morning: ${verdictLabel} conf=${fmtPercent(record.confidence)} | ${formatKeyNumbers(record)} | moved=${moved ? 'true' : 'false'}${criticNote}`;
}

export function buildAfternoonPrompt(input: {
  asOf?: string;
  games: AfternoonSlateGame[];
  legacyPromptChars?: number;
}): AfternoonPromptBuildResult {
  const games = input.games;
  const deltas: AfternoonGameDelta[] = [];
  const movedGames: string[] = [];
  const lines: string[] = [];

  for (const game of games) {
    let delta: AfternoonGameDelta | null = null;
    if (game.morningRecord && game.current) {
      delta = describeDelta(game, game.current);
      if (delta.reasons.length > 0) {
        deltas.push(delta);
        movedGames.push(game.eventId);
      }
    }
    lines.push(formatMorningLine(game, delta));
  }

  const deltaBlocks = deltas.map((d) => `DELTA ${d.eventId}: ${d.lines.join(' || ')}`);
  const prompt = [
    `[AFTERNOON MORNING BASE | asOf=${input.asOf ?? new Date().toISOString()} | games=${games.length} | moved=${movedGames.length}]`,
    ...lines,
    '',
    'Tools: the full morning record, the raw snapshot, the line history, and the game detail are one query away with the tools you already have (for example get_game_context, duelodds_supabase_lookup, get_market_movement, get_injury_and_roster_delta). Use those tools to pull the full detail for any game you intend to put in a parlay or mention in the verdict. No game was removed from this list for lack of a change.',
    ...(deltaBlocks.length > 0 ? ['', '[MOVED GAMES — DELTA SINCE MORNING RECORD]', ...deltaBlocks] : [])
  ].join('\n');

  return {
    prompt,
    promptChars: prompt.length,
    gamesIncluded: games.length,
    movedGames,
    deltas
  };
}

function currentSnapshotFromContextRow(row: ValidatedEventContextRow): AfternoonCurrentSnapshot | null {
  const sections = row.sections;
  if (!sections) return null;
  const game = sections.game;
  const oddsRows = Array.isArray(sections.odds) ? sections.odds : [];
  const fanduel = oddsRows.find((o) => String(o.book || '').toLowerCase() === 'fanduel');
  const latestOdds = fanduel ?? oddsRows[oddsRows.length - 1];
  const weather = sections.weather;
  const homeInjuries: string[] = [];
  const awayInjuries: string[] = [];
  for (const inj of sections.injuries ?? []) {
    const name = `${inj.player_name}${inj.status ? ` (${inj.status}${inj.reason ? `: ${inj.reason}` : ''})` : ''}`;
    if (inj.team_id === game.home_team_id) homeInjuries.push(name);
    else if (inj.team_id === game.away_team_id) awayInjuries.push(name);
  }
  const form = sections.form ?? [];
  const avgMargin = (teamId: string): number | null => {
    const rows = form.filter((f) => f.team_id === teamId);
    if (rows.length === 0) return null;
    const total = rows.reduce((sum, f) => sum + (Number.isFinite(Number(f.margin)) ? Number(f.margin) : 0), 0);
    return Math.round((total / rows.length) * 100) / 100;
  };
  const raw = (row as any).sections?.public_money ?? (row as any).sections?.publicMoney ?? null;
  return {
    odds: latestOdds
      ? {
          book: latestOdds.book,
          spreadHome: finiteNumber(latestOdds.spread_home),
          total: finiteNumber(latestOdds.total),
          mlHome: finiteNumber(latestOdds.ml_home),
          mlAway: finiteNumber(latestOdds.ml_away)
        }
      : undefined,
    injuries: sections.injuries ? { home: homeInjuries, away: awayInjuries } : null,
    ratings: {
      home: avgMargin(game.home_team_id),
      away: avgMargin(game.away_team_id)
    },
    weather: weather
      ? {
          condition: weather.condition,
          tempC: finiteNumber(weather.temp_c),
          windKph: finiteNumber(weather.wind_kph),
          precipProb: finiteNumber(weather.precip_prob),
          domeClosed: weather.dome_closed
        }
      : null,
    publicMoney: raw && typeof raw === 'object'
      ? { homePercent: finiteNumber(raw.homePercent ?? raw.home_percent), awayPercent: finiteNumber(raw.awayPercent ?? raw.away_percent) }
      : null
  };
}

/**
 * Builds the afternoon prompt from the priced slate rows plus the stored morning records.
 * Only games with a FanDuel line and a fresh snapshot stay in the seat scope; delta blocks
 * are only emitted for moved games.
 */
export function buildAfternoonPromptFromContext(input: {
  storeRead: Extract<GameContextStoreReadResult, { status: 'ok' }>;
  morningRecords: Map<string, MorningRecord> | Record<string, MorningRecord>;
  asOf?: string;
  /** Live board lines; supplies the R# row mappings the compact prompt must keep. */
  boardData?: string;
}): AfternoonPromptBuildResult {
  const records = input.morningRecords instanceof Map
    ? input.morningRecords
    : new Map(Object.entries(input.morningRecords));
  const rowsByEvent = input.boardData ? rowsFromBoardData(input.boardData) : new Map<string, string>();
  const games: AfternoonSlateGame[] = input.storeRead.results
    .filter(isAfternoonScopeEligible)
    .map((row) => {
      const record = records.get(row.event_id) ?? null;
      const sections = row.sections;
      const rows = rowsByEvent.get(row.event_id);
      return {
        eventId: row.event_id,
        gameDate: sections?.game.game_date ?? row.game_date,
        sport: sections?.game.sport ?? row.sport,
        homeTeam: sections?.game.home_team ?? record?.homeTeam ?? '',
        awayTeam: sections?.game.away_team ?? record?.awayTeam ?? '',
        commenceTime: sections?.game.scheduled_start ?? record?.commenceTime ?? '',
        ...(rows ? { rows } : {}),
        morningRecord: record,
        current: currentSnapshotFromContextRow(row)
      };
    });
  const built = buildAfternoonPrompt({ asOf: input.asOf ?? input.storeRead.asOf, games });
  return {
    ...built,
    promptChars: built.prompt.length
  };
}

export async function fetchAfternoonMorningRecords(
  cfg: SupabaseConfig,
  opts: {
    date?: string;
    eventIds?: string[];
    fetchFn?: typeof fetch;
    signal?: AbortSignal;
  } = {}
): Promise<Map<string, MorningRecord>> {
  const filters: string[] = [];
  if (opts.eventIds && opts.eventIds.length > 0) {
    const ids = opts.eventIds.map((id) => encodeURIComponent(String(id))).join(',');
    filters.push(`event_id=in.(${ids})`);
  }
  if (opts.date) filters.push(`game_date=eq.${encodeURIComponent(opts.date)}`);
  if (filters.length === 0) return new Map();
  const select = 'event_id,game_date,sport,home_team,away_team,commence_time,status,schema_version,side,likely_winner,win_prob_home,win_prob_away,fair_spread,fair_total,total_lean,proj_margin,proj_total,confidence,reasons,arguments,data_as_of,workflow_id,odds_snapshot,weather_snapshot,judged_at,model_snapshot';
  const path = `game_judgments?${[...filters, `select=${select}`].join('&')}`;
  const rows = await querySupabase(cfg, path, { method: 'GET', headers: { Prefer: 'return=representation' } }, opts.fetchFn ?? fetch, opts.signal);
  const wanted = opts.eventIds && opts.eventIds.length > 0 ? new Set(opts.eventIds) : null;
  const map = new Map<string, MorningRecord>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const eventId = String(row?.event_id ?? '').trim();
    if (!eventId || (wanted && !wanted.has(eventId))) continue;
    if (row?.status === 'awaiting_lines' && row?.side === undefined && !row?.model_snapshot?.morning_record) continue;
    const record = morningRecordFromJudgmentRow(row);
    if (record) map.set(eventId, record);
  }
  return map;
}

const FULL_DETAIL_TOOLS = new Set([
  'get_game_context',
  'read_game_context_v1',
  'duelodds_supabase_lookup',
  'get_injury_and_roster_delta',
  'get_market_movement',
  'get_team_form',
  'get_game_weather'
]);

function safeParsePrompt(raw: unknown): Record<string, any> {
  if (raw && typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function fieldsForCall(tool: string, params: Record<string, any>): string[] {
  const fields = new Set<string>();
  const add = (s: unknown) => {
    if (typeof s === 'string' && s.trim()) fields.add(s.trim());
  };
  add(params.table);
  add(params.section);
  add(params.market_type);
  add(params.field);
  if (Array.isArray(params.fields)) params.fields.forEach(add);
  if (Array.isArray(params.select)) params.select.forEach(add);
  if (Array.isArray(params.include)) params.include.forEach(add);
  if (fields.size === 0) {
    if (tool === 'get_game_context' || tool === 'read_game_context_v1') add('full_game_context');
    else if (tool === 'duelodds_supabase_lookup') add('supabase_lookup');
    else if (tool === 'get_market_movement') add('line_history');
    else if (tool === 'get_injury_and_roster_delta') add('injuries');
    else if (tool === 'get_team_form') add('form');
    else if (tool === 'get_game_weather') add('weather');
    else add(tool);
  }
  return Array.from(fields);
}

/**
 * Derives per-seat drill-down counts and the games/fields each seat reached for from
 * the workflow's observed tool execution events.
 */
export function buildAfternoonDrilldownMetrics(
  events: Array<Record<string, any>>,
  context: { promptCharsBefore: number; promptCharsAfter: number; slateGames?: number; gamesIncluded: number; movedGames: string[] }
): AfternoonDrilldownMetrics {
  const callsBySeat: Record<string, number> = {};
  const gamesBySeat: Record<string, Set<string>> = {};
  const fields = new Set<string>();
  let totalCalls = 0;
  for (const ev of events) {
    const tool = typeof ev?.tool === 'string' ? ev.tool : '';
    if (!tool) continue;
    const seat = String(ev?.agentRole ?? ev?.seat ?? 'unknown').trim() || 'unknown';
    const params = safeParsePrompt(ev?.prompt);
    totalCalls += 1;
    callsBySeat[seat] = (callsBySeat[seat] ?? 0) + 1;
    for (const f of fieldsForCall(tool, params)) fields.add(f);
    if (FULL_DETAIL_TOOLS.has(tool)) {
      const eventId = String(params.game_id ?? params.p_game_id ?? params.eventId ?? params.event_id ?? params.id ?? '').trim();
      if (eventId) {
        if (!gamesBySeat[seat]) gamesBySeat[seat] = new Set<string>();
        gamesBySeat[seat].add(eventId);
      }
    }
  }
  const gamesWithFullDetailBySeat: Record<string, string[]> = {};
  const union = new Set<string>();
  for (const [seat, ids] of Object.entries(gamesBySeat)) {
    gamesWithFullDetailBySeat[seat] = Array.from(ids).sort();
    for (const id of ids) union.add(id);
  }
  return {
    promptCharsBefore: context.promptCharsBefore,
    promptCharsAfter: context.promptCharsAfter,
    slateGames: context.slateGames ?? context.gamesIncluded,
    gamesIncluded: context.gamesIncluded,
    movedGames: context.movedGames,
    drilldownCallsTotal: totalCalls,
    drilldownCallsBySeat: callsBySeat,
    gamesWithFullDetailBySeat,
    gamesWithFullDetail: Array.from(union).sort(),
    drilldownFieldsReached: Array.from(fields).sort()
  };
}
