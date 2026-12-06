/**
 * Indoor-game detection and the get_environment_and_weather tool.
 *
 * Split out of tools/dueloddsRpcTools.ts; behaviour is unchanged.
 */
import type { SwarmTool } from '../types.ts';
import { callSupabaseRpc, isCanonicalOrHexId, isOptionCitationId, isRpcEmptyResult } from './rpcClient.ts';

/**
 * P1-2: Returns true for indoor leagues (NBA, NHL, NCAAB, WNBA) where weather is irrelevant
 * and get_environment_and_weather must never be called during Critic or verification loops.
 */
export function isIndoorLeagueGame(eventId?: string, sport?: string): boolean {
  const idNorm = String(eventId || '').trim().toLowerCase();
  if (/^(?:nba|nhl|ncaab|wnba|mens-college-basketball|womens-college-basketball|college-basketball)-/.test(idNorm)) {
    return true;
  }
  if (/^(?:nfl|ncaaf|mlb|soccer|epl|mls|cfb|college-football)-/.test(idNorm)) {
    return false;
  }
  const sportNorm = String(sport || '').trim().toLowerCase();
  if (
    sportNorm === 'nba' ||
    sportNorm === 'nhl' ||
    sportNorm === 'ncaab' ||
    sportNorm === 'wnba' ||
    sportNorm === 'basketball_nba' ||
    sportNorm === 'basketball_ncaab' ||
    sportNorm === 'basketball_wnba' ||
    sportNorm === 'icehockey_nhl'
  ) {
    return true;
  }
  return false;
}

/**
 * Tool 4: get_environment_and_weather
 * Parameters: game_id: string, is_dome?: boolean
 * Short-circuits when is_dome: true (either passed as argument or returned by RPC).
 */
export const getEnvironmentAndWeatherTool: SwarmTool = {
  name: 'get_environment_and_weather',
  description: 'Pulls dome status or wind/temp/precip for a game.',
  parameters: {
    game_id: {
      type: 'string',
      description: 'Game ID',
      required: true
    },
    is_dome: {
      type: 'boolean',
      description: 'Optional dome flag to short-circuit lookup'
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

    // Short-circuit: if caller already provided is_dome === true, bypass RPC network call
    if (args.is_dome === true) {
      return {
        success: true,
        game_id: gameId,
        is_dome: true,
        short_circuited: true,
        data: { is_dome: true, venue_type: 'dome' },
        summary: `[ENVIRONMENT & WEATHER: ${gameId}]\nVenue: Indoor / Dome (climate-controlled). Weather factors not applicable.`
      };
    }

    const rpcRes = await callSupabaseRpc(
      'get_environment_and_weather_v1',
      { p_game_id: gameId },
      { fetchFn: context?.fetchFn, env: context?.env }
    );

    if (!rpcRes.ok) {
      return {
        success: false,
        error: rpcRes.error,
        message: rpcRes.message,
        summary: `Error fetching weather for ${gameId}: ${rpcRes.message}`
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

    const w = (typeof d.weather === 'object' && d.weather !== null ? d.weather : d) || {};
    const isDome = Boolean(d.indoor || d.status === 'dome_short_circuit' || d.is_dome || d.dome_closed || w.indoor || w.is_dome);

    if (isDome) {
      return {
        success: true,
        game_id: gameId,
        is_dome: true,
        short_circuited: false,
        data: d,
        summary: `[ENVIRONMENT & WEATHER: ${gameId}]\nVenue: Indoor / Dome (climate-controlled). Weather factors not applicable.`
      };
    }

    const tempF = w.temp_f ?? (w.temp_c !== undefined && w.temp_c !== null ? Math.round((Number(w.temp_c) * 9) / 5 + 32) : 'N/A');
    const tempC = w.temp_c ?? (w.temp_f !== undefined && w.temp_f !== null ? Math.round(((Number(w.temp_f) - 32) * 5) / 9) : 'N/A');
    const windMph = w.wind_mph ?? (w.wind_kph !== undefined && w.wind_kph !== null ? Math.round(Number(w.wind_kph) * 0.621371) : 'N/A');
    const windDir = w.wind_dir || w.wind_direction || '';
    const precipProb = w.precip_prob !== undefined && w.precip_prob !== null
      ? `${Math.round(Number(w.precip_prob) <= 1 ? Number(w.precip_prob) * 100 : Number(w.precip_prob))}%`
      : 'N/A';
    const condition = w.condition || 'N/A';

    const tempStr = tempF !== 'N/A' && tempC !== 'N/A'
      ? `${tempF}°F (${tempC}°C)`
      : tempF !== 'N/A'
        ? `${tempF}°F`
        : tempC !== 'N/A'
          ? `${tempC}°C`
          : 'N/A';

    const windStr = windMph !== 'N/A'
      ? `${windMph} mph${windDir ? ` ${windDir}` : ''}`
      : 'N/A';

    const summary = [
      `[ENVIRONMENT & WEATHER: ${gameId}]`,
      `Conditions: ${condition} | Temp: ${tempStr}`,
      `Wind: ${windStr} | Precip: ${precipProb}`
    ].join('\n');

    return {
      success: true,
      game_id: gameId,
      is_dome: false,
      data: d,
      summary
    };
  }
};
