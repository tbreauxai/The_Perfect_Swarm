/**
 * Wave 3: prefetch budget planning.
 *
 * Deep-dive seats used to fetch every game header and every prop inside one flat
 * `maxToolCalls` budget, so a 3-game prop fan-out could consume the calls the game
 * headers needed (or the reverse). This module gives the game headers their own slice
 * of the same run budget, spends the two deep-dive games first, and reports what is
 * left for prop work. It never raises the per-app quota.
 */

export interface PrefetchCall {
  tool: string;
  parameters: Record<string, unknown>;
}

export interface HeaderBudgetPlan {
  /** Deep-dive games first, then the remaining target games. */
  orderedGames: string[];
  deepDiveGames: string[];
  headerCalls: Array<{ gameId: string; tool: string }>;
  /** Calls reserved for game headers (never more than the run budget). */
  headerSlice: number;
  /** Calls left for prop and other non-header work. */
  propBudget: number;
}

const unique = <T>(values: readonly T[]): T[] => {
  const out: T[] = [];
  for (const value of values) {
    if (value !== undefined && value !== null && !out.includes(value)) out.push(value);
  }
  return out;
};

export function planHeaderAndPropBudget(input: {
  targetGames: string[];
  deepDiveGames?: string[];
  headerTools: string[];
  maxCalls: number;
  /** Share of the budget for headers before the deep-dive floor applies. */
  headerShare?: number;
}): HeaderBudgetPlan {
  const targetGames = unique((input.targetGames || []).map((g) => String(g || '').trim()).filter(Boolean));
  const headerTools = unique((input.headerTools || []).map((t) => String(t || '').trim()).filter(Boolean));
  const maxCalls = Math.max(0, Math.floor(Number(input.maxCalls) || 0));
  const requestedDeepDive = unique(
    (input.deepDiveGames || []).map((g) => String(g || '').trim()).filter(Boolean),
  ).filter((g) => targetGames.includes(g));
  const deepDiveGames =
    requestedDeepDive.length > 0 ? requestedDeepDive.slice(0, 2) : targetGames.slice(0, 2);
  const orderedGames = [...deepDiveGames, ...targetGames.filter((g) => !deepDiveGames.includes(g))];

  if (!headerTools.length || !orderedGames.length || maxCalls === 0) {
    return {
      orderedGames,
      deepDiveGames,
      headerCalls: [],
      headerSlice: 0,
      propBudget: maxCalls,
    };
  }

  // The game headers own their slice first: the whole header fan-out within the run
  // budget, with the two deep-dive games first. Prop work uses only what is left, and
  // the budget itself never changes.
  const headerSlice = Math.min(maxCalls, orderedGames.length * headerTools.length);

  const headerCalls: Array<{ gameId: string; tool: string }> = [];
  for (const gameId of orderedGames) {
    for (const tool of headerTools) {
      if (headerCalls.length >= headerSlice) break;
      headerCalls.push({ gameId, tool });
    }
    if (headerCalls.length >= headerSlice) break;
  }

  return {
    orderedGames,
    deepDiveGames,
    headerCalls,
    headerSlice: headerCalls.length,
    propBudget: Math.max(0, maxCalls - headerCalls.length),
  };
}

export interface GameScopedPropParam {
  player_id?: string;
  stat_category?: string;
  line?: number;
}

/**
 * Game-scoped prop prefetch for a run that names one or two games: fetch those props
 * in the same run beside the existing prefetch path, instead of a second round trip.
 * Only named games qualify; the run budget still caps the calls.
 */
export function buildGameScopedPropPrefetchCalls(input: {
  gameIds: string[];
  propParamsByGame?: Record<string, GameScopedPropParam[] | undefined>;
  maxCalls: number;
}): PrefetchCall[] {
  const gameIds = unique((input.gameIds || []).map((g) => String(g || '').trim()).filter(Boolean));
  const maxCalls = Math.max(0, Math.floor(Number(input.maxCalls) || 0));
  if (gameIds.length < 1 || gameIds.length > 2 || maxCalls === 0) return [];
  const calls: PrefetchCall[] = [];
  const seen = new Set<string>();
  for (const gameId of gameIds) {
    const props = Array.isArray(input.propParamsByGame?.[gameId])
      ? input.propParamsByGame![gameId]!
      : [];
    for (const prop of props) {
      if (calls.length >= maxCalls) return calls;
      const playerId = String(prop?.player_id || '').trim();
      const statCategory = String(prop?.stat_category || '').trim();
      if (!playerId || !statCategory) continue;
      const key = `${gameId}|${playerId}|${statCategory}`;
      if (seen.has(key)) continue;
      seen.add(key);
      calls.push({
        tool: 'get_player_prop_splits',
        parameters: {
          game_id: gameId,
          player_id: playerId,
          stat_category: statCategory,
        },
      });
    }
  }
  return calls;
}
