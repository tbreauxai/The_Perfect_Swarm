import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeCalibratedEnsemble, computePerRowCalibratedEnsemble } from './predictionEnsemble.ts';
import { reconcileFinalVerdictAndPicks } from '../tools/criticAudit.ts';
import type { Agent } from '../agent.ts';

const analysts = [
  { id: 'a1', role: 'Quant', provider: 'groq', modelName: 'llama' },
  { id: 'a2', role: 'Market', provider: 'gemini', modelName: 'gemini' },
  { id: 'a3', role: 'Situational', provider: 'mistral', modelName: 'mistral' }
] as unknown as Agent[];

const reports = [
  [
    {
      picks: [
        { row: 'R1', eventId: 'nba-1', trueWinProbability: 0.62, alignedPillars: 3 },
        { row: 'R2', eventId: 'nba-1', trueWinProbability: 0.4 },
        { eventId: 'nba-2', trueWinProbability: 0.7 }
      ]
    }
  ],
  [
    {
      picks: [
        { row: 'R1', eventId: 'nba-1', trueWinProbability: 0.58, alignedPillars: 2 },
        { row: 'R2', eventId: 'nba-1', trueWinProbability: 0.45 },
        { eventId: 'nba-2', trueWinProbability: 0.66 }
      ]
    }
  ],
  [
    {
      picks: [
        { row: 'R1', eventId: 'nba-1', trueWinProbability: 0.7, alignedPillars: 4 },
        { row: 'R2', eventId: 'nba-1', trueWinProbability: 0.38 },
        { trueWinProbability: 0.55 }
      ]
    }
  ]
];

afterEach(() => vi.unstubAllEnvs());

describe('per-row calibrated ensemble', () => {
  it('pools each eventId::rowId in log-odds and keeps a game fallback', () => {
    const digest = computePerRowCalibratedEnsemble(reports, analysts);
    expect(digest.totalRows).toBe(4);
    const r1 = digest.rows['nba-1::R1']!;
    expect(r1.ensembleProb).toBeGreaterThan(0.60);
    expect(r1.seatVotes).toHaveLength(3);
    expect(r1.proposingSeats).toEqual(['Quant', 'Market', 'Situational']);
    expect(r1.ci95[0]).toBeLessThan(r1.ensembleProb);
    expect(r1.ci95[1]).toBeGreaterThan(r1.ensembleProb);
    expect(r1.alignedPillars).toBe(4);
    expect(r1.seatAgreement).toBe(1);

    const r2 = digest.rows['nba-1::R2']!;
    expect(r2.ensembleProb).toBeLessThan(0.5);
    expect(r2.seatAgreement).toBe(1);

    expect(digest.rows['nba-2::*']).toBeDefined();
    expect(digest.rows['*::*']).toBeDefined();
    expect(digest.fallback.pooledProbability).toBeGreaterThan(0);
  });

  it('does not treat pick confidence as win probability', () => {
    const shaped = [
      [{ picks: [{ row: 'R1', event_id: 'nba-401909601', side: 'Home ML', confidence: 74 }] }],
      [{ picks: [{ row: 'R1', event_id: 'nba-401909601', side: 'Home ML', confidence: 73 }] }]
    ] as any[][];
    const digest = computePerRowCalibratedEnsemble(shaped, analysts.slice(0, 2));
    expect(digest.rows['nba-401909601::R1']).toBeUndefined();
    expect(digest.totalRows).toBe(0);
    expect(digest.fallback.pooledProbability).toBe(0.5);

    const withProbability = [
      [{ picks: [{ row: 'R1', event_id: 'nba-401909601', side: 'Home ML', trueWinProbability: 0.62, confidence: 0.99 }] }],
      [{ picks: [{ row: 'R1', event_id: 'nba-401909601', side: 'Home ML', trueWinProbability: 0.58, confidence: 0.99 }] }]
    ] as any[][];
    const probDigest = computePerRowCalibratedEnsemble(withProbability, analysts.slice(0, 2));
    const row = probDigest.rows['nba-401909601::R1']!;
    expect(row.ensembleProb).toBeGreaterThan(0.58);
    expect(row.ensembleProb).toBeLessThan(0.62);
    expect(row.seatVotes).toHaveLength(2);
    expect(row.seatAgreement).toBe(1);
  });

  it('does not pool opposing picks as seat agreement', () => {
    const opposing = [
      [{ picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home ML', trueWinProbability: 0.74 }] }],
      [{ picks: [{ row: 'R1', eventId: 'nba-1', side: 'Away ML', trueWinProbability: 0.74 }] }]
    ] as any[][];
    const digest = computePerRowCalibratedEnsemble(opposing, analysts.slice(0, 2));
    const row = digest.rows['nba-1::R1']!;
    expect(row.ensembleProb).toBeCloseTo(0.5, 2);
    expect(row.seatAgreement).toBeLessThan(1);
    expect(row.seatVotes).toHaveLength(2);
    expect(row.seatVotes[0]).toMatchObject({
      side: 'home',
      prob: 0.74,
      homeProbability: 0.74,
      awayProbability: 0.26
    });
    expect(row.seatVotes[1]).toMatchObject({
      side: 'away',
      prob: 0.74,
      homeProbability: 0.26,
      awayProbability: 0.74
    });
    expect(digest.fallback.pooledProbability).toBe(0.5);
  });

  it('attributes an away seat probability to the away side with home complement (L65)', () => {
    const awayReports = [
      [{ picks: [{ row: 'R1', eventId: 'nba-l65-away', side: 'Away ML', trueWinProbability: 0.62 }] }]
    ] as any[][];
    const digest = computePerRowCalibratedEnsemble(awayReports, analysts.slice(0, 1));
    const row = digest.rows['nba-l65-away::R1']!;
    expect(row.side).toBe('away');
    expect(row.canonicalSide).toBe('away');
    expect(row.ensembleProb).toBeCloseTo(0.62, 4);
    expect(row.awayProbability).toBeCloseTo(0.62, 4);
    expect(row.homeProbability).toBeCloseTo(0.38, 4);
    expect(row.seatVotes[0]).toMatchObject({
      seat: 'Quant',
      side: 'away',
      prob: 0.62,
      homeProbability: 0.38,
      awayProbability: 0.62
    });
  });

  it('keeps a home seat probability as home probability (L65)', () => {
    const homeReports = [
      [{ picks: [{ row: 'R1', eventId: 'nba-l65-home', side: 'Home ML', trueWinProbability: 0.62 }] }]
    ] as any[][];
    const digest = computePerRowCalibratedEnsemble(homeReports, analysts.slice(0, 1));
    const row = digest.rows['nba-l65-home::R1']!;
    expect(row.side).toBe('home');
    expect(row.ensembleProb).toBeCloseTo(0.62, 4);
    expect(row.homeProbability).toBeCloseTo(0.62, 4);
    expect(row.awayProbability).toBeCloseTo(0.38, 4);
    expect(row.seatVotes[0]).toMatchObject({
      seat: 'Quant',
      side: 'home',
      prob: 0.62,
      homeProbability: 0.62,
      awayProbability: 0.38
    });
  });

  it('orients scalar ensemble probabilities to the side the seat picked (L65)', () => {
    const away = computeCalibratedEnsemble(
      [[{ side: 'away', trueWinProbability: 0.62 }]],
      analysts.slice(0, 1)
    );
    expect(away.side).toBe('away');
    expect(away.pooledProbability).toBeCloseTo(0.62, 4);
    expect(away.awayProbability).toBeCloseTo(0.62, 4);
    expect(away.homeProbability).toBeCloseTo(0.38, 4);
    expect(away.seatWeights[0]).toMatchObject({
      side: 'away',
      rawProbability: 0.62,
      pickedProbability: 0.62,
      awayProbability: 0.62,
      homeProbability: 0.38
    });

    const awayFromHomeField = computeCalibratedEnsemble(
      [[{ side: 'away', winProbHome: 0.38 }]],
      analysts.slice(0, 1)
    );
    expect(awayFromHomeField.pooledProbability).toBeCloseTo(0.62, 4);
    expect(awayFromHomeField.seatWeights[0]).toMatchObject({
      side: 'away',
      rawProbability: 0.62,
      homeProbability: 0.38,
      awayProbability: 0.62
    });

    const awayMislabeledHomeField = computeCalibratedEnsemble(
      [[{ side: 'away', winProbHome: 0.62 }]],
      analysts.slice(0, 1)
    );
    expect(awayMislabeledHomeField.pooledProbability).toBeCloseTo(0.62, 4);
    expect(awayMislabeledHomeField.seatWeights[0]).toMatchObject({
      side: 'away',
      rawProbability: 0.62,
      homeProbability: 0.38,
      awayProbability: 0.62
    });

    const home = computeCalibratedEnsemble(
      [[{ side: 'home', trueWinProbability: 0.62 }]],
      analysts.slice(0, 1)
    );
    expect(home.side).toBe('home');
    expect(home.pooledProbability).toBeCloseTo(0.62, 4);
    expect(home.homeProbability).toBeCloseTo(0.62, 4);
    expect(home.seatWeights[0]).toMatchObject({
      side: 'home',
      rawProbability: 0.62,
      homeProbability: 0.62,
      awayProbability: 0.38
    });
  });

  it('does not give a single seat full agreement credit', () => {
    const digest = computePerRowCalibratedEnsemble(
      [[{ picks: [{ row: 'R9', eventId: 'nba-1', trueWinProbability: 0.62 }] }]],
      analysts.slice(0, 1)
    );
    expect(digest.rows['nba-1::R9']!.seatAgreement).toBe(0.5);
  });

  it('copies per-row signals onto verdict_v1 picks', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const signal = computePerRowCalibratedEnsemble(reports, analysts).rows['nba-1::R1']!;
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home ML', market: 'h2h', line: null }],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true, ensembleSignals: { 'nba-1::R1': signal } }
    );
    expect(out.verdict_v1.picks[0]).toMatchObject({
      row: 'R1',
      ensembleProb: signal.ensembleProb,
      ci95: signal.ci95,
      seatVotes: signal.seatVotes,
      alignedPillars: 4,
      proposingSeats: signal.proposingSeats
    });
  });
});
