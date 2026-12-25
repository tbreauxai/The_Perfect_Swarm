import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  roundTo,
  type ShadowLockedPick,
  type ShadowPickLeg,
} from './daily.ts';
import { clvPct } from './gradingMath.ts';
import { DEFAULT_TUNABLE_PARAMETERS, type AnalysisOutcomeRecord } from '../../src/swarm/feedback/types.ts';
import { globalFeedbackEngine } from '../../src/swarm/feedback.ts';
import { getDefaultLearningStore, type QdrantLearningStore } from '../../src/swarm/learning-persistence.ts';
import type { SwarmKnowledgeRepository } from '../../src/swarm/feedback/knowledgeRepository.ts';

export type ShadowLegResult = 'win' | 'loss' | 'push' | 'void' | 'pending';
export type ShadowParlayResult = 'win' | 'loss' | 'push' | 'pending' | 'no_play';

export interface ShadowOutcomeLeg {
  result?: ShadowLegResult | string;
  closingOdds?: number | string | null;
  closingOddsAmerican?: number | string | null;
  closingPrice?: number | string | null;
  /** Opposite side of the two-way close for the same market, required for CLV parity with DuelOdds clvPct(). */
  closingOddsOther?: number | string | null;
  closingOddsAmericanOther?: number | string | null;
  closingPriceOther?: number | string | null;
}

export interface ShadowOutcomeEvent {
  completed?: boolean;
  final?: boolean;
  status?: string;
  homeScore?: number | string;
  awayScore?: number | string;
  home_score?: number | string;
  away_score?: number | string;
  homeTeam?: string;
  awayTeam?: string;
  home_team?: string;
  away_team?: string;
  homeAbbr?: string;
  awayAbbr?: string;
  home_abbr?: string;
  away_abbr?: string;
  closingOdds?: Record<string, number | string>;
  closing_odds?: Record<string, number | string>;
  closingOddsOther?: Record<string, number | string>;
  closing_odds_other?: Record<string, number | string>;
}

export interface ShadowOutcomesContract {
  asOf?: string;
  events?: Record<string, ShadowOutcomeEvent> | ShadowOutcomeEvent[];
  legs?: Record<string, ShadowOutcomeLeg> | Array<(ShadowOutcomeLeg & { rowId?: string; row?: string })>;
}

export interface ShadowGradedLeg {
  rowId: string;
  eventId: string | null;
  sport: string | null;
  matchup: string | null;
  optionText: string;
  market: string | null;
  selection: string | null;
  line: number | null;
  oddsAmerican: number | null;
  result: ShadowLegResult;
  basis: 'explicit' | 'event_score' | 'pending';
  reason: string;
  closingOddsAmerican: number | null;
  clvProbability: number | null;
  clvPercent: number | null;
}

export interface ShadowGrade {
  tool: 'shadow-swarm-grade';
  pickId: string;
  date: string;
  snapshotId: string | null;
  gradedAt: string;
  firstGradedAt: string;
  attempts: number;
  retryPending: boolean;
  outcomesAsOf: string | null;
  outcomesFile: string | null;
  pickStatus: 'locked' | 'no_play';
  legs: ShadowGradedLeg[];
  parlayResult: ShadowParlayResult;
  parlay: {
    legCount: number;
    result: ShadowParlayResult;
    wins: number;
    losses: number;
    pushes: number;
    voids: number;
    pending: number;
    decidedLegs: number;
    pendingLegs: string[];
    pendingEventIds: string[];
  };
  pendingLegs: string[];
  pendingEventIds: string[];
  stakeUnits: number;
  confidence: number;
}

export interface ShadowOutcomeFeedbackOptions {
  appId?: string;
  repository?: SwarmKnowledgeRepository;
  learningStore?: QdrantLearningStore | null;
}

export class ShadowOutcomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShadowOutcomeError';
  }
}

function normalizeLegResult(value: unknown, rowId: string): ShadowLegResult | null {
  if (value === undefined || value === null || value === '') return null;
  const raw = String(value).trim().toLowerCase();
  if (raw === 'win' || raw === 'won') return 'win';
  if (raw === 'loss' || raw === 'lost' || raw === 'lose') return 'loss';
  if (raw === 'push' || raw === 'tie' || raw === 'pushed') return 'push';
  if (raw === 'void' || raw === 'voided' || raw === 'canceled' || raw === 'cancelled') return 'void';
  if (raw === 'pending' || raw === 'open' || raw === 'unsettled') return 'pending';
  throw new ShadowOutcomeError(`Invalid leg result "${String(value)}" for ${rowId}; expected win/loss/push/void/pending`);
}

function normalizeEvents(outcomes: ShadowOutcomesContract): Map<string, ShadowOutcomeEvent> {
  const map = new Map<string, ShadowOutcomeEvent>();
  if (Array.isArray(outcomes.events)) {
    for (const event of outcomes.events) {
      if (!event || typeof event !== 'object') continue;
      const id = String((event as any).eventId ?? (event as any).event_id ?? (event as any).id ?? '').trim();
      if (id) map.set(id, event);
    }
  } else if (outcomes.events && typeof outcomes.events === 'object') {
    for (const [id, event] of Object.entries(outcomes.events)) {
      if (event && typeof event === 'object') map.set(id.trim(), event);
    }
  }
  return map;
}

function findExplicitLeg(outcomes: ShadowOutcomesContract, rowId: string): ShadowOutcomeLeg | null {
  const legs = outcomes.legs;
  if (!legs) return null;
  if (Array.isArray(legs)) {
    const match = legs.find((leg) => {
      if (!leg || typeof leg !== 'object') return false;
      const id = String(leg.rowId ?? leg.row ?? '').trim().toUpperCase();
      return id === rowId.toUpperCase();
    });
    return match || null;
  }
  if (typeof legs === 'object') {
    for (const [key, value] of Object.entries(legs)) {
      if (key.trim().toUpperCase() === rowId.toUpperCase() && value && typeof value === 'object') {
        return value;
      }
    }
  }
  return null;
}

function toFiniteScore(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isCompleted(event: ShadowOutcomeEvent | undefined): boolean {
  if (!event) return false;
  if (event.completed === true || event.final === true) return true;
  const status = String(event.status || '').trim().toLowerCase();
  return status === 'final' || status === 'completed' || status === 'complete' || status === 'post';
}

function normalizeTeam(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function teamAbbrev(name: string): string {
  const words = name
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '';
  const initials = words.map((word) => word[0]?.toUpperCase() || '').join('');
  if (initials.length >= 2) return initials;
  return name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase();
}

function teamMatches(selection: string, fullName: string, abbr?: string): boolean {
  const sel = normalizeTeam(selection);
  if (!sel) return false;
  if (abbr && normalizeTeam(abbr) === sel) return true;
  const full = normalizeTeam(fullName);
  if (!full) return false;
  if (full === sel) return true;
  if (sel.length >= 2 && full.startsWith(sel)) return true;
  if (normalizeTeam(teamAbbrev(fullName)) === sel) return true;
  const words = fullName.split(/\s+/).map(normalizeTeam).filter(Boolean);
  return words.some((word) => word === sel);
}

function resolveSide(
  leg: ShadowPickLeg,
  event: ShadowOutcomeEvent
): { side: 'home' | 'away'; pickedScore: number; opponentScore: number } | null {
  const homeScore = toFiniteScore(event.homeScore ?? event.home_score);
  const awayScore = toFiniteScore(event.awayScore ?? event.away_score);
  if (homeScore === null || awayScore === null) return null;
  const homeTeam = String(event.homeTeam ?? event.home_team ?? '').trim();
  const awayTeam = String(event.awayTeam ?? event.away_team ?? '').trim();
  const homeAbbr = String(event.homeAbbr ?? event.home_abbr ?? '').trim() || undefined;
  const awayAbbr = String(event.awayAbbr ?? event.away_abbr ?? '').trim() || undefined;
  const selection = leg.selection || '';
  const homeMatch = teamMatches(selection, homeTeam, homeAbbr);
  const awayMatch = teamMatches(selection, awayTeam, awayAbbr);
  if (homeMatch && !awayMatch) return { side: 'home', pickedScore: homeScore, opponentScore: awayScore };
  if (awayMatch && !homeMatch) return { side: 'away', pickedScore: awayScore, opponentScore: homeScore };
  return null;
}

function settleFromEvent(
  leg: ShadowPickLeg,
  event: ShadowOutcomeEvent | undefined
): { result: ShadowLegResult; reason: string } {
  if (!leg.eventId) return { result: 'pending', reason: 'missing_event_id' };
  if (!event) return { result: 'pending', reason: 'event_not_found' };
  if (!isCompleted(event)) return { result: 'pending', reason: 'event_not_completed' };
  const homeScore = toFiniteScore(event.homeScore ?? event.home_score);
  const awayScore = toFiniteScore(event.awayScore ?? event.away_score);
  if (homeScore === null || awayScore === null) {
    return { result: 'pending', reason: 'missing_final_score' };
  }

  const market = String(leg.market || '').toUpperCase();
  if (market === 'TOT' || market === 'TOTAL') {
    if (leg.line === null || leg.line === undefined) {
      return { result: 'pending', reason: 'missing_total_line' };
    }
    if (!leg.selection || !/^[OU]$/i.test(leg.selection)) {
      return { result: 'pending', reason: 'missing_total_side' };
    }
    const total = homeScore + awayScore;
    const margin = leg.selection.toUpperCase() === 'O' ? total - leg.line : leg.line - total;
    return margin > 0
      ? { result: 'win', reason: `total ${total} vs line ${leg.line}` }
      : margin < 0
        ? { result: 'loss', reason: `total ${total} vs line ${leg.line}` }
        : { result: 'push', reason: `total ${total} equals line ${leg.line}` };
  }

  if (market === 'ML' || market === 'SPR' || market === 'SPREAD') {
    const resolved = resolveSide(leg, event);
    if (!resolved) {
      return { result: 'pending', reason: 'team_not_matched_to_event' };
    }
    if (market === 'ML') {
      if (resolved.pickedScore === resolved.opponentScore) {
        return { result: 'push', reason: 'moneyline tie' };
      }
      return resolved.pickedScore > resolved.opponentScore
        ? { result: 'win', reason: `score ${resolved.pickedScore}-${resolved.opponentScore}` }
        : { result: 'loss', reason: `score ${resolved.pickedScore}-${resolved.opponentScore}` };
    }
    if (leg.line === null || leg.line === undefined) {
      return { result: 'pending', reason: 'missing_spread_line' };
    }
    const margin = resolved.pickedScore - resolved.opponentScore + leg.line;
    return margin > 0
      ? { result: 'win', reason: `spread margin ${roundTo(margin, 2)}` }
      : margin < 0
        ? { result: 'loss', reason: `spread margin ${roundTo(margin, 2)}` }
        : { result: 'push', reason: `spread push at line ${leg.line}` };
  }

  return { result: 'pending', reason: 'unsupported_market_needs_explicit_leg_result' };
}

function parseOddsValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) >= 100) return value;
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && Math.abs(n) >= 100) return n;
  }
  return null;
}

function closingOddsForLeg(
  outcomes: ShadowOutcomesContract,
  explicitLeg: ShadowOutcomeLeg | null,
  event: ShadowOutcomeEvent | undefined,
  rowId: string
): number | null {
  const direct =
    parseOddsValue(explicitLeg?.closingOdds) ??
    parseOddsValue(explicitLeg?.closingOddsAmerican) ??
    parseOddsValue(explicitLeg?.closingPrice);
  if (direct !== null) return direct;
  const eventClosing = event?.closingOdds ?? event?.closing_odds;
  if (eventClosing && typeof eventClosing === 'object') {
    for (const [key, value] of Object.entries(eventClosing)) {
      if (key.trim().toUpperCase() === rowId.toUpperCase()) {
        const parsed = parseOddsValue(value);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

function closingOtherOddsForLeg(
  outcomes: ShadowOutcomesContract,
  explicitLeg: ShadowOutcomeLeg | null,
  event: ShadowOutcomeEvent | undefined,
  rowId: string
): number | null {
  const direct =
    parseOddsValue(explicitLeg?.closingOddsOther) ??
    parseOddsValue(explicitLeg?.closingOddsAmericanOther) ??
    parseOddsValue(explicitLeg?.closingPriceOther);
  if (direct !== null) return direct;
  const eventClosing = event?.closingOddsOther ?? event?.closing_odds_other;
  if (eventClosing && typeof eventClosing === 'object') {
    for (const [key, value] of Object.entries(eventClosing)) {
      if (key.trim().toUpperCase() === rowId.toUpperCase()) {
        const parsed = parseOddsValue(value);
        if (parsed !== null) return parsed;
      }
    }
  }
  return null;
}

function computeClv(
  pickOdds: number | null,
  closingOdds: number | null,
  closingOddsOther: number | null
): {
  clvProbability: number | null;
  clvPercent: number | null;
} {
  // Same stake-return percent as DuelOdds clvPct(); null without a two-way close.
  const pct = clvPct(pickOdds, closingOdds, closingOddsOther);
  if (pct === null) {
    return { clvProbability: null, clvPercent: null };
  }
  return { clvProbability: roundTo(pct / 100, 4), clvPercent: pct };
}

function deriveParlayResult(results: ShadowLegResult[]): ShadowParlayResult {
  if (results.some((result) => result === 'loss')) return 'loss';
  if (results.some((result) => result === 'pending')) return 'pending';
  if (results.every((result) => result === 'win')) return 'win';
  if (results.every((result) => result === 'push' || result === 'void')) return 'push';
  return 'win';
}

export function gradeLockedPick(params: {
  pick: ShadowLockedPick;
  outcomes: ShadowOutcomesContract;
  previousGrade?: ShadowGrade | null;
  now?: Date;
  outcomesFile?: string | null;
}): ShadowGrade {
  const { pick, outcomes, previousGrade } = params;
  const now = params.now || new Date();
  const gradedAt = now.toISOString();
  const firstGradedAt = previousGrade?.pickId === pick.pickId ? previousGrade.firstGradedAt : gradedAt;
  const attempts = previousGrade?.pickId === pick.pickId ? (previousGrade.attempts || 0) + 1 : 1;

  if (pick.status === 'no_play') {
    const noPlay: ShadowGrade = {
      tool: 'shadow-swarm-grade',
      pickId: pick.pickId,
      date: pick.date,
      snapshotId: pick.snapshotId,
      gradedAt,
      firstGradedAt,
      attempts,
      retryPending: Boolean(previousGrade && previousGrade.pendingLegs.length > 0),
      outcomesAsOf: typeof outcomes.asOf === 'string' ? outcomes.asOf : null,
      outcomesFile: params.outcomesFile ?? null,
      pickStatus: 'no_play',
      legs: [],
      parlayResult: 'no_play',
      parlay: {
        legCount: 0,
        result: 'no_play',
        wins: 0,
        losses: 0,
        pushes: 0,
        voids: 0,
        pending: 0,
        decidedLegs: 0,
        pendingLegs: [],
        pendingEventIds: [],
      },
      pendingLegs: [],
      pendingEventIds: [],
      stakeUnits: 0,
      confidence: 0,
    };
    return noPlay;
  }

  const events = normalizeEvents(outcomes);
  const legs: ShadowGradedLeg[] = pick.legs.map((leg) => {
    const explicitLeg = findExplicitLeg(outcomes, leg.rowId);
    const event = leg.eventId ? events.get(leg.eventId) : undefined;
    const explicitResult = explicitLeg ? normalizeLegResult(explicitLeg.result, leg.rowId) : null;
    let result: ShadowLegResult;
    let basis: ShadowGradedLeg['basis'];
    let reason: string;
    if (explicitResult !== null) {
      result = explicitResult;
      basis = 'explicit';
      reason = 'explicit_leg_result';
    } else {
      const settled = settleFromEvent(leg, event);
      result = settled.result;
      basis = settled.result === 'pending' ? 'pending' : 'event_score';
      reason = settled.reason;
    }
    const closingOddsAmerican = closingOddsForLeg(outcomes, explicitLeg, event, leg.rowId);
    const closingOddsOtherAmerican = closingOtherOddsForLeg(outcomes, explicitLeg, event, leg.rowId);
    // Push and void legs have no CLV sample, matching DuelOdds classifyClvRow().
    const { clvProbability, clvPercent } =
      result === 'push' || result === 'void'
        ? { clvProbability: null, clvPercent: null }
        : computeClv(leg.oddsAmerican, closingOddsAmerican, closingOddsOtherAmerican);
    return {
      rowId: leg.rowId,
      eventId: leg.eventId,
      sport: leg.sport,
      matchup: leg.matchup,
      optionText: leg.optionText,
      market: leg.market,
      selection: leg.selection,
      line: leg.line,
      oddsAmerican: leg.oddsAmerican,
      result,
      basis,
      reason,
      closingOddsAmerican,
      clvProbability,
      clvPercent,
    };
  });

  const parlayResult = deriveParlayResult(legs.map((leg) => leg.result));
  const pendingLegs = legs.filter((leg) => leg.result === 'pending').map((leg) => leg.rowId);
  const pendingEventIds = Array.from(
    new Set(
      legs
        .filter((leg) => leg.result === 'pending' && leg.eventId)
        .map((leg) => leg.eventId as string)
    )
  );
  const wins = legs.filter((leg) => leg.result === 'win').length;
  const losses = legs.filter((leg) => leg.result === 'loss').length;
  const pushes = legs.filter((leg) => leg.result === 'push').length;
  const voids = legs.filter((leg) => leg.result === 'void').length;
  const pending = legs.filter((leg) => leg.result === 'pending').length;

  return {
    tool: 'shadow-swarm-grade',
    pickId: pick.pickId,
    date: pick.date,
    snapshotId: pick.snapshotId,
    gradedAt,
    firstGradedAt,
    attempts,
    retryPending: Boolean(previousGrade && previousGrade.pendingLegs.length > 0),
    outcomesAsOf: typeof outcomes.asOf === 'string' ? outcomes.asOf : null,
    outcomesFile: params.outcomesFile ?? null,
    pickStatus: pick.status,
    legs,
    parlayResult,
    parlay: {
      legCount: legs.length,
      result: parlayResult,
      wins,
      losses,
      pushes,
      voids,
      pending,
      decidedLegs: legs.length - pending,
      pendingLegs,
      pendingEventIds,
    },
    pendingLegs,
    pendingEventIds,
    stakeUnits:
      typeof pick.stake?.units === 'number' && Number.isFinite(pick.stake.units)
        ? pick.stake.units
        : 0,
    confidence: pick.confidence,
  };
}

export function gradePathFor(pickPath: string): string {
  return path.join(path.dirname(path.resolve(pickPath)), 'grade.json');
}

export async function readLockedPickFile(pickPath: string): Promise<ShadowLockedPick> {
  const resolved = path.resolve(pickPath);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (err: any) {
    throw new Error(`Could not read locked pick at ${resolved}: ${err?.message || err}`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Locked pick at ${resolved} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.tool !== 'shadow-swarm-daily-pick') {
    throw new Error(`File at ${resolved} is not a shadow-swarm daily pick record`);
  }
  return parsed as ShadowLockedPick;
}

export async function readOutcomesFile(outcomesPath: string): Promise<ShadowOutcomesContract> {
  const resolved = path.resolve(outcomesPath);
  let text: string;
  try {
    text = await readFile(resolved, 'utf8');
  } catch (err: any) {
    throw new ShadowOutcomeError(`Could not read outcomes file at ${resolved}: ${err?.message || err}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ShadowOutcomeError(`Outcomes file at ${resolved} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ShadowOutcomeError(`Outcomes file at ${resolved} must be a JSON object`);
  }
  return parsed as ShadowOutcomesContract;
}

export async function recordShadowGradeOutcome(params: {
  pick: ShadowLockedPick;
  grade: ShadowGrade;
  appId?: string;
  repository?: SwarmKnowledgeRepository;
  learningStore?: QdrantLearningStore | null;
}): Promise<AnalysisOutcomeRecord | null> {
  const { pick, grade } = params;
  if (pick.status !== 'locked') return null;
  if (grade.parlayResult !== 'win' && grade.parlayResult !== 'loss' && grade.parlayResult !== 'push') {
    return null;
  }
  const outcome = grade.parlayResult;
  const appId = params.appId?.trim() || process.env.SHADOW_CALIBRATION_APP_ID?.trim() || 'duelodds';
  const accuracyScore = outcome === 'win' ? 1 : outcome === 'loss' ? 0 : 0.5;
  const rawProbability = Number(pick.winProbability);
  const predictedProbability =
    Number.isFinite(rawProbability) && rawProbability > 0 && rawProbability < 1
      ? rawProbability
      : undefined;
  const timestamp = Date.parse(grade.gradedAt) || Date.now();
  const workflowId = `shadow-swarm:${pick.pickId}`;
  const legsText = pick.legs.map((leg) => `${leg.rowId} ${leg.optionText}`).join(' + ');
  const task = `Shadow Swarm daily parlay ${pick.date}: ${legsText}`;
  const record = {
    id: `shadow-outcome:${appId}:${pick.pickId}`,
    workflowId,
    task,
    appId,
    finalInsightSnippet: `SHADOW ${outcome.toUpperCase()}: ${legsText}`,
    source: 'shadow-swarm',
    pickId: pick.pickId,
    date: pick.date,
    snapshotId: pick.snapshotId,
    runId: pick.runId,
    outcome,
    probabilityOutcome: outcome,
    ...(outcome === 'push' ? {} : { predictionCorrect: outcome === 'win' }),
    ...(predictedProbability !== undefined ? { predictedProbability } : {}),
    gradedAt: timestamp,
    feedbackProcessed: true,
    legs: grade.legs.map((leg) => ({
      rowId: leg.rowId,
      eventId: leg.eventId,
      optionText: leg.optionText,
      result: leg.result,
      clvPercent: leg.clvPercent,
    })),
    agentRoles: ['Shadow Quant Proposer', 'Shadow Market Proposer', 'Shadow Risk Critic', 'Shadow Manager'],
    metrics: {
      workflowId,
      task,
      appId,
      durationMs: 0,
      targetTier: 'complex' as const,
      tokenSavings: 0,
      tokensConsumed: 0,
      qualityScore: accuracyScore,
      accuracyScore,
      errorCount: 0,
      hardErrorCount: 0,
      failoverCount: 0,
      anomalyCount: 0,
      timestamp,
      metadata: { source: 'shadow-swarm', pickId: pick.pickId, date: pick.date, parlayResult: outcome },
    },
    reward: {
      compositeReward: accuracyScore,
      components: {
        qualityReward: 0,
        accuracyReward: accuracyScore,
        latencyPenalty: 0,
        costPenalty: 0,
        savingsReward: 0,
      },
      weights: { quality: 0.35, accuracy: 0.35, latency: 0.15, cost: 0.05, tokenSavings: 0.10 },
      timestamp,
    },
    parametersUsed: { ...DEFAULT_TUNABLE_PARAMETERS },
    driftAlerts: [],
    timestamp,
  } as unknown as AnalysisOutcomeRecord;
  const repository = params.repository ?? globalFeedbackEngine.getKnowledgeRepository();
  if (params.learningStore !== undefined) {
    repository.setLearningStore(params.learningStore);
  } else if (!params.repository) {
    repository.setLearningStore(getDefaultLearningStore());
  }
  await repository.recordOutcome(record);
  await repository.flush();
  return record;
}

export async function gradeDailyPick(params: {
  pickPath: string;
  outcomesPath: string;
  outPath?: string;
  retryPending?: boolean;
  now?: Date;
  feedback?: ShadowOutcomeFeedbackOptions;
}): Promise<{ grade: ShadowGrade; gradePath: string; outcomeRecord: AnalysisOutcomeRecord | null }> {
  const pick = await readLockedPickFile(params.pickPath);
  const outcomes = await readOutcomesFile(params.outcomesPath);
  const gradePath = params.outPath ? path.resolve(params.outPath) : gradePathFor(params.pickPath);
  let previousGrade: ShadowGrade | null = null;
  try {
    const prior = JSON.parse(await readFile(gradePath, 'utf8'));
    if (prior && typeof prior === 'object' && prior.tool === 'shadow-swarm-grade' && prior.pickId === pick.pickId) {
      previousGrade = prior as ShadowGrade;
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') previousGrade = null;
  }
  const grade = gradeLockedPick({
    pick,
    outcomes,
    previousGrade,
    now: params.now,
    outcomesFile: path.resolve(params.outcomesPath),
  });
  if (params.retryPending) grade.retryPending = true;
  await mkdir(path.dirname(gradePath), { recursive: true });
  await writeFile(gradePath, `${JSON.stringify(grade, null, 2)}\n`, 'utf8');
  const outcomeRecord = await recordShadowGradeOutcome({
    pick,
    grade,
    appId: params.feedback?.appId,
    repository: params.feedback?.repository,
    learningStore: params.feedback?.learningStore,
  });
  return { grade, gradePath, outcomeRecord };
}
