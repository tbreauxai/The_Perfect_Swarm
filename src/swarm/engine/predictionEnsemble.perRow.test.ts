import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeCalibratedEnsemble, computePerRowCalibratedEnsemble } from './predictionEnsemble.ts';
import { reconcileFinalVerdictAndPicks } from '../tools/criticAudit.ts';
import { scorecardToAnalystReport, validateScorecard } from './scorecard.ts';
import { extractAnalystConsensus, renderPromptConsensusBlock } from './consensusPipeline.ts';
import { extractRowOptions } from '../tools/marketRowBinding.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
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

  it('L78: live scorecard win_probability populates per-row ensemble, scalar probabilities, consensus block and verdict signals', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const liveBoard = 'event_id=nba-401910118 | sport=basketball_nba | LA Clippers @ Charlotte Hornets | sp -2.5 | ml -150/+130 | tot 137.5 | rows=R1:SPR CH -2.5(-110),R2:SPR LC +2.5(-110),R3:ML CH(-150),R4:ML LC(+130),R5:TOT O 137.5(-110),R6:TOT U 137.5(-110)';
    const liveAnalysts = [
      { id: 'a1', role: 'Quant Proposer', provider: 'gemini', modelName: 'gemini-3.5-flash-lite' },
      { id: 'a2', role: 'Market Proposer', provider: 'groq', modelName: 'openai/gpt-oss-120b' }
    ] as unknown as Agent[];
    const headers = parseGameHeaders(liveBoard, ['nba-401910118']);
    const rowLookup = extractRowOptions([liveBoard], headers);
    expect(rowLookup.get('R1')).toMatchObject({
      eventId: 'nba-401910118',
      home: 'Charlotte Hornets',
      away: 'LA Clippers'
    });

    const rawA1 = {
      seat: 'a1',
      picks: [{ row: 'R1', note: 'home spread edge', win_probability: 0.675 }],
      parlay: { rows: ['R1'], targetFit: 'in' },
      edge: 2.1,
      key_risk: 'late injury',
      confidence: 0.71,
      status: 'ok'
    };
    const rawA2 = {
      seat: 'a2',
      picks: [{ row: 'R2', note: 'away dog value', win_probability: 0.68 }],
      parlay: { rows: ['R2'], targetFit: 'in' },
      edge: 1.8,
      key_risk: 'line movement',
      confidence: 0.72,
      status: 'ok'
    };
    const v1 = validateScorecard(rawA1, 'a1');
    const v2 = validateScorecard(rawA2, 'a2');
    expect(v1.ok).toBe(true);
    expect(v2.ok).toBe(true);
    expect(v1.scorecard?.picks[0]?.win_probability).toBeCloseTo(0.675, 4);
    const reportA1 = scorecardToAnalystReport(
      { seat: 'a1', scorecard: v1.scorecard, repaired: false },
      'Quant Proposer'
    );
    const reportA2 = scorecardToAnalystReport(
      { seat: 'a2', scorecard: v2.scorecard, repaired: false },
      'Market Proposer'
    );

    const digest = extractAnalystConsensus(
      [[reportA1], [reportA2]],
      liveAnalysts,
      'Analyze this single game',
      headers,
      { slateText: liveBoard }
    );
    const r1 = digest.perRowEnsemble?.rows['nba-401910118::R1'];
    const r2 = digest.perRowEnsemble?.rows['nba-401910118::R2'];
    expect(r1).toMatchObject({
      eventId: 'nba-401910118',
      rowId: 'R1',
      side: 'home',
      canonicalSide: 'home'
    });
    expect(r1!.ensembleProb).toBeCloseTo(0.675, 3);
    expect(r1!.homeProbability).toBeCloseTo(0.675, 3);
    expect(r1!.awayProbability).toBeCloseTo(0.325, 3);
    expect(r1!.seatVotes[0]).toMatchObject({
      seat: 'Quant Proposer',
      side: 'home',
      prob: 0.675
    });
    expect(r2).toMatchObject({
      eventId: 'nba-401910118',
      rowId: 'R2',
      side: 'away',
      canonicalSide: 'away'
    });
    expect(r2!.ensembleProb).toBeCloseTo(0.68, 3);
    expect(r2!.awayProbability).toBeCloseTo(0.68, 3);
    expect(r2!.homeProbability).toBeCloseTo(0.32, 3);
    expect(r2!.seatVotes[0]).toMatchObject({
      seat: 'Market Proposer',
      side: 'away',
      prob: 0.68
    });

    const ensemble = digest.calibratedEnsemble!;
    expect(ensemble.seatWeights).toHaveLength(2);
    expect(ensemble.seatWeights.every((seat) => typeof seat.rawProbability === 'number')).toBe(true);
    expect(ensemble.seatWeights.find((seat) => seat.seatRole === 'Quant Proposer')).toMatchObject({
      side: 'home',
      rawProbability: 0.675,
      homeProbability: 0.675,
      awayProbability: 0.325
    });
    expect(ensemble.seatWeights.find((seat) => seat.seatRole === 'Market Proposer')).toMatchObject({
      side: 'away',
      rawProbability: 0.68,
      homeProbability: 0.32,
      awayProbability: 0.68
    });
    expect(ensemble.side).toBeTruthy();
    expect(typeof ensemble.homeProbability).toBe('number');
    expect(typeof ensemble.awayProbability).toBe('number');

    const block = renderPromptConsensusBlock(digest);
    expect(block).toContain('Brier-Calibrated Log-Odds Ensemble (per event/row)');
    expect(block).toContain('nba-401910118::R1');
    expect(block).toContain('(HOME)');
    expect(block).toContain('Home=67.5%, Away=32.5%');
    expect(block).toContain('nba-401910118::R2');
    expect(block).toContain('(AWAY)');
    expect(block).toContain('Home=32.0%, Away=68.0%');

    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [
          { row: 'R1', eventId: 'nba-401910118', side: 'home', market: 'SPR', line: -2.5 },
          { row: 'R2', eventId: 'nba-401910118', side: 'away', market: 'SPR', line: 2.5 }
        ],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true, ensembleSignals: digest.perRowEnsemble?.rows }
    );
    expect(out.verdict_v1.picks[0]).toMatchObject({
      row: 'R1',
      ensembleSide: 'home',
      seatVotes: r1!.seatVotes
    });
    expect(out.verdict_v1.picks[0].ensembleProb).toBeCloseTo(r1!.ensembleProb, 4);
    expect(out.verdict_v1.picks[1]).toMatchObject({
      row: 'R2',
      ensembleSide: 'away',
      seatVotes: r2!.seatVotes
    });
    expect(out.verdict_v1.picks[1].ensembleProb).toBeCloseTo(r2!.ensembleProb, 4);
  });

  it('L78: scorecard confidence alone still produces no per-row rows', () => {
    const confidenceOnly = {
      seat: 'a1',
      picks: [{ row: 'R1', note: 'confidence only' }],
      edge: 2.1,
      key_risk: 'late injury',
      confidence: 0.675,
      status: 'ok'
    };
    const validated = validateScorecard(confidenceOnly, 'a1');
    expect(validated.ok).toBe(true);
    const report = scorecardToAnalystReport(
      { seat: 'a1', scorecard: validated.scorecard, repaired: false },
      'Quant Proposer'
    );
    const digest = computePerRowCalibratedEnsemble(
      [[report], [report]],
      analysts.slice(0, 2)
    );
    expect(digest.totalRows).toBe(0);
    expect(digest.rows).toEqual({});
    expect(digest.fallback.pooledProbability).toBe(0.5);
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
