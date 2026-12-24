import { fetchDaySlate, sanitizeDateStrings } from './espnSlate.ts';
import {
  buildJudgePrompt,
  buildProposerPrompt,
  formatGameToColumnar,
  parseAndValidateJudgeOutputWithError,
  computeModelSnapshot,
  deriveSeatPicksFromWorkflowEvents,
  JUDGE_MANAGER_INSTRUCTION,
  buildProposerPromptV2,
  parseAndValidateJudgeOutputV2,
  computeModelSnapshotV2,
  JUDGE_MANAGER_INSTRUCTION_V2,
  JUDGE_MANAGER_INSTRUCTION_V2_FACTORS,
  morningSeatSystemPrompts
} from './judgePrompt.ts';
import { isJudgmentSchemaV2 } from './judgment.ts';
import { buildMorningRecord } from './morningRecord.ts';
import { isJudgmentFactors } from './factorIds.ts';
import { isMorningMemoryRetrievalEnabled } from './memoryFlag.ts';
import {
  isMorningJudgeVerificationEnabled,
  verifyMorningJudgeOutput,
  type MorningJudgeVerificationSummary
} from './judgeOutputVerifier.ts';
import {
  applyMorningCriticVetoBinding,
  isMorningCriticVetoBindingEnabled,
  type MorningCriticVetoOutcome
} from './criticVetoBinding.ts';
import {
  isMorningGameBlackboardEnabled,
  readMorningGameBlackboardMaxGames,
  createGameBlackboard,
  recordJudgeBlackboardStage,
  buildGameBlackboardPersistence,
  formatGameBlackboardLog,
  type GameBlackboard
} from './gameBlackboard.ts';
import {
  getSupabaseConfig,
  partitionSlateGames,
  upsertGameJudgment,
  upsertGameJudgmentV2,
  recordRejectedJudgmentV2,
  fetchPregameLearningContext,
  hydrateCalibrationFromSupabase,
  type PregameLearningContext,
  type SupabaseConfig
} from './supabase.ts';
import { gradeAndRecordFinalGames } from './feedback.ts';
import type { MorningBatchResult, MorningNotRetriedGame, MorningSkippedGame, SlateGame } from './types.ts';
import { morningClaimKey, type MorningClaimStore } from "./singleFlight.ts";
import { executeSwarmWorkflow } from '../engine/index.ts';
import {
  isGameEvidencePlanEnabled,
  planGameEvidence,
  formatEvidencePlanLog,
  buildGameEvidenceFactsFromMorningGame,
  type GameEvidencePlan
} from '../engine/evidencePlanner.ts';
import { createRunMemoryBudget, type RunMemoryBudget } from '../engine/memoryGrounding.ts';
import type { MemoryCortex } from '../memory.ts';
import { recordSeatFeedback, snapshotSeatOutput } from '../engine/seatFeedback.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import {
  formatPerGameBetaSummary,
  isMorningPerGameBetaEnabled,
  runMorningPerGameBeta,
  type PerGameBetaDeps
} from './perGameBeta.ts';
import { loadSavedBoardResumeGames } from './resume.ts';

export * from "./types.ts";
export * from "./espnSlate.ts";
export * from "./judgePrompt.ts";
export * from "./judgment.ts";
export * from "./supabase.ts";
export * from "./feedback.ts";
export * from "./singleFlight.ts";
export * from "./memoryFlag.ts";
export * from "./judgeOutputVerifier.ts";
export * from "./criticVetoBinding.ts";
export * from "./gameBlackboard.ts";
export * from "./perGameBeta.ts";

export interface MorningAgentConfig {
  id: string;
  role: string;
  provider: 'gemini' | 'groq' | 'openrouter' | 'cohere';
  model: string;
}

/**
 * Builds the default 4-agent DuelOdds pregame topology based on available API keys:
 * - a1: Quant Proposer (gemini-3.1-flash-lite) if GEMINI_API_KEY
 * - a2: Market Proposer (openai/gpt-oss-120b) if GROQ_API_KEY
 * - critic: Risk Critic (nvidia/nemotron-3.5-lightning:free) if OPENROUTER_API_KEY
 * - manager: GodView Compiler uses Cohere (command-a-03-2025) when COHERE_API_KEY is set
 */
export function buildDefaultAgents(env: Record<string, string | undefined> = {}): MorningAgentConfig[] {
  const agents: MorningAgentConfig[] = [];

  if (env.GEMINI_API_KEY?.trim()) {
    agents.push({
      id: 'a1',
      role: 'Quant Proposer',
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite'
    });
  }

  if (env.GROQ_API_KEY?.trim()) {
    agents.push({
      id: 'a2',
      role: 'Market Proposer',
      provider: 'groq',
      model: 'openai/gpt-oss-120b'
    });
  }

  if (env.OPENROUTER_API_KEY?.trim()) {
    agents.push({
      id: 'critic',
      role: 'Risk Critic',
      provider: 'openrouter',
      model: 'nvidia/nemotron-3.5-lightning:free'
    });
  }

  if (env.COHERE_API_KEY?.trim()) {
    agents.push({
      id: 'manager',
      role: 'GodView Compiler',
      provider: 'cohere',
      model: 'command-a-03-2025'
    });
  }

  return agents;
}

export interface MorningSlateOptions {
  dateInput?: string;
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  executeWorkflowFn?: typeof executeSwarmWorkflow;
  /** R3-S1: skip games claimed by another run in the last 20 minutes, and claim the rest. The route passes morningClaims. */
  claims?: MorningClaimStore;
  /** Clock for claims (tests). */
  now?: () => number;
  /** Override the run-level deadline (tests); defaults to the morning run budget. */
  runDeadlineMs?: number;
  /** S4a: optional shared slate memory budget (inspection/tests). Fresh default is created per slate. */
  runMemoryBudget?: RunMemoryBudget;
  /** AG6: shared cortex for morning judge seat feedback lessons. */
  memoryCortex?: MemoryCortex;
  /** Incoming deep analysis flag; morning runs force this false. */
  enableDeepAnalysis?: boolean;
  /** Incoming settings checked for an overridden deep analysis flag. */
  settings?: { enableDeepAnalysis?: boolean; [key: string]: any };
  /** Incoming context checked for an overridden deep analysis flag. */
  context?: {
    enableDeepAnalysis?: boolean;
    settings?: { enableDeepAnalysis?: boolean; [key: string]: any };
  };
  /** Morning per-game beta job option; also enabled by MORNING_PER_GAME_BETA=1|true. */
  perGameBeta?: boolean;
  /** Resume mode: run only not-run and failed games for the date from the saved board, with no new board pull. */
  resume?: boolean;
  /** Optional retry filter: with resume, run only these saved-board event ids (no board or odds pull). */
  eventIds?: string[];
  /** Test seam for the per-game beta two-seat runner. */
  perGameBetaDeps?: PerGameBetaDeps;
}

/** Per-run guard for Render Free: a hard game cap and a wall-clock budget, both overridable from env. */
export const MORNING_DEFAULT_MAX_GAMES_PER_RUN = 40;
export const MORNING_DEFAULT_RUN_BUDGET_MS = 25 * 60 * 1000;
/** S4a: one small lesson cap for the whole slate, not one per game. */
export const MORNING_SLATE_MEMORY_LESSON_LIMIT = 3;
/** AG1: exactly one validation retry for a failed morning judge answer. Constant, not an env var. */
export const MORNING_JUDGE_VALIDATION_RETRY_MAX = 1;
const MORNING_JUDGE_RETRY_PREVIOUS_MAX_CHARS = 4000;

/** Builds the single retry prompt: original task + validation error + previous answer. */
export function buildMorningJudgeRetryTask(
  originalTask: string,
  validationError: string,
  previousAnswer: unknown
): string {
  let previousText = '';
  if (typeof previousAnswer === 'string') {
    previousText = previousAnswer;
  } else {
    try {
      previousText = JSON.stringify(previousAnswer ?? null);
    } catch {
      previousText = String(previousAnswer ?? '');
    }
  }
  const trimmedPrevious = previousText.length > MORNING_JUDGE_RETRY_PREVIOUS_MAX_CHARS
    ? `${previousText.slice(0, MORNING_JUDGE_RETRY_PREVIOUS_MAX_CHARS)}...[truncated]`
    : previousText;
  return `${originalTask}\n\n[RETRY AFTER VALIDATION FAILURE]\nYour previous answer failed validation: ${validationError}\nPrevious answer:\n${trimmedPrevious || '(empty)'}\nFix the validation error and return a complete, corrected standalone answer in the required JSON format.`;
}

export function createMorningSlateMemoryBudget(): RunMemoryBudget {
  return createRunMemoryBudget({ lessonLimit: MORNING_SLATE_MEMORY_LESSON_LIMIT });
}

export interface MorningRunLimits {
  maxGames: number;
  budgetMs: number;
}

/** Reads MORNING_RUN_MAX_GAMES / MORNING_RUN_BUDGET_MS; a missing or invalid value keeps the default. */
export function readMorningRunLimits(env: Record<string, string | undefined> = {}): MorningRunLimits {
  const maxRaw = Number(env.MORNING_RUN_MAX_GAMES);
  const budgetRaw = Number(env.MORNING_RUN_BUDGET_MS);
  return {
    maxGames: Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : MORNING_DEFAULT_MAX_GAMES_PER_RUN,
    budgetMs: Number.isFinite(budgetRaw) && budgetRaw > 0 ? Math.floor(budgetRaw) : MORNING_DEFAULT_RUN_BUDGET_MS
  };
}

/** A game can only be judged when the board posted at least one price for it. */
export function hasPostedPrice(game: SlateGame): boolean {
  const o = game.oddsSnapshot;
  if (!o) return false;
  return o.spread != null || o.overUnder != null || o.homeMoneyLine != null || o.awayMoneyLine != null;
}

/** Skip reasons that still count as a judged slate (the game needs no work from this run). */
export const MORNING_ACCOUNTED_SKIP_REASONS: ReadonlySet<string> = new Set([
  'already_judged_today',
  'validation_failed',
  'no_price',
  'not_retried'
]);

class MorningRunTimeoutError extends Error {
  readonly step: string;
  readonly timeoutMs: number;
  constructor(step: string, timeoutMs: number) {
    super(`Morning run timed out after ${timeoutMs}ms during ${step}`);
    this.name = 'MorningRunTimeoutError';
    this.step = step;
    this.timeoutMs = timeoutMs;
  }
}

function isMorningRunTimeoutError(err: unknown): err is MorningRunTimeoutError {
  return Boolean(err && typeof err === 'object' && (err as Error).name === 'MorningRunTimeoutError');
}

function buildTimedOutMorningResult(args: {
  gameDate: string;
  step: string;
  timeoutMs: number;
  errors: Array<{ eventId: string; error: string }>;
  slateGames?: number;
  pricedGames?: number;
  judged?: number;
  replaced?: number;
  skipped?: number;
  skippedClaimed?: number;
  skippedGames?: MorningSkippedGame[];
  snapshots?: number;
  settled?: number;
}): MorningBatchResult {
  return {
    ok: false,
    complete: false,
    status: 'timed_out',
    timedOut: true,
    timedOutStep: args.step,
    gameDate: args.gameDate,
    ...(args.slateGames !== undefined ? { slateGames: args.slateGames } : {}),
    ...(args.pricedGames !== undefined ? { pricedGames: args.pricedGames } : {}),
    judged: args.judged ?? 0,
    replaced: args.replaced ?? 0,
    skipped: args.skipped ?? 0,
    ...(args.skippedClaimed !== undefined ? { skippedClaimed: args.skippedClaimed } : {}),
    skippedGames: args.skippedGames ?? [],
    capped: false,
    snapshots: args.snapshots ?? 0,
    errors: [
      ...args.errors,
      { eventId: 'run', error: `Morning run timed out after ${args.timeoutMs}ms during ${args.step}` }
    ],
    settled: args.settled ?? 0
  };
}

/**
 * Executes the complete morning slate pipeline:
 * 1. Build default agents from env keys; fail fast if none exist
 * 2. Fetch ESPN slate across NFL, NBA, MLB, NHL, WNBA, NCAAF, NCAAB
 * 3. Query Supabase game_judgments (skip swarm, replace direct/null)
 * 4. Run swarm analyze path with buildJudgePrompt and settings.agents (no direct fallback)
 * 5. Upsert game_judgments with judge_source: "swarm" and real workflow_id
 * 6. Read line_snapshots only for pregame context; TPS does not write line_snapshots
 * 7. Record feedback for completed games to drive calibration
 * 8. Return structured batch summary
 */
export async function runMorningSlate(options: MorningSlateOptions = {}): Promise<MorningBatchResult> {
  const {
    dateInput,
    env = typeof process !== 'undefined' ? process.env : {},
    fetchFn = fetch,
    executeWorkflowFn = executeSwarmWorkflow,
    claims,
    now = Date.now
  } = options;

  const { gameDate } = sanitizeDateStrings(dateInput);

  // O17: morning games never run the slow deep-analysis verification loop.
  // Set it explicitly here and pass it to every per-game request; ignore incoming true values.
  const morningEnableDeepAnalysis = false;
  const incomingDeepAnalysis =
    options.enableDeepAnalysis === true ||
    options.settings?.enableDeepAnalysis === true ||
    options.context?.enableDeepAnalysis === true ||
    options.context?.settings?.enableDeepAnalysis === true;
  if (incomingDeepAnalysis) {
    console.warn('[Morning Slate] enableDeepAnalysis=true was requested; forcing enableDeepAnalysis=false for morning runs');
  }

  // Build default agents from available provider keys
  const agents = buildDefaultAgents(env);
  if (agents.length === 0) {
    return {
      ok: false,
      gameDate,
      judged: 0,
      replaced: 0,
      skipped: 0,
      snapshots: 0,
      outcome: 'no_remaining_provider',
      errors: [{
        eventId: 'slate',
        error: 'no_remaining_provider: No active LLM provider keys found (GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY, COHERE_API_KEY). Unable to judge slate.'
      }],
      settled: 0
    };
  }

  const { maxGames, budgetMs } = readMorningRunLimits(env);
  // S4a/S4b: all games in one slate share one run memory budget. Retrieval is off unless
  // MORNING_MEMORY_RETRIEVAL is on, and this cap keeps a large slate from multiplying reads.
  const slateMemoryBudget = options.runMemoryBudget ?? createMorningSlateMemoryBudget();
  const morningMemoryRetrievalEnabled = isMorningMemoryRetrievalEnabled(env);
  // AG8 (default off): deterministic structural/claim verification after parse, before storage.
  const morningJudgeVerificationEnabled = isMorningJudgeVerificationEnabled(env);
  // AG2 (default off): bind morning judge output to cited stage-2 critic vetoes.
  const morningCriticVetoBindingEnabled = isMorningCriticVetoBindingEnabled(env);
  // AG7 (default off): shared morning GameBlackboard with a per-slate pilot cap.
  const morningGameBlackboardEnabled = isMorningGameBlackboardEnabled(env);
  const morningGameBlackboardMaxGames = readMorningGameBlackboardMaxGames(env);
  // AG10 (default off): deterministic per-game evidence checklist, log-only in morning.
  const gameEvidencePlanEnabled = isGameEvidencePlanEnabled(env);
  const configuredDeadlineMs = Number(options.runDeadlineMs);
  const runDeadlineMs = Number.isFinite(configuredDeadlineMs) && configuredDeadlineMs > 0
    ? Math.floor(configuredDeadlineMs)
    : budgetMs;
  const errors: Array<{ eventId: string; error: string }> = [];

  // One controller and deadline timer for the whole morning run. The timer aborts
  // in-flight fetches/agent calls and rejects the active step even if a caller ignores the signal.
  const runAbort = new AbortController();
  let activeStep = 'initializing';
  let deadlineTimedOut = false;
  let deadlineStep = '';
  let rejectDeadline: ((err: MorningRunTimeoutError) => void) | undefined;
  const deadlinePromise = new Promise<never>((_, reject) => {
    rejectDeadline = reject;
  });
  deadlinePromise.catch(() => {});
  const deadlineTimer = setTimeout(() => {
    deadlineTimedOut = true;
    deadlineStep = activeStep;
    runAbort.abort('run_deadline_exceeded');
    console.error(`[Morning Slate] Run deadline exceeded after ${runDeadlineMs}ms while running ${deadlineStep}; aborting in-flight calls`);
    rejectDeadline?.(new MorningRunTimeoutError(deadlineStep, runDeadlineMs));
  }, runDeadlineMs);
  if (typeof (deadlineTimer as any).unref === 'function') (deadlineTimer as any).unref();
  const clearRunDeadline = () => clearTimeout(deadlineTimer);

  const awaitRunStep = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    activeStep = step;
    if (deadlineTimedOut || runAbort.signal.aborted) {
      throw new MorningRunTimeoutError(deadlineStep || step, runDeadlineMs);
    }
    try {
      const value = await Promise.race([work(), deadlinePromise]);
      if (deadlineTimedOut || runAbort.signal.aborted) {
        throw new MorningRunTimeoutError(deadlineStep || step, runDeadlineMs);
      }
      return value;
    } catch (err) {
      if (deadlineTimedOut) throw new MorningRunTimeoutError(deadlineStep || step, runDeadlineMs);
      throw err;
    }
  };

  // Query Supabase config before slate load so resume mode can skip the ESPN board pull.
  const cfg: SupabaseConfig | null = getSupabaseConfig(env);
  // JUDGMENT_SCHEMA_V2 (default off): off = v1 prompts, parse, columns and selects exactly as before.
  // Do not set it until the DuelOdds game_judgments v2 migration and backfill are applied.
  const v2 = isJudgmentSchemaV2(env);
  // JUDGMENT_FACTORS (default off): only with v2. Off = the v2 prompt and parse exactly as before.
  const factors = v2 && isJudgmentFactors(env);
  // AG3: each proposer seat gets its own role brief as its system instruction.
  const morningSeatPrompts = morningSeatSystemPrompts({ v2, factors });
  const isResume = options.resume === true;
  const resumeEventIds = isResume && Array.isArray(options.eventIds) ? options.eventIds : undefined;
  let resumeNotRetried: MorningNotRetriedGame[] = [];
  let slate: { games: SlateGame[] };
  let partitionResult: Awaited<ReturnType<typeof partitionSlateGames>> = {
    gamesToJudge: [],
    gamesToReplace: [],
    skippedCount: 0,
    existingJudgments: new Map()
  };

  if (isResume) {
    if (!cfg) {
      clearRunDeadline();
      return {
        ok: false,
        resume: true,
        gameDate,
        judged: 0,
        replaced: 0,
        skipped: 0,
        snapshots: 0,
        errors: [{ eventId: 'slate', error: 'resume_requires_supabase' }]
      };
    }
    try {
      try {
        await awaitRunStep('hydrate_calibration', () => hydrateCalibrationFromSupabase(cfg, fetchFn, v2, runAbort.signal));
      } catch (err) {
        if (deadlineTimedOut || isMorningRunTimeoutError(err)) throw err;
      }
      const saved = await awaitRunStep('load_saved_board', () =>
        loadSavedBoardResumeGames(cfg, gameDate, fetchFn, runAbort.signal, resumeEventIds)
      );
      resumeNotRetried = saved.notRetried;
      slate = { games: saved.boardGames };
      partitionResult = {
        gamesToJudge: saved.resumeEntries.filter((entry) => !entry.isReplace).map((entry) => entry.game),
        gamesToReplace: saved.resumeEntries.filter((entry) => entry.isReplace).map((entry) => entry.game),
        skippedCount: saved.excludedGames.length,
        existingJudgments: new Map()
      };
    } catch (err: any) {
      if (deadlineTimedOut || isMorningRunTimeoutError(err)) {
        clearRunDeadline();
        return buildTimedOutMorningResult({
          gameDate,
          step: deadlineStep || err?.step || 'load_saved_board',
          timeoutMs: runDeadlineMs,
          errors
        });
      }
      clearRunDeadline();
      throw err;
    }
  } else {
    // 1. Fetch ESPN slate
    try {
      slate = await awaitRunStep('fetch_slate', () => fetchDaySlate(dateInput, fetchFn, { signal: runAbort.signal }));
    } catch (err: any) {
      if (deadlineTimedOut || isMorningRunTimeoutError(err)) {
        clearRunDeadline();
        return buildTimedOutMorningResult({
          gameDate,
          step: deadlineStep || err?.step || 'fetch_slate',
          timeoutMs: runDeadlineMs,
          errors
        });
      }
      clearRunDeadline();
      throw err;
    }

    if (!slate.games || slate.games.length === 0) {
      clearRunDeadline();
      return {
        ok: true,
        gameDate,
        judged: 0,
        replaced: 0,
        skipped: 0,
        snapshots: 0,
        errors: []
      };
    }

    // 2. Query Supabase and partition slate games
    try {
      if (cfg) {
        try {
          await awaitRunStep('hydrate_calibration', () => hydrateCalibrationFromSupabase(cfg, fetchFn, v2, runAbort.signal));
        } catch (err) {
          if (deadlineTimedOut || isMorningRunTimeoutError(err)) throw err;
        }
      }
      partitionResult = await awaitRunStep('partition_slate', () =>
        partitionSlateGames(cfg, slate.games, gameDate, fetchFn, v2, runAbort.signal)
      );
    } catch (err: any) {
      if (deadlineTimedOut || isMorningRunTimeoutError(err)) {
        clearRunDeadline();
        return buildTimedOutMorningResult({
          gameDate,
          step: deadlineStep || err?.step || 'partition_slate',
          timeoutMs: runDeadlineMs,
          errors,
          slateGames: slate.games.length,
          pricedGames: 0
        });
      }
      clearRunDeadline();
      throw err;
    }
  }
  const {
    gamesToJudge,
    gamesToReplace,
    skippedCount,
    existingJudgments
  } = partitionResult;

  const gamesToProcess: Array<{ game: SlateGame; isReplace: boolean }> = [
    ...gamesToReplace.map((g) => ({ game: g, isReplace: true })),
    ...gamesToJudge.map((g) => ({ game: g, isReplace: false }))
  ];

  // Every game left out of the loop stays explainable: an existing swarm row, or no posted price.
  const skippedGames: MorningSkippedGame[] = [];
  const noteSkip = (game: SlateGame, reason: MorningSkippedGame['reason'], detail?: string) => {
    skippedGames.push({ eventId: game.eventId, reason, ...(detail ? { detail } : {}) });
  };

  const selectedIds = new Set(gamesToProcess.map(({ game }) => game.eventId));
  if (resumeEventIds !== undefined) {
    for (const skipped of resumeNotRetried) {
      skippedGames.push({ eventId: skipped.eventId, reason: 'not_retried', detail: skipped.reason });
    }
  } else {
    for (const game of slate.games) {
      if (selectedIds.has(game.eventId)) continue;
      const existing = existingJudgments?.get(game.eventId);
      noteSkip(
        game,
        !hasPostedPrice(game)
          ? 'no_price'
          : (existing?.validation_flag === 'validation_failed' ? 'validation_failed' : 'already_judged_today')
      );
    }
  }

  // A game with no posted price cannot be judged: the judge would have to invent a line. Skip it and say why.
  const pricedGames = gamesToProcess.filter(({ game }) => hasPostedPrice(game));
  for (const { game } of gamesToProcess) {
    if (!hasPostedPrice(game)) noteSkip(game, 'no_price');
  }

  // Per-game beta (default off): one analyst + one critic per game, fresh context, one board pull.
  // Resume mode always uses the per-game path over the saved board with zero new board pulls.
  if (isResume || options.perGameBeta === true || isMorningPerGameBetaEnabled(env)) {
    // A replacement that fails must not overwrite an existing judgment row; failed placeholders may still update.
    const betaGames = pricedGames.map((entry) => {
      const existing = existingJudgments?.get(entry.game.eventId);
      const preserveOnFailure = !isResume && entry.isReplace && existing?.status !== 'judge_failed';
      return preserveOnFailure ? { ...entry, preserveOnFailure: true } : entry;
    });
    try {
      const beta = await awaitRunStep('per_game_beta', () =>
        runMorningPerGameBeta({
          games: betaGames,
          cfg,
          v2,
          factors,
          env,
          fetchFn,
          signal: runAbort.signal,
          now,
          deps: options.perGameBetaDeps,
          paidBoardPulls: isResume ? 0 : 1,
          ...(isResume ? { resume: true } : {}),
          ...(resumeEventIds !== undefined ? { notRetried: resumeNotRetried } : {})
        })
      );
      clearRunDeadline();
      const betaSkipped = skippedGames.length + beta.skippedGames.length;
      const betaAllSkipped = [...skippedGames, ...beta.skippedGames];
      const betaComplete = betaAllSkipped.every((s) => MORNING_ACCOUNTED_SKIP_REASONS.has(s.reason));
      console.log(formatPerGameBetaSummary(beta.summary));
      return {
        ok: beta.errors.length === 0 && betaComplete,
        complete: betaComplete,
        gameDate,
        ...(isResume ? { resume: true } : {}),
        ...(resumeEventIds !== undefined ? { notRetried: resumeNotRetried } : {}),
        timeoutSummary: beta.summary.timeoutSummary,
        slateGames: slate.games.length,
        pricedGames: pricedGames.length,
        judged: beta.judged,
        replaced: beta.replaced,
        skipped: betaSkipped,
        skippedClaimed: 0,
        skippedGames: [...skippedGames, ...beta.skippedGames],
        capped: false,
        snapshots: 0,
        errors: [...errors, ...beta.errors],
        settled: 0,
        perGameBeta: beta.summary
      };
    } catch (err: any) {
      if (deadlineTimedOut || isMorningRunTimeoutError(err)) {
        clearRunDeadline();
        return buildTimedOutMorningResult({
          gameDate,
          step: deadlineStep || err?.step || 'per_game_beta',
          timeoutMs: runDeadlineMs,
          errors,
          slateGames: slate.games.length,
          pricedGames: pricedGames.length
        });
      }
      clearRunDeadline();
      throw err;
    }
  }

  const markDeadlineSkips = (fromIndex: number) => {
    for (const { game: restGame } of pricedGames.slice(fromIndex)) {
      if (!skippedGames.some((s) => s.eventId === restGame.eventId)) {
        noteSkip(restGame, 'run_deadline_exceeded');
      }
    }
  };

  const runStartedAt = now();
  let skippedClaimed = 0;
  let judgedCount = 0;
  let replacedCount = 0;
  let capped = false;
  let morningGameBlackboardPilotUsed = 0;

  // 3. Run Swarm analyze for each game (no direct fallback)
  // Strict constraint: only one Groq seat allowed to prevent exhausting the 8,000 TPM bucket
  let groqSeatCount = 0;
  const singleGroqSeatAgents = agents.filter(a => {
    if (a.provider === 'groq' || a.model.includes('gpt-oss')) {
      groqSeatCount++;
      return groqSeatCount === 1;
    }
    return true;
  });

  const participatingSeatRoles = singleGroqSeatAgents.map(a => a.role);

  for (let index = 0; index < pricedGames.length; index++) {
    if (deadlineTimedOut || runAbort.signal.aborted) {
      deadlineTimedOut = true;
      markDeadlineSkips(index);
      break;
    }

    // Cap and budget are checked before each game: the run stops cleanly and the rest is reported as skipped,
    // never counted as judged. Those games stay unclaimed, so the next run judges them.
    const limitReached =
      judgedCount + replacedCount >= maxGames
        ? 'run_cap_reached'
        : now() - runStartedAt >= budgetMs
          ? 'run_budget_exceeded'
          : null;
    if (limitReached) {
      capped = true;
      for (const rest of pricedGames.slice(index)) noteSkip(rest.game, limitReached);
      console.warn(
        `[Morning Slate] ${limitReached}: ${judgedCount + replacedCount} of ${pricedGames.length} priced games done; ${pricedGames.length - index} left for the next run`
      );
      break;
    }

    const { game, isReplace } = pricedGames[index]!;

    // R3-S1: judge only unclaimed games. The claim is taken per game, right before its LLM calls, so a run that
    // stops early (cap, budget or a killed instance) never blocks the rest of the slate for the 20-minute TTL.
    if (claims) {
      const key = morningClaimKey(gameDate, game.eventId);
      if (claims.isClaimed(key, now())) {
        skippedClaimed++;
        noteSkip(game, 'claimed_by_another_run');
        continue;
      }
      claims.claim(key, now());
    }

    // Independent games: do not let game N's TPM window block game N+1 for up to a minute.
    let gameBlackboard: GameBlackboard | undefined;
    globalProviderLimiter.clearTokenLogs();
    try {
      // Fetch live line-movement steam delta and team-specific calibration history from Supabase when configured
      let pregameContext: PregameLearningContext = { lineMovement: null, teamHistory: null, pickCorrectness: null, formattedBlock: '' };
      if (cfg) {
        try {
          pregameContext = await awaitRunStep(`pregame_context:${game.eventId}`, () =>
            fetchPregameLearningContext(cfg, game, fetchFn, v2, runAbort.signal)
          );
        } catch (ctxErr) {
          if (deadlineTimedOut || isMorningRunTimeoutError(ctxErr)) throw ctxErr;
        }
      }

      let evidencePlan: GameEvidencePlan | undefined;
      if (gameEvidencePlanEnabled) {
        evidencePlan = planGameEvidence(buildGameEvidenceFactsFromMorningGame(game, pregameContext));
        console.log(formatEvidencePlanLog(evidencePlan));
      }

      if (morningGameBlackboardEnabled && morningGameBlackboardPilotUsed < morningGameBlackboardMaxGames) {
        try {
          gameBlackboard = createGameBlackboard(game, pregameContext);
          morningGameBlackboardPilotUsed += 1;
        } catch (bbErr: any) {
          gameBlackboard = undefined;
          console.warn(`[GameBlackboard] creation skipped event=${game.eventId}:`, bbErr?.message || bbErr);
        }
      }

      // Proposers receive lean board, baseline, and live Supabase steam/calibration context; manager receives JSON contract via JUDGE_MANAGER_INSTRUCTION
      const baseTask = v2 ? buildProposerPromptV2(game) : buildProposerPrompt(game);
      const managerInstruction = factors
        ? JUDGE_MANAGER_INSTRUCTION_V2_FACTORS
        : v2 ? JUDGE_MANAGER_INSTRUCTION_V2 : JUDGE_MANAGER_INSTRUCTION;
      const task = pregameContext.formattedBlock ? `${baseTask}\n\n${pregameContext.formattedBlock}` : baseTask;
      const baseData = formatGameToColumnar(game);
      const data = pregameContext.formattedBlock ? `${baseData}\n\n${pregameContext.formattedBlock}` : baseData;

      const workflowSettings = {
        domain: 'sports-betting',
        responseSchema: 'morning_judge',
        enableDeepAnalysis: morningEnableDeepAnalysis,
        managerInstruction,
        systemPrompts: {
          ...morningSeatPrompts,
          manager: managerInstruction,
          'GodView Compiler': managerInstruction
        },
        agents: singleGroqSeatAgents,
        geminiApiKey: env.GEMINI_API_KEY,
        groqApiKey: env.GROQ_API_KEY,
        openRouterApiKey: env.OPENROUTER_API_KEY,
        cohereApiKey: env.COHERE_API_KEY,
        cloudflareApiToken: env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_WORKERS_AI_TOKEN,
        cloudflareAccountId: env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID,
        nvidiaApiKey: env.NVIDIA_API_KEY,
        githubToken: env.GITHUB_TOKEN,
        qdrantUrl: env.QDRANT_URL,
        qdrantApiKey: env.QDRANT_API_KEY,
        ...(morningCriticVetoBindingEnabled ? { morningCriticVetoBinding: true } : {}),
        ...(gameBlackboard ? { morningGameBlackboard: gameBlackboard } : {})
      };
      const runJudgeWorkflow = (taskForAttempt: string) =>
        executeWorkflowFn({
          task: taskForAttempt,
          data,
          originApp: 'duelodds',
          callerAppId: 'duelodds',
          // Every game is judged fresh: no semantic/payload cache hit can copy another game's verdict.
          bypassCache: true,
          signal: runAbort.signal,
          enableDeepAnalysis: morningEnableDeepAnalysis,
          // Morning already injects steam/calibration via fetchPregameLearningContext. Cortex retrieve
          // has been observed to hang on the 2nd+ game in a slate when Qdrant is unreachable (CI).
          // S4a/S4b: lesson retrieval is off by default; the flag turns on one bounded read per game
          // inside one small shared slate budget.
          disableMemoryRetrieval: !morningMemoryRetrievalEnabled,
          morningMemoryRetrieval: morningMemoryRetrievalEnabled,
          runMemoryBudget: slateMemoryBudget,
          ...(evidencePlan ? { evidencePlan } : {}),
          ...(options.memoryCortex ? { memoryCortex: options.memoryCortex } : {}),
          settings: workflowSettings
        });

      const applyCriticVetoBinding = (result: any): {
        conflict?: { vetoText: string; reason: string };
        outcome?: MorningCriticVetoOutcome;
        judgment?: Record<string, any>;
      } => {
        if (!morningCriticVetoBindingEnabled) return {};
        const rawFa = result?.finalAnalysis ?? result;
        let obj: Record<string, any> | null = null;
        if (rawFa && typeof rawFa === 'object' && !Array.isArray(rawFa)) {
          obj = rawFa as Record<string, any>;
        } else if (typeof rawFa === 'string') {
          try {
            const parsed = JSON.parse(rawFa);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              obj = parsed as Record<string, any>;
            }
          } catch {
            // Not JSON; let the normal parser report the malformed output.
          }
        }
        if (!obj) return {};
        const binding = applyMorningCriticVetoBinding({
          judgment: obj,
          game,
          v2,
          criticVetoes: Array.isArray(obj.criticVetoes) ? obj.criticVetoes : undefined,
          vetoedLegs: Array.isArray(obj.vetoedLegs) ? obj.vetoedLegs : undefined,
          vetoedClaims: Array.isArray(obj.vetoedClaims) ? obj.vetoedClaims : undefined,
          criticFlags: Array.isArray(obj.criticFlags) ? obj.criticFlags : undefined,
          criticApproved: typeof obj.criticApproved === 'boolean' ? obj.criticApproved : undefined,
          criticAuditFailed: obj.criticAuditFailed === true
        });
        if (binding.status === 'binding') {
          return {
            conflict: { vetoText: binding.vetoText, reason: binding.reason },
            outcome: binding.outcome
          };
        }
        if (binding.status === 'partial') {
          return { outcome: binding.outcome, judgment: binding.judgment };
        }
        if (binding.status === 'clear') {
          return { outcome: binding.outcome };
        }
        return {};
      };

      const validateAttempt = (result: any) => {
        let rawFa = result?.finalAnalysis ?? result;
        let criticVetoOutcome: MorningCriticVetoOutcome | undefined;
        if (morningCriticVetoBindingEnabled) {
          const binding = applyCriticVetoBinding(result);
          if (binding.conflict) {
            return {
              ok: false as const,
              reason: 'critic_veto_conflict',
              error: `critic_veto_conflict: ${binding.conflict.vetoText}`,
              criticVetoOutcome: binding.outcome
            };
          }
          if (binding.outcome) criticVetoOutcome = binding.outcome;
          if (binding.judgment) {
            if (result && typeof result === 'object' && 'finalAnalysis' in result) {
              result.finalAnalysis = binding.judgment;
            } else if (result && typeof result === 'object') {
              Object.assign(result, binding.judgment);
            }
            rawFa = binding.judgment;
          }
        }
        if (v2) {
          const toolsCalled: string[] = Array.isArray(rawFa?.tools_called)
            ? rawFa.tools_called
            : Array.isArray(result?.tools_called)
              ? result.tools_called
              : [];
          const fa = rawFa && typeof rawFa === 'object' && !Array.isArray(rawFa)
            ? (({ tools_called: _toolsCalled, ...rest }: any) => rest)(rawFa)
            : rawFa;
          const v2Result = parseAndValidateJudgeOutputV2(fa, game, { factors });
          if (v2Result.ok === false) {
            const f = v2Result as { reason: string; detail?: string };
            return {
              ok: false as const,
              reason: f.reason,
              error: `${f.reason}${f.detail ? `: ${f.detail}` : ''}`,
              ...(criticVetoOutcome ? { criticVetoOutcome } : {})
            };
          }
          let v2Judgment = (v2Result as { judgment: any }).judgment;
          let verification: MorningJudgeVerificationSummary | undefined;
          if (morningJudgeVerificationEnabled) {
            const verified = verifyMorningJudgeOutput({
              judgment: v2Judgment,
              game,
              v2: true,
              pregameBlock: pregameContext.formattedBlock,
              workflowResult: result
            });
            if (!verified.ok) {
              const failure = verified as { error: string; verification: MorningJudgeVerificationSummary };
              return {
                ok: false as const,
                reason: 'verification_failed',
                error: failure.error,
                verification: failure.verification,
                ...(criticVetoOutcome ? { criticVetoOutcome } : {})
              };
            }
            v2Judgment = (verified as { judgment: any }).judgment;
            verification = verified.verification;
          }
          return {
            ok: true as const,
            judgment: v2Judgment,
            toolsCalled,
            ...(verification ? { verification } : {}),
            ...(criticVetoOutcome ? { criticVetoOutcome } : {})
          };
        }
        const detailed = parseAndValidateJudgeOutputWithError(
          rawFa,
          game.homeTeam,
          game.awayTeam,
          game.sport,
          result?.workflowId,
          // ESPN's spread is home perspective like fairSpread; used for the |fair - market| caps (livetest bug 1)
          { spread: game.oddsSnapshot?.spread ?? null, total: game.oddsSnapshot?.overUnder ?? null }
        );
        if (!detailed.output) {
          return {
            ok: false as const,
            error: detailed.error || 'judge output missing, malformed or inconsistent',
            ...(criticVetoOutcome ? { criticVetoOutcome } : {})
          };
        }
        let parsedOutput = detailed.output;
        let verification: MorningJudgeVerificationSummary | undefined;
        if (morningJudgeVerificationEnabled) {
          const verified = verifyMorningJudgeOutput({
            judgment: parsedOutput,
            game,
            v2: false,
            pregameBlock: pregameContext.formattedBlock,
            workflowResult: result
          });
          if (!verified.ok) {
            const failure = verified as { error: string; verification: MorningJudgeVerificationSummary };
            return {
              ok: false as const,
              error: failure.error,
              verification: failure.verification,
              ...(criticVetoOutcome ? { criticVetoOutcome } : {})
            };
          }
          parsedOutput = (verified as { judgment: any }).judgment as typeof parsedOutput;
          verification = verified.verification;
        }
        return {
          ok: true as const,
          parsed: parsedOutput,
          ...(verification ? { verification } : {}),
          ...(criticVetoOutcome ? { criticVetoOutcome } : {})
        };
      };

      const attachEvidencePlan = (result: any) => {
        if (!evidencePlan || !result || typeof result !== 'object') return result;
        if (result.evidencePlan === undefined) result.evidencePlan = evidencePlan;
        if (result.finalAnalysis && typeof result.finalAnalysis === 'object' && result.finalAnalysis.evidencePlan === undefined) {
          result.finalAnalysis.evidencePlan = evidencePlan;
        }
        return result;
      };

      let workflowResult: any = attachEvidencePlan(await awaitRunStep(`judge_workflow:${game.eventId}`, () =>
        runJudgeWorkflow(task)
      ));
      let validation: ReturnType<typeof validateAttempt> = validateAttempt(workflowResult);
      let lastVerification = (validation as { verification?: MorningJudgeVerificationSummary }).verification;
      let lastCriticVetoOutcome = (validation as { criticVetoOutcome?: MorningCriticVetoOutcome }).criticVetoOutcome;
      const firstCriticVetoConflict =
        !validation.ok && (validation as { reason?: string }).reason === 'critic_veto_conflict'
          ? (validation as { criticVetoOutcome?: MorningCriticVetoOutcome }).criticVetoOutcome
          : undefined;
      const validationErrors: string[] = [];
      let judgeAttempts = 1;
      const firstFailedAnswer = workflowResult?.finalAnalysis ?? workflowResult;
      const firstFailedWorkflowId = workflowResult?.workflowId;
      if (!validation.ok) {
        const attemptError = (validation as { error?: string }).error || 'unknown validation error';
        validationErrors.push(attemptError);
        console.warn(`[MorningJudge] validation failed for ${game.eventId} on attempt 1: ${attemptError}; retrying once`);
        if (MORNING_JUDGE_VALIDATION_RETRY_MAX > 0) {
          const previousAnswer = workflowResult?.finalAnalysis ?? workflowResult;
          const retryTask = buildMorningJudgeRetryTask(task, attemptError, previousAnswer);
          workflowResult = attachEvidencePlan(await awaitRunStep(`judge_workflow_retry:${game.eventId}`, () =>
            runJudgeWorkflow(retryTask)
          ));
          judgeAttempts += 1;
          validation = validateAttempt(workflowResult);
          const retryVerification = (validation as { verification?: MorningJudgeVerificationSummary }).verification;
          if (retryVerification) lastVerification = retryVerification;
          const retryCriticOutcome = (validation as { criticVetoOutcome?: MorningCriticVetoOutcome }).criticVetoOutcome;
          if (retryCriticOutcome) lastCriticVetoOutcome = retryCriticOutcome;
          if (!validation.ok) {
            validationErrors.push((validation as { error?: string }).error || 'unknown validation error');
          } else {
            if (firstCriticVetoConflict) {
              lastCriticVetoOutcome = {
                ...firstCriticVetoConflict,
                ...(retryCriticOutcome?.stripped_claims ? { stripped_claims: retryCriticOutcome.stripped_claims } : {}),
                status: 'resolved',
                attempts: 2
              };
            }
            console.warn(`[MorningJudge] validation retry passed for ${game.eventId}`);
            await recordSeatFeedback({
              cortex: options.memoryCortex,
              appId: 'duelodds',
              workflowId: workflowResult?.workflowId || firstFailedWorkflowId,
              seat: 'manager',
              role: 'GodView Compiler',
              gameId: game.eventId,
              domain: 'sports-betting',
              kind: 'rewrite',
              source: 'morning_judge_validation',
              reason: validationErrors[0] || 'judge output failed validation',
              fix: 'retried once with validator error and previous answer; retry passed',
              produced: snapshotSeatOutput(firstFailedAnswer)
            });
          }
        }
      }

      if (!validation.ok) {
        const validationError = (validation as { error?: string }).error || 'unknown validation error';
        const firstError = validationErrors[0] || validationError || 'unknown validation error';
        const retryError = validationErrors[1] || validationError || firstError;
        await recordSeatFeedback({
          cortex: options.memoryCortex,
          appId: 'duelodds',
          workflowId: workflowResult?.workflowId || firstFailedWorkflowId,
          seat: 'manager',
          role: 'GodView Compiler',
          gameId: game.eventId,
          domain: 'sports-betting',
          kind: 'reject',
          source: 'morning_judge_validation',
          reason: `${firstError}; retry: ${retryError}`,
          fix: 'retried once with validation feedback; both attempts rejected and game skipped',
          produced: snapshotSeatOutput(firstFailedAnswer)
        });
        // Today's fallback is kept after the one retry: log both attempts and carry on.
        console.warn(
          `[MorningJudge] both attempts failed for ${game.eventId} (${game.awayTeam} @ ${game.homeTeam}): attempt 1: ${firstError}; attempt 2: ${retryError}`
        );
        if (gameBlackboard) {
          try {
            console.log(formatGameBlackboardLog(game.eventId, gameBlackboard));
          } catch {
            // Logging must never drop a game.
          }
        }
        if (v2) {
          // Failure 1: rejudge_count 1, re-judged next run.
          // Failure 2: stored as 'pass' with validation_flag 'validation_failed' and never re-judged.
          const prior = Number(existingJudgments?.get(game.eventId)?.rejudge_count ?? 0);
          const rejectedCriticOutcome = lastCriticVetoOutcome
            ? { ...lastCriticVetoOutcome, status: 'rejected' as const, attempts: judgeAttempts }
            : undefined;
          const bbPersistence = gameBlackboard ? buildGameBlackboardPersistence(gameBlackboard) : undefined;
          const rejectedSnapshot =
            lastVerification || rejectedCriticOutcome || bbPersistence
              ? {
                  ...(lastVerification ? { judge_verification: lastVerification } : {}),
                  ...(rejectedCriticOutcome ? { critic_veto_binding: rejectedCriticOutcome } : {}),
                  ...(bbPersistence ? { game_blackboard: bbPersistence } : {})
                }
              : undefined;
          const count = cfg
            ? await awaitRunStep(`record_rejected:${game.eventId}`, () =>
                recordRejectedJudgmentV2(cfg, game, prior, fetchFn, runAbort.signal, rejectedSnapshot)
              )
            : prior + 1;
          const finalReason = (validation as { reason?: string }).reason || firstError.split(':')[0];
          errors.push({
            eventId: game.eventId,
            error: `judge v2 output rejected (${finalReason}) after ${judgeAttempts} attempts (attempt 1: ${firstError}; attempt 2: ${retryError}); failure ${count} of 2 (see [MorningJudge] warning)`
          });
          noteSkip(game, 'judge_output_rejected');
          continue;
        }
        // Nothing is written for this game (the upsert below is skipped). The game stays claimed for
        // MORNING_CLAIM_TTL_MS and the next run judges it again.
        errors.push({
          eventId: game.eventId,
          error: `judge output missing, malformed or inconsistent after ${judgeAttempts} attempts (attempt 1: ${firstError}; attempt 2: ${retryError})`
        });
        noteSkip(game, 'judge_output_invalid');
        continue;
      }

      const seatPicks = deriveSeatPicksFromWorkflowEvents(
        workflowResult?.events,
        participatingSeatRoles,
        game,
        workflowResult?.finalAnalysis ?? workflowResult
      );

      if (v2) {
        const j = (validation as { judgment: any }).judgment;
        const toolsCalled: string[] = (validation as { toolsCalled?: string[] }).toolsCalled || [];
        if (j.side === 'pass') {
          console.log(`[MorningJudge] pass event=${game.eventId} matchup=${game.awayTeam} @ ${game.homeTeam}`);
        }
        const verification = (validation as { verification?: MorningJudgeVerificationSummary }).verification;
        if (gameBlackboard) {
          try {
            recordJudgeBlackboardStage(gameBlackboard, {
              seat: 'manager',
              inputLength: task.length,
              output: j
            });
          } catch (bbErr: any) {
            console.warn('[GameBlackboard] judge stage update skipped:', bbErr?.message || bbErr);
          }
        }
        const snapshotV2 = computeModelSnapshotV2(j, participatingSeatRoles, seatPicks);
        if (verification) snapshotV2.judge_verification = verification;
        if (lastCriticVetoOutcome) snapshotV2.critic_veto_binding = lastCriticVetoOutcome;
        if (evidencePlan) snapshotV2.evidence_plan = evidencePlan;
        if (gameBlackboard) {
          try {
            const bbPersistence = buildGameBlackboardPersistence(gameBlackboard);
            if (bbPersistence) snapshotV2.game_blackboard = bbPersistence;
            console.log(formatGameBlackboardLog(game.eventId, gameBlackboard));
          } catch (bbErr: any) {
            console.warn('[GameBlackboard] persistence skipped:', bbErr?.message || bbErr);
          }
        }
        snapshotV2.morning_record = buildMorningRecord({
          game,
          judgment: j,
          pregame: pregameContext
        });
        if (cfg) {
          await awaitRunStep(`upsert_judgment:${game.eventId}`, () =>
            upsertGameJudgmentV2(
              cfg,
              game,
              j,
              snapshotV2,
              workflowResult?.workflowId,
              fetchFn,
              toolsCalled,
              runAbort.signal
            )
          );
        }
        if (isReplace) {
          replacedCount++;
        } else {
          judgedCount++;
        }
        continue;
      }

      const parsed = (validation as { parsed: any }).parsed;

      const verification = (validation as { verification?: MorningJudgeVerificationSummary }).verification;
      if (gameBlackboard) {
        try {
          recordJudgeBlackboardStage(gameBlackboard, {
            seat: 'manager',
            inputLength: task.length,
            output: parsed
          });
        } catch (bbErr: any) {
          console.warn('[GameBlackboard] judge stage update skipped:', bbErr?.message || bbErr);
        }
      }
      const modelSnapshot = computeModelSnapshot(game, parsed.winProbHome, parsed, participatingSeatRoles, seatPicks);
      if (verification) modelSnapshot.judge_verification = verification;
      if (lastCriticVetoOutcome) modelSnapshot.critic_veto_binding = lastCriticVetoOutcome;
      if (evidencePlan) modelSnapshot.evidence_plan = evidencePlan;
      if (gameBlackboard) {
        try {
          const bbPersistence = buildGameBlackboardPersistence(gameBlackboard);
          if (bbPersistence) modelSnapshot.game_blackboard = bbPersistence;
          console.log(formatGameBlackboardLog(game.eventId, gameBlackboard));
        } catch (bbErr: any) {
          console.warn('[GameBlackboard] persistence skipped:', bbErr?.message || bbErr);
        }
      }

      modelSnapshot.morning_record = buildMorningRecord({
        game,
        judgment: parsed,
        pregame: pregameContext
      });

      // 4. Upsert game_judgment row
      if (cfg) {
        await awaitRunStep(`upsert_judgment:${game.eventId}`, () =>
          upsertGameJudgment(cfg, game, parsed, modelSnapshot, fetchFn, runAbort.signal)
        );
      }

      if (isReplace) {
        replacedCount++;
      } else {
        judgedCount++;
      }
    } catch (err: any) {
      if (deadlineTimedOut || isMorningRunTimeoutError(err) || (err?.name === 'AbortError' && runAbort.signal.aborted)) {
        deadlineTimedOut = true;
        if (!deadlineStep) deadlineStep = err?.step || activeStep;
        markDeadlineSkips(index);
        break;
      }
      // Rule: Do not add a direct-judge fallback. If a game fails, leave it and retry it on the next run.
      if (gameBlackboard) {
        try {
          console.log(formatGameBlackboardLog(game.eventId, gameBlackboard));
        } catch {
          // Logging must never drop a game.
        }
      }
      console.error(`[Morning Swarm] Error judging ${game.eventId}:`, err?.message || err);
      errors.push({
        eventId: game.eventId,
        error: err?.message || String(err)
      });
      noteSkip(game, 'judge_error');
    }
  }

  if (deadlineTimedOut || runAbort.signal.aborted) {
    clearRunDeadline();
    return buildTimedOutMorningResult({
      gameDate,
      step: deadlineStep || activeStep || 'judge_workflow',
      timeoutMs: runDeadlineMs,
      errors,
      slateGames: slate.games.length,
      pricedGames: pricedGames.length,
      judged: judgedCount,
      replaced: replacedCount,
      skipped: skippedCount,
      skippedClaimed,
      skippedGames,
      snapshots: 0,
      settled: 0
    });
  }

  // 5. TPS is read-only for line_snapshots; DuelOdds owns baseline writes.
  // 6. Learn from finished games
  let settledCount = 0;
  let timedOutAfterLoop = false;
  try {
    const settled = await awaitRunStep('grade_final_games', () =>
      gradeAndRecordFinalGames(cfg, slate.games, gameDate, fetchFn, {
        ...(v2 ? { v2 } : {}),
        signal: runAbort.signal
      })
    );
    settledCount = settled.length;
  } catch (feedbackErr: any) {
    if (deadlineTimedOut || isMorningRunTimeoutError(feedbackErr)) {
      timedOutAfterLoop = true;
    } else {
      console.warn('[Morning Swarm] Final game grading feedback failed:', feedbackErr);
    }
  }

  if (timedOutAfterLoop || deadlineTimedOut || runAbort.signal.aborted) {
    clearRunDeadline();
    return buildTimedOutMorningResult({
      gameDate,
      step: deadlineStep || activeStep || 'post_game',
      timeoutMs: runDeadlineMs,
      errors,
      slateGames: slate.games.length,
      pricedGames: pricedGames.length,
      judged: judgedCount,
      replaced: replacedCount,
      skipped: skippedCount,
      skippedClaimed,
      skippedGames,
      snapshots: 0,
      settled: settledCount
    });
  }

  // The shortfall must be explainable: every priced game is either judged, already judged, or reported with a reason.
  const complete = skippedGames.every((s) => MORNING_ACCOUNTED_SKIP_REASONS.has(s.reason));
  console.log(
    `[Morning Slate] date=${gameDate} slate=${slate.games.length} priced=${pricedGames.length} judged=${judgedCount + replacedCount} skipped=${skippedGames.length} complete=${complete} capped=${capped} maxGames=${maxGames} budgetMs=${budgetMs} elapsedMs=${now() - runStartedAt}`
  );
  for (const skip of skippedGames) {
    console.log(`[Morning Slate] skipped event=${skip.eventId} reason=${skip.reason}`);
  }

  clearRunDeadline();
  return {
    ok: errors.length === 0 && complete,
    complete,
    gameDate,
    slateGames: slate.games.length,
    pricedGames: pricedGames.length,
    judged: judgedCount,
    replaced: replacedCount,
    skipped: skippedCount,
    skippedClaimed,
    skippedGames,
    capped,
    snapshots: 0,
    errors,
    settled: settledCount
  };
}
