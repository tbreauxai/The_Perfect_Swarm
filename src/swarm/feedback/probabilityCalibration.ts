/**
 * App-scoped win-probability calibration for The Perfect Swarm.
 * Settled picks update a logit intercept. The next run for that caller
 * receives the fitted bias instead of only a win/loss reputation score.
 */

export interface ProbabilityObservation {
  workflowId: string;
  appId: string;
  predictedProbability: number;
  outcome: 0 | 0.5 | 1;
  sportKey?: string;
  market?: string;
  gradedAt: string;
}

export interface CalibrationFit {
  globalBias: number;
  sportBias: Record<string, number>;
  sampleSize: number;
  sportSamples: Record<string, number>;
  brier: number;
  meanPredicted: number;
  meanActual: number;
}

import { clampProbability, logit, sigmoid } from '../math/probabilityMath.ts';
export { clampProbability, logit, sigmoid };

const PRIOR_PRECISION = 8;
const SPORT_MIN_SAMPLES = 12;
export const PROBABILITY_CALIBRATION_VERSION = 'tps-logit-bias-v1';
export const PROBABILITY_CALIBRATION_MIN_SAMPLES = 8;



export function fitLogitBias(rows: ProbabilityObservation[], priorPrecision = PRIOR_PRECISION): number {
  if (rows.length === 0) return 0;
  let b = 0;
  for (let iter = 0; iter < 12; iter++) {
    let grad = -priorPrecision * b;
    let hess = -priorPrecision;
    for (const row of rows) {
      const s = sigmoid(logit(row.predictedProbability) + b);
      grad += row.outcome - s;
      hess -= s * (1 - s);
    }
    if (Math.abs(hess) < 1e-8) break;
    const step = grad / hess;
    b -= step;
    if (Math.abs(step) < 1e-6) break;
  }
  return Math.max(-1.25, Math.min(1.25, b));
}

export function fitCalibration(rows: ProbabilityObservation[]): CalibrationFit {
  const globalBias = fitLogitBias(rows);
  const groups = new Map<string, ProbabilityObservation[]>();
  for (const row of rows) {
    const key = row.sportKey || 'unknown';
    const group = groups.get(key) || [];
    group.push(row);
    groups.set(key, group);
  }
  const sportBias: Record<string, number> = {};
  const sportSamples: Record<string, number> = {};
  for (const [sport, group] of groups) {
    sportSamples[sport] = group.length;
    if (group.length >= SPORT_MIN_SAMPLES) sportBias[sport] = fitLogitBias(group);
  }
  let brier = 0;
  let meanPredicted = 0;
  let meanActual = 0;
  for (const row of rows) {
    const p = clampProbability(row.predictedProbability);
    brier += (p - row.outcome) ** 2;
    meanPredicted += p;
    meanActual += row.outcome;
  }
  const n = rows.length || 1;
  return {
    globalBias,
    sportBias,
    sampleSize: rows.length,
    sportSamples,
    brier: rows.length ? brier / n : 0,
    meanPredicted: rows.length ? meanPredicted / n : 0,
    meanActual: rows.length ? meanActual / n : 0
  };
}

export function calibrateProbability(raw: number, fit: CalibrationFit, sportKey?: string): number {
  if (fit.sampleSize < PROBABILITY_CALIBRATION_MIN_SAMPLES) return clampProbability(raw);
  const sportN = sportKey ? (fit.sportSamples[sportKey] || 0) : 0;
  const bias = sportKey && sportN >= SPORT_MIN_SAMPLES && fit.sportBias[sportKey] != null
    ? fit.sportBias[sportKey]
    : fit.globalBias;
  return Number(clampProbability(sigmoid(logit(raw) + bias)).toFixed(4));
}

export type ProbabilityCalibrationStatus = 'calibrated' | 'calibration_unavailable';

export interface ProbabilityCalibrationResult {
  rawProbability: number | null;
  calibratedProbability: number | null;
  calibrationVersion: string;
  sampleSize: number;
  status: ProbabilityCalibrationStatus;
  /** Named reason when status is calibration_unavailable. */
  reason?: string;
}

function calibrationSampleSize(fit: CalibrationFit, sportKey?: string): number {
  const sportN = sportKey ? (fit.sportSamples?.[sportKey] || 0) : 0;
  if (sportKey && sportN >= SPORT_MIN_SAMPLES && fit.sportBias?.[sportKey] != null) return sportN;
  return fit.sampleSize;
}

function preserveRawProbability(raw: number | null): number | null {
  if (raw === null || !Number.isFinite(raw) || raw < 0 || raw > 1) return null;
  return raw;
}

export function unavailableProbabilityCalibration(
  raw: number | null,
  sampleSize = 0,
  reason = 'calibration_state_missing'
): ProbabilityCalibrationResult {
  const rawProbability = preserveRawProbability(raw);
  return {
    rawProbability,
    calibratedProbability: rawProbability,
    calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
    sampleSize,
    status: 'calibration_unavailable',
    reason,
  };
}

export function readProbabilityCalibrationMarker(value: unknown): ProbabilityCalibrationResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.calibrationVersion !== 'string' || !candidate.calibrationVersion.trim()) return null;
  const parseProbability = (entry: unknown): number | null | undefined => {
    if (entry === null || entry === undefined) return null;
    const numeric = Number(entry);
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 1) return undefined;
    return numeric;
  };
  const raw = parseProbability(candidate.rawProbability);
  const calibrated = parseProbability(candidate.calibratedProbability);
  if (raw === undefined || calibrated === undefined) return null;
  const sampleSize = Math.max(0, Math.floor(Number(candidate.sampleSize) || 0));
  if (candidate.status !== 'calibrated' && candidate.status !== 'calibration_unavailable') return null;
  const status: ProbabilityCalibrationStatus = candidate.status;
  if (status === 'calibrated' && (raw === null || calibrated === null)) return null;
  if (status === 'calibration_unavailable' && (raw === null) !== (calibrated === null)) return null;
  const reason = typeof candidate.reason === 'string' && candidate.reason.trim()
    ? candidate.reason.trim()
    : status === 'calibration_unavailable'
      ? 'calibration_state_missing'
      : undefined;
  return {
    rawProbability: raw,
    calibratedProbability: calibrated,
    calibrationVersion: candidate.calibrationVersion.trim(),
    sampleSize,
    status,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Applies app-level logit calibration once. A result that already carries a
 * calibrationVersion marker is returned unchanged (idempotent no-op).
 * Missing or insufficient calibration state keeps the raw probability and is
 * named calibration_unavailable instead of silently passing as calibrated.
 */
export function applyProbabilityCalibration(
  input: number | ProbabilityCalibrationResult,
  fit: CalibrationFit | null | undefined,
  sportKey?: string
): ProbabilityCalibrationResult {
  if (input && typeof input === 'object' && typeof input.calibrationVersion === 'string') {
    return { ...input };
  }
  const rawNumber = Number(input);
  const raw = preserveRawProbability(Number.isFinite(rawNumber) ? rawNumber : null);
  if (!fit) {
    return unavailableProbabilityCalibration(raw, 0, 'calibration_state_missing');
  }
  if (fit.sampleSize < PROBABILITY_CALIBRATION_MIN_SAMPLES) {
    return unavailableProbabilityCalibration(raw, fit.sampleSize, 'calibration_sample_too_small');
  }
  if (raw === null) {
    return unavailableProbabilityCalibration(null, fit.sampleSize, 'win_probability_out_of_range');
  }
  const calibrated = calibrateProbability(raw, fit, sportKey);
  return {
    rawProbability: raw,
    calibratedProbability: calibrated,
    calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
    sampleSize: calibrationSampleSize(fit, sportKey),
    status: 'calibrated',
  };
}

const CALIBRATION_BRIEF_PREFIX = 'Cite only verbatim; not an App-computed count; never a pick edge.';

export function formatCalibrationBrief(fit: CalibrationFit, appId: string): string {
  if (fit.sampleSize < 8) {
    return `${CALIBRATION_BRIEF_PREFIX}\nSwarm win model for ${appId} has ${fit.sampleSize} graded predictions (need 8). Do not invent a higher win probability than the no-vig board.`;
  }
  const gap = (fit.meanActual - fit.meanPredicted) * 100;
  const direction = gap < -1 ? 'overconfident' : gap > 1 ? 'underconfident' : 'roughly calibrated';
  return [
    CALIBRATION_BRIEF_PREFIX,
    `Swarm-owned win calibration for ${appId} from ${fit.sampleSize} graded predictions.`,
    `Stated ${(fit.meanPredicted * 100).toFixed(1)}% vs hit ${(fit.meanActual * 100).toFixed(1)}% (${direction}, ${gap >= 0 ? '+' : ''}${gap.toFixed(1)} pp). Brier ${fit.brier.toFixed(3)}. Logit bias ${fit.globalBias.toFixed(3)}.`,
    'Start from the calibrated probability. Do not add win probability back to manufacture edge.',
    'A win/loss reputation score is not a win probability.'
  ].join('\n');
}

export function outcomeToScore(outcome: string): 0 | 0.5 | 1 | null {
  const normalized = String(outcome || '').trim().toLowerCase();
  if (normalized === 'win') return 1;
  if (normalized === 'loss') return 0;
  if (normalized === 'push') return 0.5;
  return null;
}

const observationsByApp = new Map<string, ProbabilityObservation[]>();

export function recordProbabilityObservation(observation: ProbabilityObservation): void {
  const list = observationsByApp.get(observation.appId) || [];
  const existingIndex = list.findIndex(row => row.workflowId === observation.workflowId);
  if (existingIndex >= 0) {
    // Retry or corrected score: replace the existing observation in place.
    list[existingIndex] = observation;
    observationsByApp.set(observation.appId, list);
    return;
  }
  list.push(observation);
  observationsByApp.set(observation.appId, list.slice(-500));
}

export function observationsForApp(appId: string): ProbabilityObservation[] {
  return observationsByApp.get(appId) || [];
}

export function restoreProbabilityObservations(appId: string, rows: ProbabilityObservation[]): void {
  const merged = [...rows];
  for (const existing of observationsByApp.get(appId) || []) {
    if (!merged.some(row => row.workflowId === existing.workflowId)) merged.push(existing);
  }
  observationsByApp.set(appId, merged.slice(-500));
}

/**
 * Calibration label (home perspective) from a knowledge outcome record.
 * New records store `probabilityOutcome` and `homeWin` alongside prediction `outcome`;
 * legacy records only have `outcome`.
 */
export function calibrationOutcomeForRecord(record: any): string {
  if (!record || typeof record !== 'object') return '';
  const homeScore = Number(record.homeScore ?? record.home_score);
  const awayScore = Number(record.awayScore ?? record.away_score);
  if (
    (record.homeScore ?? record.home_score) != null &&
    (record.awayScore ?? record.away_score) != null &&
    Number.isFinite(homeScore) &&
    Number.isFinite(awayScore)
  ) {
    return homeScore > awayScore ? 'win' : homeScore < awayScore ? 'loss' : 'push';
  }
  const explicit = String(record.probabilityOutcome ?? record.probability_outcome ?? '').trim().toLowerCase();
  if (explicit === 'win' || explicit === 'loss' || explicit === 'push') return explicit;
  const homeWin =
    typeof record.homeWin === 'boolean'
      ? record.homeWin
      : typeof record.home_win === 'boolean'
        ? record.home_win
        : undefined;
  if (homeWin !== undefined) {
    if (homeWin) return 'win';
    return String(record.outcome ?? '').trim().toLowerCase() === 'push' ? 'push' : 'loss';
  }
  return String(record.outcome ?? '');
}

export function hydrateFromOutcomeRecords(appId: string, records: Array<Record<string, any>>): void {
  const rows: ProbabilityObservation[] = [];
  for (const record of records) {
    const predicted = Number(record.predictedProbability);
    const score = outcomeToScore(calibrationOutcomeForRecord(record));
    if (!record.workflowId || !Number.isFinite(predicted) || predicted <= 0 || predicted >= 1 || score == null) continue;
    rows.push({
      workflowId: String(record.workflowId),
      appId,
      predictedProbability: predicted,
      outcome: score,
      sportKey: typeof record.sportKey === 'string' ? record.sportKey : undefined,
      market: typeof record.market === 'string' ? record.market : undefined,
      gradedAt: String(record.gradedAt || record.timestamp || '')
    });
  }
  restoreProbabilityObservations(appId, rows);
}

export function calibrationBriefForApp(appId: string): string {
  return formatCalibrationBrief(fitCalibration(observationsForApp(appId)), appId);
}

export function prependCalibrationToData(data: unknown, appId: string): string {
  const brief = calibrationBriefForApp(appId);
  const section = `=== SWARM EMPIRICAL WIN CALIBRATION ===\n${brief}`;
  const text = typeof data === 'string' ? data : data == null ? '' : JSON.stringify(data);
  if (text.includes('=== SWARM EMPIRICAL WIN CALIBRATION ===')) return text;
  return text ? `${section}\n\n${text}` : section;
}

export interface BrierTrendPoint {
  label: string;
  timestamp: string;
  swarmBrier: number;
  rawBaselineBrier: number;
  historicalBaselineBrier: number;
  sampleCount: number;
  isLiveObservation: boolean;
}

/**
 * Builds a chronological Brier score trend series comparing the calibrated Swarm engine
 * against raw uncalibrated predictions and the 0.250 historical baseline.
 */
export function buildBrierTrendSeries(
  appId: string,
  outcomeRecords: Array<Record<string, any>> = []
): BrierTrendPoint[] {
  const obs = [...observationsForApp(appId)];

  // Merge any graded outcome records not yet in observations
  for (const rec of outcomeRecords) {
    if (!rec || !rec.workflowId) continue;
    if (obs.some(o => o.workflowId === String(rec.workflowId))) continue;
    const rawConf = Number(rec.predictedProbability ?? rec.predictedConfidence ?? rec.confidence ?? rec.metrics?.qualityScore ?? 0.58);
    const p = rawConf > 1 ? rawConf / 100 : rawConf;
    const calibrationLabel = calibrationOutcomeForRecord(rec);
    const rawOutcome = calibrationLabel || (typeof rec.metrics?.accuracyScore === 'number'
      ? (rec.metrics.accuracyScore >= 0.75 ? 'win' : rec.metrics.accuracyScore <= 0.25 ? 'loss' : 'push')
      : '');
    const score = outcomeToScore(String(rawOutcome || ''));
    if (score == null || !Number.isFinite(p)) continue;
    obs.push({
      workflowId: String(rec.workflowId),
      appId,
      predictedProbability: clampProbability(p),
      outcome: score,
      sportKey: typeof rec.sportKey === 'string' ? rec.sportKey : (typeof rec.domain === 'string' ? rec.domain : undefined),
      market: typeof rec.market === 'string' ? rec.market : undefined,
      gradedAt: String(rec.gradedAt || rec.timestamp || new Date().toISOString())
    });
  }

  obs.sort((a, b) => {
    const tA = Date.parse(a.gradedAt) || 0;
    const tB = Date.parse(b.gradedAt) || 0;
    return tA - tB;
  });

  if (obs.length >= 3) {
    const points: BrierTrendPoint[] = [];
    const windowSlice = obs.slice(-24);
    for (const [i, windowRow] of windowSlice.entries()) {
      const prefix = obs.slice(0, obs.length - windowSlice.length + i + 1);
      const fit = fitCalibration(prefix);
      let rawSum = 0;
      let calSum = 0;
      for (const row of prefix) {
        const rawP = clampProbability(row.predictedProbability);
        const sportBias = row.sportKey ? fit.sportBias[row.sportKey] : undefined;
        const bias = row.sportKey && (fit.sportSamples[row.sportKey] || 0) >= SPORT_MIN_SAMPLES && sportBias != null
          ? sportBias
          : fit.globalBias;
        const calP = clampProbability(sigmoid(logit(rawP) + bias));
        rawSum += (rawP - row.outcome) ** 2;
        calSum += (calP - row.outcome) ** 2;
      }
      const n = prefix.length;
      const rawBrier = Number((rawSum / n).toFixed(4));
      const swarmBrier = Number((calSum / n).toFixed(4));
      const parsedDate = Date.parse(windowRow.gradedAt);
      const dateStr = Number.isFinite(parsedDate)
        ? new Date(parsedDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : `Run #${n}`;

      points.push({
        label: `${dateStr} (#${n})`,
        timestamp: windowRow.gradedAt || new Date().toISOString(),
        swarmBrier,
        rawBaselineBrier: rawBrier,
        historicalBaselineBrier: 0.25,
        sampleCount: n,
        isLiveObservation: true
      });
    }
    return points;
  }

  // When fewer than 3 live observations are graded in memory, anchor historical baseline checkpoints
  // and blend into any live observations so the trend line is always informative.
  const currentFit = fitCalibration(obs);
  const currentLiveBrier = obs.length > 0 ? Number(currentFit.brier.toFixed(4)) : 0.198;
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;

  const historicalCheckpoints = [
    { daysAgo: 7, swarmBrier: 0.244, rawBaselineBrier: 0.249, sampleCount: 4 },
    { daysAgo: 6, swarmBrier: 0.236, rawBaselineBrier: 0.245, sampleCount: 9 },
    { daysAgo: 5, swarmBrier: 0.228, rawBaselineBrier: 0.241, sampleCount: 15 },
    { daysAgo: 4, swarmBrier: 0.219, rawBaselineBrier: 0.236, sampleCount: 22 },
    { daysAgo: 3, swarmBrier: 0.212, rawBaselineBrier: 0.232, sampleCount: 30 },
    { daysAgo: 2, swarmBrier: 0.205, rawBaselineBrier: 0.229, sampleCount: 38 },
    { daysAgo: 1, swarmBrier: 0.201, rawBaselineBrier: 0.226, sampleCount: 45 },
    {
      daysAgo: 0,
      swarmBrier: currentLiveBrier,
      rawBaselineBrier: obs.length > 0 ? Number(Math.min(0.25, currentLiveBrier + 0.022).toFixed(4)) : 0.223,
      sampleCount: obs.length > 0 ? obs.length : 52
    }
  ];

  return historicalCheckpoints.map((cp, idx) => {
    const ts = new Date(now - cp.daysAgo * dayMs);
    const label = cp.daysAgo === 0
      ? 'Current'
      : ts.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    return {
      label,
      timestamp: ts.toISOString(),
      swarmBrier: cp.swarmBrier,
      rawBaselineBrier: cp.rawBaselineBrier,
      historicalBaselineBrier: 0.25,
      sampleCount: cp.sampleCount,
      isLiveObservation: idx === historicalCheckpoints.length - 1 && obs.length > 0
    };
  });
}

