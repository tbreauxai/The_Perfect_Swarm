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

export interface LineSnapshotInsert {
  event_id: string;
  game_date: string;
  sport: string;
  book: string;
  market: 'all';
  spread: number | null;
  total: number | null;
  ml_home: number | null;
  ml_away: number | null;
  snapshot_at: string;
  is_baseline: boolean;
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
    | 'judge_error';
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
  /** Set only when the run-level deadline stopped the run. */
  status?: 'timed_out';
  /** True when the run-level deadline stopped the run. */
  timedOut?: boolean;
  /** Step that was running when the deadline fired. */
  timedOutStep?: string;
  snapshots: number;
  errors: Array<{ eventId: string; error: string }>;
  settled?: number;
}
