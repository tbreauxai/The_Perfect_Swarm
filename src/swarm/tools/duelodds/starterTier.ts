/**
 * Starter-tier scoring used by injury and roster reports.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import { NFL_OL_POSITIONS, isDepthChartSource, isRosterMetaSource, isSeasonStatsSource, normalizeInjurySport, parseNumericStat } from './playerLogs.ts';

export interface PlayerGameLogStarterRow {
  source?: string;
  game_date?: string;
  player_id?: string | number;
  player_name?: string;
  name?: string;
  team_id?: string | number;
  team_abbr?: string;
  team?: string;
  position?: string;
  pos?: string;
  starter?: boolean;
  depth_rank?: number;
  experience_years?: number | string | null;
  minutes?: number;
  min?: number;
  mpg?: number;
  avg_minutes?: number;
  points?: number;
  ppg?: number;
  avg_points?: number;
  points_per_game?: number;
  goals?: number;
  assists?: number;
  games_played?: number;
  gp?: number;
  toi?: number | string;
  avg_toi?: number | string;
  toi_minutes?: number | string;
  snaps?: number;
  snap_pct?: number;
  games_started?: number;
  stats?: {
    source?: string;
    starter?: boolean;
    position?: string;
    pos?: string;
    depth_rank?: number;
    experience_years?: number | string | null;
    minutes?: number;
    min?: number;
    mpg?: number;
    avg_minutes?: number;
    points?: number;
    ppg?: number;
    avg_points?: number;
    points_per_game?: number;
    goals?: number;
    assists?: number;
    games_played?: number;
    gp?: number;
    toi?: number | string;
    avg_toi?: number | string;
    toi_minutes?: number | string;
    snaps?: number;
    snap_pct?: number;
    games_started?: number;
    [key: string]: unknown;
  };
}

export interface InjuryStarterTierScore {
  tier: 1 | 2 | 3;
  weight: number;
  starter: boolean;
  position?: string;
  depthRank?: number;
  source: 'espn_depthchart' | 'season_stats' | 'boxscore' | 'espn_roster_meta' | 'nhl_roster_meta';
}

function getTier1StarterWeight(positionRaw?: string, sportHint?: string): number {
  const pos = String(positionRaw || '').trim().toUpperCase();
  const sport = String(sportHint || '').trim().toLowerCase();
  if (pos === 'QB' || pos === 'QUARTERBACK') return 5.0;
  if (pos === 'LT' || pos === 'OT') return 4.0;
  if (
    pos === 'G' &&
    (sport.includes('nhl') || sport.includes('hockey'))
  ) {
    return 4.0;
  }
  if (pos === 'GOALIE' || pos === 'GOALTENDER' || pos === 'GK') return 4.0;
  return 3.0;
}

/**
 * Scores a `public.player_game_logs` row (supporting `source === "espn_depthchart"`,
 * `source === "espn_season_stats" | "nhl_club_stats" | "season_stats"`, and regular boxscore rows)
 * into a deterministic Tier 1-3 starter impact weight.
 */
export function scorePlayerGameLogStarterRow(
  row: PlayerGameLogStarterRow,
  sportHint?: string
): InjuryStarterTierScore | null {
  if (!row || typeof row !== 'object') return null;
  const stats = row.stats && typeof row.stats === 'object' ? row.stats : {};
  const src = String(row.source ?? stats.source ?? '').trim().toLowerCase();
  const rawPos = String(stats.position ?? stats.pos ?? row.position ?? row.pos ?? '').trim().toUpperCase();
  const position = rawPos || undefined;

  if (isDepthChartSource(src)) {
    const rawRank: unknown = stats.depth_rank ?? row.depth_rank;
    const depthRank = typeof rawRank === 'number' && Number.isFinite(rawRank)
      ? rawRank
      : (typeof rawRank === 'string' && /^\d+$/.test(rawRank.trim()) ? Number(rawRank.trim()) : undefined);
    const starterFlag = stats.starter === true || row.starter === true || depthRank === 1;
    const isTier1DepthPosition = Boolean(
      position &&
      (position === 'QB' ||
        position === 'QUARTERBACK' ||
        position === 'LT' ||
        position === 'OT' ||
        position === 'EDGE' ||
        position === 'DE' ||
        position === 'GOALIE' ||
        position === 'GOALTENDER' ||
        position === 'GK' ||
        (position === 'G' && (/nhl|hockey/i.test(String(sportHint || '')))))
    );
    if (starterFlag && isTier1DepthPosition) {
      return {
        tier: 1,
        weight: getTier1StarterWeight(position, sportHint),
        starter: true,
        ...(position ? { position } : {}),
        ...(depthRank !== undefined ? { depthRank } : {}),
        source: 'espn_depthchart'
      };
    }
    if (starterFlag || depthRank === 2) {
      return {
        tier: 2,
        weight: 1.5,
        starter: starterFlag,
        ...(position ? { position } : {}),
        ...(depthRank !== undefined ? { depthRank } : {}),
        source: 'espn_depthchart'
      };
    }
    return {
      tier: 3,
      weight: 0.5,
      starter: false,
      ...(position ? { position } : {}),
      ...(depthRank !== undefined ? { depthRank } : {}),
      source: 'espn_depthchart'
    };
  }

  if (isRosterMetaSource(src)) {
    const normSportMeta = normalizeInjurySport(sportHint);
    const expYears = parseNumericStat((stats as any).experience_years ?? row.experience_years);
    const gpMeta = parseNumericStat(stats.games_played ?? stats.gp ?? row.games_played ?? row.gp);
    const rawRankMeta: unknown = stats.depth_rank ?? row.depth_rank ?? (stats as any).depth_chart_order ?? (row as any).depth_chart_order;
    const depthRankMeta = parseNumericStat(rawRankMeta);
    const isFootballMeta = normSportMeta === 'nfl' || normSportMeta === 'ncaaf' || (!sportHint && src === 'espn_roster_meta');
    if (
      isFootballMeta &&
      rawPos &&
      NFL_OL_POSITIONS.has(rawPos) &&
      ((expYears !== null && expYears >= 4) || depthRankMeta === 1)
    ) {
      return {
        tier: 2,
        weight: 1.5,
        starter: depthRankMeta === 1,
        ...(position ? { position } : {}),
        ...(depthRankMeta !== null ? { depthRank: depthRankMeta } : {}),
        source: src as 'espn_roster_meta' | 'nhl_roster_meta'
      };
    }
    if (gpMeta === 0 || gpMeta === null) {
      if (expYears === 0) {
        return {
          tier: 3,
          weight: 0.5,
          starter: false,
          ...(position ? { position } : {}),
          source: src as 'espn_roster_meta' | 'nhl_roster_meta'
        };
      }
      return null;
    }
  }

  const starterFlag = stats.starter === true || row.starter === true || Number(stats.games_started ?? row.games_started ?? 0) > 0;
  const minsVal = parseNumericStat(stats.mpg ?? stats.avg_minutes ?? stats.minutes ?? stats.min ?? row.mpg ?? row.avg_minutes ?? row.minutes ?? row.min);
  const ptsVal = parseNumericStat(stats.ppg ?? stats.avg_points ?? stats.points_per_game ?? stats.points ?? row.ppg ?? row.avg_points ?? row.points_per_game ?? row.points);
  const rebVal = parseNumericStat((stats as any).rpg ?? (stats as any).avg_rebounds ?? (stats as any).rebounds ?? (stats as any).reb ?? (row as any).rpg ?? (row as any).avg_rebounds ?? (row as any).rebounds ?? (row as any).reb);
  const explicitPraVal = parseNumericStat((stats as any).avg_pra ?? (stats as any).pra ?? (row as any).avg_pra ?? (row as any).pra);
  const goalsVal = parseNumericStat(stats.goals ?? row.goals);
  const assistsVal = parseNumericStat(stats.assists ?? (stats as any).apg ?? (stats as any).avg_assists ?? (stats as any).ast ?? row.assists ?? (row as any).apg ?? (row as any).avg_assists ?? (row as any).ast);
  const gpVal = parseNumericStat(stats.games_played ?? stats.gp ?? row.games_played ?? row.gp);
  const rawToiSec = parseNumericStat((stats as any).toi_seconds ?? (row as any).toi_seconds);
  const toiVal = parseNumericStat(stats.avg_toi ?? stats.toi_minutes ?? stats.toi ?? row.avg_toi ?? row.toi_minutes ?? row.toi) ?? (rawToiSec !== null ? rawToiSec / 60 : null);
  const snapPctVal = parseNumericStat(stats.snap_pct ?? row.snap_pct);
  const snapsVal = parseNumericStat(stats.snaps ?? row.snaps);
  const targetsVal = parseNumericStat((stats as any).targets ?? (row as any).targets);
  const rushAttVal = parseNumericStat((stats as any).rush_attempts ?? (stats as any).rushing_attempts ?? (row as any).rush_attempts ?? (row as any).rushing_attempts);

  const isSeasonStats = isSeasonStatsSource(src);
  const normSport = normalizeInjurySport(sportHint);
  const praVal = explicitPraVal !== null
    ? explicitPraVal
    : (ptsVal !== null && (rebVal !== null || (normSport === 'nba' && assistsVal !== null))
      ? ptsVal + (rebVal ?? 0) + (assistsVal ?? 0)
      : null);

  if (
    !isSeasonStats &&
    !starterFlag &&
    ((minsVal === 0 && (toiVal === null || toiVal === 0)) || (toiVal === 0 && (minsVal === null || minsVal === 0))) &&
    (ptsVal === null || ptsVal === 0) &&
    (snapsVal === null || snapsVal === 0) &&
    (targetsVal === null || targetsVal === 0) &&
    (rushAttVal === null || rushAttVal === 0)
  ) {
    return null;
  }

  const hasSignal =
    starterFlag ||
    minsVal !== null ||
    ptsVal !== null ||
    goalsVal !== null ||
    assistsVal !== null ||
    toiVal !== null ||
    snapPctVal !== null ||
    snapsVal !== null ||
    targetsVal !== null ||
    rushAttVal !== null;
  if (!hasSignal) return null;

  const scoreSource: 'season_stats' | 'boxscore' = isSeasonStats ? 'season_stats' : 'boxscore';

  if (isSeasonStats) {
    // NHL season stats (nhl_club_stats)
    const isHockey = normSport === 'nhl' || src === 'nhl_club_stats';
    if (isHockey) {
      const combPts = ptsVal ?? ((goalsVal ?? 0) + (assistsVal ?? 0));
      const ptsPerGame = gpVal !== null && gpVal >= 5 && combPts > 5 ? combPts / gpVal : combPts;
      const isGoaliePos = /^(?:G|GK|GOALIE|GOALTENDER)$/.test(rawPos);
      const isDefenseman = /^(?:D|LD|RD|DEF|DEFENSE|DEFENSEMAN)$/.test(rawPos);
      const isTier1Nhl = isGoaliePos
        ? (starterFlag || (toiVal !== null && toiVal >= 45))
        : ((toiVal !== null && toiVal >= 19.5 && ptsPerGame !== null && ptsPerGame >= 0.70) ||
           (isDefenseman && toiVal !== null && toiVal >= 21.5));
      if (isTier1Nhl) {
        return {
          tier: 1,
          weight: getTier1StarterWeight(position, sportHint || 'nhl'),
          starter: true,
          ...(position ? { position } : {}),
          source: 'season_stats'
        };
      }
      if (starterFlag || (toiVal !== null && toiVal >= 13) || (ptsPerGame !== null && ptsPerGame >= 0.35)) {
        return {
          tier: 2,
          weight: 1.5,
          starter: starterFlag,
          ...(position ? { position } : {}),
          source: 'season_stats'
        };
      }
      return {
        tier: 3,
        weight: 0.5,
        starter: false,
        ...(position ? { position } : {}),
        source: 'season_stats'
      };
    }

    // NBA / NFL / general season stats (espn_season_stats)
    const isTier1NbaSeason =
      (minsVal !== null && minsVal >= 28 && ((ptsVal !== null && ptsVal >= 18) || (praVal !== null && praVal >= 28))) ||
      (minsVal !== null && minsVal >= 31);
    const isTier1Season = normSport === 'nba'
      ? isTier1NbaSeason
      : (isTier1NbaSeason ||
        (/^(?:QB|QUARTERBACK|LT|OT|EDGE|DE)$/.test(rawPos) && starterFlag) ||
        (targetsVal !== null && targetsVal >= 7) ||
        (rushAttVal !== null && rushAttVal >= 12) ||
        (toiVal !== null && toiVal >= 19.5 && ptsVal !== null && ptsVal >= 0.70) ||
        (snapPctVal !== null && snapPctVal >= 75));
    if (isTier1Season) {
      return {
        tier: 1,
        weight: getTier1StarterWeight(position, sportHint),
        starter: true,
        ...(position ? { position } : {}),
        source: 'season_stats'
      };
    }
    const isTier2Season =
      starterFlag ||
      (minsVal !== null && minsVal >= 15) ||
      (ptsVal !== null && ptsVal >= 10) ||
      (toiVal !== null && toiVal >= 13) ||
      (snapPctVal !== null && snapPctVal >= 30) ||
      (snapsVal !== null && snapsVal >= 15);
    if (isTier2Season) {
      return {
        tier: 2,
        weight: 1.5,
        starter: starterFlag,
        ...(position ? { position } : {}),
        source: 'season_stats'
      };
    }
    return {
      tier: 3,
      weight: 0.5,
      starter: false,
      ...(position ? { position } : {}),
      source: 'season_stats'
    };
  }

  // Regular boxscore log fallback
  const isNhlBoxGoalie = normSport === 'nhl' && /^(?:G|GK|GOALIE|GOALTENDER)$/.test(rawPos);
  const isNhlBoxDef = normSport === 'nhl' && /^(?:D|LD|RD|DEF|DEFENSE|DEFENSEMAN)$/.test(rawPos);
  const isStarterByUsage = normSport === 'nba'
    ? ((minsVal !== null && minsVal >= 28 && ((ptsVal !== null && ptsVal >= 18) || (praVal !== null && praVal >= 28))) || (minsVal !== null && minsVal >= 31))
    : normSport === 'nhl'
      ? (isNhlBoxGoalie
          ? (starterFlag || (toiVal !== null && toiVal >= 45))
          : ((toiVal !== null && toiVal >= 19.5 && ptsVal !== null && ptsVal >= 0.70) || (isNhlBoxDef && toiVal !== null && toiVal >= 21.5)))
      : ((/^(?:QB|QUARTERBACK|LT|OT|EDGE|DE)$/.test(rawPos) && starterFlag) ||
         (targetsVal !== null && targetsVal >= 7) ||
         (rushAttVal !== null && rushAttVal >= 12) ||
         (snapPctVal !== null && snapPctVal >= 75 && snapsVal !== null && snapsVal >= 45));
  if (isStarterByUsage) {
    return {
      tier: 1,
      weight: getTier1StarterWeight(position, sportHint),
      starter: true,
      ...(position ? { position } : {}),
      source: scoreSource
    };
  }

  const isRotationByUsage =
    starterFlag ||
    (minsVal !== null && minsVal >= 15) ||
    (ptsVal !== null && ptsVal >= 10 && normSport === 'nba') ||
    (toiVal !== null && toiVal >= 13) ||
    (snapPctVal !== null && snapPctVal >= 30) ||
    (snapsVal !== null && snapsVal >= 15);
  if (isRotationByUsage) {
    return {
      tier: 2,
      weight: 1.5,
      starter: starterFlag,
      ...(position ? { position } : {}),
      source: scoreSource
    };
  }

  return {
    tier: 3,
    weight: 0.5,
    starter: false,
    ...(position ? { position } : {}),
    source: scoreSource
  };
}

/**
 * Matches an injury record against `public.player_game_logs` rows (including `espn_depthchart` rows)
 * and inline depth-chart fields, returning the highest-impact starter tier score.
 */
export function scoreInjuryStarterTier(
  injury: Record<string, any>,
  playerLogs: PlayerGameLogStarterRow[] = [],
  sportHint?: string
): InjuryStarterTierScore | null {
  if (!injury || typeof injury !== 'object') return null;

  const candidates: PlayerGameLogStarterRow[] = [];
  if (injury.source || injury.stats || injury.depth_rank !== undefined || injury.starter !== undefined) {
    candidates.push(injury as PlayerGameLogStarterRow);
  }
  if (Array.isArray(injury.player_game_logs)) {
    candidates.push(...injury.player_game_logs);
  }
  if (Array.isArray(injury.game_logs)) {
    candidates.push(...injury.game_logs);
  }

  const injId = injury.player_id !== undefined && injury.player_id !== null ? String(injury.player_id).trim() : '';
  const injName = String(injury.player_name || injury.name || '').trim().toLowerCase();

  for (const log of playerLogs) {
    if (!log || typeof log !== 'object') continue;
    const logId = log.player_id !== undefined && log.player_id !== null ? String(log.player_id).trim() : '';
    const logName = String(log.player_name || log.name || '').trim().toLowerCase();
    const idMatch = Boolean(injId && logId && injId === logId);
    const nameMatch = Boolean(injName && logName && (injName === logName || injName.includes(logName) || logName.includes(injName)));
    if (idMatch || nameMatch) {
      candidates.push(log);
    }
  }

  let best: InjuryStarterTierScore | null = null;
  for (const cand of candidates) {
    const scored = scorePlayerGameLogStarterRow(cand, sportHint);
    if (!scored) continue;
    if (
      !best ||
      scored.weight > best.weight ||
      (scored.weight === best.weight && scored.source === 'espn_depthchart' && best.source !== 'espn_depthchart')
    ) {
      best = scored;
    }
  }
  if (best && best.tier === 1 && best.source === 'boxscore') {
    const posCheck = String(best.position || injury.position || injury.pos || '').trim().toUpperCase();
    const isQbOrGoalie = /^(?:QB|QUARTERBACK|G|GK|GOALIE|GOALTENDER)$/i.test(posCheck);
    if (!isQbOrGoalie) {
      const hasDepthOrSeasonBaseline = candidates.some((c) => {
        const st = c?.stats && typeof c.stats === 'object' ? c.stats : {};
        const s = String(c?.source ?? st.source ?? '').trim().toLowerCase();
        if (isDepthChartSource(s)) return true;
        if (isSeasonStatsSource(s)) {
          const gp = parseNumericStat(st.games_played ?? st.gp ?? c.games_played ?? c.gp);
          return gp === null || gp >= 5;
        }
        return false;
      });
      const explicitBoxRows = candidates.filter((c) => {
        const st = c?.stats && typeof c.stats === 'object' ? c.stats : {};
        const s = String(c?.source ?? st.source ?? '').trim().toLowerCase();
        if (isDepthChartSource(s) || isSeasonStatsSource(s) || isRosterMetaSource(s)) return false;
        return s === 'espn_boxscore' && scorePlayerGameLogStarterRow(c, sportHint) !== null;
      });
      if (!hasDepthOrSeasonBaseline && explicitBoxRows.length > 0 && explicitBoxRows.length < 2) {
        best = {
          ...best,
          tier: 2,
          weight: 1.5,
          starter: false
        };
      }
    }
  }
  return best;
}
