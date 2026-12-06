/**
 * DuelOdds Database RPC & Historical Lessons swarm tools.
 *
 * The implementation is split across ./duelodds/ modules; this index re-exports
 * the whole public surface (including the tool array) so callers see no change.
 */

import type { SwarmTool } from '../types.ts';

import { getMatchupFundamentalsTool } from './matchupFundamentals.ts';
import { getInjuryAndRosterDeltaTool } from './injuryRosterDelta.ts';
import { getPlayerPropSplitsTool } from './playerPropSplits.ts';
import { getEnvironmentAndWeatherTool } from './environmentWeather.ts';
import { getMarketMovementTool } from './marketMovement.ts';
import { getHistoricalLessonsTool } from './historicalLessons.ts';

export * from './rpcClient.ts';
export * from './teamAbbr.ts';
export * from './matchupFundamentals.ts';
export * from './playerLogs.ts';
export * from './injuryImpact.ts';
export * from './starterTier.ts';
export * from './injuryRosterDelta.ts';
export * from './playerPropSplits.ts';
export * from './environmentWeather.ts';
export * from './marketMovement.ts';
export * from './historicalLessons.ts';

export const ALLOWED_FILTERED_SPORTS_TOOLS_V1 = [
  'get_matchup_fundamentals_v1',
  'get_injury_and_roster_delta_v1',
  'get_environment_and_weather_v1',
  'get_market_movement_v1',
  'get_player_prop_splits_v1'
] as const;

export const FILTERED_SPORTS_TOOL_CANONICAL_NAMES: Record<string, string> = {
  get_matchup_fundamentals: 'get_matchup_fundamentals_v1',
  get_injury_and_roster_delta: 'get_injury_and_roster_delta_v1',
  get_environment_and_weather: 'get_environment_and_weather_v1',
  get_market_movement: 'get_market_movement_v1',
  get_player_prop_splits: 'get_player_prop_splits_v1',
  get_matchup_fundamentals_v1: 'get_matchup_fundamentals_v1',
  get_injury_and_roster_delta_v1: 'get_injury_and_roster_delta_v1',
  get_environment_and_weather_v1: 'get_environment_and_weather_v1',
  get_market_movement_v1: 'get_market_movement_v1',
  get_player_prop_splits_v1: 'get_player_prop_splits_v1'
};

/**
 * Array of all 6 DuelOdds Database RPC & Historical Lessons tools.
 */
export const dueloddsRpcTools: SwarmTool[] = [
  getMatchupFundamentalsTool,
  getInjuryAndRosterDeltaTool,
  getPlayerPropSplitsTool,
  getEnvironmentAndWeatherTool,
  getMarketMovementTool,
  getHistoricalLessonsTool
];
