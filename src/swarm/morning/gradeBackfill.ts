/**
 * Admin backfill: grade one past game date from real ESPN final scores.
 *
 * It reuses the morning pipeline's gradeAndRecordFinalGames (status, result, brier, calibration,
 * analyst ledger, specialist profiler) on the same slate fetcher. Only games ESPN reports as
 * completed with a real score are graded; a game that is not finished is never graded, and no
 * score is ever invented. A second call for the same date finds the rows already graded and
 * records no second calibration or ledger entry.
 */
import { espnBareEventId, fetchDaySlate } from './espnSlate.ts';
import { gradeAndRecordFinalGames, isSwarmFinalGradeReadOnly } from './feedback.ts';
import { isJudgmentSchemaV2 } from './judgment.ts';
import { getSupabaseConfig, querySupabase } from './supabase.ts';

/**
 * Learning label for a DuelOdds baseline judgment that has no swarm run. The row keeps workflow_id NULL;
 * the label goes only on the learning records, so a real run stays separate from a baseline pick.
 */
export const BASELINE_WORKFLOW_PREFIX = 'baseline:duelodds:';

/** The ESPN board is Eastern-day based: look one board day on each side of the stored game_date. */
export const ESPN_SLATE_WINDOW_DAYS = 1;

export interface GradeBackfillResult {
  date: string;
  judgmentsSeen: number;
  graded: number;
  /** Graded rows that have no swarm run (workflow_id NULL), labelled `baseline:duelodds:<event_id>`. */
  baselineGraded: number;
  skipped: number;
  byOutcome: { win: number; loss: number; push: number };
  /** Why each skipped row was not graded (one key per row). */
  skippedReasons: Record<string, number>;
  /** True when SWARM_FINAL_GRADE_READ_ONLY=1: learning is recorded, game_judgments is not patched. */
  readOnly: boolean;
}

export class GradeBackfillError extends Error {
  readonly reason: string;
  readonly status: number;

  constructor(reason: string, message: string, status: number) {
    super(message);
    this.name = 'GradeBackfillError';
    this.reason = reason;
    this.status = status;
  }
}

export interface GradeBackfillOptions {
  /** Game date as YYYY-MM-DD. The caller validates the format. */
  date: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
}

/**
 * Grades one past date. Makes no write to the live store it does not own: it PATCHes
 * game_judgments only through gradeAndRecordFinalGames, exactly as the morning run does.
 */
export async function runGradeBackfill(options: GradeBackfillOptions): Promise<GradeBackfillResult> {
  const env = options.env ?? (typeof process !== 'undefined' ? process.env : {});
  const fetchFn = options.fetchFn ?? fetch;
  const gameDate = String(options.date || '').trim();

  const cfg = getSupabaseConfig(env);
  if (!cfg) {
    throw new GradeBackfillError(
      'supabase_not_configured',
      'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY missing',
      503
    );
  }

  // The only score source: the same ESPN slate fetcher the morning run uses, widened by one board day
  // on each side. A Central-time game can sit on the previous or next Eastern board day.
  const slate = await fetchDaySlate(gameDate, fetchFn, {
    previousDays: ESPN_SLATE_WINDOW_DAYS,
    nextDays: ESPN_SLATE_WINDOW_DAYS
  });
  const onSlate = new Set<string>();
  const completed = new Set<string>();
  for (const game of slate.games) {
    const bareId = espnBareEventId(game.rawEvent?.id ?? game.eventId);
    onSlate.add(game.eventId);
    if (bareId) onSlate.add(bareId);
    const homeScore = game.rawEvent?.homeScore;
    const awayScore = game.rawEvent?.awayScore;
    if (
      game.rawEvent?.completed === true &&
      typeof homeScore === 'number' &&
      Number.isFinite(homeScore) &&
      typeof awayScore === 'number' &&
      Number.isFinite(awayScore)
    ) {
      completed.add(game.eventId);
      if (bareId) completed.add(bareId);
    }
  }

  let rows: any[] = [];
  try {
    const data = await querySupabase(
      cfg,
      `game_judgments?game_date=eq.${encodeURIComponent(gameDate)}&select=event_id,status,result,brier,workflow_id,math_version`,
      { method: 'GET', headers: { Prefer: 'return=representation' } },
      fetchFn
    );
    rows = Array.isArray(data) ? data : [];
  } catch (err: any) {
    throw new GradeBackfillError('judgments_read_failed', String(err?.message || err), 502);
  }

  const v2 = isJudgmentSchemaV2(env);
  const readOnly = isSwarmFinalGradeReadOnly(env);

  const skippedReasons: Record<string, number> = {};
  const bump = (reason: string): void => {
    skippedReasons[reason] = (skippedReasons[reason] || 0) + 1;
  };
  const skipEventIds = new Set<string>();
  const baselineEventIds = new Set<string>();
  let gradable = 0;

  for (const row of rows) {
    const eventId = String(row?.event_id || '').trim();
    // Already graded on an earlier call (or by the morning run): never double count.
    if (row?.status === 'final' || row?.result != null || row?.brier != null) {
      bump('already_graded');
      if (eventId) skipEventIds.add(eventId);
      continue;
    }
    if (!eventId) {
      bump('missing_event_id');
      continue;
    }
    // Match the stored league-prefixed id against the bare ESPN id.
    const bareId = espnBareEventId(eventId);
    if (!onSlate.has(eventId) && !onSlate.has(bareId)) {
      bump('no_espn_event');
      continue;
    }
    if (!completed.has(eventId) && !completed.has(bareId)) {
      bump('not_final_in_espn');
      continue;
    }
    const storedWorkflowId = row?.workflow_id == null ? '' : String(row.workflow_id).trim();
    if (storedWorkflowId.startsWith('wf-judgment-')) {
      bump('pipeline_placeholder');
      continue;
    }
    if (!storedWorkflowId) baselineEventIds.add(eventId);
    if (v2 && row?.math_version == null) {
      bump('missing_math_version');
      continue;
    }
    gradable++;
  }

  let settled: Awaited<ReturnType<typeof gradeAndRecordFinalGames>> = [];
  try {
    settled = await gradeAndRecordFinalGames(cfg, slate.games, gameDate, fetchFn, {
      v2,
      skipEventIds,
      baselineWorkflowPrefix: BASELINE_WORKFLOW_PREFIX
    });
  } catch (err: any) {
    throw new GradeBackfillError('grade_failed', String(err?.message || err), 502);
  }

  const byOutcome = { win: 0, loss: 0, push: 0 };
  let baselineGraded = 0;
  for (const outcome of settled) {
    byOutcome[outcome.outcome] += 1;
    if (baselineEventIds.has(String(outcome.eventId))) baselineGraded++;
  }

  const graded = settled.length;
  if (gradable > graded) {
    skippedReasons.grader_skipped = gradable - graded;
  }

  return {
    date: gameDate,
    judgmentsSeen: rows.length,
    graded,
    baselineGraded,
    skipped: Math.max(0, rows.length - graded),
    byOutcome,
    skippedReasons,
    readOnly
  };
}
