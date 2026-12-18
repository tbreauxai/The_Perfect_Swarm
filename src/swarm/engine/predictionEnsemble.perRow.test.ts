import { afterEach, describe, expect, it, vi } from 'vitest';
import { computePerRowCalibratedEnsemble } from './predictionEnsemble.ts';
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
    expect(row.seatVotes[0]!.prob).toBeGreaterThan(0.5);
    expect(row.seatVotes[1]!.prob).toBeLessThan(0.5);
    expect(digest.fallback.pooledProbability).toBe(0.5);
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
