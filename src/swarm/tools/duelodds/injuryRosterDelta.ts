/**
 * get_injury_and_roster_delta tool.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import type { SwarmTool } from '../types.ts';
import { resolveInjuryTeam } from '../injuryAttribution.ts';
import { matchTeamByLabel } from '../injuryAttribution.ts';
import { isExplicitNonProSportHint } from '../injuryAttribution.ts';
import { classifyInjuryHealthBalance, classifyPlayerInjuryImpact, formatImpactDetailSegment } from './injuryImpact.ts';
import { buildTeamLogIndex, fetchBatchedPlayerGameLogs, normalizeInjurySport, parseNumericStat } from './playerLogs.ts';
import type { InjuryHealthSummaryResult, PlayerGameLogRow } from './playerLogs.ts';
import { callSupabaseRpc, isCanonicalOrHexId, isOptionCitationId, isRpcEmptyResult } from './rpcClient.ts';
import { scoreInjuryStarterTier } from './starterTier.ts';
import type { PlayerGameLogStarterRow } from './starterTier.ts';
import { formatInjuryUnknown } from '../../injuryState.ts';

/**
 * Tool 2: get_injury_and_roster_delta
 * Parameters: game_id: string, position_group?: string
 */
export const getInjuryAndRosterDeltaTool: SwarmTool = {
  name: 'get_injury_and_roster_delta',
  description: 'Pulls injury status and minute/usage shifts for a game.',
  parameters: {
    game_id: {
      type: 'string',
      description: 'Game ID',
      required: true
    },
    position_group: {
      type: 'string',
      description: 'Optional position filter (e.g. QB, WR)'
    }
  },
  execute: async (args: Record<string, any>, context?: { fetchFn?: typeof fetch; env?: Record<string, string | undefined> }) => {
    if (!args || typeof args.game_id !== 'string' || !args.game_id.trim()) {
      return {
        success: false,
        error: 'invalid_game_id',
        message: 'Missing or empty game_id parameter.',
        summary: 'Error: Missing or empty game_id parameter.'
      };
    }
    const gameId = args.game_id.trim();

    if (isOptionCitationId(gameId)) {
      return {
        success: false,
        error: 'unresolved_game_id',
        message: `Game ID '${gameId}' is an option citation ID, not a canonical event ID.`,
        summary: `Error: Game ID '${gameId}' is an option citation ID, not a canonical event ID.`
      };
    }

    const positionGroup = typeof args.position_group === 'string' && args.position_group.trim()
      ? args.position_group.trim()
      : undefined;

    const rpcRes = await callSupabaseRpc(
      'get_injury_and_roster_delta_v1',
      { p_game_id: gameId, ...(positionGroup ? { p_position_group: positionGroup } : {}) },
      { fetchFn: context?.fetchFn, env: context?.env }
    );

    if (!rpcRes.ok) {
      const feedErrorReason = `feed_error: ${rpcRes.error || rpcRes.message || 'injury feed request failed'}`;
      return {
        success: false,
        error: rpcRes.error,
        message: rpcRes.message,
        injury_status: 'unknown',
        injury_status_reason: feedErrorReason,
        data: {
          injury_status: 'unknown',
          injury_status_reason: feedErrorReason,
          health_balance: 'unavailable'
        },
        summary: `Error fetching injury/roster delta for ${gameId}: ${rpcRes.message}\n${formatInjuryUnknown(feedErrorReason)}`
      };
    }

    const d = rpcRes.data || {};
    if (isRpcEmptyResult(d) && !isCanonicalOrHexId(gameId)) {
      return {
        success: false,
        error: 'unresolved_game_id',
        message: `Game ID '${gameId}' could not be resolved to a canonical event.`,
        summary: `Error: Game ID '${gameId}' could not be resolved to canonical event.`
      };
    }
    const injuries = Array.isArray(d.injuries)
      ? d.injuries
      : Array.isArray(d.players)
        ? d.players
        : Array.isArray(d)
          ? d
          : [];

    const teamLabelMap = new Map<string, string>();
    const addTeamMapping = (id: unknown, label: unknown) => {
      if (id !== undefined && id !== null && String(id).trim() && typeof label === 'string' && label.trim()) {
        teamLabelMap.set(String(id).trim(), label.trim());
      }
    };
    addTeamMapping(d.home_team_id ?? d.home?.team_id ?? d.home?.id, d.home_team_abbr ?? d.home_abbr ?? d.home_team ?? d.home?.abbr ?? d.home?.name);
    addTeamMapping(d.away_team_id ?? d.away?.team_id ?? d.away?.id, d.away_team_abbr ?? d.away_abbr ?? d.away_team ?? d.away?.abbr ?? d.away?.name);
    if (Array.isArray(d.teams)) {
      for (const t of d.teams) {
        addTeamMapping(t?.team_id ?? t?.id, t?.abbr ?? t?.team_abbr ?? t?.name ?? t?.team_name);
      }
    }
    const ctxAny = context as any;
    if (ctxAny?.teamMap && typeof ctxAny.teamMap === 'object') {
      for (const [k, v] of Object.entries(ctxAny.teamMap)) {
        addTeamMapping(k, v);
      }
    }
    if (ctxAny?.game) {
      addTeamMapping(ctxAny.game.home_team_id ?? d.home_team_id ?? d.home?.team_id ?? d.home?.id, ctxAny.game.home_team_abbr ?? ctxAny.game.home_team);
      addTeamMapping(ctxAny.game.away_team_id ?? d.away_team_id ?? d.away?.team_id ?? d.away?.id, ctxAny.game.away_team_abbr ?? ctxAny.game.away_team);
    }

    const statusRank = (statusRaw: unknown): number => {
      const s = String(statusRaw || '').toLowerCase().trim();
      if (s === 'out' || s === 'ir' || s === 'injured reserve' || s === 'suspended') return 0;
      if (s === 'doubtful') return 1;
      if (s === 'questionable') return 2;
      return 3;
    };

    const sportHint = [d.sport, ctxAny?.game?.sport, d.league, ctxAny?.game?.league, gameId]
      .map((s) => String(s || '').trim())
      .filter((s) => s && !/^unknown$/i.test(s))
      .join(' ');
    const matchupTeams = [
      d.away_team,
      d.home_team,
      d.away?.name,
      d.home?.name,
      ctxAny?.game?.away_team,
      ctxAny?.game?.home_team
    ].filter((t): t is string => typeof t === 'string' && Boolean(t.trim()));

    const rawTotalInjuries =
      typeof d.total_injuries === 'number' && Number.isFinite(d.total_injuries)
        ? d.total_injuries
        : injuries.length;

    const playerLogs: PlayerGameLogStarterRow[] = [
      ...(Array.isArray(d.player_game_logs) ? d.player_game_logs : []),
      ...(Array.isArray(d.depth_chart) ? d.depth_chart : []),
      ...(Array.isArray(d.starter_logs) ? d.starter_logs : []),
      ...(Array.isArray(ctxAny?.playerGameLogs) ? ctxAny.playerGameLogs : [])
    ];

    const grouped = new Map<string, { label: string; items: any[] }>();
    const keptInjuries: any[] = [];
    for (const p of injuries) {
      if (!p || typeof p !== 'object') continue;
      let resolved = resolveInjuryTeam(p, { teamLabelMap, sportHint, matchupTeams });
      if (!resolved) {
        const playerName = String(p.player_name || p.name || '').trim();
        const statusStr = String(p.status || p.injury_status || '').trim();
        const rawTeamId = String(p.team_id || p.teamId || '').trim();
        const isCollegeGame = /ncaa|college/i.test(sportHint) || /ncaa|college/i.test(gameId);
        if (isCollegeGame && playerName && statusStr && rawTeamId) {
          const fallbackName =
            matchupTeams.length === 2
              ? `${matchupTeams[0]} / ${matchupTeams[1]}`
              : matchupTeams[0] || `Team ${rawTeamId}`;
          resolved = {
            abbr: `T${rawTeamId}`,
            name: fallbackName,
            label: `${fallbackName} (ID ${rawTeamId})`
          };
        } else {
          // Drop injury if the tool result does not clearly identify the team
          continue;
        }
      }
      const hadExplicitInputTier =
        parseNumericStat(p.impact_weight) !== null ||
        parseNumericStat(p.impact_tier ?? p.tier) !== null;
      const tierScore = scoreInjuryStarterTier(p, playerLogs, sportHint);
      const enriched = {
        ...p,
        team_abbr: p.team_abbr || resolved.abbr,
        team_name: p.team_name || resolved.name,
        ...(tierScore
          ? {
              position: p.position || p.pos || tierScore.position,
              ...(hadExplicitInputTier
                ? {}
                : {
                    ...(tierScore.depthRank !== undefined && p.depth_rank === undefined ? { depth_rank: tierScore.depthRank } : {})
                  }),
              starter: p.starter ?? tierScore.starter,
              tier_source: tierScore.source
            }
          : {})
      };
      keptInjuries.push(enriched);
      const groupKey = resolved.abbr || resolved.label;
      const group = grouped.get(groupKey);
      if (group) {
        group.items.push(enriched);
      } else {
        grouped.set(groupKey, { label: resolved.label, items: [enriched] });
      }
    }

    const isOutTag = (statusRaw: unknown): boolean =>
      /^(?:out|ir|injured\s+reserve|suspended)$/i.test(String(statusRaw || '').trim());
    const isQTag = (statusRaw: unknown): boolean =>
      /^(?:questionable|doubtful|day[- ]to[- ]day|gtd|game[- ]time\s+decision)$/i.test(String(statusRaw || '').trim());

    const isNonProGame = isExplicitNonProSportHint(sportHint) || isExplicitNonProSportHint(gameId);
    const resolveFullTeamDisplay = (raw: unknown, allowCanonicalLookup: boolean = true): string | undefined => {
      if (typeof raw !== 'string' || !raw.trim()) return undefined;
      const trimmed = raw.trim();
      if (isNonProGame || !allowCanonicalLookup) {
        return trimmed;
      }
      // Prefer exact multi-word team names from the game record/snapshot instead of running
      // sport-agnostic mascot matching that could remap a college or non-matching club.
      const isMultiWordFullName = trimmed.includes(' ') && trimmed.length > 5;
      if (isMultiWordFullName) {
        return trimmed;
      }
      const matched = matchTeamByLabel(trimmed, sportHint);
      return matched ? matched.name : trimmed;
    };

    let homeTeamDisplay =
      resolveFullTeamDisplay(d.home_team, false) ??
      resolveFullTeamDisplay(d.home?.name, false) ??
      resolveFullTeamDisplay(ctxAny?.game?.home_team, false) ??
      resolveFullTeamDisplay(d.home_team_abbr ?? d.home_abbr ?? d.home?.abbr ?? ctxAny?.game?.home_team_abbr, true);
    let awayTeamDisplay =
      resolveFullTeamDisplay(d.away_team, false) ??
      resolveFullTeamDisplay(d.away?.name, false) ??
      resolveFullTeamDisplay(ctxAny?.game?.away_team, false) ??
      resolveFullTeamDisplay(d.away_team_abbr ?? d.away_abbr ?? d.away?.abbr ?? ctxAny?.game?.away_team_abbr, true);

    const normalizedSport = normalizeInjurySport(sportHint || d.sport || ctxAny?.game?.sport, gameId);
    const suppliedPlayerLogs: PlayerGameLogRow[] = Array.isArray(ctxAny?.playerGameLogs)
      ? ctxAny.playerGameLogs
      : Array.isArray(d.player_game_logs)
        ? d.player_game_logs
        : Array.isArray(d.depth_chart)
          ? d.depth_chart
          : Array.isArray(d.starter_logs)
            ? d.starter_logs
            : keptInjuries.length > 0
              ? await fetchBatchedPlayerGameLogs(context?.env, context?.fetchFn, ctxAny?.playerLogsCache)
              : [];

    const groupStats: Array<{
      groupKey: string;
      label: string;
      name: string;
      abbr: string;
      outCount: number;
      qCount: number;
      outImpact: number;
      qImpact: number;
      namedOut: string[];
      depthOut: number;
      unloggedOut: number;
      tier1Q: string[];
      tier1OutCount: number;
      tier2OutCount: number;
      usedWeightedScoring: boolean;
      hasSufficientCoverage: boolean;
      items: any[];
    }> = [];
    const injuryLines: string[] = [];
    for (const [groupKey, { label, items }] of grouped.entries()) {
      const firstName = items[0]?.team_name || label.replace(/\s*\([^)]*\)\s*$/, '').trim();
      const matchedEntry = isNonProGame
        ? undefined
        : (matchTeamByLabel(firstName, sportHint) || matchTeamByLabel(groupKey, sportHint));
      const teamNameResolved = (firstName && firstName.includes(' ')) ? firstName : (matchedEntry?.name || firstName);
      const teamAbbrResolved = matchedEntry?.abbr || items[0]?.team_abbr || groupKey;
      const teamPlayerIds = items
        .map((it: any) => it?.player_id ?? it?.espn_id ?? it?.athlete_id)
        .filter((v: any) => v !== undefined && v !== null && String(v).trim() !== '')
        .map((v: any) => String(v).trim());
      const teamLogIndex = buildTeamLogIndex(
        suppliedPlayerLogs,
        [teamNameResolved, teamAbbrResolved, groupKey, label],
        sportHint,
        teamPlayerIds
      );

      let outCount = 0;
      let qCount = 0;
      let outImpact = 0;
      let qImpact = 0;
      const namedOut: Array<{ name: string; weight: number }> = [];
      let depthOut = 0;
      let unloggedOut = 0;
      let tier1OutCount = 0;
      let tier2OutCount = 0;
      const tier1Q: string[] = [];
      let usedWeightedScoring = false;
      let allItemsIndividuallyWeighted = items.length > 0;

      for (const p of items) {
        const st = p.status || p.injury_status || 'OUT';
        const playerName = String(p.player_name || p.name || p.player_id || 'Unknown').trim();
        const impact = classifyPlayerInjuryImpact(p, normalizedSport, teamLogIndex);
        if (impact.usedWeightedScoring) {
          usedWeightedScoring = true;
        } else {
          allItemsIndividuallyWeighted = false;
        }
        p.impact_tier = impact.tier;
        p.impact_weight = impact.weight;
        p.impact_role = impact.roleLabel;

        if (isOutTag(st)) {
          outCount++;
          outImpact += impact.weight;
          if (impact.tier === 1) {
            tier1OutCount++;
            namedOut.push({ name: playerName, weight: impact.weight });
          } else if (impact.tier === 2) {
            tier2OutCount++;
            namedOut.push({ name: playerName, weight: impact.weight });
          } else if (impact.roleLabel === 'depth') {
            depthOut++;
          } else {
            unloggedOut++;
          }
        } else if (isQTag(st)) {
          qCount++;
          qImpact += impact.weight * 0.5;
          if (impact.tier === 1 && playerName) {
            tier1Q.push(playerName);
          }
        }
      }

      namedOut.sort((a, b) => b.weight - a.weight);

      const teamHasCoverageParity =
        teamLogIndex.hasSufficientCoverage || allItemsIndividuallyWeighted;

      groupStats.push({
        groupKey,
        label,
        name: teamNameResolved,
        abbr: teamAbbrResolved,
        outCount,
        qCount,
        outImpact: Math.round(outImpact * 10) / 10,
        qImpact: Math.round(qImpact * 10) / 10,
        namedOut: namedOut.map((n) => n.name),
        depthOut,
        unloggedOut,
        tier1OutCount,
        tier2OutCount,
        tier1Q,
        usedWeightedScoring,
        hasSufficientCoverage: teamHasCoverageParity,
        items
      });

      const sorted = items
        .map((p, idx) => ({
          p,
          idx,
          rank: statusRank(p.status || p.injury_status || 'OUT'),
          weight: typeof p.impact_weight === 'number' ? p.impact_weight : 1
        }))
        .sort((a, b) => a.rank - b.rank || b.weight - a.weight || a.idx - b.idx)
        .map(({ p }) => {
          const name = p.player_name || p.name || p.player_id || 'Unknown';
          const pos = p.position || p.pos || '';
          const status = String(p.status || p.injury_status || 'OUT').toUpperCase();
          const tierTag = (p.tier_source === 'espn_depthchart' || p.tier_source === 'season_stats') && p.impact_tier === 1 && typeof p.impact_weight === 'number'
            ? ` [T1 ${p.impact_weight.toFixed(1)}]`
            : '';
          const shift = p.minute_shift ?? p.usage_shift ?? p.delta ?? '';
          const shiftStr = shift !== '' ? ` (shift: ${shift > 0 ? '+' : ''}${shift})` : '';
          return `${name}${pos ? ` (${pos})` : ''}: ${status}${tierTag}${shiftStr}`;
        });
      if (sorted.length > 0) {
        injuryLines.push(`- ${label}: ${sorted.join('; ')}`);
      }
    }

    if (!homeTeamDisplay && !awayTeamDisplay && groupStats.length >= 2) {
      const [homeStat, awayStat] = groupStats;
      if (homeStat && awayStat) {
        homeTeamDisplay = homeStat.name;
        awayTeamDisplay = awayStat.name;
      }
    }

    const matchesTeamDisplay = (stat: typeof groupStats[number], targetName?: string): boolean => {
      if (!targetName) return false;
      const tLower = targetName.toLowerCase();
      if (stat.name.toLowerCase() === tLower || stat.label.toLowerCase() === tLower) return true;
      const tEntry = matchTeamByLabel(targetName, sportHint);
      const sEntry = matchTeamByLabel(stat.name, sportHint) || matchTeamByLabel(stat.abbr, sportHint);
      if (tEntry && sEntry && tEntry.abbr === sEntry.abbr) return true;
      return stat.name.toLowerCase().includes(tLower) || tLower.includes(stat.name.toLowerCase());
    };

    let summaryHeaderLine: string | null = null;
    let healthSummaryObj: InjuryHealthSummaryResult | null = null;
    const isUnavailableEmptyRpc =
      keptInjuries.length === 0 &&
      (isRpcEmptyResult(d) || (d && typeof d === 'object' && !Array.isArray(d) && (d as any).source === 'empty'));
    const rawInjuryCount = Array.isArray(d)
      ? d.length
      : d && typeof d === 'object'
        ? (Array.isArray((d as any).injuries) ? (d as any).injuries.length : 0)
        : 0;
    const allRowsUnresolved = keptInjuries.length === 0 && rawInjuryCount > 0;
    const injuryReadUnavailable = isUnavailableEmptyRpc || allRowsUnresolved;

    const emptyFeedReason = allRowsUnresolved
      ? `unresolved_injury_teams: injury feed returned ${rawInjuryCount} rows but none could be attributed to a team`
      : 'empty_feed: injury feed returned no rows';
    if (injuryReadUnavailable) {
      summaryHeaderLine = `${formatInjuryUnknown(emptyFeedReason)} | Health Balance: unavailable`;
    } else if (homeTeamDisplay && awayTeamDisplay) {
      let homeOut = 0;
      let homeQ = 0;
      let awayOut = 0;
      let awayQ = 0;
      let homeOutImpact = 0;
      let awayOutImpact = 0;
      let homeQImpact = 0;
      let awayQImpact = 0;
      const homeNamedOut: string[] = [];
      let homeDepthOut = 0;
      let homeUnloggedOut = 0;
      let homeTier1OutCount = 0;
      let homeTier2OutCount = 0;
      const awayNamedOut: string[] = [];
      let awayDepthOut = 0;
      let awayUnloggedOut = 0;
      let awayTier1OutCount = 0;
      let awayTier2OutCount = 0;
      const homeTier1Q: string[] = [];
      const awayTier1Q: string[] = [];
      let anyWeightedScoring = false;

      for (const st of groupStats) {
        if (st.usedWeightedScoring) anyWeightedScoring = true;
        if (matchesTeamDisplay(st, homeTeamDisplay)) {
          homeOut += st.outCount;
          homeQ += st.qCount;
          homeOutImpact += st.outImpact;
          homeQImpact += st.qImpact;
          homeNamedOut.push(...st.namedOut);
          homeDepthOut += st.depthOut;
          homeUnloggedOut += st.unloggedOut;
          homeTier1OutCount += st.tier1OutCount;
          homeTier2OutCount += st.tier2OutCount;
          homeTier1Q.push(...st.tier1Q);
        } else if (matchesTeamDisplay(st, awayTeamDisplay)) {
          awayOut += st.outCount;
          awayQ += st.qCount;
          awayOutImpact += st.outImpact;
          awayQImpact += st.qImpact;
          awayNamedOut.push(...st.namedOut);
          awayDepthOut += st.depthOut;
          awayUnloggedOut += st.unloggedOut;
          awayTier1OutCount += st.tier1OutCount;
          awayTier2OutCount += st.tier2OutCount;
          awayTier1Q.push(...st.tier1Q);
        }
      }

      // S3: Activate weighted [impact X.X] summary whenever >= 1 injured player in the game
      // has a real logged row (espn_boxscore, espn_depthchart, nhl_club_stats, or espn_season_stats).
      // Unlogged players on < 5-date teams stay at neutral 1.0 weight on BOTH sides (never 0.5 depth).
      const useWeightedParity = anyWeightedScoring;

      if (!useWeightedParity) {
        // Normalize unlogged items to neutral 1.0 weight when falling back to unweighted mode
        for (const st of groupStats) {
          for (const item of st.items) {
            if (item.impact_role === 'unlogged' || item.impact_tier === null) {
              item.impact_tier = null;
              item.impact_weight = 1.0;
            }
          }
        }
      }

      healthSummaryObj = classifyInjuryHealthBalance({
        homeTeam: homeTeamDisplay,
        awayTeam: awayTeamDisplay,
        homeOut,
        homeQ,
        awayOut,
        awayQ,
        sport: sportHint || d.sport || ctxAny?.game?.sport,
        gameId,
        ...(useWeightedParity
          ? {
              homeOutImpact,
              awayOutImpact,
              homeQImpact,
              awayQImpact,
              homeNamedOut,
              homeDepthOut,
              homeUnloggedOut,
              homeTier1OutCount,
              homeTier2OutCount,
              awayNamedOut,
              awayDepthOut,
              awayUnloggedOut,
              awayTier1OutCount,
              awayTier2OutCount,
              homeTier1Q,
              awayTier1Q,
              weightedMode: true
            }
          : { unweightedFallback: true })
      });
      summaryHeaderLine = healthSummaryObj.line;
    } else if (groupStats.length === 1) {
      const [only] = groupStats;
      if (only) {
        const useWeightedSingle = only.usedWeightedScoring;
        const seg = formatImpactDetailSegment(
          only.outCount,
          only.outImpact,
          only.namedOut,
          only.depthOut,
          useWeightedSingle,
          only.unloggedOut,
          only.tier1OutCount,
          only.tier2OutCount
        );
        const fallbackSuffix = useWeightedSingle ? '' : ' [unweighted_fallback]';
        summaryHeaderLine = `Summary: ${only.name} (${seg}, ${only.qCount} Q) | Health Balance: single_team_only${fallbackSuffix}`;
      }
    }

    const stripSourceRef = (val: any): any => {
      if (Array.isArray(val)) return val.map(stripSourceRef);
      if (val && typeof val === 'object') {
        const { source_ref: _sr, ...rest } = val;
        return rest;
      }
      return val;
    };
    const strippedKept = stripSourceRef(keptInjuries);
    const cleanedData = Array.isArray(d)
      ? strippedKept
      : {
          ...d,
          total_injuries: strippedKept.length,
          raw_total_injuries: rawTotalInjuries,
          ...(injuryReadUnavailable
            ? {
                health_balance: 'unavailable',
                injury_status: 'unknown',
                injury_status_reason: emptyFeedReason
              }
            : {
                injury_status: 'available'
              }),
          ...(healthSummaryObj
            ? {
                health_balance: healthSummaryObj.label,
                injury_counts: {
                  home_team: healthSummaryObj.homeTeam,
                  home_out: healthSummaryObj.homeOut,
                  home_q: healthSummaryObj.homeQ,
                  away_team: healthSummaryObj.awayTeam,
                  away_out: healthSummaryObj.awayOut,
                  away_q: healthSummaryObj.awayQ,
                  ...(healthSummaryObj.homeOutImpact !== undefined ? { home_out_impact: healthSummaryObj.homeOutImpact } : {}),
                  ...(healthSummaryObj.awayOutImpact !== undefined ? { away_out_impact: healthSummaryObj.awayOutImpact } : {}),
                  ...(healthSummaryObj.homeQImpact !== undefined ? { home_q_impact: healthSummaryObj.homeQImpact } : {}),
                  ...(healthSummaryObj.awayQImpact !== undefined ? { away_q_impact: healthSummaryObj.awayQImpact } : {}),
                  ...(healthSummaryObj.tier1QuestionablePlayers && healthSummaryObj.tier1QuestionablePlayers.length > 0
                    ? { tier1_questionable: healthSummaryObj.tier1QuestionablePlayers }
                    : {})
                }
              }
            : {}),
          ...(Array.isArray(d.injuries) ? { injuries: strippedKept } : {}),
          ...(Array.isArray(d.players) ? { players: strippedKept } : {})
        };

    const emptyBodyText = injuryReadUnavailable
      ? 'Injury data unavailable — do not treat as healthy.'
      : 'No significant roster deltas or injury tags reported.';
    const summary = [
      `[INJURY & ROSTER DELTA: ${gameId}${positionGroup ? ` | ${positionGroup}` : ''}]`,
      ...(summaryHeaderLine ? [summaryHeaderLine] : []),
      injuryLines.length > 0 ? injuryLines.join('\n') : emptyBodyText
    ].join('\n');

    return {
      success: true,
      game_id: gameId,
      position_group: positionGroup,
      data: cleanedData,
      summary
    };
  }
};
