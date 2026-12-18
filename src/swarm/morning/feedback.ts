import {
  recordProbabilityObservation,
  outcomeToScore
} from '../feedback/probabilityCalibration.ts';
import { globalFeedbackEngine, analystLedger, isPipelineAccuracyRole } from '../feedback.ts';
import { globalSpecialistProfiler } from '../loadBalancer.ts';
import type { MemoryCortex } from '../memory.ts';
import { querySupabase, type SupabaseConfig } from './supabase.ts';
import { espnBareEventId } from './espnSlate.ts';
import { extractSeatPicksFromModelSnapshot, resolveJudgmentPickSide } from './judgePrompt.ts';
import type { SlateGame } from './types.ts';

type OutcomeLabel = 'win' | 'loss' | 'push';
type PickSide = 'home' | 'away';

export interface SeatOutcome {
  seat: string;
  outcome: OutcomeLabel;
}

export interface FinalGameOutcome {
  eventId: string;
  workflowId: string;
  /** Workflow label: correctness of the final pick. */
  outcome: OutcomeLabel;
  /** Home-team label: calibration target for P(Home). */
  probabilityOutcome: OutcomeLabel;
  homeWin: boolean;
  predictionCorrect?: boolean;
  winProbHome: number;
  sportKey: string;
  homeScore: number;
  awayScore: number;
  brier?: number | null;
  seatOutcomes?: SeatOutcome[];
  attributedSeats?: string[];
}

export const DEFAULT_MORNING_SWARM_SEATS = [
  'Quant Proposer',
  'Market Proposer',
  'Risk Critic',
  'GodView Compiler'
] as const;

export function isSwarmFinalGradeReadOnly(env?: Record<string, string | undefined>): boolean {
  const e = env ?? (typeof process !== 'undefined' ? process.env : undefined);
  return e?.SWARM_FINAL_GRADE_READ_ONLY === '1';
}

function outcomeForPickSide(pick: PickSide, homeScore: number, awayScore: number): OutcomeLabel {
  if (homeScore === awayScore) return 'push';
  const homeWon = homeScore > awayScore;
  const pickWon = pick === 'home' ? homeWon : !homeWon;
  return pickWon ? 'win' : 'loss';
}

function predictionOutcomeForSide(
  side: PickSide | 'pass' | null,
  homeScore: number,
  awayScore: number
): OutcomeLabel {
  if (side !== 'home' && side !== 'away') return 'push';
  return outcomeForPickSide(side, homeScore, awayScore);
}

/**
 * Checks judged games against ESPN final results, settles completed games,
 * and passes the learning signal to the continuous calibration engine,
 * per-seat analyst ledger, and UCB1 specialist capability profiler.
 */
export async function gradeAndRecordFinalGames(
  cfg: SupabaseConfig | null,
  games: SlateGame[],
  gameDate: string,
  fetchFn: typeof fetch = fetch,
  /** v2: JUDGMENT_SCHEMA_V2 grades on win_prob_home_code and skips rows without math_version. */
  options?: {
    cortex?: MemoryCortex;
    v2?: boolean;
    /** Rows already graded by an earlier backfill call. Absent = grade every non-final row, as before. */
    skipEventIds?: Set<string>;
    /**
     * Backfill only: label prefix for a judgment with no workflow_id (a DuelOdds baseline judgment with no
     * swarm run). The row is graded and the learning records use `prefix + event_id`, so the loop can tell
     * these apart from real runs. Absent = such a row is not graded, as before.
     */
    baselineWorkflowPrefix?: string;
    /** Run-level deadline signal; aborted fetches keep their soft-failure behavior. */
    signal?: AbortSignal;
  }
): Promise<FinalGameOutcome[]> {
  const settledOutcomes: FinalGameOutcome[] = [];

  // Match completed games from the current slate. A stored event id keeps its league prefix
  // ('nhl-401892922') while the ESPN payload also carries the bare id ('401892922'); index both.
  const completedGamesMap = new Map<string, { homeScore: number; awayScore: number }>();
  for (const g of games) {
    if (g.rawEvent?.completed && g.rawEvent?.homeScore != null && g.rawEvent?.awayScore != null) {
      const score = { homeScore: g.rawEvent.homeScore, awayScore: g.rawEvent.awayScore };
      completedGamesMap.set(g.eventId, score);
      const bare = espnBareEventId(g.rawEvent?.id ?? g.eventId);
      if (bare && !completedGamesMap.has(bare)) completedGamesMap.set(bare, score);
    }
  }

  if (completedGamesMap.size === 0 && !cfg) {
    return settledOutcomes;
  }

  let unfinalizedJudgments: any[] = [];
  if (cfg) {
    try {
      // Query judgments that are not yet marked as 'final'
      const data = await querySupabase(
        cfg,
        `game_judgments?game_date=eq.${encodeURIComponent(gameDate)}&status=neq.final&select=${options?.v2 ? 'event_id,workflow_id,win_prob_home_code,math_version,sport,home_team,away_team,likely_winner,side,model_snapshot&math_version=not.is.null' : 'event_id,workflow_id,win_prob_home,sport,home_team,away_team,likely_winner,model_snapshot'}`,
        { method: 'GET', headers: { Prefer: 'return=representation' } },
        fetchFn,
        options?.signal
      );
      unfinalizedJudgments = Array.isArray(data) ? data : [];
    } catch (err) {
      unfinalizedJudgments = [];
    }
  }

  for (const judgment of unfinalizedJudgments) {
    if (options?.skipEventIds?.has(String(judgment.event_id))) continue;
    const storedEventId = String(judgment.event_id ?? '').trim();
    const scoreData =
      completedGamesMap.get(storedEventId) ??
      (storedEventId ? completedGamesMap.get(espnBareEventId(storedEventId)) : undefined);
    if (!scoreData) continue;
    if (options?.v2 && (judgment.math_version == null || judgment.win_prob_home_code == null)) continue;

    const { homeScore, awayScore } = scoreData;
    const isPush = homeScore === awayScore;
    const homeWin = homeScore > awayScore;
    // Calibration target for P(Home): home-team perspective.
    const probabilityOutcome: OutcomeLabel = isPush ? 'push' : homeWin ? 'win' : 'loss';
    const calibrationScore = outcomeToScore(probabilityOutcome);
    const winProbHome = Number((options?.v2 ? judgment.win_prob_home_code : judgment.win_prob_home) ?? 0.5);
    // A baseline judgment has no swarm run. It is graded only when the caller supplies a label prefix.
    const workflowId =
      (judgment.workflow_id == null ? '' : String(judgment.workflow_id).trim()) ||
      (options?.baselineWorkflowPrefix ? `${options.baselineWorkflowPrefix}${storedEventId}` : '');
    const sportKey = judgment.sport || 'unknown';
    if (!workflowId) continue;

    const homeTeam = String(judgment.home_team ?? '');
    const awayTeam = String(judgment.away_team ?? '');
    // Workflow label: correctness of the final pick, not the home-team outcome.
    const pickSide = resolveJudgmentPickSide(judgment);
    const outcome = predictionOutcomeForSide(pickSide, homeScore, awayScore);

    // Each seat gets the outcome of its own pick. Seats without a known pick get no credit.
    const seatPicks = extractSeatPicksFromModelSnapshot(judgment.model_snapshot, homeTeam, awayTeam);
    const seatOutcomes: SeatOutcome[] = [];
    for (const [seat, side] of Object.entries(seatPicks)) {
      if (isPipelineAccuracyRole(seat)) continue;
      seatOutcomes.push({ seat, outcome: outcomeForPickSide(side, homeScore, awayScore) });
    }
    const attributedSeats = seatOutcomes.map((entry) => entry.seat);

    // 1. Record in probability calibration engine (moves calibration after 8 samples)
    if (workflowId && !workflowId.startsWith('wf-judgment-')) {
      if (calibrationScore != null && Number.isFinite(winProbHome) && winProbHome > 0 && winProbHome < 1) {
        recordProbabilityObservation({
          workflowId,
          appId: 'duelodds',
          predictedProbability: winProbHome,
          outcome: calibrationScore,
          sportKey,
          gradedAt: new Date().toISOString()
        });
      }

      // 2. Feed each credited seat's own pick outcome into the ledger & capability profiler.
      // The event id is the stable grading result id: a retry skips, a corrected score replaces in place.
      const seatResultId = storedEventId || workflowId;
      for (const { seat, outcome: seatOutcome } of seatOutcomes) {
        analystLedger.recordOutcome('duelodds', seat, seatOutcome, { resultId: seatResultId });
        globalSpecialistProfiler.recordAccuracy(seat, seatOutcome, 'duelodds', seatResultId);
      }

      const brier = Number.isFinite(winProbHome)
        ? Math.round(Math.pow(winProbHome - (isPush ? 0.5 : (homeWin ? 1 : 0)), 2) * 1000) / 1000
        : null;
      const predictionCorrect = outcome === 'push' ? undefined : outcome === 'win';

      // 3. Persist outcome in continuous feedback knowledge repository. Store both labels.
      try {
        globalFeedbackEngine.getKnowledgeRepository().persistOutcome({
          id: workflowId,
          workflowId,
          appId: 'duelodds',
          task: `Morning Judgment: ${judgment.away_team} @ ${judgment.home_team}`,
          outcome,
          probabilityOutcome,
          homeWin: !isPush && homeWin,
          ...(predictionCorrect !== undefined ? { predictionCorrect } : {}),
          homeScore,
          awayScore,
          predictedProbability: Number.isFinite(winProbHome) ? winProbHome : undefined,
          sportKey,
          agentRoles: attributedSeats,
          ...(seatOutcomes.length > 0 ? { seatOutcomes } : {}),
          feedbackProcessed: true,
          metrics: {
            accuracyScore: outcome === 'win' ? 1.0 : outcome === 'loss' ? 0.0 : 0.5,
            durationMs: 0,
            tokensConsumed: 0,
            tokenSavings: 0,
            errorCount: 0,
            hardErrorCount: 0,
            failoverCount: 0,
            timestamp: Date.now()
          },
          gradedAt: Date.now()
        } as any);
      } catch (err) {
        // Non-fatal logging for knowledge repo persistence
      }

      // 3b. Grade corresponding episodic memory in MemoryCortex when provided
      if (options?.cortex) {
        try {
          await options.cortex.gradeMemoryByWorkflowId({
            workflowId,
            originApp: 'duelodds',
            outcome,
            brierScore: brier ?? undefined,
            margin: homeScore - awayScore,
            predictedProbability: Number.isFinite(winProbHome) ? winProbHome : undefined,
            settledSummary: `${judgment.away_team} ${awayScore} @ ${judgment.home_team} ${homeScore} (${outcome.toUpperCase()})`
          });
        } catch {
          // Non-fatal
        }
      }

      // 4. Mark row status = 'final' in Supabase
      // Same shape and Brier formula as the DuelOdds Worker grader (cloudflare/src/morningJudgments.ts), which
      // DuelOdds learningLedgers reads (result.home_win, result.margin, brier). A push counts as home_win false.
      // result.outcome holds prediction correctness.
      if (cfg && !isSwarmFinalGradeReadOnly()) {
        try {
          await querySupabase(
            cfg,
            `game_judgments?game_date=eq.${encodeURIComponent(gameDate)}&event_id=eq.${encodeURIComponent(judgment.event_id)}`,
            {
              method: 'PATCH',
              // The live column is `result` jsonb; there is no final_result column (that PATCH failed with PGRST204).
              body: JSON.stringify({
                status: 'final',
                result: {
                  home_score: homeScore,
                  away_score: awayScore,
                  home_win: homeWin,
                  margin: homeScore - awayScore,
                  total: homeScore + awayScore,
                  outcome,
                  settled_at: new Date().toISOString(),
                },
                brier,
              })
            },
            fetchFn,
            options?.signal
          );
        } catch (patchErr) {
          console.warn(`[Morning Feedback] Failed to patch game_judgments status for ${judgment.event_id}:`, patchErr);
        }
      }

      settledOutcomes.push({
        eventId: judgment.event_id,
        workflowId,
        outcome,
        probabilityOutcome,
        homeWin: !isPush && homeWin,
        ...(predictionCorrect !== undefined ? { predictionCorrect } : {}),
        winProbHome,
        sportKey,
        homeScore,
        awayScore,
        brier,
        ...(seatOutcomes.length > 0 ? { seatOutcomes } : {}),
        attributedSeats
      });
    }
  }

  return settledOutcomes;
}
