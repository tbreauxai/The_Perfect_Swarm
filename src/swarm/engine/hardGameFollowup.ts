import { isEmptyToolSummary, type ToolCallStatus } from '../tools/pullBeforePass.ts';

/**
 * F6: one bounded follow-up tool round for hard games.
 *
 * A game is hard after the first tool round when its core key facts are incomplete:
 * any expected key-fact tool has no non-empty data (missing, empty, or error), the
 * game's key-fact coverage is below the tools the seat was expected to use, or the
 * market tool reports a non-trivial multi-book line divergence. Follow-up tool
 * calls are capped by HARD_GAME_FOLLOWUP_MAX_CALLS and only target hard games.
 */
export const HARD_GAME_FOLLOWUP_MAX_CALLS = 2;

export const HARD_GAME_KEY_FACT_TOOLS = [
  'get_injury_and_roster_delta',
  'get_matchup_fundamentals',
  'get_market_movement'
] as const;

export type HardGameKeyFactTool = (typeof HARD_GAME_KEY_FACT_TOOLS)[number];

export interface HardGameTraceEntry {
  tool: string;
  eventId: string;
  status: ToolCallStatus;
  summary?: string;
}

export interface HardGameEvidenceItem {
  tool: string;
  eventId: string;
  summary: string;
}

export interface DetectHardGamesInput {
  gameIds: string[];
  /** Core key-fact tools the seat was expected to use in the first tool round. */
  expectedTools: string[];
  /** Core key-fact tools present in the app registry and usable for follow-up. */
  availableKeyFactTools?: string[];
  trace?: HardGameTraceEntry[];
  priorEvidenceItems?: HardGameEvidenceItem[];
}

export interface HardGameAssessment {
  hardGameIds: string[];
  reasonsByGame: Record<string, string[]>;
  followUpToolsByGame: Record<string, string[]>;
  /** Union of follow-up tools across hard games, in stable order. */
  followUpTools: string[];
}

export function normalizeKeyFactTool(tool: string): string {
  return String(tool || '').trim().replace(/_v1$/i, '');
}

export function isCoreKeyFactTool(tool: string): tool is HardGameKeyFactTool {
  return (HARD_GAME_KEY_FACT_TOOLS as readonly string[]).includes(normalizeKeyFactTool(tool));
}

export function filterCoreKeyFactTools(tools: string[]): string[] {
  const out: string[] = [];
  for (const tool of tools || []) {
    const normalized = normalizeKeyFactTool(tool);
    if (isCoreKeyFactTool(normalized) && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function hasMultiBookDivergence(summary?: string): boolean {
  if (!summary) return false;
  return /Divergence:\s*(?!none\b|single_book\b)\S/i.test(summary);
}

export function detectHardGames(input: DetectHardGamesInput): HardGameAssessment {
  const gameIds = Array.from(
    new Set(
      (input.gameIds || [])
        .map((id) => String(id || '').trim())
        .filter((id) => id && id !== 'unknown-game')
    )
  );
  const expectedTools = filterCoreKeyFactTools(input.expectedTools || []);
  const availableTools = filterCoreKeyFactTools(input.availableKeyFactTools || []);
  const empty: HardGameAssessment = {
    hardGameIds: [],
    reasonsByGame: {},
    followUpToolsByGame: {},
    followUpTools: []
  };
  if (gameIds.length === 0 || expectedTools.length === 0) return empty;

  const trace: HardGameTraceEntry[] = Array.isArray(input.trace) ? input.trace : [];
  const prior: HardGameEvidenceItem[] = Array.isArray(input.priorEvidenceItems)
    ? input.priorEvidenceItems
    : [];
  const hardGameIds: string[] = [];
  const reasonsByGame: Record<string, string[]> = {};
  const followUpToolsByGame: Record<string, string[]> = {};
  const followUpTools: string[] = [];

  for (const gameId of gameIds) {
    const tracedTools = new Map<
      string,
      { status: ToolCallStatus; summary?: string }
    >();
    for (const entry of trace) {
      if (!entry || entry.eventId !== gameId) continue;
      const tool = normalizeKeyFactTool(entry.tool);
      if (!tool) continue;
      const existing = tracedTools.get(tool);
      // Keep the best result for a tool if the trace has more than one entry.
      const priority: Record<ToolCallStatus, number> = { error: 1, empty: 2, data: 3 };
      if (!existing || priority[entry.status] >= priority[existing.status]) {
        tracedTools.set(tool, { status: entry.status, summary: entry.summary });
      }
    }

    const successfulTools = new Set<string>();
    for (const tool of expectedTools) {
      const traced = tracedTools.get(tool);
      const hasTraceData =
        traced?.status === 'data' &&
        typeof traced.summary === 'string' &&
        traced.summary.trim().length > 0 &&
        !isEmptyToolSummary(traced.summary);
      if (hasTraceData) {
        successfulTools.add(tool);
        continue;
      }
      const priorItem = prior.find(
        (item) =>
          item &&
          item.eventId === gameId &&
          normalizeKeyFactTool(item.tool) === tool &&
          typeof item.summary === 'string' &&
          item.summary.trim().length > 0 &&
          !isEmptyToolSummary(item.summary)
      );
      if (priorItem) successfulTools.add(tool);
    }

    const reasons: string[] = [];
    if (successfulTools.size < expectedTools.length) {
      reasons.push(`low_key_fact_coverage:${successfulTools.size}/${expectedTools.length}`);
      for (const tool of expectedTools) {
        if (!successfulTools.has(tool)) reasons.push(`missing_key_fact:${tool}`);
      }
    }

    const hasDivergence = Array.from(tracedTools.entries()).some(
      ([tool, entry]) =>
        tool === 'get_market_movement' &&
        entry.status === 'data' &&
        hasMultiBookDivergence(entry.summary)
    );
    if (hasDivergence) {
      reasons.push('conflicting_market_signal:get_market_movement');
    }

    if (reasons.length === 0) continue;

    // Follow-up calls only use untried core key facts. Retrying an empty or cached
    // tool cannot add a new fact, and a tool that already returned data needs no call.
    const followUpForGame = availableTools.filter(
      (tool) => !tracedTools.has(tool) && !successfulTools.has(tool)
    );

    hardGameIds.push(gameId);
    reasonsByGame[gameId] = reasons;
    followUpToolsByGame[gameId] = followUpForGame;
    for (const tool of followUpForGame) {
      if (!followUpTools.includes(tool)) followUpTools.push(tool);
    }
  }

  return { hardGameIds, reasonsByGame, followUpToolsByGame, followUpTools };
}
