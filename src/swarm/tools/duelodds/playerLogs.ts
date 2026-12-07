/**
 * Shared types plus player game-log fetching, indexing and aggregation.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import { matchTeamByLabel } from '../injuryAttribution.ts';

export type HealthBalanceClassification =
  | 'home_advantage'
  | 'away_advantage'
  | 'conditional_home_advantage'
  | 'conditional_away_advantage'
  | 'uncertain_questionable'
  | 'symmetric';

export interface InjuryHealthSummaryResult {
  balance: HealthBalanceClassification;
  label: string;
  homeTeam: string;
  awayTeam: string;
  homeOut: number;
  homeQ: number;
  awayOut: number;
  awayQ: number;
  homeOutImpact?: number;
  awayOutImpact?: number;
  homeQImpact?: number;
  awayQImpact?: number;
  tier1QuestionablePlayers?: string[];
  line: string;
}

export interface PlayerGameLogRow {
  player_id?: string | number | null;
  player_name?: string | null;
  name?: string | null;
  team_abbr?: string | null;
  team?: string | null;
  team_name?: string | null;
  team_id?: string | number | null;
  position?: string | null;
  pos?: string | null;
  sport?: string | null;
  league?: string | null;
  minutes?: number | string | null;
  min?: number | string | null;
  mpg?: number | string | null;
  avg_minutes?: number | string | null;
  points?: number | string | null;
  pts?: number | string | null;
  ppg?: number | string | null;
  avg_points?: number | string | null;
  toi?: number | string | null;
  time_on_ice?: number | string | null;
  toi_minutes?: number | string | null;
  avg_toi?: number | string | null;
  goals?: number | string | null;
  assists?: number | string | null;
  pass_attempts?: number | string | null;
  passing_attempts?: number | string | null;
  pass_att?: number | string | null;
  attempts?: number | string | null;
  rush_attempts?: number | string | null;
  rushing_attempts?: number | string | null;
  targets?: number | string | null;
  receptions?: number | string | null;
  games_started?: number | string | null;
  goalie_starts?: number | string | null;
  starts?: number | string | null;
  started?: boolean | number | null;
  snap_pct?: number | string | null;
  snaps?: number | string | null;
  is_starter?: boolean | null;
  starter?: boolean | null;
  source?: string | null;
  experience_years?: number | string | null;
  depth_rank?: number | string | null;
  depth_chart_order?: number | string | null;
  impact_tier?: number | null;
  impact_weight?: number | null;
  stats?: Record<string, any> | string | null;
}

export type NormalizedInjurySport = 'nba' | 'nhl' | 'nfl' | 'ncaaf' | 'other';

export function normalizeInjurySport(sportHint?: string, gameId?: string): NormalizedInjurySport {
  const scope = `${sportHint || ''} ${gameId || ''}`.toLowerCase();
  if (/(?:^|\s)(?:ncaab|college-basketball|college_basketball|basketball_ncaab|basketball_wncaab|womens-college)|^ncaab-/.test(scope)) return 'other';
  if (/(?:^|\s)(?:ncaaf|college-football|college_football|americanfootball_ncaaf)|^(?:ncaaf|college-football)-/.test(scope)) return 'ncaaf';
  if (/(?:^|\s)(?:nba|basketball_nba)(?:[\s_-]|$)/.test(scope)) return 'nba';
  if (/(?:^|\s)(?:nhl|icehockey_nhl)(?:[\s_-]|$)/.test(scope)) return 'nhl';
  if (/(?:^|\s)(?:nfl|americanfootball_nfl)(?:[\s_-]|$)/.test(scope)) return 'nfl';
  return 'other';
}

export function parseNumericStat(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    // Handle MM:SS time-on-ice / minutes strings (e.g. "19:30" -> 19.5)
    const mmss = trimmed.match(/^(\d+):(\d{2})$/);
    if (mmss) {
      return Number(mmss[1]) + Number(mmss[2]) / 60;
    }
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function normalizePlayerNameKey(raw: unknown): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/['’.]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface AggregatedPlayerLogStats {
  playerKey: string;
  playerId?: string;
  playerName: string;
  teamKeys: Set<string>;
  position: string;
  games: number;
  mpg: number | null;
  ppg: number | null;
  pra: number | null;
  toi: number | null;
  avgTargets: number | null;
  avgRushAttempts: number | null;
  totalPoints: number;
  totalPassAttempts: number;
  totalTouches: number;
  starts: number;
  snapPct: number | null;
  isStarter: boolean;
  depthChartOrder: number | null;
  hasSeasonStats?: boolean;
  seasonGamesPlayed?: number;
  hasDepthChart?: boolean;
  hasRosterMeta?: boolean;
  hasExplicitBoxscore?: boolean;
  boxscoreGames?: number;
  experienceYears?: number | null;
  zeroUsageOnly?: boolean;
}

export interface TeamLogIndex {
  hasLogs: boolean;
  distinctGameDates: Set<string>;
  hasDepthChart: boolean;
  hasSeasonStats: boolean;
  hasRosterMeta: boolean;
  hasDatedLogs: boolean;
  loggedPlayerCount: number;
  hasSufficientCoverage: boolean;
  canProveUnloggedDepth: boolean;
  playersByName: Map<string, AggregatedPlayerLogStats>;
  playersById: Map<string, AggregatedPlayerLogStats>;
  topPasserKey?: string;
  topGoalieKey?: string;
  top4ScorerKeys: Set<string>;
  top3RotationKeys: Set<string>;
}

export function isSeasonStatsSource(sourceRaw: unknown): boolean {
  const src = String(sourceRaw || '').trim().toLowerCase();
  return src === 'nhl_club_stats' || src === 'espn_season_stats' || src === 'season_stats';
}

export function isDepthChartSource(sourceRaw: unknown): boolean {
  const src = String(sourceRaw || '').trim().toLowerCase();
  return src === 'espn_depthchart' || src === 'depth_chart' || src === 'depthchart';
}

export function isRosterMetaSource(sourceRaw: unknown): boolean {
  const src = String(sourceRaw || '').trim().toLowerCase();
  return src === 'espn_roster_meta' || src === 'nhl_roster_meta';
}

export const NFL_OL_POSITIONS = new Set(['LT', 'RT', 'OT', 'T', 'LG', 'RG', 'G', 'OG', 'C']);

function normalizeLogGameDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
  return isoMatch?.[1] ?? trimmed;
}

const MODULE_PLAYER_LOGS_CACHE = new Map<string, { expiresAt: number; promise: Promise<PlayerGameLogRow[]> }>();
const PLAYER_LOGS_CACHE_TTL_MS = 60_000;

export async function fetchBatchedPlayerGameLogs(
  envInput?: Record<string, string | undefined>,
  fetchFn?: typeof fetch,
  runCache?: Map<string, Promise<PlayerGameLogRow[]>>
): Promise<PlayerGameLogRow[]> {
  const procEnv = typeof process !== 'undefined' ? process.env : {};
  const env = envInput || procEnv;
  const supabaseUrl = (env.SUPABASE_URL || (!fetchFn ? procEnv.SUPABASE_URL : '') || '').trim().replace(/\/+$/, '');
  const explicitServiceKey = (env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY || '').trim();
  const runtimeFallbackKey = !fetchFn
    ? (
        procEnv.SUPABASE_SERVICE_ROLE_KEY ||
        procEnv.SUPABASE_SERVICE_KEY ||
        env.SUPABASE_ANON_KEY ||
        env.SUPABASE_PUBLISHABLE_KEY ||
        procEnv.SUPABASE_ANON_KEY ||
        ''
      ).trim()
    : '';
  const apiKey = explicitServiceKey || runtimeFallbackKey;
  if (!supabaseUrl || !apiKey) return [];

  const cacheKey = `${supabaseUrl}::player_game_logs`;
  const cachedRun = runCache?.get(cacheKey);
  if (cachedRun) {
    return cachedRun;
  }

  const useModuleCache = !fetchFn;
  if (useModuleCache) {
    const cached = MODULE_PLAYER_LOGS_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.promise;
    }
  }

  const execFetch = fetchFn || globalThis.fetch;
  if (typeof execFetch !== 'function') return [];

  const loader = (async (): Promise<PlayerGameLogRow[]> => {
    const headers = {
      apikey: apiKey,
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json'
    };
    const urls = [
      `${supabaseUrl}/rest/v1/player_game_logs?order=game_date.desc&limit=2500`,
      `${supabaseUrl}/rest/v1/player_game_logs?order=created_at.desc&limit=2500`,
      `${supabaseUrl}/rest/v1/player_game_logs?limit=2500`
    ];
    for (const url of urls) {
      try {
        const res = await execFetch(url, { method: 'GET', headers });
        if (!res.ok) continue;
        const json = await res.json();
        if (Array.isArray(json)) return json as PlayerGameLogRow[];
        return [];
      } catch {
        // Fall back gracefully when logs table is unavailable or unreachable
      }
    }
    return [];
  })();

  if (runCache) {
    runCache.set(cacheKey, loader);
  }
  if (useModuleCache) {
    MODULE_PLAYER_LOGS_CACHE.set(cacheKey, { expiresAt: Date.now() + PLAYER_LOGS_CACHE_TTL_MS, promise: loader });
  }
  return loader;
}

export function extractPlayerIdKeys(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const s = String(raw).trim().toLowerCase();
  if (!s) return [];
  const keys = new Set<string>([s]);
  // Normalize raw ESPN numeric player_id (e.g. "espn-4065648" -> "4065648")
  const numMatch = s.match(/(?:^|[^0-9])(\d{4,12})$/);
  if (numMatch?.[1]) keys.add(numMatch[1]);
  return Array.from(keys);
}

function parseStatsObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, any>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, any>;
    } catch {
      // ignore malformed JSON
    }
  }
  return {};
}

export function buildTeamLogIndex(
  logs: PlayerGameLogRow[],
  targetTeamLabels: string[],
  sportHint: string,
  targetPlayerIds?: string[]
): TeamLogIndex {
  const targetSport = normalizeInjurySport(sportHint);
  const targetTokens = new Set<string>();
  for (const lbl of targetTeamLabels) {
    const clean = String(lbl || '').trim().toLowerCase();
    if (!clean) continue;
    targetTokens.add(clean);
    const matched = matchTeamByLabel(lbl, sportHint);
    if (matched) {
      targetTokens.add(matched.abbr.toLowerCase());
      targetTokens.add(matched.name.toLowerCase());
    }
  }

  const targetPidSet = new Set<string>();
  for (const pid of targetPlayerIds || []) {
    for (const k of extractPlayerIdKeys(pid)) targetPidSet.add(k);
  }

  const acc = new Map<
    string,
    {
      playerId?: string;
      playerName: string;
      teamKeys: Set<string>;
      position: string;
      games: number;
      minSum: number;
      minCnt: number;
      ptsSum: number;
      ptsCnt: number;
      praSum: number;
      praCnt: number;
      toiSum: number;
      toiCnt: number;
      targetsSum: number;
      targetsCnt: number;
      rushAttSum: number;
      rushAttCnt: number;
      totalPoints: number;
      totalPassAttempts: number;
      totalTouches: number;
      starts: number;
      snapMax: number | null;
      isStarter: boolean;
      depthChartOrder: number | null;
      hasSeasonStats: boolean;
      seasonGamesPlayed: number;
      hasDepthChart: boolean;
      hasRosterMeta: boolean;
      hasExplicitBoxscore: boolean;
      boxscoreGames: number;
      experienceYears: number | null;
      zeroUsageRows: number;
    }
  >();

  let matchedAnyRow = false;
  let matchedRowCount = 0;
  const distinctGameDates = new Set<string>();
  let teamHasDepthChart = false;
  let teamHasSeasonStats = false;
  let teamHasRosterMeta = false;

  for (const row of logs) {
    if (!row || typeof row !== 'object') continue;
    const rowSportRaw = row.sport || row.league;
    if (rowSportRaw && targetSport !== 'other') {
      const rowSport = normalizeInjurySport(String(rowSportRaw));
      if (rowSport !== 'other' && rowSport !== targetSport) continue;
    }

    const pidRaw = row.player_id !== undefined && row.player_id !== null ? String(row.player_id).trim() : '';
    const pidKeys = extractPlayerIdKeys(pidRaw);
    const pidMatchesTarget = targetPidSet.size > 0 && pidKeys.some((k) => targetPidSet.has(k));

    const rawTeamVals = [row.team_abbr, row.team, row.team_name, row.team_id !== undefined && row.team_id !== null ? String(row.team_id) : '']
      .map((v) => String(v || '').trim())
      .filter(Boolean);
    if (!pidMatchesTarget && targetTokens.size > 0 && rawTeamVals.length > 0) {
      const teamMatches = rawTeamVals.some((tv) => {
        const lower = tv.toLowerCase();
        if (targetTokens.has(lower)) return true;
        const m = matchTeamByLabel(tv, sportHint);
        return Boolean(m && (targetTokens.has(m.abbr.toLowerCase()) || targetTokens.has(m.name.toLowerCase())));
      });
      if (!teamMatches) continue;
    }

    const stObj = parseStatsObject(row.stats);
    const nameRaw = String(row.player_name || row.name || stObj.player_name || '').trim();
    const key = normalizePlayerNameKey(nameRaw) || pidRaw.toLowerCase();
    if (!key) continue;

    matchedAnyRow = true;
    matchedRowCount += 1;

    const rowSource = (row as any).source ?? stObj.source;
    const rowIsSeasonStats = isSeasonStatsSource(rowSource);
    const rowIsDepthChart = isDepthChartSource(rowSource);
    const rowIsRosterMeta = isRosterMetaSource(rowSource);
    const rowIsBoxscore = !rowIsSeasonStats && !rowIsDepthChart && !rowIsRosterMeta;
    if (rowIsSeasonStats) teamHasSeasonStats = true;
    if (rowIsDepthChart) teamHasDepthChart = true;
    if (rowIsRosterMeta) teamHasRosterMeta = true;

    const rawDate = (row as any).game_date ?? (row as any).date ?? stObj.game_date;
    const normDate = normalizeLogGameDate(rawDate);
    if (normDate && rowIsBoxscore) {
      distinctGameDates.add(normDate);
    }

    const rowPos = String(row.position || row.pos || stObj.position || stObj.pos || '').trim().toUpperCase();
    let entry = acc.get(key);
    if (!entry) {
      entry = {
        ...(pidRaw ? { playerId: pidRaw } : {}),
        playerName: nameRaw || pidRaw,
        teamKeys: new Set<string>(),
        position: rowPos,
        games: 0,
        minSum: 0,
        minCnt: 0,
        ptsSum: 0,
        ptsCnt: 0,
        praSum: 0,
        praCnt: 0,
        toiSum: 0,
        toiCnt: 0,
        targetsSum: 0,
        targetsCnt: 0,
        rushAttSum: 0,
        rushAttCnt: 0,
        totalPoints: 0,
        totalPassAttempts: 0,
        totalTouches: 0,
        starts: 0,
        snapMax: null,
        isStarter: false,
        depthChartOrder: null,
        hasSeasonStats: false,
        seasonGamesPlayed: 0,
        hasDepthChart: false,
        hasRosterMeta: false,
        hasExplicitBoxscore: false,
        boxscoreGames: 0,
        experienceYears: null,
        zeroUsageRows: 0
      };
      acc.set(key, entry);
    }
    if (rowIsSeasonStats) entry.hasSeasonStats = true;
    if (rowIsDepthChart) entry.hasDepthChart = true;
    if (rowIsRosterMeta) entry.hasRosterMeta = true;
    if (rowIsBoxscore && String(rowSource || '').trim().toLowerCase() === 'espn_boxscore') {
      entry.hasExplicitBoxscore = true;
    }
    const expVal = parseNumericStat((row as any).experience_years ?? stObj.experience_years);
    if (expVal !== null) {
      entry.experienceYears = entry.experienceYears === null ? expVal : Math.max(entry.experienceYears, expVal);
    }
    for (const tv of rawTeamVals) entry.teamKeys.add(tv.toLowerCase());
    if (!entry.position && rowPos) {
      entry.position = rowPos;
    }
    const gamesPlayedVal = parseNumericStat((row as any).games_played ?? (row as any).gp ?? stObj.games_played ?? stObj.gp);
    if (rowIsSeasonStats && gamesPlayedVal !== null) {
      entry.seasonGamesPlayed = Math.max(entry.seasonGamesPlayed, gamesPlayedVal);
    }
    entry.games += rowIsSeasonStats && gamesPlayedVal !== null && gamesPlayedVal > 1 ? gamesPlayedVal : (rowIsRosterMeta ? 0 : 1);

    const minVal = parseNumericStat(row.mpg ?? row.avg_minutes ?? row.minutes ?? row.min ?? stObj.mpg ?? stObj.avg_minutes ?? stObj.minutes ?? stObj.min);
    if (minVal !== null && minVal > 0) {
      entry.minSum += minVal;
      entry.minCnt += 1;
    }
    const ptsVal = parseNumericStat(row.ppg ?? row.avg_points ?? (row as any).points_per_game ?? row.points ?? row.pts ?? stObj.ppg ?? stObj.avg_points ?? stObj.points_per_game ?? stObj.points ?? stObj.pts);
    const rebVal = parseNumericStat((row as any).rpg ?? (row as any).avg_rebounds ?? (row as any).rebounds ?? (row as any).reb ?? stObj.rpg ?? stObj.avg_rebounds ?? stObj.rebounds ?? stObj.reb);
    const explicitPra = parseNumericStat((row as any).avg_pra ?? (row as any).pra ?? stObj.avg_pra ?? stObj.pra);
    const goalsVal = parseNumericStat(row.goals ?? stObj.goals ?? stObj.g);
    const assistsVal = parseNumericStat(row.assists ?? (row as any).apg ?? (row as any).avg_assists ?? (row as any).ast ?? stObj.assists ?? stObj.apg ?? stObj.avg_assists ?? stObj.ast ?? stObj.a);
    if (ptsVal !== null) {
      if (rowIsSeasonStats && targetSport === 'nhl' && gamesPlayedVal !== null && gamesPlayedVal >= 5 && ptsVal > 5) {
        // NHL season totals (e.g. 95 points in 70 GP) -> compute per-game average while keeping totalPoints
        entry.ptsSum += ptsVal / gamesPlayedVal;
        entry.ptsCnt += 1;
        entry.totalPoints += ptsVal;
      } else {
        entry.ptsSum += ptsVal;
        entry.ptsCnt += 1;
        entry.totalPoints += ptsVal;
      }
    } else if (goalsVal !== null || assistsVal !== null) {
      const comb = (goalsVal ?? 0) + (assistsVal ?? 0);
      if (rowIsSeasonStats && gamesPlayedVal !== null && gamesPlayedVal >= 5 && comb > 5) {
        entry.ptsSum += comb / gamesPlayedVal;
        entry.ptsCnt += 1;
      } else {
        entry.ptsSum += comb;
        entry.ptsCnt += 1;
      }
      entry.totalPoints += comb;
    }
    if (explicitPra !== null) {
      entry.praSum += explicitPra;
      entry.praCnt += 1;
    } else if (ptsVal !== null && (rebVal !== null || (targetSport === 'nba' && assistsVal !== null))) {
      entry.praSum += ptsVal + (rebVal ?? 0) + (assistsVal ?? 0);
      entry.praCnt += 1;
    }

    const rawToiSec = parseNumericStat((row as any).toi_seconds ?? stObj.toi_seconds);
    const toiVal =
      parseNumericStat(
        row.avg_toi ??
        (row as any).avg_toi_minutes ??
        (row as any).toi_per_game ??
        (row as any).time_on_ice_per_game ??
        row.toi_minutes ??
        row.toi ??
        row.time_on_ice ??
        stObj.avg_toi ??
        stObj.toi_per_game ??
        stObj.toi ??
        stObj.time_on_ice ??
        stObj.toi_minutes
      ) ?? (rawToiSec !== null ? rawToiSec / 60 : null);
    if (toiVal !== null && toiVal > 0) {
      entry.toiSum += toiVal;
      entry.toiCnt += 1;
    }

    const passAtt = parseNumericStat(row.pass_attempts ?? row.passing_attempts ?? row.pass_att ?? row.attempts ?? stObj.pass_attempts ?? stObj.pass_att);
    if (passAtt !== null) entry.totalPassAttempts += passAtt;

    const rawRushAtt = parseNumericStat(row.rush_attempts ?? row.rushing_attempts ?? stObj.rush_attempts ?? stObj.rush_att);
    const rawTargets = parseNumericStat(row.targets ?? stObj.targets);
    const rushAtt = rawRushAtt ?? 0;
    const targets = rawTargets ?? 0;
    const rec = parseNumericStat(row.receptions ?? stObj.receptions ?? stObj.rec) ?? 0;
    entry.totalTouches += rushAtt + Math.max(targets, rec);
    if (rawTargets !== null) {
      entry.targetsSum += rowIsSeasonStats && gamesPlayedVal !== null && gamesPlayedVal >= 5 && rawTargets > 20 ? rawTargets / gamesPlayedVal : rawTargets;
      entry.targetsCnt += 1;
    }
    if (rawRushAtt !== null) {
      entry.rushAttSum += rowIsSeasonStats && gamesPlayedVal !== null && gamesPlayedVal >= 5 && rawRushAtt > 25 ? rawRushAtt / gamesPlayedVal : rawRushAtt;
      entry.rushAttCnt += 1;
    }

    const startsNum = parseNumericStat(
      row.goalie_starts ??
      row.games_started ??
      row.starts ??
      stObj.goalie_starts ??
      stObj.games_started ??
      stObj.starts
    );
    if (startsNum !== null) entry.starts += startsNum;
    else if (row.started === true || row.started === 1 || stObj.started === true || stObj.started === 1) entry.starts += 1;

    const snapPct = parseNumericStat(row.snap_pct ?? stObj.snap_pct);
    if (snapPct !== null) {
      entry.snapMax = entry.snapMax === null ? snapPct : Math.max(entry.snapMax, snapPct);
    }
    const depthOrd = parseNumericStat(row.depth_chart_order ?? row.depth_rank ?? stObj.depth_chart_order ?? stObj.depth_rank);
    if (row.is_starter === true || row.starter === true || stObj.is_starter === true || stObj.starter === true || depthOrd === 1) {
      entry.isStarter = true;
    }
    if (depthOrd !== null) {
      entry.depthChartOrder = entry.depthChartOrder === null ? depthOrd : Math.min(entry.depthChartOrder, depthOrd);
      teamHasDepthChart = true;
    }
    const isZeroUsageRow =
      !rowIsDepthChart &&
      !rowIsSeasonStats &&
      !rowIsRosterMeta &&
      ((minVal === 0 && (toiVal === null || toiVal === 0)) || (toiVal === 0 && (minVal === null || minVal === 0))) &&
      (ptsVal === null || ptsVal === 0) &&
      rushAtt === 0 &&
      targets === 0 &&
      (passAtt === null || passAtt === 0) &&
      (startsNum === null || startsNum === 0) &&
      (snapPct === null || snapPct === 0);
    if (isZeroUsageRow) {
      entry.zeroUsageRows += 1;
    } else if (rowIsBoxscore) {
      entry.boxscoreGames += 1;
    }
  }

  const playersByName = new Map<string, AggregatedPlayerLogStats>();
  const playersById = new Map<string, AggregatedPlayerLogStats>();
  const allStats: AggregatedPlayerLogStats[] = [];

  for (const [key, e] of acc.entries()) {
    const zeroUsageOnly =
      e.zeroUsageRows > 0 &&
      e.minCnt === 0 &&
      e.toiCnt === 0 &&
      e.totalPoints === 0 &&
      e.ptsSum === 0 &&
      e.praSum === 0 &&
      e.totalTouches === 0 &&
      e.totalPassAttempts === 0 &&
      e.starts === 0 &&
      (e.snapMax === null || e.snapMax === 0) &&
      !e.hasDepthChart &&
      !e.hasSeasonStats &&
      !e.hasRosterMeta;
    const agg: AggregatedPlayerLogStats = {
      playerKey: key,
      ...(e.playerId ? { playerId: e.playerId } : {}),
      playerName: e.playerName,
      teamKeys: e.teamKeys,
      position: e.position,
      games: e.games,
      mpg: e.minCnt > 0 ? e.minSum / e.minCnt : null,
      ppg: e.ptsCnt > 0 ? e.ptsSum / e.ptsCnt : null,
      pra: e.praCnt > 0 ? e.praSum / e.praCnt : null,
      toi: e.toiCnt > 0 ? e.toiSum / e.toiCnt : null,
      avgTargets: e.targetsCnt > 0 ? e.targetsSum / e.targetsCnt : null,
      avgRushAttempts: e.rushAttCnt > 0 ? e.rushAttSum / e.rushAttCnt : null,
      totalPoints: e.totalPoints,
      totalPassAttempts: e.totalPassAttempts,
      totalTouches: e.totalTouches,
      starts: e.starts,
      snapPct: e.snapMax,
      isStarter: e.isStarter,
      depthChartOrder: e.depthChartOrder,
      ...(e.hasSeasonStats ? { hasSeasonStats: true, seasonGamesPlayed: e.seasonGamesPlayed } : {}),
      ...(e.hasDepthChart ? { hasDepthChart: true } : {}),
      ...(e.hasRosterMeta ? { hasRosterMeta: true } : {}),
      ...(e.hasExplicitBoxscore ? { hasExplicitBoxscore: true } : {}),
      boxscoreGames: e.boxscoreGames,
      ...(e.experienceYears !== null ? { experienceYears: e.experienceYears } : {}),
      ...(zeroUsageOnly ? { zeroUsageOnly: true } : {})
    };
    playersByName.set(key, agg);
    if (agg.playerId) {
      for (const idKey of extractPlayerIdKeys(agg.playerId)) {
        playersById.set(idKey, agg);
      }
    }
    allStats.push(agg);
  }

  let topPasserKey: string | undefined;
  let maxPass = 0;
  for (const s of allStats) {
    if (s.totalPassAttempts > maxPass && (!s.position || s.position === 'QB')) {
      maxPass = s.totalPassAttempts;
      topPasserKey = s.playerKey;
    }
  }

  let topGoalieKey: string | undefined;
  let maxGoalieScore = 0;
  for (const s of allStats) {
    if (/^(?:G|GK|GOALIE|GOALTENDER)$/.test(s.position)) {
      const score = s.starts * 100 + (s.toi ?? 0) + s.games;
      if (score > maxGoalieScore) {
        maxGoalieScore = score;
        topGoalieKey = s.playerKey;
      }
    }
  }

  const top4ScorerKeys = new Set(
    allStats
      .filter((s) => !/^(?:G|GK|GOALIE|GOALTENDER)$/.test(s.position) && s.totalPoints > 0)
      .sort((a, b) => b.totalPoints - a.totalPoints)
      .slice(0, 4)
      .map((s) => s.playerKey)
  );

  const top3RotationKeys = new Set(
    allStats
      .filter((s) => (s.mpg ?? 0) >= 24)
      .sort((a, b) => (b.mpg ?? 0) - (a.mpg ?? 0))
      .slice(0, 3)
      .map((s) => s.playerKey)
  );

  const hasDatedLogs = distinctGameDates.size > 0;
  const loggedPlayerCount = allStats.length;
  // S2: Require >= 3 distinct game_dates OR depthchart/season_stats coverage (or undated multi-player fixture rows)
  // before treating a team's logs as sufficient for weighted Health Balance comparisons.
  const hasSufficientCoverage =
    distinctGameDates.size >= 3 ||
    teamHasDepthChart ||
    teamHasSeasonStats ||
    (!hasDatedLogs && matchedRowCount >= 2);
  // S2: Only prove an unlogged player is "depth" (0.5) when the team has >= 5 distinct logged game_dates
  // (or undated multi-player legacy fixture without source/date metadata).
  const canProveUnloggedDepth =
    distinctGameDates.size >= 5 ||
    (!hasDatedLogs && !teamHasSeasonStats && !teamHasDepthChart && !teamHasRosterMeta && loggedPlayerCount >= 2);

  return {
    hasLogs: matchedAnyRow,
    distinctGameDates,
    hasDepthChart: teamHasDepthChart,
    hasSeasonStats: teamHasSeasonStats,
    hasRosterMeta: teamHasRosterMeta,
    hasDatedLogs,
    loggedPlayerCount,
    hasSufficientCoverage,
    canProveUnloggedDepth,
    playersByName,
    playersById,
    topPasserKey,
    topGoalieKey,
    top4ScorerKeys,
    top3RotationKeys
  };
}
