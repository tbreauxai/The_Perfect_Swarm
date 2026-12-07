/**
 * Injury impact classification for players and teams.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import { NFL_OL_POSITIONS, extractPlayerIdKeys, normalizePlayerNameKey, parseNumericStat } from './playerLogs.ts';
import type { AggregatedPlayerLogStats, HealthBalanceClassification, InjuryHealthSummaryResult, NormalizedInjurySport, TeamLogIndex } from './playerLogs.ts';

export function classifyPlayerInjuryImpact(
  player: any,
  sport: NormalizedInjurySport,
  teamIndex: TeamLogIndex
): { tier: 1 | 2 | 3 | null; weight: number; usedWeightedScoring: boolean; roleLabel: 'star' | 'rotation' | 'depth' | 'unlogged' } {
  const pos = String(player?.position || player?.pos || '').trim().toUpperCase();
  const isQb = /^QB$/i.test(pos);
  const isGoalie = /^(?:G|GK|GOALIE|GOALTENDER)$/i.test(pos);

  // Explicit override fields on payload/fixture
  const explicitWeight = parseNumericStat(player?.impact_weight);
  if (explicitWeight !== null && explicitWeight > 0) {
    const tier: 1 | 2 | 3 = explicitWeight >= 3.0 ? 1 : (explicitWeight >= 1.5 ? 2 : 3);
    return { tier, weight: explicitWeight, usedWeightedScoring: true, roleLabel: tier === 1 ? 'star' : tier === 2 ? 'rotation' : 'depth' };
  }
  const explicitTier = parseNumericStat(player?.impact_tier ?? player?.tier);
  if (explicitTier === 1 || explicitTier === 2 || explicitTier === 3) {
    const w =
      explicitTier === 1
        ? (sport === 'nfl' && isQb ? 5.0 : sport === 'nhl' && isGoalie ? 4.0 : 3.0)
        : explicitTier === 2
          ? 1.5
          : 0.5;
    return { tier: explicitTier, weight: w, usedWeightedScoring: true, roleLabel: explicitTier === 1 ? 'star' : explicitTier === 2 ? 'rotation' : 'depth' };
  }

  const nameKey = normalizePlayerNameKey(player?.player_name || player?.name);
  const pidKeys = [
    ...extractPlayerIdKeys(player?.player_id),
    ...extractPlayerIdKeys(player?.espn_id),
    ...extractPlayerIdKeys(player?.athlete_id)
  ];
  let logStats: AggregatedPlayerLogStats | undefined;
  for (const pk of pidKeys) {
    logStats = teamIndex.playersById.get(pk);
    if (logStats) break;
  }
  if (!logStats && nameKey) {
    logStats = teamIndex.playersByName.get(nameKey);
  }

  // Merge inline stats on the injury item itself if present
  const inlineStats = player?.stats && typeof player.stats === 'object' ? player.stats : {};
  const inlineMpg = parseNumericStat(player?.mpg ?? player?.avg_minutes ?? player?.minutes ?? inlineStats.mpg ?? inlineStats.avg_minutes ?? inlineStats.minutes);
  const inlinePpg = parseNumericStat(player?.ppg ?? player?.avg_points ?? player?.points ?? inlineStats.ppg ?? inlineStats.avg_points ?? inlineStats.points);
  const inlineReb = parseNumericStat(player?.rpg ?? player?.avg_rebounds ?? player?.rebounds ?? player?.reb ?? inlineStats.rpg ?? inlineStats.avg_rebounds ?? inlineStats.rebounds ?? inlineStats.reb);
  const inlineAst = parseNumericStat(player?.apg ?? player?.avg_assists ?? player?.assists ?? player?.ast ?? inlineStats.apg ?? inlineStats.avg_assists ?? inlineStats.assists ?? inlineStats.ast);
  const inlineExplicitPra = parseNumericStat(player?.avg_pra ?? player?.pra ?? inlineStats.avg_pra ?? inlineStats.pra);
  const inlinePra = inlineExplicitPra !== null
    ? inlineExplicitPra
    : (inlinePpg !== null && (inlineReb !== null || (sport === 'nba' && inlineAst !== null))
      ? inlinePpg + (inlineReb ?? 0) + (inlineAst ?? 0)
      : null);
  const inlineToi = parseNumericStat(player?.avg_toi ?? player?.toi_minutes ?? player?.toi ?? player?.time_on_ice ?? inlineStats.avg_toi ?? inlineStats.toi ?? inlineStats.toi_minutes);
  const inlinePassAtt = parseNumericStat(player?.pass_attempts ?? player?.passing_attempts ?? player?.pass_att ?? inlineStats.pass_attempts ?? inlineStats.pass_att);
  const inlineTargets = parseNumericStat(player?.targets ?? inlineStats.targets);
  const inlineRushAtt = parseNumericStat(player?.rush_attempts ?? player?.rushing_attempts ?? inlineStats.rush_attempts ?? inlineStats.rush_att);
  const inlineStarts = parseNumericStat(player?.goalie_starts ?? player?.games_started ?? player?.starts ?? inlineStats.goalie_starts ?? inlineStats.games_started ?? inlineStats.starts);
  const inlineSnapPct = parseNumericStat(player?.snap_pct ?? inlineStats.snap_pct);
  const inlineDepth = parseNumericStat(player?.depth_chart_order ?? player?.depth_rank ?? inlineStats.depth_chart_order ?? inlineStats.depth_rank);
  const inlineStarter =
    player?.is_starter === true ||
    player?.starter === true ||
    inlineStats.is_starter === true ||
    inlineStats.starter === true ||
    inlineDepth === 1;

  const inlineTierNum = parseNumericStat(player?.impact_tier);
  const hasExplicitTier = inlineTierNum === 1 || inlineTierNum === 2 || inlineTierNum === 3;
  const hasInlinePositiveStat =
    (inlineMpg !== null && inlineMpg > 0) ||
    (inlinePpg !== null && inlinePpg > 0) ||
    (inlinePra !== null && inlinePra > 0) ||
    (inlineToi !== null && inlineToi > 0) ||
    (inlinePassAtt !== null && inlinePassAtt > 0) ||
    (inlineTargets !== null && inlineTargets > 0) ||
    (inlineRushAtt !== null && inlineRushAtt > 0) ||
    (inlineStarts !== null && inlineStarts > 0) ||
    (inlineSnapPct !== null && inlineSnapPct > 0) ||
    inlineDepth !== null ||
    inlineStarter;
  const hasInlineStat =
    inlineMpg !== null ||
    inlinePpg !== null ||
    inlinePra !== null ||
    inlineToi !== null ||
    inlinePassAtt !== null ||
    inlineTargets !== null ||
    inlineRushAtt !== null ||
    inlineStarts !== null ||
    inlineSnapPct !== null ||
    inlineDepth !== null ||
    inlineStarter;

  // If upstream payload already classified an explicit impact_tier (1/2/3) without game logs,
  // apply proper tier weights (QB1 5.0, Starting G 4.0, Tier 1 3.0, Tier 2 1.5, Tier 3 0.5) instead of flat 1.0.
  if (!teamIndex.hasLogs && !hasInlineStat && hasExplicitTier) {
    const t = inlineTierNum as 1 | 2 | 3;
    if (t === 1) {
      if (sport === 'nfl' && /^QB$/i.test(pos)) return { tier: 1, weight: 5.0, usedWeightedScoring: true, roleLabel: 'star' };
      if (sport === 'nhl' && /^(?:G|GK|GOALIE|GOALTENDER)$/i.test(pos)) return { tier: 1, weight: 4.0, usedWeightedScoring: true, roleLabel: 'star' };
      return { tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' };
    }
    if (t === 2) return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
    return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
  }

  // S2: Honest unweighted fallback when player_game_logs has 0 rows AND no inline stats/starter/tier metadata.
  if (!teamIndex.hasLogs && !hasInlineStat) {
    return { tier: null, weight: 1.0, usedWeightedScoring: false, roleLabel: 'unlogged' };
  }

  // S2: Stop labeling unlogged or 0-min/0-TOI DNP boxscore rows as "depth" (0.5) when < 5 distinct game dates exist.
  const isZeroMinOrToiOnly = Boolean(
    (logStats?.zeroUsageOnly && !hasInlinePositiveStat) ||
    (!logStats &&
      !hasExplicitTier &&
      !hasInlinePositiveStat &&
      ((inlineMpg === 0 && (inlineToi === null || inlineToi === 0)) ||
        (inlineToi === 0 && (inlineMpg === null || inlineMpg === 0))))
  );
  if (isZeroMinOrToiOnly) {
    if (teamIndex.canProveUnloggedDepth) {
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    return { tier: null, weight: 1.0, usedWeightedScoring: false, roleLabel: 'unlogged' };
  }
  if (!logStats && !hasInlineStat) {
    if (
      !teamIndex.hasDatedLogs &&
      !teamIndex.hasSeasonStats &&
      !teamIndex.hasDepthChart &&
      !teamIndex.hasRosterMeta &&
      teamIndex.loggedPlayerCount >= 2
    ) {
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    return { tier: null, weight: 1.0, usedWeightedScoring: false, roleLabel: 'unlogged' };
  }

  const effPos = pos || logStats?.position || '';
  const effIsQb = /^QB$/i.test(effPos);
  const effIsGoalie = /^(?:G|GK|GOALIE|GOALTENDER)$/i.test(effPos);
  const mpg = (inlineMpg !== null && inlineMpg > 0 ? inlineMpg : null) ?? logStats?.mpg ?? null;
  const ppg = (inlinePpg !== null && inlinePpg > 0 ? inlinePpg : null) ?? logStats?.ppg ?? null;
  const pra = (inlinePra !== null && inlinePra > 0 ? inlinePra : null) ?? logStats?.pra ?? null;
  const toi = (inlineToi !== null && inlineToi > 0 ? inlineToi : null) ?? logStats?.toi ?? null;
  const passAtt = inlinePassAtt ?? logStats?.totalPassAttempts ?? 0;
  const avgTargets = inlineTargets ?? logStats?.avgTargets ?? 0;
  const avgRushAtt = inlineRushAtt ?? logStats?.avgRushAttempts ?? 0;
  const starts = inlineStarts ?? logStats?.starts ?? 0;
  const snapPct = inlineSnapPct ?? logStats?.snapPct ?? null;
  const depthRank = inlineDepth ?? logStats?.depthChartOrder ?? null;
  const isStarter = inlineStarter || Boolean(logStats?.isStarter) || depthRank === 1;
  const touchesPerGame = logStats && logStats.games > 0 ? logStats.totalTouches / logStats.games : 0;

  // S1.3: Handle espn_roster_meta / nhl_roster_meta rows (no boxscore or season-stats usage yet)
  if (
    logStats?.hasRosterMeta &&
    (logStats.boxscoreGames ?? 0) === 0 &&
    !logStats.hasSeasonStats &&
    !logStats.hasDepthChart &&
    !hasInlinePositiveStat
  ) {
    if (
      (sport === 'nfl' || sport === 'ncaaf') &&
      NFL_OL_POSITIONS.has(effPos) &&
      ((logStats.experienceYears !== null && logStats.experienceYears !== undefined && logStats.experienceYears >= 4) ||
        depthRank === 1)
    ) {
      return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
    }
    if (depthRank !== null && depthRank >= 3) {
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    if (logStats.experienceYears === 0) {
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    return { tier: null, weight: 1.0, usedWeightedScoring: false, roleLabel: 'unlogged' };
  }

  // S1.2: Never assign 0.5 depth when an injured player has 0 positive boxscore/season rows
  // and no depth_rank >= 3 on a team with < 5 distinct logged game_dates.
  if (
    (!logStats ||
      logStats.zeroUsageOnly ||
      ((logStats.boxscoreGames ?? 0) === 0 && !logStats.hasSeasonStats && !logStats.hasDepthChart && !hasInlinePositiveStat)) &&
    !teamIndex.canProveUnloggedDepth &&
    (depthRank === null || depthRank < 3)
  ) {
    return { tier: null, weight: 1.0, usedWeightedScoring: false, roleLabel: 'unlogged' };
  }

  // S1.1: Non-QB / non-G players scored purely from a 1-game boxscore cameo cap at Tier-2 (1.5)
  // and never promote to Tier-1 (3.0+) or trigger Tier-1 Q.
  const hasSeasonBaseline = Boolean(logStats?.hasSeasonStats && (logStats.seasonGamesPlayed ?? 0) >= 5);
  const isSingleGameBoxscoreOnly = Boolean(
    !effIsQb &&
      !effIsGoalie &&
      logStats &&
      !logStats.hasDepthChart &&
      !hasSeasonBaseline &&
      ((logStats.hasExplicitBoxscore && (logStats.boxscoreGames ?? logStats.games) < 2) ||
        (logStats.hasSeasonStats && (logStats.seasonGamesPlayed ?? 0) > 0 && (logStats.seasonGamesPlayed ?? 0) < 5 && (logStats.boxscoreGames ?? 0) < 2))
  );
  const capTier1IfSingleGame = (res: {
    tier: 1 | 2 | 3 | null;
    weight: number;
    usedWeightedScoring: boolean;
    roleLabel: 'star' | 'rotation' | 'depth' | 'unlogged';
  }) => {
    if (isSingleGameBoxscoreOnly && res.tier === 1) {
      return { tier: 2 as const, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' as const };
    }
    return res;
  };

  if (sport === 'nfl') {
    if (effIsQb) {
      const isQb1 =
        (logStats && teamIndex.topPasserKey === logStats.playerKey) ||
        isStarter ||
        passAtt >= 15 ||
        starts >= 1;
      if (isQb1) return { tier: 1, weight: 5.0, usedWeightedScoring: true, roleLabel: 'star' };
      if ((logStats && logStats.games > 0) || depthRank === 2) return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    if (/^(?:LT|OT)$/.test(effPos) && isStarter) {
      return capTier1IfSingleGame({ tier: 1, weight: 4.0, usedWeightedScoring: true, roleLabel: 'star' });
    }
    if (/^(?:EDGE|DE)$/.test(effPos) && isStarter) {
      return capTier1IfSingleGame({ tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' });
    }
    if (avgTargets >= 7 || avgRushAtt >= 12 || (snapPct !== null && snapPct >= 75 && touchesPerGame >= 10)) {
      return capTier1IfSingleGame({ tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' });
    }
    if (isStarter || depthRank === 2 || (snapPct !== null && snapPct >= 30) || touchesPerGame >= 2.5 || (logStats && logStats.games >= 2)) {
      return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
    }
    return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
  }

  if (sport === 'nhl') {
    if (effIsGoalie) {
      const isStartingG =
        (logStats && teamIndex.topGoalieKey === logStats.playerKey) ||
        isStarter ||
        starts >= 1 ||
        (toi !== null && toi >= 45);
      if (isStartingG) return { tier: 1, weight: 4.0, usedWeightedScoring: true, roleLabel: 'star' };
      if ((logStats && logStats.games > 0) || depthRank === 2) return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
      return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
    }
    const isDefenseman = /^(?:D|LD|RD|DEF|DEFENSE|DEFENSEMAN)$/.test(effPos);
    const isTopLineSkater = toi !== null && toi >= 19.5 && ppg !== null && ppg >= 0.70;
    const isTopPairDefenseman = isDefenseman && toi !== null && toi >= 21.5;
    if (isTopLineSkater || isTopPairDefenseman) {
      return capTier1IfSingleGame({ tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' });
    }
    if (isStarter || depthRank === 2 || (toi !== null && toi >= 13) || (ppg !== null && ppg >= 0.35)) {
      return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
    }
    return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
  }

  if (sport === 'nba') {
    const isHighUsageStar =
      (mpg !== null && mpg >= 28 && ((ppg !== null && ppg >= 18) || (pra !== null && pra >= 28))) ||
      (mpg !== null && mpg >= 31);
    if (isHighUsageStar) {
      return capTier1IfSingleGame({ tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' });
    }
    if (isStarter || depthRank === 2 || (mpg !== null && mpg >= 15) || (ppg !== null && ppg >= 10)) {
      return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
    }
    return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
  }

  // NCAAF / other sports when logs or inline starter tags exist
  if (isStarter) return capTier1IfSingleGame({ tier: 1, weight: 3.0, usedWeightedScoring: true, roleLabel: 'star' });
  if (depthRank === 2 || (logStats && logStats.games > 0)) return { tier: 2, weight: 1.5, usedWeightedScoring: true, roleLabel: 'rotation' };
  return { tier: 3, weight: 0.5, usedWeightedScoring: true, roleLabel: 'depth' };
}

export function formatImpactDetailSegment(
  outCount: number,
  outImpact: number,
  namedOutPlayers: string[],
  depthOutCount: number,
  weightedMode: boolean,
  unloggedOutCount: number = 0,
  tier1OutCount: number = 0,
  tier2OutCount: number = 0
): string {
  if (!weightedMode) return `${outCount} OUT`;
  const parts: string[] = [];
  if (unloggedOutCount > 0) {
    // S3: Partial-coverage transparent tier labeling (e.g. "[impact 5.0: 1 Tier-1, 2 unlogged]" or "[impact 3.0: 3 unlogged]")
    // without ever labeling unlogged players as "depth".
    if (tier1OutCount > 0) parts.push(`${tier1OutCount} Tier-1`);
    if (tier2OutCount > 0) parts.push(`${tier2OutCount} Tier-2`);
    if (tier1OutCount === 0 && tier2OutCount === 0 && namedOutPlayers.length > 0) {
      parts.push(namedOutPlayers.slice(0, 4).join(', '));
    }
    if (depthOutCount > 0) parts.push(`${depthOutCount} depth`);
    parts.push(`${unloggedOutCount} unlogged`);
    return `${outCount} OUT [impact ${outImpact.toFixed(1)}: ${parts.join(', ')}]`;
  }
  const names = namedOutPlayers.slice(0, 4);
  if (names.length > 0) parts.push(names.join(', '));
  if (depthOutCount > 0) {
    parts.push(parts.length > 0 ? `+ ${depthOutCount} depth` : `${depthOutCount} depth`);
  }
  const detailStr = parts.length > 0 ? `: ${parts.join(' ')}` : '';
  return `${outCount} OUT [impact ${outImpact.toFixed(1)}${detailStr}]`;
}

export function classifyInjuryHealthBalance(params: {
  homeTeam: string;
  awayTeam: string;
  homeOut: number;
  homeQ: number;
  awayOut: number;
  awayQ: number;
  sport?: string;
  gameId?: string;
  homeOutImpact?: number;
  awayOutImpact?: number;
  homeQImpact?: number;
  awayQImpact?: number;
  homeNamedOut?: string[];
  homeDepthOut?: number;
  homeUnloggedOut?: number;
  homeTier1OutCount?: number;
  homeTier2OutCount?: number;
  awayNamedOut?: string[];
  awayDepthOut?: number;
  awayUnloggedOut?: number;
  awayTier1OutCount?: number;
  awayTier2OutCount?: number;
  homeTier1Q?: string[];
  awayTier1Q?: string[];
  weightedMode?: boolean;
  unweightedFallback?: boolean;
}): InjuryHealthSummaryResult {
  const { homeTeam, awayTeam, homeOut, homeQ, awayOut, awayQ, sport, gameId } = params;
  const sportScope = `${sport || ''} ${gameId || ''}`;
  const isFootball = /^(?:\s*)(?:nfl|ncaaf|college-football)-|\b(?:nfl|ncaaf|americanfootball_nfl|americanfootball_ncaaf)\b/i.test(sportScope);
  const qCap = isFootball ? 3 : 2;

  const weightedHomeOut = params.homeOutImpact;
  const weightedAwayOut = params.awayOutImpact;
  const hasWeighted =
    typeof weightedHomeOut === 'number' &&
    Number.isFinite(weightedHomeOut) &&
    typeof weightedAwayOut === 'number' &&
    Number.isFinite(weightedAwayOut);

  if (hasWeighted) {
    const homeOutImpact = Math.round(weightedHomeOut * 10) / 10;
    const awayOutImpact = Math.round(weightedAwayOut * 10) / 10;
    const homeQImpact = Math.round((params.homeQImpact ?? 0) * 10) / 10;
    const awayQImpact = Math.round((params.awayQImpact ?? 0) * 10) / 10;
    const homeTier1Q = Array.isArray(params.homeTier1Q) ? params.homeTier1Q.filter(Boolean) : [];
    const awayTier1Q = Array.isArray(params.awayTier1Q) ? params.awayTier1Q.filter(Boolean) : [];
    const weightedMode = params.weightedMode !== false;

    const homeGap = Math.round((awayOutImpact - homeOutImpact) * 10) / 10;
    const awayGap = Math.round((homeOutImpact - awayOutImpact) * 10) / 10;

    let balance: HealthBalanceClassification;
    let label: string;

    if (homeTier1Q.length > 0 || awayTier1Q.length > 0) {
      balance = 'uncertain_questionable';
      const tier1Notes: string[] = [];
      if (homeTier1Q.length > 0) tier1Notes.push(`${homeTeam}: Tier-1 Q ${homeTier1Q.join(', ')}`);
      if (awayTier1Q.length > 0) tier1Notes.push(`${awayTeam}: Tier-1 Q ${awayTier1Q.join(', ')}`);
      label = `uncertain_questionable (${tier1Notes.join('; ')})`;
    } else if (homeGap >= 2.5) {
      if (homeQ >= qCap) {
        if (homeGap >= 6.0) {
          balance = 'conditional_home_advantage';
          label = weightedMode
            ? `conditional_home_advantage (${homeTeam}, +${homeGap.toFixed(1)} impact edge — watch ${homeQ} Q)`
            : `conditional_home_advantage (${homeTeam} — watch ${homeQ} Q)`;
        } else {
          balance = 'uncertain_questionable';
          label = `uncertain_questionable (${homeTeam}: ${homeQ} Q)`;
        }
      } else {
        balance = 'home_advantage';
        label = weightedMode
          ? `home_advantage (${homeTeam}, +${homeGap.toFixed(1)} impact edge)`
          : `home_advantage (${homeTeam})`;
      }
    } else if (awayGap >= 2.5) {
      if (awayQ >= qCap) {
        if (awayGap >= 6.0) {
          balance = 'conditional_away_advantage';
          label = weightedMode
            ? `conditional_away_advantage (${awayTeam}, +${awayGap.toFixed(1)} impact edge — watch ${awayQ} Q)`
            : `conditional_away_advantage (${awayTeam} — watch ${awayQ} Q)`;
        } else {
          balance = 'uncertain_questionable';
          label = `uncertain_questionable (${awayTeam}: ${awayQ} Q)`;
        }
      } else {
        balance = 'away_advantage';
        label = weightedMode
          ? `away_advantage (${awayTeam}, +${awayGap.toFixed(1)} impact edge)`
          : `away_advantage (${awayTeam})`;
      }
    } else if (homeQ >= qCap && awayQ >= qCap) {
      balance = 'uncertain_questionable';
      label = 'uncertain_questionable';
    } else {
      balance = 'symmetric';
      label = 'symmetric';
    }

    const homeSeg = formatImpactDetailSegment(
      homeOut,
      homeOutImpact,
      params.homeNamedOut || [],
      params.homeDepthOut || 0,
      weightedMode,
      params.homeUnloggedOut || 0,
      params.homeTier1OutCount || 0,
      params.homeTier2OutCount || 0
    );
    const awaySeg = formatImpactDetailSegment(
      awayOut,
      awayOutImpact,
      params.awayNamedOut || [],
      params.awayDepthOut || 0,
      weightedMode,
      params.awayUnloggedOut || 0,
      params.awayTier1OutCount || 0,
      params.awayTier2OutCount || 0
    );

    return {
      balance,
      label,
      homeTeam,
      awayTeam,
      homeOut,
      homeQ,
      awayOut,
      awayQ,
      homeOutImpact,
      awayOutImpact,
      homeQImpact,
      awayQImpact,
      tier1QuestionablePlayers: [...homeTier1Q, ...awayTier1Q],
      line: `Summary: ${homeTeam} (${homeSeg}, ${homeQ} Q) vs ${awayTeam} (${awaySeg}, ${awayQ} Q) | Health Balance: ${label}`
    };
  }

  // Legacy headcount-only path when caller invokes classifyInjuryHealthBalance directly without weighted impacts
  const homeTotal = homeOut + homeQ;
  const awayTotal = awayOut + awayQ;
  const homeNominalBetter = (awayOut - homeOut >= 2) || (awayTotal - homeTotal >= 2 && homeQ === 0);
  const awayNominalBetter = (homeOut - awayOut >= 2) || (homeTotal - awayTotal >= 2 && awayQ === 0);

  let balance: HealthBalanceClassification;
  let label: string;
  if (homeNominalBetter && !awayNominalBetter) {
    if (homeQ >= qCap) {
      if (awayOut - homeOut >= 6 && homeQ === qCap) {
        balance = 'conditional_home_advantage';
        label = `conditional_home_advantage (${homeTeam} — watch ${homeQ} Q)`;
      } else {
        balance = 'uncertain_questionable';
        label = `uncertain_questionable (${homeTeam}: ${homeQ} Q)`;
      }
    } else {
      balance = 'home_advantage';
      label = `home_advantage (${homeTeam})`;
    }
  } else if (awayNominalBetter && !homeNominalBetter) {
    if (awayQ >= qCap) {
      if (homeOut - awayOut >= 6 && awayQ === qCap) {
        balance = 'conditional_away_advantage';
        label = `conditional_away_advantage (${awayTeam} — watch ${awayQ} Q)`;
      } else {
        balance = 'uncertain_questionable';
        label = `uncertain_questionable (${awayTeam}: ${awayQ} Q)`;
      }
    } else {
      balance = 'away_advantage';
      label = `away_advantage (${awayTeam})`;
    }
  } else if (homeQ >= qCap && awayQ >= qCap) {
    balance = 'uncertain_questionable';
    label = 'uncertain_questionable';
  } else {
    balance = 'symmetric';
    label = 'symmetric';
  }

  const finalLabel = params.unweightedFallback ? `${label} [unweighted_fallback]` : label;

  return {
    balance,
    label: finalLabel,
    homeTeam,
    awayTeam,
    homeOut,
    homeQ,
    awayOut,
    awayQ,
    line: `Summary: ${homeTeam} (${homeOut} OUT, ${homeQ} Q) vs ${awayTeam} (${awayOut} OUT, ${awayQ} Q) | Health Balance: ${finalLabel}`
  };
}
