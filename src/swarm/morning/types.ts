/**
 * Types for Render Swarm Morning Slate Engine
 */

export interface EspnLeagueConfig {
  sport: string;
  league: string;
  sportKey: string;
}

export interface SlateGame {
  eventId: string;
  sport: string;
  league: string;
  homeTeam: string;
  awayTeam: string;
  commenceTime: string;
  gameDate: string;
  weatherSnapshot: Record<string, any> | null;
  oddsSnapshot: {
    provider?: string;
    details?: string | null;
    overUnder?: number | null;
    spread?: number | null;
    awayMoneyLine?: number | null;
    homeMoneyLine?: number | null;
  } | null;
  rawEvent?: any;
}

export interface MorningArgument {
  claim: string;
  advocate: 'quant' | 'market' | 'critic' | 'judge';
  weight: 'high' | 'medium' | 'low';
  supportingData?: string;
}

export interface MorningJudgeOutput {
  likelyWinner: string;
  winProbHome: number;
  winProbAway: number;
  fairSpread: number;
  fairTotal: number | null;
  totalLean: 'over' | 'under' | 'none';
  arguments: MorningArgument[];
  invalidationConditions: string[];
  dataAsOf: string;
  workflowId?: string | null;
  isExplicit?: boolean;
}

/** Why one slate game got no judgment from this run (or needed none). */
export interface MorningSkippedGame {
  eventId: string;
  reason:
    | 'already_judged_today'
    | 'validation_failed'
    | 'no_price'
    | 'claimed_by_another_run'
    | 'run_cap_reached'
    | 'run_budget_exceeded'
    | 'run_deadline_exceeded'
    | 'judge_output_rejected'
    | 'judge_output_invalid'
    | 'judge_error'
    | 'not_retried'
    | 'not_run';
  /** Named stop reason for games skipped after a provider block stopped the run. */
  stopReason?: string;
  /** Detail for a not_retried skip (not_on_saved_board, already_finished, no_price). */
  detail?: string;
}

/** A requested retry event id that was skipped from the saved-board resume selection. */
export interface MorningNotRetriedGame {
  eventId: string;
  reason: 'not_on_saved_board' | 'already_finished' | 'no_price';
}

export interface PerGameBetaSeatReport {
  seat: 'analyst' | 'critic';
  provider: string;
  model: string;
  tokens: number;
  durationMs: number;
}

export interface PerGameBetaGameReport {
  eventId: string;
  matchup: string;
  status: 'finished' | 'failed' | 'skipped' | 'not_run';
  providerUsed: string;
  providers: string[];
  tokens: number;
  durationMs: number;
  criticAgreed: boolean | null;
  analyst?: PerGameBetaSeatReport;
  critic?: PerGameBetaSeatReport;
  reason?: string;
  stage?: 'analyst' | 'critic' | 'persist';
  lastProviderAnswered?: string | null;
  /** Named stop reason for games skipped after a provider block stopped the run. */
  stopReason?: string;
}

export interface PerGameBetaSummary {
  enabled: true;
  status: 'ok' | 'blocked';
  gamesTotal: number;
  finished: number;
  failed: number;
  skipped: number;
  /** Remaining priced games recorded as not-run when a provider-wide block stopped the run. */
  notRun: number;
  providersAnswered: string[];
  paidBoardPulls: number;
  wallTimeMs: number;
  /** Present when this run was started in resume mode from the saved board. */
  resume?: boolean;
  /** Requested event ids skipped by the game-filtered retry, with the reason. */
  notRetried?: MorningNotRetriedGame[];
  /** Per-run timeout summary line naming slow providers/models and waited ms. */
  timeoutSummary?: string;
  /** Per-seat attempt/fallback counts with reasons for this run. */
  fallbackSummary?: Record<string, { seat: string; attempts: number; failovers: number; reasons: Record<string, number> }>;
  blockedProvider?: string;
  stopReason?: string;
  games: PerGameBetaGameReport[];
}

export interface MorningBatchResult {
  /** True only when every priced slate game is judged and nothing errored. */
  ok: boolean;
  /** True when every priced game is judged by this run or already had a swarm judgment today. */
  complete?: boolean;
  gameDate: string;
  /** Games the ESPN boards returned for the date. */
  slateGames?: number;
  /** Slate games with at least one posted price. */
  pricedGames?: number;
  judged: number;
  replaced: number;
  skipped: number;
  /** R3-S1: games skipped because another run claimed them in the last 20 minutes. */
  skippedClaimed?: number;
  /** One entry per game that got no judgment, with its reason. */
  skippedGames?: MorningSkippedGame[];
  /** True when a run cap or the run budget stopped the slate early. */
  capped?: boolean;
  /** Named reason when the run stopped before any seat could start. */
  outcome?: 'no_remaining_provider';
  /** Set only when the run-level deadline stopped the run. */
  status?: 'timed_out';
  /** True when the run-level deadline stopped the run. */
  timedOut?: boolean;
  /** Step that was running when the deadline fired. */
  timedOutStep?: string;
  /** Kept for response compatibility; The_Perfect_Swarm no longer writes line_snapshots. */
  snapshots: number;
  errors: Array<{ eventId: string; error: string }>;
  settled?: number;
  /** True when resume mode selected only not-run/failed games from the saved board. */
  resume?: boolean;
  /** Requested event ids skipped by the game-filtered retry, listed as not_retried with the reason. */
  notRetried?: MorningNotRetriedGame[];
  /** Per-run timeout summary line naming slow providers/models and waited ms. */
  timeoutSummary?: string;
  /** Per-game beta run report, present only when the beta path ran. */
  perGameBeta?: PerGameBetaSummary;
}
