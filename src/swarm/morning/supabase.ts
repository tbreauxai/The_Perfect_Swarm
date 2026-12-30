import type { SlateGame, MorningJudgeOutput } from './types.ts';
import { deriveJudgmentV2RowFields, type JudgmentV2 } from './judgment.ts';
import { buildMorningRecord } from './morningRecord.ts';
import {
  recordProbabilityObservation,
  outcomeToScore
} from '../feedback/probabilityCalibration.ts';

export interface SupabaseConfig {
  supabaseUrl: string;
  supabaseServiceKey: string;
}

const PREGAME_LINE_HISTORY_LIMIT = 2;
const PREGAME_LINE_HISTORY_SELECT = 'spread,total,ml_home,ml_away,book,is_baseline';

export interface TeamFormHistory {
  sampleCount: number;
  wins: number;
  losses: number;
  pushes: number;
  avgMargin: number | null;
  recentNotes: string[];
}

export interface PickCorrectnessHistory {
  sampleCount: number;
  wins: number;
  losses: number;
  pushes: number;
  avgBrier: number | null;
  meanSpreadErrorHomePerspective: number | null;
  recentNotes: string[];
}

export interface PregameLearningContext {
  lineMovement: {
    snapshotsCount: number;
    openingSpread: number | null;
    currentSpread: number | null;
    spreadDelta: number | null;
    openingTotal: number | null;
    currentTotal: number | null;
    totalDelta: number | null;
    openingMlHome: number | null;
    currentMlHome: number | null;
    currentMlAway: number | null;
    book: string | null;
    latestSnapshot: {
      book: string | null;
      spread: number | null;
      total: number | null;
      mlHome: number | null;
      mlAway: number | null;
    } | null;
    steamDirection: 'home_steam' | 'away_steam' | 'neutral';
  } | null;
  /** Team form from actual team performance (scores/margin/win-loss). Never model pick correctness. */
  teamHistory: TeamFormHistory | null;
  /** Model pick correctness and calibration (prediction outcome, Brier, margin error). */
  pickCorrectness: PickCorrectnessHistory | null;
  formattedBlock: string;
}

export function getSupabaseConfig(env: Record<string, string | undefined> = process.env): SupabaseConfig | null {
  const supabaseUrl = env.SUPABASE_URL?.trim();
  const supabaseServiceKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || env.SUPABASE_SERVICE_KEY?.trim();

  if (!supabaseUrl || !supabaseServiceKey) {
    return null;
  }
  return { supabaseUrl, supabaseServiceKey };
}

/**
 * Raw PostgREST query helper using fetch.
 */
export async function querySupabase(
  cfg: SupabaseConfig,
  path: string,
  init: RequestInit = {},
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<any> {
  const res = await fetchFn(`${cfg.supabaseUrl}/rest/v1/${path}`, {
    ...init,
    ...(signal ? { signal } : {}),
    headers: {
      apikey: cfg.supabaseServiceKey,
      Authorization: `Bearer ${cfg.supabaseServiceKey}`,
      'Content-Type': 'application/json',
      Prefer: 'return=minimal',
      ...(init.headers || {})
    }
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => '');
    throw new Error(`Supabase request failed [${res.status}]: ${errorText}`);
  }

  if (res.status === 201 || res.status === 204) {
    return null;
  }

  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

/**
 * Reads existing game_judgments for the date and partitions slate games into:
 * - gamesToJudge: newly encountered games
 * - gamesToReplace: games with direct/null judge_source, or a swarm awaiting_lines row whose lines have now arrived
 * - skippedCount: games already judged by swarm today (R3-S1: including awaiting_lines rows while there are still no lines)
 */
export async function partitionSlateGames(
  cfg: SupabaseConfig | null,
  games: SlateGame[],
  gameDate: string,
  fetchFn: typeof fetch = fetch,
  /** JUDGMENT_SCHEMA_V2: also read the v2 bookkeeping columns. Off = the select is exactly as before. */
  v2: boolean = false,
  signal?: AbortSignal
): Promise<{
  gamesToJudge: SlateGame[];
  gamesToReplace: SlateGame[];
  skippedCount: number;
  existingJudgments: Map<string, any>;
}> {
  if (!cfg) {
    // If Supabase is not configured, judge all games without persistence
    return {
      gamesToJudge: games,
      gamesToReplace: [],
      skippedCount: 0,
      existingJudgments: new Map()
    };
  }

  let rows: any[] = [];
  try {
    const data = await querySupabase(
      cfg,
      `game_judgments?game_date=eq.${encodeURIComponent(gameDate)}&select=event_id,judge_source,workflow_id,status,win_prob_home,likely_winner,home_team,away_team${v2 ? ',schema_version,side,rejudge_count,validation_flag' : ''}`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn,
      signal
    );
    rows = Array.isArray(data) ? data : [];
  } catch (err) {
    rows = [];
  }

  const rowMap = new Map<string, any>();
  for (const r of rows) {
    if (r.event_id) {
      rowMap.set(r.event_id, r);
    }
  }

  const gamesToJudge: SlateGame[] = [];
  const gamesToReplace: SlateGame[] = [];
  let skippedCount = 0;

  for (const game of games) {
    const existing = rowMap.get(game.eventId);
    if (!existing) {
      gamesToJudge.push(game);
    } else if (v2 && existing.validation_flag === 'validation_failed') {
      // v2: failed validation on 2 runs; stored as 'pass', never re-judged.
      skippedCount++;
    } else if (existing.status === 'judge_failed') {
      // Failed or not-run placeholders are retried on the next run (or by resume mode).
      gamesToReplace.push(game);
    } else if (
      v2 &&
      Number(existing.schema_version) === 2 &&
      existing.judge_source == null &&
      Number(existing.rejudge_count ?? 0) < JUDGMENT_V2_MAX_FAILURES
    ) {
      // v2 placeholder (a rejected judgment: no judge_source, status 'awaiting_lines'): judge it again on this run
      // while rejudge_count < JUDGMENT_V2_MAX_FAILURES, whatever its status (old placeholders were 'judged').
      gamesToReplace.push(game);
    } else if (v2 && Number(existing.schema_version) === 2 && existing.side == null) {
      // v2: a rejected judgment left only rejudge_count; judge it again on this run.
      gamesToReplace.push(game);
    } else if (existing.judge_source === 'swarm' && (existing.status !== 'awaiting_lines' || !game.oddsSnapshot)) {
      // R3-S1: a swarm judgment today is never redone. The one exception is an awaiting_lines row once the
      // scoreboard has lines (re-judged once; the new row is 'judged'). Before, awaiting_lines games were re-judged every run.
      skippedCount++;
    } else {
      gamesToReplace.push(game);
    }
  }

  return {
    gamesToJudge,
    gamesToReplace,
    skippedCount,
    existingJudgments: rowMap
  };
}

/**
 * Upserts a game_judgment row with judge_source: "swarm" and real workflow_id.
 */
export async function upsertGameJudgment(
  cfg: SupabaseConfig,
  game: SlateGame,
  judgment: MorningJudgeOutput,
  modelSnapshot: Record<string, any>,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<void> {
  if (judgment.winProbHome === 0.5 && judgment.fairSpread === 0 && !judgment.isExplicit) {
    throw new Error(`Refusing to write default 50%/0 judgment for ${game.eventId}: not explicitly returned by judge`);
  }

  const inputs = ['swarm_intelligence'];
  if (game.oddsSnapshot) inputs.push('odds');
  if (game.weatherSnapshot) inputs.push('weather');

  const snapshotWithMorningRecord = modelSnapshot.morning_record
    ? modelSnapshot
    : {
        ...modelSnapshot,
        morning_record: buildMorningRecord({ game, judgment })
      };

  const spreadHome = game.oddsSnapshot?.spread;
  const row: Record<string, any> = {
    game_date: game.gameDate,
    sport: game.sport,
    event_id: game.eventId,
    workflow_id: judgment.workflowId || null,
    judge_source: 'swarm',
    home_team: game.homeTeam,
    away_team: game.awayTeam,
    commence_time: game.commenceTime,
    likely_winner: judgment.likelyWinner,
    win_prob_home: judgment.winProbHome,
    win_prob_away: judgment.winProbAway,
    fair_spread: judgment.fairSpread,
    market_spread: typeof spreadHome === 'number' && Number.isFinite(spreadHome) ? spreadHome : null,
    fair_total: judgment.fairTotal,
    total_lean: judgment.totalLean,
    arguments: judgment.arguments,
    invalidation_conditions: judgment.invalidationConditions,
    weather_snapshot: game.weatherSnapshot ?? { isIndoor: true },
    odds_snapshot: game.oddsSnapshot,
    status: game.oddsSnapshot ? 'judged' : 'awaiting_lines',
    judged_at: new Date().toISOString(),
    data_as_of: judgment.dataAsOf,
    inputs_present: inputs,
    model_snapshot: snapshotWithMorningRecord
  };

  await querySupabase(
    cfg,
    'game_judgments?on_conflict=game_date,event_id',
    {
      method: 'POST',
      headers: {
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify(row)
    },
    fetchFn,
    signal
  );
}

/** v2 failures allowed (one per run) before a game is stored as 'pass' with validation_flag 'validation_failed'. */
export const JUDGMENT_V2_MAX_FAILURES = 2;

function v2BaseRow(game: SlateGame): Record<string, any> {
  const inputs = ['swarm_intelligence'];
  if (game.oddsSnapshot) inputs.push('odds');
  if (game.weatherSnapshot) inputs.push('weather');
  return {
    game_date: game.gameDate,
    sport: game.sport,
    event_id: game.eventId,
    home_team: game.homeTeam,
    away_team: game.awayTeam,
    commence_time: game.commenceTime,
    weather_snapshot: game.weatherSnapshot ?? { isIndoor: true },
    odds_snapshot: game.oddsSnapshot,
    status: game.oddsSnapshot ? 'judged' : 'awaiting_lines',
    inputs_present: inputs,
    schema_version: 2
  };
}

async function postJudgmentRow(
  cfg: SupabaseConfig,
  row: Record<string, any>,
  fetchFn: typeof fetch,
  signal?: AbortSignal
): Promise<void> {
  await querySupabase(
    cfg,
    'game_judgments?on_conflict=game_date,event_id',
    {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(row)
    },
    fetchFn,
    signal
  );
}

/**
 * JUDGMENT_SCHEMA_V2 upsert: the judge's projections only. Writes no win_prob_* / fair_* unless includeMarketFields
 * is set (per-game beta stamps derived fair_spread = -projMargin and market_spread = spreadHome to avoid stale
 * merge-duplicates columns). DuelOdds code derives win_prob_home_code, fair_*_code, devig_home and ev_* and stamps
 * math_version. rejudge_count is left as is.
 */
export async function upsertGameJudgmentV2(
  cfg: SupabaseConfig,
  game: SlateGame,
  judgment: JudgmentV2,
  modelSnapshot: Record<string, any>,
  workflowId: string | null | undefined,
  fetchFn: typeof fetch = fetch,
  toolsCalled?: string[],
  signal?: AbortSignal,
  opts?: { includeMarketFields?: boolean }
): Promise<void> {
  const market = { spread: game.oddsSnapshot?.spread ?? null, total: game.oddsSnapshot?.overUnder ?? null };
  const fields = deriveJudgmentV2RowFields(judgment, market);
  const likelyWinner = fields.side === 'home' ? game.homeTeam : fields.side === 'away' ? game.awayTeam : null;
  const snapshotWithMorningRecord = modelSnapshot.morning_record
    ? modelSnapshot
    : {
        ...modelSnapshot,
        morning_record: buildMorningRecord({ game, judgment })
      };
  await postJudgmentRow(cfg, {
    ...v2BaseRow(game),
    workflow_id: workflowId || null,
    judge_source: 'swarm',
    likely_winner: likelyWinner,
    total_lean: judgment.totalLean === 'pass' ? 'none' : judgment.totalLean,
    arguments: judgment.reasons.map(claim => ({ claim, advocate: 'judge', weight: 'medium' })),
    invalidation_conditions: [],
    judged_at: new Date().toISOString(),
    data_as_of: new Date().toISOString(),
    model_snapshot: snapshotWithMorningRecord,
    proj_margin: judgment.projMargin,
    proj_total: judgment.projTotal,
    side: fields.side,
    ...(opts?.includeMarketFields
      ? { fair_spread: fields.fairSpread, market_spread: fields.marketSpread }
      : {}),
    confidence: judgment.confidence,
    reasons: judgment.reasons,
    validation_flag: null,
    tools_called: Array.isArray(toolsCalled) ? toolsCalled : []
  }, fetchFn, signal);
}

/**
 * JUDGMENT_SCHEMA_V2 rejection bookkeeping (after the one in-run validation retry). Failure 1: the row gets rejudge_count 1 and no side,
 * so the next run judges it again. Failure 2: side 'pass' + validation_flag 'validation_failed', never re-judged.
 * Returns the new rejudge_count.
 */
export async function recordRejectedJudgmentV2(
  cfg: SupabaseConfig,
  game: SlateGame,
  priorRejudgeCount: number,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  modelSnapshot?: Record<string, any>
): Promise<number> {
  const count = (Number.isFinite(priorRejudgeCount) && priorRejudgeCount > 0 ? Math.floor(priorRejudgeCount) : 0) + 1;
  // Never 'judged': a placeholder / rejected row is 'awaiting_lines' (allowed by game_judgments_status_check), which
  // DuelOdds' unjudged query (status=neq.awaiting_lines) and this partition both treat as not judged yet.
  const row: Record<string, any> = { ...v2BaseRow(game), rejudge_count: count, status: 'awaiting_lines' };
  if (modelSnapshot) row.model_snapshot = modelSnapshot;
  if (count >= JUDGMENT_V2_MAX_FAILURES) {
    row.judge_source = 'swarm';
    row.side = 'pass';
    row.validation_flag = 'validation_failed';
    row.judged_at = new Date().toISOString();
  }
  await postJudgmentRow(cfg, row, fetchFn, signal);
  return count;
}

/**
 * Per-game beta validation rejection (after the one in-run analyst retry): terminal v2 rejection
 * with the same semantics as recordRejectedJudgmentV2's second failure. Never status 'judge_failed'.
 */
export async function recordValidationRejectedGameJudgment(
  cfg: SupabaseConfig,
  game: SlateGame,
  failure: Record<string, any>,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal
): Promise<void> {
  const rawReason = failure?.reason ?? failure?.judgment_error ?? 'analyst_invalid: unknown';
  const reason = (String(rawReason ?? '').trim() || 'analyst_invalid: unknown').slice(0, 1000);
  const rawAttempts = Number(failure?.judgment_attempts ?? failure?.attempts);
  const judgmentAttempts = Number.isFinite(rawAttempts) && rawAttempts > 0 ? Math.floor(rawAttempts) : JUDGMENT_V2_MAX_FAILURES;
  const row: Record<string, any> = {
    ...v2BaseRow(game),
    workflow_id: null,
    judge_source: 'swarm',
    likely_winner: null,
    total_lean: 'none',
    arguments: [],
    invalidation_conditions: [],
    judged_at: new Date().toISOString(),
    data_as_of: new Date().toISOString(),
    model_snapshot: {
      per_game_beta: {
        status: 'validation_failed',
        ...failure,
        reason
      }
    },
    side: 'pass',
    validation_flag: 'validation_failed',
    judgment_error: reason,
    judgment_attempts: judgmentAttempts,
    rejudge_count: JUDGMENT_V2_MAX_FAILURES
  };
  await postJudgmentRow(cfg, row, fetchFn, signal);
}

/**
 * Per-game beta failure/not-run persistence: stores the outcome on the game's own row before the
 * loop moves on. The row status uses the allowed 'judge_failed' value; model_snapshot.per_game_beta.status
 * carries either 'failed' or 'not_run' plus the stop reason. judgment_error is always non-null.
 */
export async function recordFailedGameJudgment(
  cfg: SupabaseConfig,
  game: SlateGame,
  failure: Record<string, any>,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
  v2: boolean = false
): Promise<void> {
  const inputs = ['swarm_intelligence'];
  if (game.oddsSnapshot) inputs.push('odds');
  if (game.weatherSnapshot) inputs.push('weather');
  const rawReason = failure?.reason ?? failure?.stop_reason ?? failure?.status ?? 'unknown_failure';
  const reason = (String(rawReason ?? '').trim() || 'unknown_failure').slice(0, 1000);
  const rawAttempts = Number(failure?.judgment_attempts ?? failure?.attempts);
  const judgmentAttempts = Number.isFinite(rawAttempts) ? Math.max(0, Math.floor(rawAttempts)) : 1;
  const isValidationRejection =
    failure?.validation_flag === 'validation_failed' ||
    failure?.validation === true ||
    /^analyst_invalid:/i.test(reason);
  const row: Record<string, any> = {
    game_date: game.gameDate,
    sport: game.sport,
    event_id: game.eventId,
    workflow_id: null,
    judge_source: 'swarm',
    home_team: game.homeTeam,
    away_team: game.awayTeam,
    commence_time: game.commenceTime,
    weather_snapshot: game.weatherSnapshot ?? { isIndoor: true },
    odds_snapshot: game.oddsSnapshot,
    inputs_present: inputs,
    status: 'judge_failed',
    judged_at: new Date().toISOString(),
    data_as_of: new Date().toISOString(),
    judgment_error: reason,
    judgment_attempts: judgmentAttempts,
    ...(isValidationRejection ? { validation_flag: 'validation_failed' } : {}),
    model_snapshot: {
      per_game_beta: {
        status: 'failed',
        ...failure,
        reason
      }
    }
  };
  if (v2) row.schema_version = 2;
  await postJudgmentRow(cfg, row, fetchFn, signal);
}

/**
 * Calibration target for P(Home) from a stored game result. `result.outcome` now holds
 * prediction correctness, so derive the home-perspective outcome from scores/margin/home_win
 * and keep `result.outcome` only as a legacy fallback.
 */
type StoredTeamOutcome = 'win' | 'loss' | 'push';

export interface StoredTeamPerformance {
  outcome: StoredTeamOutcome;
  margin: number | null;
  homeScore: number | null;
  awayScore: number | null;
}

function finiteNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeTeamKey(value: string): string {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function teamNameMatches(a: string, b: string): boolean {
  const na = normalizeTeamKey(a);
  const nb = normalizeTeamKey(b);
  if (!na || !nb) return false;
  return na.includes(nb) || nb.includes(na);
}

/** Home-perspective final margin from stored scores/margin, or null when absent. */
export function storedHomeMargin(result: any): number | null {
  if (!result || typeof result !== 'object') return null;
  const homeScore = finiteNumberOrNull(result.home_score);
  const awayScore = finiteNumberOrNull(result.away_score);
  if (homeScore !== null && awayScore !== null) return homeScore - awayScore;
  return finiteNumberOrNull(result.margin);
}

/**
 * Actual team performance from a stored result. Uses scores, margin, or home_win only.
 * It never reads result.outcome (which holds prediction correctness after F1).
 */
export function teamPerformanceFromStoredResult(
  result: any,
  targetIsHome: boolean
): StoredTeamPerformance | null {
  if (!result || typeof result !== 'object') return null;
  const homeScore = finiteNumberOrNull(result.home_score);
  const awayScore = finiteNumberOrNull(result.away_score);
  const homeMargin = storedHomeMargin(result);
  let homeOutcome: StoredTeamOutcome | null = null;
  if (homeMargin !== null) {
    homeOutcome = homeMargin > 0 ? 'win' : homeMargin < 0 ? 'loss' : 'push';
  } else if (result.home_win === true) {
    homeOutcome = 'win';
  } else if (result.home_win === false) {
    homeOutcome = 'loss';
  }
  if (!homeOutcome) return null;
  const outcome: StoredTeamOutcome = targetIsHome
    ? homeOutcome
    : homeOutcome === 'win' ? 'loss' : homeOutcome === 'loss' ? 'win' : 'push';
  const margin = homeMargin === null ? null : targetIsHome ? homeMargin : -homeMargin;
  return { outcome, margin, homeScore, awayScore };
}

/**
 * Model pick correctness from a stored result. result.outcome holds prediction correctness;
 * this never derives from team scores or home_win.
 */
export function pickCorrectnessFromStoredResult(result: any): StoredTeamOutcome | null {
  if (!result || typeof result !== 'object') return null;
  const raw = String(result.outcome ?? '').trim().toLowerCase();
  return raw === 'win' || raw === 'loss' || raw === 'push' ? raw : null;
}

export function calibrationOutcomeFromStoredResult(result: any): string {
  if (!result || typeof result !== 'object') return '';
  const homeScore = Number(result.home_score);
  const awayScore = Number(result.away_score);
  if (result.home_score != null && result.away_score != null && Number.isFinite(homeScore) && Number.isFinite(awayScore)) {
    return homeScore > awayScore ? 'win' : homeScore < awayScore ? 'loss' : 'push';
  }
  const margin = Number(result.margin);
  if (result.margin != null && Number.isFinite(margin)) {
    return margin > 0 ? 'win' : margin < 0 ? 'loss' : 'push';
  }
  const explicit = String(result.probabilityOutcome ?? result.probability_outcome ?? '').trim().toLowerCase();
  if (explicit === 'win' || explicit === 'loss' || explicit === 'push') return explicit;
  const legacyOutcome = String(result.outcome ?? '').trim().toLowerCase();
  if (result.home_win === true) return 'win';
  if (result.home_win === false) return legacyOutcome === 'push' ? 'push' : 'loss';
  return legacyOutcome;
}

/**
 * Hydrates in-memory probability calibration from settled Supabase `game_judgments` rows
 * so cold restarts immediately recover empirical logit bias and Brier telemetry.
 */
export async function hydrateCalibrationFromSupabase(
  cfg: SupabaseConfig | null,
  fetchFn: typeof fetch = fetch,
  /** JUDGMENT_SCHEMA_V2: calibrate on DuelOdds' code probability; rows without math_version are skipped. */
  v2: boolean = false,
  signal?: AbortSignal
): Promise<number> {
  if (!cfg) return 0;
  try {
    const rows = await querySupabase(
      cfg,
      v2
        ? 'game_judgments?status=eq.final&brier=not.is.null&math_version=not.is.null&order=judged_at.desc&limit=200&select=event_id,workflow_id,win_prob_home_code,math_version,sport,result,judged_at'
        : 'game_judgments?status=eq.final&brier=not.is.null&order=judged_at.desc&limit=200&select=event_id,workflow_id,win_prob_home,sport,result,judged_at',
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn,
      signal
    );
    if (!Array.isArray(rows)) return 0;

    let count = 0;
    for (const r of rows) {
      const wfId = r.workflow_id || `supabase-${r.event_id}`;
      if (v2 && r.math_version == null) continue;
      const prob = Number(v2 ? r.win_prob_home_code : r.win_prob_home);
      const outcomeStr = calibrationOutcomeFromStoredResult(r.result);
      const score = outcomeToScore(String(outcomeStr));
      if (!Number.isFinite(prob) || prob <= 0 || prob >= 1 || score == null) continue;
      recordProbabilityObservation({
        workflowId: String(wfId),
        appId: 'duelodds',
        predictedProbability: prob,
        outcome: score,
        sportKey: typeof r.sport === 'string' ? r.sport : undefined,
        gradedAt: String(r.judged_at || r.result?.settled_at || new Date().toISOString())
      });
      count++;
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Queries Supabase `line_snapshots` and settled `game_judgments` for a matchup prior to judging:
 * 1. Computes opening-to-current spread/total/ML steam movement for `game.eventId`.
 * 2. Computes historical model spread error and Brier accuracy for `game.homeTeam` and `game.awayTeam`.
 */
export async function fetchPregameLearningContext(
  cfg: SupabaseConfig | null,
  game: SlateGame,
  fetchFn: typeof fetch = fetch,
  /** JUDGMENT_SCHEMA_V2: history from win_prob_home_code + proj_margin; rows without math_version are skipped. */
  v2: boolean = false,
  signal?: AbortSignal
): Promise<PregameLearningContext> {
  const empty: PregameLearningContext = {
    lineMovement: null,
    teamHistory: null,
    pickCorrectness: null,
    formattedBlock: ''
  };
  if (!cfg) return empty;

  let lineMovement: PregameLearningContext['lineMovement'] = null;
  let teamHistory: PregameLearningContext['teamHistory'] = null;
  let pickCorrectness: PregameLearningContext['pickCorrectness'] = null;

  // 1. Line movement lookup from line_snapshots (newest 2 rows only)
  try {
    const eventFilter = `event_id=eq.${encodeURIComponent(game.eventId)}`;
    const newestRows = await querySupabase(
      cfg,
      `line_snapshots?${eventFilter}&order=snapshot_at.desc&limit=${PREGAME_LINE_HISTORY_LIMIT}&select=${PREGAME_LINE_HISTORY_SELECT}`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn,
      signal
    );

    const newestFirst = Array.isArray(newestRows)
      ? newestRows.slice(0, PREGAME_LINE_HISTORY_LIMIT)
      : [];
    let snaps = newestFirst.slice().reverse();

    // The capped read can miss an older baseline row. Fetch only that row so
    // opening-to-current movement still starts from the true baseline, keeping
    // at most two rows: baseline + newest.
    if (snaps.length > 0 && !snaps.some((s: any) => s.is_baseline)) {
      const baselineRows = await querySupabase(
        cfg,
        `line_snapshots?${eventFilter}&is_baseline=eq.true&order=snapshot_at.desc&limit=1&select=${PREGAME_LINE_HISTORY_SELECT}`,
        { method: 'GET', headers: { Prefer: 'return=representation' } },
        fetchFn,
        signal
      );
      const baseline = Array.isArray(baselineRows) ? baselineRows[0] : null;
      if (baseline) {
        snaps = [baseline, newestFirst[0]];
      }
    }

    if (snaps.length > 0) {
      const baselineRow = snaps.find((s: any) => s.is_baseline) || snaps[0];
      const latestRow = snaps[snaps.length - 1];

      const openSpread = baselineRow.spread != null ? Number(baselineRow.spread) : null;
      const currSpread = (game.oddsSnapshot?.spread ?? latestRow.spread) != null
        ? Number(game.oddsSnapshot?.spread ?? latestRow.spread)
        : null;
      const spreadDelta = openSpread != null && currSpread != null && Number.isFinite(openSpread) && Number.isFinite(currSpread)
        ? Math.round((currSpread - openSpread) * 100) / 100
        : null;

      const openTotal = baselineRow.total != null ? Number(baselineRow.total) : null;
      const currTotal = (game.oddsSnapshot?.overUnder ?? latestRow.total) != null
        ? Number(game.oddsSnapshot?.overUnder ?? latestRow.total)
        : null;
      const totalDelta = openTotal != null && currTotal != null && Number.isFinite(openTotal) && Number.isFinite(currTotal)
        ? Math.round((currTotal - openTotal) * 100) / 100
        : null;

      const openMlHome = baselineRow.ml_home != null ? Number(baselineRow.ml_home) : null;
      const currMlHome = (game.oddsSnapshot?.homeMoneyLine ?? latestRow.ml_home) != null
        ? Number(game.oddsSnapshot?.homeMoneyLine ?? latestRow.ml_home)
        : null;
      const latestBook = typeof latestRow.book === 'string' && latestRow.book.trim() ? latestRow.book.trim() : null;
      const latestMlAway = latestRow.ml_away != null && Number.isFinite(Number(latestRow.ml_away))
        ? Number(latestRow.ml_away)
        : null;

      let steamDirection: 'home_steam' | 'away_steam' | 'neutral' = 'neutral';
      if (spreadDelta != null) {
        // Home spread becoming more negative (e.g. -2.5 -> -4.0, delta = -1.5) means money steaming toward Home
        if (spreadDelta <= -0.5) steamDirection = 'home_steam';
        else if (spreadDelta >= 0.5) steamDirection = 'away_steam';
      } else if (openMlHome != null && currMlHome != null) {
        if (currMlHome - openMlHome <= -15) steamDirection = 'home_steam';
        else if (currMlHome - openMlHome >= 15) steamDirection = 'away_steam';
      }

      lineMovement = {
        snapshotsCount: snaps.length,
        openingSpread: openSpread,
        currentSpread: currSpread,
        spreadDelta,
        openingTotal: openTotal,
        currentTotal: currTotal,
        totalDelta,
        openingMlHome: openMlHome,
        currentMlHome: currMlHome,
        currentMlAway: latestMlAway,
        book: latestBook,
        latestSnapshot: {
          book: latestBook,
          spread: latestRow.spread != null && Number.isFinite(Number(latestRow.spread)) ? Number(latestRow.spread) : null,
          total: latestRow.total != null && Number.isFinite(Number(latestRow.total)) ? Number(latestRow.total) : null,
          mlHome: latestRow.ml_home != null && Number.isFinite(Number(latestRow.ml_home)) ? Number(latestRow.ml_home) : null,
          mlAway: latestMlAway
        },
        steamDirection
      };
    }
  } catch {
    // Non-fatal
  }

  // 2. Historical team calibration lookup from settled game_judgments
  try {
    const settledRows = await querySupabase(
      cfg,
      `game_judgments?status=eq.final&sport=eq.${encodeURIComponent(game.sport)}&order=game_date.desc&limit=40&select=${v2 ? 'home_team,away_team,win_prob_home_code,proj_margin,math_version,result,brier&math_version=not.is.null' : 'home_team,away_team,win_prob_home,fair_spread,result,brier'}`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn,
      signal
    );

    if (Array.isArray(settledRows) && settledRows.length > 0) {
      const targetHome = game.homeTeam;
      const targetAway = game.awayTeam;

      const matching = settledRows.filter((r: any) => {
        if (v2 && r.math_version == null) return false;
        return (
          teamNameMatches(targetHome, r.home_team || '') ||
          teamNameMatches(targetHome, r.away_team || '') ||
          teamNameMatches(targetAway, r.home_team || '') ||
          teamNameMatches(targetAway, r.away_team || '')
        );
      });

      if (matching.length > 0) {
        // Team form (actual team performance).
        let teamWins = 0;
        let teamLosses = 0;
        let teamPushes = 0;
        let teamMarginSum = 0;
        let teamMarginCount = 0;
        let teamSampleCount = 0;
        const recentTeamNotes: string[] = [];

        // Pick correctness / model calibration (prediction outcomes and error metrics).
        let pickWins = 0;
        let pickLosses = 0;
        let pickPushes = 0;
        let pickSampleCount = 0;
        let brierSum = 0;
        let brierCount = 0;
        let spreadErrorSum = 0;
        let spreadErrorCount = 0;
        const recentPickNotes: string[] = [];

        for (const r of matching.slice(0, 8)) {
          // Resolve which side of this historical row involved either target team.
          let targetIsHome: boolean | null = null;
          if (teamNameMatches(targetHome, r.home_team || '') || teamNameMatches(targetAway, r.home_team || '')) {
            targetIsHome = true;
          } else if (teamNameMatches(targetHome, r.away_team || '') || teamNameMatches(targetAway, r.away_team || '')) {
            targetIsHome = false;
          }

          const teamPerf = targetIsHome === null ? null : teamPerformanceFromStoredResult(r.result, targetIsHome);
          if (teamPerf) {
            teamSampleCount++;
            if (teamPerf.outcome === 'win') teamWins++;
            else if (teamPerf.outcome === 'loss') teamLosses++;
            else teamPushes++;
            if (teamPerf.margin != null && Number.isFinite(teamPerf.margin)) {
              teamMarginSum += teamPerf.margin;
              teamMarginCount++;
            }
            if (recentTeamNotes.length < 3 && r.home_team && r.away_team) {
              const teamName = targetIsHome ? r.home_team : r.away_team;
              const scorePart = teamPerf.homeScore != null && teamPerf.awayScore != null
                ? `, Score=${teamPerf.awayScore}-${teamPerf.homeScore}`
                : '';
              const marginPart = teamPerf.margin != null
                ? `, TeamMargin=${teamPerf.margin > 0 ? '+' : ''}${teamPerf.margin}`
                : '';
              recentTeamNotes.push(
                `${r.away_team} @ ${r.home_team}: ${teamName} ${teamPerf.outcome.toUpperCase()}${scorePart}${marginPart}`
              );
            }
          }

          const pickOutcome = pickCorrectnessFromStoredResult(r.result);
          if (pickOutcome) {
            pickSampleCount++;
            if (pickOutcome === 'win') pickWins++;
            else if (pickOutcome === 'loss') pickLosses++;
            else pickPushes++;
          }

          if (typeof r.brier === 'number' && Number.isFinite(r.brier)) {
            brierSum += r.brier;
            brierCount++;
          }

          // v2: proj_margin is the judge's home margin; v1: projected home margin is -fairSpread
          const projectedMargin = v2 ? Number(r.proj_margin) : -Number(r.fair_spread);
          const actualMargin = storedHomeMargin(r.result);
          const hasSpreadError =
            r[v2 ? 'proj_margin' : 'fair_spread'] != null &&
            Number.isFinite(projectedMargin) &&
            actualMargin != null;
          if (hasSpreadError && actualMargin != null) {
            // error = actualMargin - projectedMargin
            spreadErrorSum += actualMargin - projectedMargin;
            spreadErrorCount++;
          }

          const hasBrier = typeof r.brier === 'number' && Number.isFinite(r.brier);
          if (recentPickNotes.length < 3 && (pickOutcome || hasBrier || hasSpreadError) && r.home_team && r.away_team) {
            const brierStr = hasBrier ? `, Brier=${r.brier.toFixed(3)}` : '';
            const marginStr = actualMargin != null ? `, Margin=${actualMargin > 0 ? '+' : ''}${actualMargin}` : '';
            recentPickNotes.push(
              v2
                ? `${r.away_team} @ ${r.home_team}: P(Home)=${(Number(r.win_prob_home_code ?? 0.5) * 100).toFixed(0)}%, ProjMargin=${r.proj_margin ?? 'N/A'} -> Pick=${pickOutcome ?? 'N/A'}${marginStr}${brierStr}`
                : `${r.away_team} @ ${r.home_team}: P(Home)=${(Number(r.win_prob_home ?? 0.5) * 100).toFixed(0)}%, FairSpread=${r.fair_spread ?? 'N/A'} -> Pick=${pickOutcome ?? 'N/A'}${marginStr}${brierStr}`
            );
          }
        }

        if (teamSampleCount > 0) {
          teamHistory = {
            sampleCount: teamSampleCount,
            wins: teamWins,
            losses: teamLosses,
            pushes: teamPushes,
            avgMargin: teamMarginCount > 0 ? Math.round((teamMarginSum / teamMarginCount) * 100) / 100 : null,
            recentNotes: recentTeamNotes
          };
        }

        if (pickSampleCount > 0 || brierCount > 0 || spreadErrorCount > 0) {
          pickCorrectness = {
            sampleCount: pickSampleCount,
            wins: pickWins,
            losses: pickLosses,
            pushes: pickPushes,
            avgBrier: brierCount > 0 ? Math.round((brierSum / brierCount) * 1000) / 1000 : null,
            meanSpreadErrorHomePerspective: spreadErrorCount > 0 ? Math.round((spreadErrorSum / spreadErrorCount) * 100) / 100 : null,
            recentNotes: recentPickNotes
          };
        }
      }
    }
  } catch {
    // Non-fatal
  }

  const lines: string[] = [];
  if (lineMovement) {
    const spreadDesc = lineMovement.openingSpread != null && lineMovement.currentSpread != null
      ? `Spread ${lineMovement.openingSpread} -> ${lineMovement.currentSpread} (Δ=${lineMovement.spreadDelta != null && lineMovement.spreadDelta > 0 ? '+' : ''}${lineMovement.spreadDelta ?? 0})`
      : 'Spread unchanged/unavailable';
    const totalDesc = lineMovement.openingTotal != null && lineMovement.currentTotal != null
      ? `Total ${lineMovement.openingTotal} -> ${lineMovement.currentTotal} (Δ=${lineMovement.totalDelta != null && lineMovement.totalDelta > 0 ? '+' : ''}${lineMovement.totalDelta ?? 0})`
      : 'Total unchanged/unavailable';
    lines.push(
      `Line Movement (${lineMovement.snapshotsCount} snapshots, Signal=${lineMovement.steamDirection}): ${spreadDesc} | ${totalDesc}`
    );
  }

  if (teamHistory && teamHistory.sampleCount > 0) {
    const marginPart = teamHistory.avgMargin != null
      ? `, AvgMargin=${teamHistory.avgMargin > 0 ? '+' : ''}${teamHistory.avgMargin}`
      : '';
    const pushPart = teamHistory.pushes > 0 ? `-${teamHistory.pushes}P` : '';
    lines.push(
      `Team Form History (${teamHistory.sampleCount} settled games: ${teamHistory.wins}W-${teamHistory.losses}L${pushPart}${marginPart}):`
    );
    for (const note of teamHistory.recentNotes) {
      lines.push(`  • ${note}`);
    }
  }

  if (
    pickCorrectness &&
    (pickCorrectness.sampleCount > 0 || pickCorrectness.avgBrier != null || pickCorrectness.meanSpreadErrorHomePerspective != null)
  ) {
    const brierPart = pickCorrectness.avgBrier != null ? `, AvgBrier=${pickCorrectness.avgBrier.toFixed(3)}` : '';
    const errPart = pickCorrectness.meanSpreadErrorHomePerspective != null
      ? `, MeanMarginError=${pickCorrectness.meanSpreadErrorHomePerspective > 0 ? '+' : ''}${pickCorrectness.meanSpreadErrorHomePerspective} pts`
      : '';
    const pushPart = pickCorrectness.pushes > 0 ? `-${pickCorrectness.pushes}P` : '';
    lines.push(
      `Model Pick Correctness (${pickCorrectness.sampleCount} graded picks: ${pickCorrectness.wins}W-${pickCorrectness.losses}L${pushPart}${brierPart}${errPart}):`
    );
    for (const note of pickCorrectness.recentNotes) {
      lines.push(`  • ${note}`);
    }
  }

  const formattedBlock = lines.length > 0
    ? `[SUPABASE LIVE MARKET STEAM & TEAM CALIBRATION HISTORY]\n${lines.join('\n')}`
    : '';

  return {
    lineMovement,
    teamHistory,
    pickCorrectness,
    formattedBlock
  };
}

export interface OnDemandSupabaseQueryParams {
  task?: string;
  data?: unknown;
  eventId?: string;
  /** Slim-v1 / multi-ID Pages stream: pull these event_ids (OR filter). */
  eventIds?: string[];
  team?: string;
  sport?: string;
  gameDate?: string;
  /** Optional RFC3339 UTC cutoff for replay/historical isolation (snapshot_at <= asOf, judged_at <= asOf). */
  asOf?: string;
  limit?: number;
  /** When true, missing filters or empty rows are hard errors (slim path). */
  requireHits?: boolean;
}

export type OnDemandPullErrorCode =
  | 'unfiltered_refused'
  | 'supabase_not_configured'
  | 'slim_pull_failed'
  | 'slim_pull_empty';

export interface OnDemandSupabaseContext {
  judgments: any[];
  lineSnapshots: any[];
  formattedBlock: string;
  error?: OnDemandPullErrorCode;
  detail?: string;
}

export async function fetchOnDemandReadOnlySupabaseContext(
  cfg: { supabaseUrl: string; supabasePublishableKey: string } | null,
  params: OnDemandSupabaseQueryParams,
  fetchFn: typeof fetch = fetch
): Promise<OnDemandSupabaseContext> {
  return fetchOnDemandSupabaseContext(
    cfg
      ? {
          supabaseUrl: cfg.supabaseUrl,
          supabaseServiceKey: cfg.supabasePublishableKey
        }
      : null,
    params,
    fetchFn
  );
}

function normalizeSportToken(raw: string | undefined): string {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'americanfootball_nfl' || s === 'nfl') return 'nfl';
  if (s === 'basketball_nba' || s === 'nba') return 'nba';
  if (s === 'baseball_mlb' || s === 'mlb') return 'mlb';
  if (s === 'icehockey_nhl' || s === 'nhl') return 'nhl';
  if (s === 'americanfootball_ncaaf' || s === 'ncaaf') return 'ncaaf';
  if (s === 'basketball_ncaab' || s === 'ncaab') return 'ncaab';
  return s;
}

function sportsMatchFilter(rowSport: unknown, filterSport: string | undefined): boolean {
  if (!filterSport) return true;
  if (typeof rowSport !== 'string' || !rowSport.trim()) return true;
  return normalizeSportToken(rowSport) === normalizeSportToken(filterSport);
}

const MUTABLE_POSTGAME_FIELDS = [
  'brier',
  'result',
  'final_score',
  'home_score',
  'away_score',
  'actual_outcome',
  'graded_at',
  'settled_at',
  'closing_line',
  'clv'
] as const;

const OVERWRITABLE_PREDICTION_FIELDS = [
  'win_prob_home',
  'win_prob_home_code',
  'fair_spread',
  'proj_margin',
  'total_lean',
  'side',
  'confidence'
] as const;

function sanitizeJudgmentForCutoff(row: any, asOfMs: number | undefined): any | null {
  if (!row || typeof row !== 'object') return null;
  if (asOfMs !== undefined) {
    const judgedMs = typeof row.judged_at === 'string' ? Date.parse(row.judged_at) : Number.NaN;
    if (!Number.isFinite(judgedMs) || judgedMs > asOfMs) {
      return null;
    }
  }
  const clean: Record<string, any> = { ...row };
  // Never expose post-game outcomes, Brier scores, or final scores
  for (const field of MUTABLE_POSTGAME_FIELDS) {
    delete clean[field];
  }
  if (clean.status === 'settled' || clean.status === 'final' || clean.status === 'graded') {
    clean.status = 'active';
  }
  // In replay (asOf set) or when row was overwritten/re-judged in place, strip unverifiable overwritten predictions
  const updatedMs = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : Number.NaN;
  const wasOverwritten =
    Number(row.rejudge_count ?? 0) > 0 ||
    row.overwritten === true ||
    (asOfMs !== undefined && Number.isFinite(updatedMs) && updatedMs > asOfMs) ||
    (asOfMs !== undefined && !row.context_snapshot_id && !row.context_hash && (row.result != null || row.brier != null || row.status === 'settled'));

  if (wasOverwritten) {
    for (const predField of OVERWRITABLE_PREDICTION_FIELDS) {
      delete clean[predField];
    }
  }
  return clean;
}

/**
 * Pulls live matchup context, line-movement snapshots (`line_snapshots`), and settled/active
 * judgments (`game_judgments`) on-demand from the DuelOdds Supabase database.
 * Allows the Swarm to pull only the data it needs rather than requiring DuelOdds to push full history.
 */
export async function fetchOnDemandSupabaseContext(
  cfg: SupabaseConfig | null,
  params: OnDemandSupabaseQueryParams,
  fetchFn: typeof fetch = fetch
): Promise<OnDemandSupabaseContext> {
  const empty: OnDemandSupabaseContext = { judgments: [], lineSnapshots: [], formattedBlock: '' };
  if (!cfg || !cfg.supabaseUrl.startsWith('http')) {
    const err: OnDemandSupabaseContext = {
      ...empty,
      error: 'supabase_not_configured',
      detail: 'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing or invalid'
    };
    if (params.requireHits) return err;
    return empty;
  }

  let asOfIso: string | undefined;
  let asOfMs: number | undefined;
  if (params.asOf !== undefined) {
    const parsedMs = Date.parse(String(params.asOf).trim());
    if (!Number.isFinite(parsedMs)) {
      return {
        ...empty,
        error: 'slim_pull_failed',
        detail: 'Invalid asOf timestamp for on-demand Supabase pull'
      };
    }
    asOfMs = parsedMs;
    asOfIso = new Date(parsedMs).toISOString();
  }

  const limit = Math.min(25, Math.max(1, Number(params.limit ?? 8)));
  const rawText = `${params.task || ''} ${typeof params.data === 'string' ? params.data : JSON.stringify(params.data || '')}`;

  const eventIds = (params.eventIds || [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  let eventId = params.eventId?.trim();
  if (!eventId && eventIds.length === 1) eventId = eventIds[0];
  if (!eventId && eventIds.length === 0) {
    const evMatch = rawText.match(/\b(?:event_?id|eventId)["'\s:=]+([a-zA-Z0-9_-]{5,40})/i);
    if (evMatch) eventId = evMatch[1];
  }

  let gameDate = params.gameDate?.trim();
  if (!gameDate) {
    const dateMatch = rawText.match(/\b(202\d-\d{2}-\d{2})\b/);
    if (dateMatch) gameDate = dateMatch[1];
  }

  const sport = params.sport?.trim();
  const team = params.team?.trim();

  const hasFilter = Boolean(
    eventId || eventIds.length > 0 || gameDate || sport || (team && team.replace(/[,()*]/g, '').trim())
  );
  if (!hasFilter) {
    const msg = 'refusing unfiltered game_judgments pull: need eventId(s), gameDate, sport, or team';
    console.warn(`[OnDemandSupabase] ${msg}`);
    return {
      ...empty,
      error: 'unfiltered_refused',
      detail: msg
    };
  }

  const judgments: any[] = [];
  const lineSnapshots: any[] = [];
  let pullFailed: string | undefined;

  try {
    const filters: string[] = [];
    if (eventIds.length > 1) {
      const inList = eventIds.map((id) => encodeURIComponent(id)).join(',');
      filters.push(`event_id=in.(${inList})`);
    } else if (eventId) {
      filters.push(`event_id=eq.${encodeURIComponent(eventId)}`);
    }
    if (gameDate) filters.push(`game_date=eq.${encodeURIComponent(gameDate)}`);
    if (sport) filters.push(`sport=eq.${encodeURIComponent(sport)}`);
    if (asOfIso) filters.push(`judged_at=lte.${encodeURIComponent(asOfIso)}`);
    if (team) {
      const safeTeam = team.replace(/[,()*]/g, '').trim();
      if (safeTeam) {
        filters.push(`or=(home_team.ilike.*${encodeURIComponent(safeTeam)}*,away_team.ilike.*${encodeURIComponent(safeTeam)}*)`);
      }
    }

    const queryPrefix = filters.length > 0 ? `${filters.join('&')}&` : '';
    const judgmentRows = await querySupabase(
      cfg,
      `game_judgments?${queryPrefix}order=judged_at.desc&limit=${limit}&select=event_id,game_date,sport,home_team,away_team,status,win_prob_home,win_prob_home_code,fair_spread,proj_margin,total_lean,side,confidence,reasons,arguments,odds_snapshot,model_snapshot,judged_at,rejudge_count`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn
    );
    if (Array.isArray(judgmentRows)) {
      for (const rawRow of judgmentRows) {
        if (gameDate && rawRow?.game_date && String(rawRow.game_date) !== gameDate) continue;
        if (sport && !sportsMatchFilter(rawRow?.sport, sport)) continue;
        const sanitized = sanitizeJudgmentForCutoff(rawRow, asOfMs);
        if (sanitized) {
          judgments.push(sanitized);
        }
      }
    }
  } catch (err: any) {
    pullFailed = String(err?.message || err);
    console.warn(`[OnDemandSupabase] game_judgments pull failed: ${pullFailed}`);
  }

  try {
    const targetEventIds = eventIds.length > 0
      ? eventIds
      : eventId
        ? [eventId]
        : Array.from(new Set(judgments.map((j: any) => j?.event_id).filter(Boolean))).slice(0, 8);

    if (targetEventIds.length > 0) {
      const inList = targetEventIds.map((id) => encodeURIComponent(String(id))).join(',');
      const snapFilters: string[] = [`event_id=in.(${inList})`];
      if (gameDate) snapFilters.push(`game_date=eq.${encodeURIComponent(gameDate)}`);
      if (sport) snapFilters.push(`sport=eq.${encodeURIComponent(sport)}`);
      if (asOfIso) snapFilters.push(`snapshot_at=lte.${encodeURIComponent(asOfIso)}`);
      const snapRows = await querySupabase(
        cfg,
        `line_snapshots?${snapFilters.join('&')}&order=snapshot_at.desc&limit=${limit * 2}&select=event_id,game_date,sport,book,spread,total,ml_home,ml_away,snapshot_at,is_baseline`,
        { method: 'GET', headers: { Prefer: 'return=representation' } },
        fetchFn
      );
      if (Array.isArray(snapRows)) {
        for (const srow of snapRows) {
          if (gameDate && srow?.game_date && String(srow.game_date) !== gameDate) continue;
          if (sport && !sportsMatchFilter(srow?.sport, sport)) continue;
          if (asOfMs !== undefined) {
            const snapMs = typeof srow?.snapshot_at === 'string' ? Date.parse(srow.snapshot_at) : Number.NaN;
            if (!Number.isFinite(snapMs) || snapMs > asOfMs) continue;
          }
          lineSnapshots.push(srow);
        }
      }
    }
  } catch (err: any) {
    const msg = String(err?.message || err);
    pullFailed = pullFailed ? `${pullFailed}; ${msg}` : msg;
    console.warn(`[OnDemandSupabase] line_snapshots pull failed: ${msg}`);
  }

  if (pullFailed) {
    return {
      ...empty,
      judgments,
      lineSnapshots,
      error: 'slim_pull_failed',
      detail: pullFailed
    };
  }

  if (judgments.length === 0 && lineSnapshots.length === 0) {
    const detail = 'no game_judgments or line_snapshots rows for the requested filters';
    if (params.requireHits) {
      console.warn(`[OnDemandSupabase] ${detail}`);
      return { ...empty, error: 'slim_pull_empty', detail };
    }
    return empty;
  }

  const lines: string[] = ['[DUELODDS SUPABASE ON-DEMAND DATA PULL]'];
  if (judgments.length > 0) {
    lines.push(`Recent/Matching Game Judgments (${judgments.length} rows):`);
    for (const j of judgments.slice(0, 6)) {
      const winProb = j.win_prob_home_code ?? j.win_prob_home;
      const probStr = typeof winProb === 'number' ? `P(Home)=${(winProb * 100).toFixed(1)}%` : '';
      const spreadVal = j.proj_margin != null ? `ProjMargin=${j.proj_margin}` : (j.fair_spread != null ? `FairSpread=${j.fair_spread}` : '');
      const statusStr = `Status=${j.status || 'active'}`;
      lines.push(
        `  • [${j.game_date || 'N/A'} | ${j.sport || 'sport'} | event_id=${j.event_id}] ${j.away_team} @ ${j.home_team} — ${[probStr, spreadVal, statusStr].filter(Boolean).join(', ')}`
      );
      const morningRecord = j.model_snapshot?.morning_record;
      if (morningRecord && typeof morningRecord === 'object') {
        lines.push(`    MorningRecord=${JSON.stringify(morningRecord)}`);
      }
    }
  }

  if (lineSnapshots.length > 0) {
    lines.push(`Line Snapshots (${lineSnapshots.length} rows):`);
    for (const srow of lineSnapshots.slice(0, 6)) {
      lines.push(
        `  • [event_id=${srow.event_id} | ${srow.is_baseline ? 'OPEN/BASELINE' : 'LIVE'}] Spread=${srow.spread ?? 'N/A'}, Total=${srow.total ?? 'N/A'}, ML(H/A)=${srow.ml_home ?? 'N/A'}/${srow.ml_away ?? 'N/A'} (${srow.snapshot_at || ''})`
      );
    }
  }

  return {
    judgments,
    lineSnapshots,
    formattedBlock: lines.join('\n')
  };
}


