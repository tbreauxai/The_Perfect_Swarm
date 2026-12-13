import type { SwarmTool } from './types.ts';
import { safeEvaluateMath, calculatorTool } from './mathTools.ts';
import { statsSummaryTool, varianceTool, standardDeviationTool, probabilityTool, trendSlopeTool } from './statsTools.ts';
import { regexMatchTool, computeLevenshteinDistance, stringSimilarityTool } from './stringTools.ts';
import { extractJsonPath, jsonExtractTool, dataFilterTool } from './dataTools.ts';
import { tabularQueryAndAggregateTool } from './relationalQueryTool.ts';
import { dateMathTool } from './dateTools.ts';
import {
    holtWintersForecastTool,
    autocorrelationRegimeTool,
    kellyEdgeSizerTool,
    monteCarloBootstrapTool
} from './forecastingTools.ts';
import { dueloddsSupabaseLookupTool } from './supabaseTools.ts';
import { getGameContextTool } from './gameContextTool.ts';
import {
    getMatchupFundamentalsTool,
    getInjuryAndRosterDeltaTool,
    getPlayerPropSplitsTool,
    getEnvironmentAndWeatherTool,
    getMarketMovementTool,
    getHistoricalLessonsTool,
    dueloddsRpcTools
} from './dueloddsRpcTools.ts';

export * from './mathTools.ts';
export * from './statsTools.ts';
export * from './stringTools.ts';
export * from './dataTools.ts';
export * from './relationalQueryTool.ts';
export * from './dateTools.ts';
export * from './forecastingTools.ts';
export * from './supabaseTools.ts';
export * from './dueloddsRpcTools.ts';

/** App-neutral tools. Every app may use them. */
export const genericBuiltinTools: SwarmTool[] = [
    calculatorTool,
    statsSummaryTool,
    regexMatchTool,
    jsonExtractTool,
    dataFilterTool,
    tabularQueryAndAggregateTool,
    stringSimilarityTool,
    dateMathTool,
    varianceTool,
    standardDeviationTool,
    probabilityTool,
    trendSlopeTool,
    holtWintersForecastTool,
    autocorrelationRegimeTool,
    kellyEdgeSizerTool,
    monteCarloBootstrapTool
];

/** DuelOdds-only tools. They need `profile.tools.duelodds`. */
export const dueloddsBuiltinTools: SwarmTool[] = [
    getGameContextTool,
    dueloddsSupabaseLookupTool,
    getMatchupFundamentalsTool,
    getInjuryAndRosterDeltaTool,
    getPlayerPropSplitsTool,
    getEnvironmentAndWeatherTool,
    getMarketMovementTool,
    getHistoricalLessonsTool
];

/** Every built-in tool, in one registry. Tests and admin paths use this. */
export const standardBuiltinTools: SwarmTool[] = [
    ...genericBuiltinTools,
    ...dueloddsBuiltinTools
];

export { getGameContextTool } from './gameContextTool.ts';
