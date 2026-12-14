/**
 * get_matchup_fundamentals tool and its snapshot team-key matcher.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import type { SwarmTool } from '../types.ts';
import { matchTeamByLabel } from '../injuryAttribution.ts';
import { callSupabaseRpc, isCanonicalOrHexId, isOptionCitationId, isRpcEmptyResult } from './rpcClient.ts';
import { normalizeSportTeamAbbr } from './teamAbbr.ts';

/**
 * L5: a team-trend fetch that fails must never look like "no games". The RPC payload can carry the upstream
 * provider failure (a 403/429 from the odds provider, an add-on league the key does not cover, a plan cap).
 * Pull that reason out so the tool can report a named missing input instead of an empty result.
 */
export function extractTeamTrendsFailure(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const d = payload as Record<string, any>;

  const text = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const clean = value.replace(/\s+/g, ' ').trim();
    return clean ? clean.slice(0, 200) : null;
  };

  for (const key of ['reason', 'missing_reason', 'error', 'detail', 'message']) {
    const found = text(d[key]);
    if (found) return found;
  }

  const errors = d.errors;
  const fromErrors = text(errors);
  if (fromErrors) return fromErrors;
  if (errors && typeof errors === 'object') {
    const parts = Object.values(errors)
      .map((value) => text(value))
      .filter((value): value is string => Boolean(value));
    if (parts.length > 0) return parts.join('; ').slice(0, 200);
  }

  // Snapshot source: a form section marked missing carries the provider reason.
  for (const section of [d.form, d.h2h]) {
    if (section && typeof section === 'object') {
      const status = text(section.status);
      const sectionReason = text(section.reason);
      if (sectionReason && (status === 'missing' || status === 'error')) return sectionReason;
    }
  }
  return null;
}

/** One log line per failed team-trend fetch: endpoint, status and reason. */
function logMissingTeamTrends(endpoint: string, status: number | null, reason: string): void {
  console.warn(`[TeamTrends] missing input endpoint=${endpoint} status=${status ?? 'unknown'} reason=${reason}`);
}

/**
 * Tool 1: get_matchup_fundamentals
 * Parameters: game_id: string, window?: 'L5' | 'L10' | 'season'
 */
export const getMatchupFundamentalsTool: SwarmTool = {
  name: 'get_matchup_fundamentals',
  description: 'Pulls pace, net margins, ATS splits for a game.',
  parameters: {
    game_id: {
      type: 'string',
      description: 'Game ID',
      required: true
    },
    window: {
      type: 'string',
      description: "Window: 'L5', 'L10', or 'season'",
      enum: ['L5', 'L10', 'season']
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

    let windowVal: string | undefined = undefined;
    if (args.window !== undefined) {
      const norm = String(args.window).trim();
      const match = ['l5', 'l10', 'season'].find(w => w === norm.toLowerCase());
      if (!match) {
        return {
          success: false,
          error: 'invalid_window',
          message: "Parameter 'window' must be one of 'L5', 'L10', or 'season'.",
          summary: "Error: Invalid window parameter (must be 'L5', 'L10', or 'season')."
        };
      }
      windowVal = match === 'l5' ? 'L5' : match === 'l10' ? 'L10' : 'season';
    }

    const rpcRes = await callSupabaseRpc(
      'get_matchup_fundamentals_v1',
      { p_game_id: gameId, ...(windowVal !== undefined ? { p_window: windowVal } : {}) },
      { fetchFn: context?.fetchFn, env: context?.env }
    );

    if (!rpcRes.ok) {
      const endpoint = rpcRes.endpoint || 'rpc:get_matchup_fundamentals_v1';
      const reason = rpcRes.reason || rpcRes.error;
      logMissingTeamTrends(endpoint, rpcRes.status ?? null, reason);
      return {
        success: false,
        error: rpcRes.error,
        message: rpcRes.message,
        missingInput: {
          source: 'team_trends',
          endpoint,
          status: rpcRes.status ?? null,
          reason
        },
        summary: `Error fetching matchup fundamentals for ${gameId}: ${rpcRes.message}`
      };
    }

    const d = rpcRes.data || {};

    // A provider failure inside a 200 body is a missing input, never "no games".
    const upstreamFailure = extractTeamTrendsFailure(d);
    if (upstreamFailure) {
      const endpoint = rpcRes.endpoint || 'rpc:get_matchup_fundamentals_v1';
      logMissingTeamTrends(endpoint, 200, upstreamFailure);
      return {
        success: false,
        error: 'team_trends_unavailable',
        message: `Team trends unavailable for ${gameId}: ${upstreamFailure}`,
        missingInput: {
          source: 'team_trends',
          endpoint,
          status: 200,
          reason: upstreamFailure
        },
        summary: `Error fetching matchup fundamentals for ${gameId}: team trends unavailable (${upstreamFailure})`
      };
    }
    const displayWindow = windowVal || 'season';

    if (isRpcEmptyResult(d)) {
      if (!isCanonicalOrHexId(gameId)) {
        return {
          success: false,
          error: 'unresolved_game_id',
          message: `Game ID '${gameId}' could not be resolved to a canonical event.`,
          summary: `Error: Game ID '${gameId}' could not be resolved to canonical event.`
        };
      }
      return {
        success: true,
        empty: true,
        game_id: gameId,
        window: displayWindow,
        data: d,
        summary: `[MATCHUP FUNDAMENTALS: ${gameId} (${displayWindow})] no canonical game for ${gameId}`
      };
    }

    const homeObj = typeof d.home === 'object' && d.home !== null ? d.home : (typeof d.home_team_stats === 'object' && d.home_team_stats !== null ? d.home_team_stats : {});
    const awayObj = typeof d.away === 'object' && d.away !== null ? d.away : (typeof d.away_team_stats === 'object' && d.away_team_stats !== null ? d.away_team_stats : {});

    const sportHint = String(d.sport || gameId || '');

    const formatH2h = (h2h: any, sportOrGame: string = sportHint): string => {
      if (!Array.isArray(h2h) || h2h.length === 0) return '';
      const deduped = new Map<string, { formatted: string; isWin: boolean }>();
      for (const g of h2h) {
        if (!g || typeof g !== 'object') continue;
        const dateVal = String(g.game_date || '').trim();
        const datePrefix = dateVal ? `${dateVal}: ` : '';
        const t1 = g.team_abbr ? normalizeSportTeamAbbr(String(g.team_abbr), sportOrGame) : '';
        const t2 = g.opponent_abbr ? normalizeSportTeamAbbr(String(g.opponent_abbr), sportOrGame) : '';
        const hasScores = g.team_score !== undefined && g.opponent_score !== undefined;
        const score = hasScores ? ` ${g.team_score}-${g.opponent_score}` : '';
        const res = g.result ? ` (${g.result})` : '';
        const match = t1 && t2 ? `${t1} vs ${t2}` : '';
        const formatted = `${datePrefix}${match}${score}${res}`.trim();
        if (!formatted) continue;

        if (dateVal && hasScores) {
          const scorePair = [Number(g.team_score), Number(g.opponent_score)]
            .sort((a, b) => a - b)
            .join('-');
          const key = `${dateVal}|${scorePair}`;
          const isWin = String(g.result || '').trim().toUpperCase() === 'W';
          const prev = deduped.get(key);
          if (!prev || (isWin && !prev.isWin)) {
            deduped.set(key, { formatted, isWin });
          }
        } else if (t1 && t2) {
          const teamPair = [t1.toUpperCase(), t2.toUpperCase()].sort().join('_');
          const scorePair = hasScores
            ? [Number(g.team_score), Number(g.opponent_score)]
                .sort((a, b) => a - b)
                .join('-')
            : '';
          const key = `${dateVal}|${teamPair}|${scorePair}`;
          const isWin = String(g.result || '').trim().toUpperCase() === 'W';
          const prev = deduped.get(key);
          if (!prev || (isWin && !prev.isWin)) {
            deduped.set(key, { formatted, isWin });
          }
        } else {
          deduped.set(`raw|${deduped.size}|${formatted}`, { formatted, isWin: false });
        }
      }
      return Array.from(deduped.values())
        .slice(0, 5)
        .map((entry) => entry.formatted)
        .join('; ');
    };

function matchesSnapshotTeamKey(teamKey: string, label?: string, localSportHint?: string): boolean {
  const effectiveSport = localSportHint || sportHint;
  const a = String(teamKey || '').trim();
  const b = String(label || '').trim();
  if (!a || !b) return false;
  const ua = a.replace(/_/g, ' ').trim().toUpperCase();
  const ub = b.replace(/_/g, ' ').trim().toUpperCase();
  if (ua === ub) return true;

  const ca = normalizeSportTeamAbbr(ua, effectiveSport);
  const cb = normalizeSportTeamAbbr(ub, effectiveSport);
  if (ca === cb) return true;

  const entryA = matchTeamByLabel(a.replace(/_/g, ' '), effectiveSport);
  const entryB = matchTeamByLabel(b.replace(/_/g, ' '), effectiveSport);
  if (entryA && entryB) {
    if (entryA.sport === entryB.sport && entryA.id === entryB.id) return true;
    return false;
  }
  if (entryA) {
    const abbrA = normalizeSportTeamAbbr(entryA.abbr, entryA.sport || effectiveSport);
    if (abbrA === cb) return true;
  }
  if (entryB) {
    const abbrB = normalizeSportTeamAbbr(entryB.abbr, entryB.sport || effectiveSport);
    if (abbrB === ca) return true;
  }

  const checkShortAgainstLong = (shortCode: string, longName: string): boolean => {
    const cleanShort = shortCode.replace(/[^A-Z]/g, '');
    if (cleanShort.length < 2 || cleanShort.length > 6) return false;
    const words = longName
      .replace(/[^A-Z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    const [firstWord] = words;
    if (!firstWord) return false;
    if (cleanShort.length >= 3 && firstWord.startsWith(cleanShort)) return true;
    const initials = words.map(w => w[0]).join('');
    if (words.length >= 2 && cleanShort.slice(0, 2) === initials.slice(0, 2)) {
      if (initials.startsWith(cleanShort)) return true;
      if (cleanShort.endsWith('U') && initials.startsWith(cleanShort.slice(0, -1))) return true;
    }
    return false;
  };

  return checkShortAgainstLong(ua, ub) || checkShortAgainstLong(ub, ua);
}

    if (d.source === 'snapshot') {
      const idToLabel = new Map<string, string>();
      const homeId = d.home_team_id ?? homeObj.team_id ?? homeObj.id;
      const awayId = d.away_team_id ?? awayObj.team_id ?? awayObj.id;
      const homeLbl =
        d.home_team_abbr ??
        d.home_team ??
        homeObj.abbr ??
        homeObj.team ??
        (context as any)?.game?.home_team_abbr ??
        (context as any)?.game?.home_team;
      const awayLbl =
        d.away_team_abbr ??
        d.away_team ??
        awayObj.abbr ??
        awayObj.team ??
        (context as any)?.game?.away_team_abbr ??
        (context as any)?.game?.away_team;
      if (homeId !== undefined && homeId !== null && homeLbl) idToLabel.set(String(homeId), String(homeLbl));
      if (awayId !== undefined && awayId !== null && awayLbl) idToLabel.set(String(awayId), String(awayLbl));
      const mapFormValue = (val: any): any => {
        if (Array.isArray(val)) return val.map(mapFormValue);
        if (val && typeof val === 'object') {
          const out: Record<string, any> = {};
          for (const [k, v] of Object.entries(val)) {
            if (k === 'team_id' && (typeof v === 'string' || typeof v === 'number') && idToLabel.has(String(v))) {
              out.team = idToLabel.get(String(v));
            } else {
              const mappedKey = idToLabel.get(k) ?? k;
              out[mappedKey] = mapFormValue(v);
            }
          }
          return out;
        }
        return val;
      };
      const formatSideEnrichment = (obj: any, splitKey: 'home_record' | 'away_record', splitSuffix: 'Home' | 'Away'): string => {
        if (!obj || typeof obj !== 'object') return '';
        const sw = obj.season_wins ?? obj.wins;
        const sl = obj.season_losses ?? obj.losses;
        const splitRec = obj[splitKey];
        const diffRaw = obj.season_net_margin ?? obj.net_margin;
        const parts: string[] = [];
        if (sw !== undefined && sl !== undefined) parts.push(`${sw}-${sl}`);
        const sub: string[] = [];
        if (splitRec) sub.push(`${splitRec} ${splitSuffix}`);
        if (diffRaw !== undefined && diffRaw !== null && Number.isFinite(Number(diffRaw))) {
          const dn = Number(diffRaw);
          sub.push(`Diff ${dn > 0 ? `+${dn}` : dn}`);
        }
        return parts.length > 0 ? `${parts[0]}${sub.length > 0 ? ` (${sub.join(', ')})` : ''}` : '';
      };
      let formText: string;
      if (Array.isArray(d.form?.items) && d.form.items.length > 0) {
        const snapSportHint = String(d.sport || gameId || '');
        const mappedItems = mapFormValue(d.form.items) as any[];
        const byTeam = new Map<string, any[]>();
        for (const item of mappedItems) {
          const team = String(item?.team ?? item?.team_id ?? 'Unknown');
          const matchedExistingKey = Array.from(byTeam.keys()).find(k => matchesSnapshotTeamKey(k, team, snapSportHint));
          const bucketKey = matchedExistingKey ?? team;
          const list = byTeam.get(bucketKey);
          if (list) list.push(item);
          else byTeam.set(bucketKey, [item]);
        }
        const populatedTeamCount = Array.from(byTeam.values()).filter(list => list.length > 0).length;
        if (populatedTeamCount < 2 && homeLbl) {
          const homeMatched = Array.from(byTeam.keys()).find(k => matchesSnapshotTeamKey(k, String(homeLbl), snapSportHint));
          if (!homeMatched) byTeam.set(String(homeLbl), []);
        }
        if (populatedTeamCount < 2 && awayLbl) {
          const awayMatched = Array.from(byTeam.keys()).find(k => matchesSnapshotTeamKey(k, String(awayLbl), snapSportHint));
          if (!awayMatched) byTeam.set(String(awayLbl), []);
        }
        const parts: string[] = [];
        for (const [team, items] of byTeam.entries()) {
          if (items.length === 0 && populatedTeamCount >= 2) continue;
          const sorted = [...items].sort((a, b) =>
            String(b?.game_date ?? '').localeCompare(String(a?.game_date ?? ''))
          );
          const results = sorted
            .map((it) => (typeof it?.result === 'string' ? it.result.trim().toUpperCase() : ''))
            .filter(Boolean);
          const wins = results.filter((r) => r === 'W').length;
          const losses = results.filter((r) => r === 'L').length;
          const isHomeSide = Boolean(homeLbl && matchesSnapshotTeamKey(team, String(homeLbl), snapSportHint));
          const isAwaySide = !isHomeSide && Boolean(awayLbl && matchesSnapshotTeamKey(team, String(awayLbl), snapSportHint));
          const meta = isHomeSide
            ? formatSideEnrichment(homeObj, 'home_record', 'Home')
            : isAwaySide
              ? formatSideEnrichment(awayObj, 'away_record', 'Away')
              : '';
          const formPart = results.length > 0 ? `L${results.length}: ${wins}-${losses} ${results.join('')}` : '0-0 last0';
          parts.push(meta ? `${team} ${meta} | ${formPart}` : `${team} ${wins}-${losses} last${results.length} ${results.join('')}`.trim());
        }
        formText = parts.join('; ');
      } else {
        formText = d.form
          ? (typeof d.form === 'object' ? JSON.stringify(mapFormValue(d.form)) : String(d.form))
          : `Home: ${d.home_form ?? homeObj.form ?? 'N/A'} | Away: ${d.away_form ?? awayObj.form ?? 'N/A'}`;
      }
      const h2hText = formatH2h(d.h2h, sportHint);
      const restSummary = String(d.rest_summary ?? '').trim();
      const goalieSummary = String(d.goalie_summary ?? '').trim();
      const restLine = restSummary ? `Rest: ${restSummary.startsWith('Rest:') ? restSummary.slice(5).trim() : restSummary}` : '';
      const goalieLine = goalieSummary ? `Goalies: ${goalieSummary.startsWith('Goalies:') ? goalieSummary.slice(8).trim() : goalieSummary}` : '';

      const summaryParts = [
        `[MATCHUP FUNDAMENTALS: ${gameId} (${displayWindow}) | source: snapshot]`,
        `Form: ${formText}`,
        h2hText ? `H2H: ${h2hText}` : 'H2H: None',
        ...(restLine ? [restLine] : []),
        ...(goalieLine ? [goalieLine] : [])
      ].filter(Boolean);
      const summary = summaryParts.join('\n');
      return {
        success: true,
        game_id: gameId,
        window: displayWindow,
        data: d,
        summary
      };
    }

    const homeTeamRaw = String(homeObj.team || d.home_team || (context as any)?.game?.home_team || 'Home');
    const awayTeamRaw = String(awayObj.team || d.away_team || (context as any)?.game?.away_team || 'Away');
    const homeTeam = normalizeSportTeamAbbr(homeTeamRaw, sportHint);
    const awayTeam = normalizeSportTeamAbbr(awayTeamRaw, sportHint);
    const homeHasL5 = Array.isArray(homeObj.last5_results) && homeObj.last5_results.length > 0;
    const awayHasL5 = Array.isArray(awayObj.last5_results) && awayObj.last5_results.length > 0;
    const homeWl = (homeObj.wins !== undefined && homeObj.losses !== undefined) ? `${homeObj.wins}-${homeObj.losses}` : 'N/A';
    const awayWl = (awayObj.wins !== undefined && awayObj.losses !== undefined) ? `${awayObj.wins}-${awayObj.losses}` : 'N/A';
    const homePfPa = (homeObj.points_for_avg !== undefined || homeObj.points_against_avg !== undefined)
      ? `${homeObj.points_for_avg ?? 'N/A'} / ${homeObj.points_against_avg ?? 'N/A'}`
      : 'N/A';
    const awayPfPa = (awayObj.points_for_avg !== undefined || awayObj.points_against_avg !== undefined)
      ? `${awayObj.points_for_avg ?? 'N/A'} / ${awayObj.points_against_avg ?? 'N/A'}`
      : 'N/A';
    const homeNet = homeObj.net_margin !== undefined && homeObj.net_margin !== null ? String(homeObj.net_margin) : 'N/A';
    const awayNet = awayObj.net_margin !== undefined && awayObj.net_margin !== null ? String(awayObj.net_margin) : 'N/A';
    const homeRecent = Array.isArray(homeObj.recent_results)
      ? homeObj.recent_results.join(',')
      : (homeObj.recent_results ?? 'N/A');
    const awayRecent = Array.isArray(awayObj.recent_results)
      ? awayObj.recent_results.join(',')
      : (awayObj.recent_results ?? 'N/A');

    const formatExtraTeamContext = (obj: any, splitKey: 'home_record' | 'away_record', splitSuffix: 'Home' | 'Away'): string => {
      const parts: string[] = [];
      const hasSeason = obj.season_wins !== undefined && obj.season_losses !== undefined;
      if (hasSeason) {
        const sub: string[] = [];
        if (obj[splitKey]) sub.push(`${obj[splitKey]} ${splitSuffix}`);
        if (obj.season_net_margin !== undefined && obj.season_net_margin !== null && Number.isFinite(Number(obj.season_net_margin))) {
          const dn = Number(obj.season_net_margin);
          sub.push(`Diff ${dn > 0 ? `+${dn}` : dn}`);
        }
        parts.push(`Season ${obj.season_wins}-${obj.season_losses}${sub.length > 0 ? ` (${sub.join(', ')})` : ''}`);
      } else if (obj[splitKey]) {
        parts.push(`${obj[splitKey]} ${splitSuffix}`);
      }
      if (Array.isArray(obj.last5_results) && obj.last5_results.length > 0) {
        const l5Res = obj.last5_results.map((r: unknown) => String(r || '').trim().toUpperCase()).filter(Boolean);
        const l5W = obj.last5_wins ?? l5Res.filter((r: string) => r === 'W').length;
        const l5L = obj.last5_losses ?? l5Res.filter((r: string) => r === 'L').length;
        parts.push(`L5: ${l5W}-${l5L} ${l5Res.join('')}`);
      }
      return parts.length > 0 ? ` | ${parts.join(' | ')}` : '';
    };

    const homeExtra = formatExtraTeamContext(homeObj, 'home_record', 'Home');
    const awayExtra = formatExtraTeamContext(awayObj, 'away_record', 'Away');

    const h2hText = formatH2h(d.h2h, sportHint);
    const restSummary = String(d.rest_summary ?? '').trim();
    const goalieSummary = String(d.goalie_summary ?? '').trim();
    const restLine = restSummary ? `Rest: ${restSummary.startsWith('Rest:') ? restSummary.slice(5).trim() : restSummary}` : '';
    const goalieLine = goalieSummary ? `Goalies: ${goalieSummary.startsWith('Goalies:') ? goalieSummary.slice(8).trim() : goalieSummary}` : '';

    const summaryLines = [
      `[MATCHUP FUNDAMENTALS: ${gameId} (${displayWindow})]`,
      `Home (${homeTeam}): W-L ${homeWl} | PF/PA ${homePfPa} | Net Margin ${homeNet}${homeHasL5 ? '' : ` | Recent ${homeRecent}`}${homeExtra}`,
      `Away (${awayTeam}): W-L ${awayWl} | PF/PA ${awayPfPa} | Net Margin ${awayNet}${awayHasL5 ? '' : ` | Recent ${awayRecent}`}${awayExtra}`
    ];
    if (h2hText) {
      summaryLines.push(`H2H: ${h2hText}`);
    }
    if (restLine) summaryLines.push(restLine);
    if (goalieLine) summaryLines.push(goalieLine);
    const summary = summaryLines.join('\n');

    return {
      success: true,
      game_id: gameId,
      window: displayWindow,
      data: d,
      summary
    };
  }
};
