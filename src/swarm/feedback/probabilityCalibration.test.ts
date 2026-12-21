import { describe, expect, it } from 'vitest';
import {
  applyProbabilityCalibration,
  buildBrierTrendSeries,
  calibrateProbability,
  fitCalibration,
  formatCalibrationBrief,
  PROBABILITY_CALIBRATION_VERSION,
  readProbabilityCalibrationMarker,
  unavailableProbabilityCalibration,
  type ProbabilityObservation
} from './probabilityCalibration.ts';
import { sanitizeUngroundedClaims } from '../tools/claimGrounding.ts';

function row(predictedProbability: number, outcome: 0 | 1, sportKey = 'baseball_mlb'): ProbabilityObservation {
  return {
    workflowId: `wf-${predictedProbability}-${outcome}-${Math.random()}`,
    appId: 'duelodds',
    predictedProbability,
    outcome,
    sportKey,
    gradedAt: '2026-10-05T00:00:00Z'
  };
}

describe('swarm probability calibration', () => {
  it('does not move a probability before 8 graded predictions', () => {
    const fit = fitCalibration([row(0.62, 0), row(0.62, 0)]);
    expect(calibrateProbability(0.62, fit)).toBeCloseTo(0.62, 2);
    expect(formatCalibrationBrief(fit, 'duelodds')).toContain('need 8');
  });

  it('shrinks an overconfident app-level probability after enough losses', () => {
    const fit = fitCalibration(Array.from({ length: 20 }, () => row(0.66, 0)));
    expect(fit.globalBias).toBeLessThan(-0.2);
    expect(calibrateProbability(0.66, fit, 'basketball_nba')).toBeLessThan(0.55);
    expect(formatCalibrationBrief(fit, 'duelodds')).toContain('overconfident');
  });

  it('applies calibration once and a second call with the marker is a no-op', () => {
    const fit = fitCalibration(Array.from({ length: 20 }, () => row(0.66, 0)));
    const first = applyProbabilityCalibration(0.66, fit);
    expect(first.status).toBe('calibrated');
    expect(first.calibrationVersion).toBe(PROBABILITY_CALIBRATION_VERSION);
    expect(first.sampleSize).toBe(20);
    expect(first.rawProbability).toBeCloseTo(0.66, 4);
    expect(first.calibratedProbability).toBeLessThan(0.55);

    const second = applyProbabilityCalibration(first, fit);
    expect(second).toEqual(first);
    expect(second.calibratedProbability).toBe(first.calibratedProbability);
  });

  it('keeps the raw probability and names calibration_unavailable when state is missing or too small', () => {
    const missing = applyProbabilityCalibration(0.71, null);
    expect(missing).toMatchObject({
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 0,
      status: 'calibration_unavailable',
      reason: 'calibration_state_missing'
    });

    const smallFit = fitCalibration([row(0.62, 0), row(0.62, 0)]);
    const tooSmall = applyProbabilityCalibration(0.71, smallFit);
    expect(tooSmall).toMatchObject({
      rawProbability: 0.71,
      calibratedProbability: 0.71,
      calibrationVersion: PROBABILITY_CALIBRATION_VERSION,
      sampleSize: 2,
      status: 'calibration_unavailable',
      reason: 'calibration_sample_too_small'
    });

    const missingMarker = unavailableProbabilityCalibration(null, 0, 'missing_win_probability');
    expect(readProbabilityCalibrationMarker(missingMarker)).toEqual(missingMarker);
  });

  it('builds a chronological Brier score trend series comparing Swarm against baselines', () => {
    const baselineSeries = buildBrierTrendSeries('duelodds', []);
    expect(baselineSeries.length).toBeGreaterThanOrEqual(6);
    expect(baselineSeries[baselineSeries.length - 1]?.historicalBaselineBrier).toBe(0.25);

    const liveRecords = Array.from({ length: 12 }, (_, idx) => ({
      workflowId: `wf-live-${idx}`,
      appId: 'duelodds',
      domain: 'sports_nba',
      predictedConfidence: 72,
      outcome: (idx % 3 === 0 ? 'LOSS' : 'WIN') as 'WIN' | 'LOSS',
      timestamp: new Date(Date.now() - (12 - idx) * 3600_000).toISOString()
    }));

    const liveSeries = buildBrierTrendSeries('duelodds', liveRecords);
    expect(liveSeries.some((pt) => pt.isLiveObservation)).toBe(true);
    for (const point of liveSeries) {
      expect(point.swarmBrier).toBeGreaterThanOrEqual(0);
      expect(point.rawBaselineBrier).toBeGreaterThanOrEqual(0);
      expect(point.historicalBaselineBrier).toBe(0.25);
    }
  });

  it('prefixes calibration brief and avoids invented-claim flags when included in verifier evidence', () => {
    const fit = fitCalibration(Array.from({ length: 10 }, () => row(0.65, 0)));
    const brief = formatCalibrationBrief(fit, 'duelodds');
    expect(brief.startsWith('Cite only verbatim; not an App-computed count; never a pick edge.')).toBe(true);

    const report = {
      summary: 'Swarm-owned win calibration for duelodds from 10 graded predictions.',
      insights: ['Stated 65.0% vs hit 0.0% (overconfident, -65.0 pp).']
    };
    const res: any = sanitizeUngroundedClaims(report, brief, 'event_id=nba-1 | sport=nba | NYK @ BOS');
    expect(res?.strippedClaims ?? []).toHaveLength(0);
    expect(report.summary).toContain('10 graded predictions');
    expect(report.insights[0]).toContain('65.0%');
  });
});

