import { describe, expect, it } from 'vitest';
import {
  CHECKS,
  checksForPaths,
  evaluateCheck,
  getCheck,
  parseCheckIds,
  type CheckId,
  type CheckInput,
} from './checks.ts';
import type {
  LiveRunSignals,
  LiveRunSummary,
  SeatVisibilitySummary,
} from './sse.ts';
import type { LearningMorningProbeSummary } from './serviceProbes.ts';

function baseSignals(overrides: Partial<LiveRunSignals> = {}): LiveRunSignals {
  return {
    actions: {},
    criticCompactions: [{ systemSwapped: true, fits: true, provider: 'groq' }],
    criticFailoverSuccessCount: 0,
    criticProviderFailoverSuccessCount: 0,
    criticReuseCount: 0,
    managerRecoveryCount: 0,
    managerFailoverCount: 0,
    managerNullRepairCount: 0,
    blanketVetoCount: 0,
    criticUnavailable: false,
    criticScorecardInvalidCount: 0,
    criticScorecardUnstructuredCount: 0,
    analystFailedCount: 0,
    scorecardInvalidCount: 0,
    scorecardUnstructuredCount: 0,
    promptExceedsSkipCount: 0,
    a2PromptExceedsSkipCount: 0,
    skippedTpmWaitCount: 0,
    criticFailoverTriggerCount: 0,
    criticFailureDetected: false,
    hasRunTimeout: false,
    hasRunDeadlineExceeded: false,
    hasAllAnalystsFailed: false,
    clusterAggregationPresent: true,
    priorSlateRowLines: 2,
    priorSlateRowLinesWithRowId: 0,
    lessonsBlocks: [{ chars: 80, rowIds: [], priorSlateRows: 2, text: 'prior-slate row lesson' }],
    ...overrides,
  };
}

function visibility(overrides: Partial<SeatVisibilitySummary> = {}): SeatVisibilitySummary {
  return {
    seat: 'a2',
    role: 'Market Proposer',
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    inputChars: 15500,
    inputTokens: 6500,
    rIdCount: 131,
    slateChars: 1000,
    dossierChars: 5000,
    dossierSectionsIncluded: 20,
    dossierFullSectionsIncluded: 20,
    dossierTruncated: false,
    fullSlateParts: 3,
    fullSlateGames: 20,
    coveredEventCount: 20,
    gapEventCount: 0,
    ...overrides,
  };
}

function singleVisibility(overrides: Partial<SeatVisibilitySummary> = {}): SeatVisibilitySummary {
  return visibility({
    seat: 'a2',
    role: 'Market Proposer',
    provider: 'groq',
    model: 'openai/gpt-oss-120b',
    inputChars: 4120,
    inputTokens: 1760,
    rIdCount: 7,
    slateChars: 264,
    dossierChars: 1685,
    dossierSectionsIncluded: 1,
    dossierFullSectionsIncluded: 1,
    dossierTruncated: false,
    fullSlateParts: null,
    fullSlateGames: null,
    coveredEventCount: 1,
    gapEventCount: 0,
    ...overrides,
  });
}

function mainSummary(overrides: Partial<LiveRunSummary> = {}): LiveRunSummary {
  return {
    fixture: 'main',
    httpStatus: 200,
    workflowId: 'wf-main',
    buildId: 'build',
    bodyBytesHeader: '9400',
    manualOddsNote: null,
    elapsedMs: 120000,
    frameCounts: { swarm_complete: 1 },
    completePresent: true,
    status: 'complete',
    partial: false,
    degraded: [],
    diagnostics: {
      totalMs: 118000,
      hop1ToolsMs: 10000,
      seatTimings: [{ seat: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'm', durationMs: 30000, inputTokens: 1000, status: 'complete' }],
      failovers: [],
    },
    seatModels: {},
    modelSubstitutions: [],
    seatVisibility: [
      visibility({
        seat: 'a1',
        role: 'Quant Proposer',
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        inputChars: 25988,
        inputTokens: 10322,
        slateChars: 9000,
        dossierChars: 14000,
      }),
      visibility(),
    ],
    finalAnalysis: {
      uiTitle: 'Parlay',
      summary: 'Risk Critic approved 2-leg parlay: [R11] home; [R24] away.',
      picks: [
        { row: 'R11', side: 'home', market: 'ML', eventId: 'nba-1' },
        { row: 'R24', side: 'away', market: 'SPR', eventId: 'nba-2' },
      ],
      wageringPass: false,
      criticApproved: true,
      managerSynthesisRecovered: false,
      verdict: {
        picks: [
          { row: 'R11', eventId: 'nba-1', side: 'home', market: 'ML', line: null, ensembleProb: 0.62, ensembleSide: 'home', seatVotes: [{ seat: 'Quant Proposer', prob: 0.62, weight: 1, side: 'home' }] },
          { row: 'R24', eventId: 'nba-2', side: 'away', market: 'SPR', line: null, ensembleProb: 0.58, ensembleSide: 'away', seatVotes: [{ seat: 'Market Proposer', prob: 0.58, weight: 1, side: 'away' }] },
        ],
        vetoedLegs: [],
        criticApproved: true,
        wageringPass: false,
        contractVersion: 1,
      },
      passResult: {
        allSpecialistsPassed: false,
        managerOverrideBlocked: false,
        passReason: 'specialists_proposed',
        specialistSeats: 2,
        specialistPasses: 0,
        specialistProposals: 2,
      },
      reason: null,
    },
    blackboard: {
      citedRows: [
        { row: 'R11', line: 'R11 | Home ML' },
        { row: 'R24', line: 'R24 | Away SPR' },
      ],
      scorecards: [
        { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R11'], parlayRows: ['R11'], winProbabilityCount: 1 },
        { seat: 'a2', role: 'Market Proposer', status: 'ok', unstructured: false, picks: ['R24'], parlayRows: ['R24'], winProbabilityCount: 1 },
      ],
      critic: {
        present: true,
        status: 'ok',
        picks: ['R11', 'R24'],
        rowRisksPresent: true,
        rowRisks: [
          { row: 'R11', key_risk: 'late injury' },
          { row: 'R24', key_risk: 'line movement' },
        ],
      },
    },
    consensus: {
      perRowRowCount: 2,
      perRowWithSideCount: 2,
      perRowWithHomeAwayCount: 2,
      calibratedSeatProbabilityCount: 2,
      calibratedSide: 'home',
      calibratedHomeAwayPresent: true,
      managerPromptPresent: true,
      managerPromptConsensusHeader: true,
      managerPromptBrierCalibrated: true,
      managerPromptPooledProbabilityLines: 2,
      managerPromptSideLines: 2,
      managerPromptHomeAwayLines: 2,
      managerPromptCredibleBandLines: 2,
    },
    signals: baseSignals(),
    ...overrides,
  };
}

function singleSummary(overrides: Partial<LiveRunSummary> = {}): LiveRunSummary {
  return {
    fixture: 'single',
    httpStatus: 200,
    workflowId: 'wf-single',
    buildId: 'build',
    bodyBytesHeader: '1400',
    manualOddsNote: null,
    elapsedMs: 60000,
    frameCounts: { swarm_complete: 1 },
    completePresent: true,
    status: 'complete',
    partial: false,
    degraded: [],
    diagnostics: {
      totalMs: 58000,
      hop1ToolsMs: 8000,
      seatTimings: [{ seat: 'a2', role: 'Market Proposer', provider: 'groq', model: 'm', durationMs: 20000, inputTokens: 1760, status: 'complete' }],
      failovers: [],
    },
    seatModels: {},
    modelSubstitutions: [],
    seatVisibility: [singleVisibility()],
    finalAnalysis: {
      uiTitle: 'Parlay',
      summary: 'Risk Critic approved 1-leg pick: [R1] home.',
      picks: [{ row: 'R1', side: 'home', market: 'ML', eventId: 'nba-1' }],
      wageringPass: false,
      criticApproved: true,
      managerSynthesisRecovered: false,
      verdict: null,
      passResult: {
        allSpecialistsPassed: false,
        managerOverrideBlocked: false,
        passReason: 'specialists_proposed',
        specialistSeats: 2,
        specialistPasses: 1,
        specialistProposals: 1,
      },
      reason: null,
    },
    blackboard: {
      citedRows: [{ row: 'R1', line: 'R1 | Home ML' }],
      scorecards: [
        { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R1'], parlayRows: ['R1'], winProbabilityCount: 1 },
        { seat: 'a2', role: 'Market Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
      ],
      critic: {
        present: true,
        status: 'ok',
        picks: ['R1'],
        rowRisksPresent: true,
        rowRisks: [{ row: 'R1', key_risk: 'late injury' }],
      },
    },
    consensus: {
      perRowRowCount: 1,
      perRowWithSideCount: 1,
      perRowWithHomeAwayCount: 1,
      calibratedSeatProbabilityCount: 1,
      calibratedSide: 'home',
      calibratedHomeAwayPresent: true,
      managerPromptPresent: true,
      managerPromptConsensusHeader: true,
      managerPromptBrierCalibrated: true,
      managerPromptPooledProbabilityLines: 1,
      managerPromptSideLines: 1,
      managerPromptHomeAwayLines: 1,
      managerPromptCredibleBandLines: 1,
    },
    signals: baseSignals({ priorSlateRowLines: 1, lessonsBlocks: [{ chars: 40, rowIds: [], priorSlateRows: 1, text: 'prior-slate row lesson' }] }),
    ...overrides,
  };
}

function learningMorningProbe(
  overrides: Partial<LearningMorningProbeSummary> = {}
): LearningMorningProbeSummary {
  return {
    learningCalibration: {
      ok: true,
      httpStatus: 200,
      durationMs: 12,
      detail: 'weights=2 totalGradedOutcomes=12',
      totalGradedOutcomes: 12,
      weightKeys: 2,
    },
    cortexDiagnostics: {
      ok: true,
      httpStatus: 200,
      durationMs: 15,
      detail: 'app=duelodds seatAccuracy=1 brierTrend=1',
      calibrationAppId: 'duelodds',
      hasCalibration: true,
      seatAccuracyCount: 1,
      brierTrendCount: 1,
    },
    morningReadiness: {
      ok: true,
      httpStatus: 200,
      durationMs: 20,
      detail: 'app=duelodds morning=true morningV2=true endpoint=present',
      appId: 'duelodds',
      morningCapability: true,
      learningCalibrate: true,
      morningV2Feature: true,
      morningEndpointListed: true,
    },
    ...overrides,
  };
}

function goodInput(): CheckInput {
  return { main: mainSummary(), single: singleSummary(), learningMorning: learningMorningProbe() };
}

function allPassFor(id: CheckId, input: CheckInput): boolean {
  return evaluateCheck(getCheck(id), input).status === 'PASS';
}

describe('live-verify check specs', () => {
  it('passes all checks on a consistent good summary set', () => {
    const input = goodInput();
    for (const check of CHECKS) {
      const result = evaluateCheck(check, input);
      expect(result.status, `${check.id}: ${result.assertions.filter((a) => !a.ok).map((a) => a.name).join('; ')}`).toBe('PASS');
    }
  });

  it('L42 fails on timeout/deadline signals or over 240s', () => {
    expect(allPassFor('L42', { main: mainSummary({ signals: baseSignals({ hasRunTimeout: true }) }) })).toBe(false);
    expect(
      allPassFor('L42', {
        main: mainSummary({
          elapsedMs: 240001,
          diagnostics: { totalMs: 240001, hop1ToolsMs: 1, seatTimings: [], failovers: [] },
        }),
      })
    ).toBe(false);
    expect(allPassFor('L42', { main: mainSummary({ completePresent: false, status: '' }) })).toBe(false);
  });

  it('L39c fails on blanket veto, bad compaction flag, or missing recovery', () => {
    const veto = goodInput();
    veto.main = mainSummary({
      signals: baseSignals({ blanketVetoCount: 1 }),
      blackboard: { ...veto.main!.blackboard, citedRows: [{ row: 'R3', line: 'R3 | Home ML' }] },
    });
    veto.main.blackboard.scorecards = [
      { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R3'], parlayRows: [] },
      { seat: 'a2', role: 'Market Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
    ];
    expect(allPassFor('L39c', veto)).toBe(false);

    const badCompaction = goodInput();
    badCompaction.main = mainSummary({
      signals: baseSignals({
        criticCompactions: [{ systemSwapped: false, fits: true }],
      }),
    });
    expect(allPassFor('L39c', badCompaction)).toBe(false);

    const missingFirstSwap = goodInput();
    missingFirstSwap.main = mainSummary({
      signals: baseSignals({
        criticCompactions: [
          { systemSwapped: false, fits: true },
          { systemSwapped: true, fits: true },
        ],
      }),
    });
    expect(allPassFor('L39c', missingFirstSwap)).toBe(false);

    const retryWithoutSwap = goodInput();
    retryWithoutSwap.main = mainSummary({
      signals: baseSignals({
        criticCompactions: [
          { systemSwapped: true, fits: true },
          { systemSwapped: false, fits: true },
        ],
      }),
    });
    expect(allPassFor('L39c', retryWithoutSwap)).toBe(true);

    const retryNotFitting = goodInput();
    retryNotFitting.main = mainSummary({
      signals: baseSignals({
        criticCompactions: [
          { systemSwapped: true, fits: true },
          { systemSwapped: false, fits: false },
        ],
      }),
    });
    expect(allPassFor('L39c', retryNotFitting)).toBe(false);

    const noCompaction = goodInput();
    noCompaction.main = mainSummary({
      signals: baseSignals({ criticCompactions: [] }),
    });
    expect(allPassFor('L39c', noCompaction)).toBe(true);

    const unrecovered = goodInput();
    unrecovered.main = mainSummary({
      signals: baseSignals({
        criticFailureDetected: true,
        criticFailoverTriggerCount: 1,
        criticFailoverSuccessCount: 0,
        criticProviderFailoverSuccessCount: 0,
        criticReuseCount: 0,
      }),
    });
    expect(allPassFor('L39c', unrecovered)).toBe(false);

    const recovered = goodInput();
    recovered.main = mainSummary({
      signals: baseSignals({
        criticFailureDetected: true,
        criticFailoverTriggerCount: 1,
        criticReuseCount: 1,
      }),
    });
    expect(allPassFor('L39c', recovered)).toBe(true);
  });

  it('L39c allows an all-pass or all-no-play single run with zero cited rows but still fails missing citations on proposals', () => {
    const baseSingle = singleSummary();
    const allPass = goodInput();
    allPass.single = singleSummary({
      finalAnalysis: {
        ...baseSingle.finalAnalysis,
        picks: [],
        wageringPass: true,
        criticApproved: false,
      },
      blackboard: {
        ...baseSingle.blackboard,
        citedRows: [],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
          { seat: 'a2', role: 'Market Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
        ],
        critic: {
          present: true,
          status: 'no_play',
          picks: [],
          rowRisksPresent: true,
          rowRisks: [],
        },
      },
      signals: baseSignals({ blanketVetoCount: 1 }),
    });
    expect(allPassFor('L39c', allPass)).toBe(true);

    const missingCitations = goodInput();
    missingCitations.single = singleSummary({
      blackboard: {
        ...baseSingle.blackboard,
        citedRows: [],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R1'], parlayRows: [] },
          { seat: 'a2', role: 'Market Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
        ],
      },
    });
    expect(allPassFor('L39c', missingCitations)).toBe(false);
  });

  it('L39c accepts an all-no-play run with structured no_play and unstructured a2', () => {
    const baseSingle = singleSummary();
    const allNoPlay = goodInput();
    allNoPlay.single = singleSummary({
      finalAnalysis: {
        ...baseSingle.finalAnalysis,
        picks: [],
        wageringPass: true,
        criticApproved: false,
      },
      blackboard: {
        ...baseSingle.blackboard,
        citedRows: [],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
          { seat: 'a2', role: 'Market Proposer', status: '', unstructured: true, picks: [], parlayRows: [] },
        ],
        critic: {
          present: true,
          status: 'no_play',
          picks: [],
          rowRisksPresent: true,
          rowRisks: [],
        },
      },
      signals: baseSignals(),
    });
    expect(allPassFor('L39c', allNoPlay)).toBe(true);
  });

  it('L39c still fails real blanket vetoes and inconsistent critic no_play', () => {
    const baseSingle = singleSummary();
    const veto = goodInput();
    veto.single = singleSummary({
      finalAnalysis: {
        ...baseSingle.finalAnalysis,
        picks: [],
        wageringPass: true,
        criticApproved: false,
      },
      blackboard: {
        ...baseSingle.blackboard,
        citedRows: [{ row: 'R1', line: 'R1 | Home ML' }],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R1'], parlayRows: ['R1'] },
          { seat: 'a2', role: 'Market Proposer', status: '', unstructured: true, picks: [], parlayRows: [] },
        ],
        critic: {
          present: true,
          status: 'no_play',
          picks: [],
          rowRisksPresent: true,
          rowRisks: [],
        },
      },
      signals: baseSignals({ blanketVetoCount: 1 }),
    });
    expect(allPassFor('L39c', veto)).toBe(false);

    const inconsistent = goodInput();
    inconsistent.single = singleSummary({
      finalAnalysis: {
        ...baseSingle.finalAnalysis,
        picks: [],
        wageringPass: true,
        criticApproved: false,
      },
      blackboard: {
        ...baseSingle.blackboard,
        citedRows: [],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'no_play', unstructured: false, picks: [], parlayRows: [] },
          { seat: 'a2', role: 'Market Proposer', status: '', unstructured: true, picks: [], parlayRows: [] },
        ],
        critic: {
          present: true,
          status: 'no_play',
          picks: ['R1'],
          rowRisksPresent: true,
          rowRisks: [{ row: 'R1', key_risk: 'line movement' }],
        },
      },
      signals: baseSignals(),
    });
    expect(allPassFor('L39c', inconsistent)).toBe(false);
  });

  it('L44 accepts valid approved picks that differ from the old fixture rows', () => {
    const input = goodInput();
    const baseMain = mainSummary();
    const picks = [
      { row: 'R104', side: 'home', market: 'ML', eventId: 'nba-104' },
      { row: 'R122', side: 'away', market: 'SPR', eventId: 'nba-122' },
    ];
    input.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        summary: 'Risk Critic approved 2-leg parlay: [R104] home; [R122] away.',
        picks,
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          picks: picks.map(({ row, side, market, eventId }) => ({
            row,
            eventId,
            side,
            market,
            line: null,
          })),
        },
      },
      blackboard: {
        ...baseMain.blackboard,
        citedRows: [
          { row: 'R104', line: 'R104 | Home ML' },
          { row: 'R122', line: 'R122 | Away SPR' },
        ],
        scorecards: [
          { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R104'], parlayRows: ['R104'] },
          { seat: 'a2', role: 'Market Proposer', status: 'ok', unstructured: false, picks: ['R122'], parlayRows: ['R122'] },
        ],
        critic: {
          ...baseMain.blackboard.critic,
          picks: ['R104', 'R122'],
          rowRisks: [
            { row: 'R104', key_risk: 'late injury' },
            { row: 'R122', key_risk: 'line movement' },
          ],
        },
      },
    });
    const result = evaluateCheck(getCheck('L44'), input);
    expect(result.assertions.filter((item) => !item.ok)).toEqual([]);
    expect(result.status).toBe('PASS');
  });

  it('L44 fails on null repair, empty/invalid/unapproved picks, pass state, or foreign side-mismatch vetoes', () => {
    const nullRepair = goodInput();
    nullRepair.main = mainSummary({ signals: baseSignals({ managerNullRepairCount: 1 }) });
    expect(allPassFor('L44', nullRepair)).toBe(false);

    const baseMain = mainSummary();
    const noPicks = goodInput();
    noPicks.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        picks: [],
        verdict: { ...(baseMain.finalAnalysis.verdict as any), picks: [] },
      },
    });
    expect(allPassFor('L44', noPicks)).toBe(false);

    const unapproved = goodInput();
    unapproved.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        picks: [
          { row: 'R99', side: 'home', market: 'ML', eventId: 'nba-99' },
          { row: 'R100', side: 'away', market: 'SPR', eventId: 'nba-100' },
        ],
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          picks: [{ row: 'R99' }, { row: 'R100' }],
        },
      },
    });
    expect(allPassFor('L44', unapproved)).toBe(false);

    const invalidRow = goodInput();
    invalidRow.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        picks: [{ row: 'NOT_A_ROW', side: 'home', market: 'ML', eventId: 'nba-1' }],
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          picks: [{ row: 'NOT_A_ROW' }],
        },
      },
    });
    expect(allPassFor('L44', invalidRow)).toBe(false);

    const passState = goodInput();
    passState.main = mainSummary({
      finalAnalysis: { ...baseMain.finalAnalysis, wageringPass: true, criticApproved: false },
    });
    expect(allPassFor('L44', passState)).toBe(false);

    const foreignVeto = goodInput();
    foreignVeto.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          vetoedLegs: [
            { rowId: 'R104', reason: 'row_side_mismatch: fixture row R104 +6.5 vs tool spread -8.5' },
          ],
        },
      },
    });
    expect(allPassFor('L44', foreignVeto)).toBe(false);

    const foreignReasonOnly = goodInput();
    foreignReasonOnly.main = mainSummary({
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          vetoedLegs: [
            { reason: 'spread_side_mismatch: fixture row R122 +6.5 vs tool spread -8.5' },
          ],
        },
      },
    });
    expect(allPassFor('L44', foreignReasonOnly)).toBe(false);

    const proposedVeto = goodInput();
    proposedVeto.main = mainSummary({
      blackboard: {
        ...baseMain.blackboard,
        critic: { ...baseMain.blackboard.critic, picks: ['R11', 'R24', 'R77'] },
      },
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        verdict: {
          ...(baseMain.finalAnalysis.verdict as any),
          vetoedLegs: [
            { rowId: 'R77', reason: 'spread_side_mismatch: fixture row R77 +6.5 vs tool spread -8.5' },
          ],
        },
      },
    });
    expect(allPassFor('L44', proposedVeto)).toBe(true);

    const recovered = goodInput();
    recovered.main = mainSummary({
      signals: baseSignals({ managerRecoveryCount: 1 }),
      finalAnalysis: {
        ...baseMain.finalAnalysis,
        summary:
          'Risk Critic approved 2-leg parlay: [R11] home; [R24] away. Recovered from specialist scorecards after manager synthesis failed.',
        managerSynthesisRecovered: true,
      },
    });
    expect(allPassFor('L44', recovered)).toBe(true);
  });

  it('L41 accepts prompt growth from lesson text and shorter full dossiers within contract bounds', () => {
    const grown = goodInput();
    grown.single = singleSummary({
      seatVisibility: [
        singleVisibility({ inputChars: 5480, inputTokens: 2280, slateChars: 240 }),
      ],
    });
    expect(allPassFor('L41', grown)).toBe(true);

    const shorterDossier = goodInput();
    shorterDossier.single = singleSummary({
      seatVisibility: [
        singleVisibility({
          inputChars: 2600,
          inputTokens: 1080,
          slateChars: 210,
          dossierChars: 900,
        }),
      ],
    });
    expect(allPassFor('L41', shorterDossier)).toBe(true);
  });

  it('L41 fails when single a2 drops the full dossier, loses rows, or exceeds contract bounds', () => {
    const compact = goodInput();
    compact.single = singleSummary({
      seatVisibility: [
        singleVisibility({
          dossierChars: 452,
          dossierSectionsIncluded: 0,
          dossierFullSectionsIncluded: 0,
          dossierTruncated: true,
        }),
      ],
    });
    const compactResult = evaluateCheck(getCheck('L41'), compact);
    expect(compactResult.status).toBe('FAIL');
    expect(compactResult.assertions.some((item) => item.name.includes('full dossier'))).toBe(true);

    const missingRow = goodInput();
    missingRow.single = singleSummary({ seatVisibility: [singleVisibility({ rIdCount: 6 })] });
    expect(allPassFor('L41', missingRow)).toBe(false);

    const emptyDossier = goodInput();
    emptyDossier.single = singleSummary({ seatVisibility: [singleVisibility({ dossierChars: 0 })] });
    expect(allPassFor('L41', emptyDossier)).toBe(false);

    const overCharBudget = goodInput();
    overCharBudget.single = singleSummary({
      seatVisibility: [singleVisibility({ inputChars: 5601, inputTokens: 2000 })],
    });
    expect(allPassFor('L41', overCharBudget)).toBe(false);

    const overTokenCapacity = goodInput();
    overTokenCapacity.single = singleSummary({
      seatVisibility: [singleVisibility({ inputChars: 5400, inputTokens: 6201 })],
    });
    expect(allPassFor('L41', overTokenCapacity)).toBe(false);

    const uncoveredSlate = goodInput();
    uncoveredSlate.single = singleSummary({
      seatVisibility: [
        singleVisibility({ dossierChars: 1685, slateChars: 264, inputChars: 1900 }),
      ],
    });
    expect(allPassFor('L41', uncoveredSlate)).toBe(false);
  });

  it('L27d fails when a1 loses rows, dossiers, or pages', () => {
    const input = goodInput();
    input.main = mainSummary({
      seatVisibility: [
        visibility({
          seat: 'a1',
          rIdCount: 130,
          inputChars: 25988,
          inputTokens: 10322,
        }),
        visibility(),
      ],
    });
    expect(allPassFor('L27d', input)).toBe(false);
  });

  it('L40b fails when a2 exceeds caps or logs a2 prompt_exceeds skip', () => {
    const overCap = goodInput();
    overCap.main = mainSummary({
      seatVisibility: [
        visibility({
          seat: 'a1',
          inputChars: 25988,
          inputTokens: 10322,
        }),
        visibility({ inputTokens: 6601 }),
      ],
    });
    expect(allPassFor('L40b', overCap)).toBe(false);

    const skip = goodInput();
    skip.main = mainSummary({ signals: baseSignals({ a2PromptExceedsSkipCount: 1 }) });
    expect(allPassFor('L40b', skip)).toBe(false);
  });

  it('L27c fails when a2 loses full dossier coverage', () => {
    const input = goodInput();
    input.main = mainSummary({
      seatVisibility: [
        visibility({ seat: 'a1', inputChars: 25988, inputTokens: 10322 }),
        visibility({ dossierFullSectionsIncluded: 19 }),
      ],
    });
    expect(allPassFor('L27c', input)).toBe(false);
  });

  it('L31 accepts baseline lessons without stale R# markers but still rejects any R# id in lessons', () => {
    const clean = goodInput();
    clean.main = mainSummary({
      signals: baseSignals({
        priorSlateRowLines: 0,
        priorSlateRowLinesWithRowId: 0,
        lessonsBlocks: [
          {
            chars: 90,
            rowIds: [],
            priorSlateRows: 0,
            text: 'Fade public road favorites after a rest edge.',
          },
        ],
      }),
    });
    expect(allPassFor('L31', clean)).toBe(true);

    const input = goodInput();
    input.main = mainSummary({
      signals: baseSignals({
        lessonsBlocks: [{ chars: 40, rowIds: ['R53'], priorSlateRows: 0, text: 'R53 lesson' }],
      }),
    });
    expect(allPassFor('L31', input)).toBe(false);

    const markerWithRowId = goodInput();
    markerWithRowId.main = mainSummary({
      signals: baseSignals({ priorSlateRowLinesWithRowId: 1 }),
    });
    expect(allPassFor('L31', markerWithRowId)).toBe(false);
  });

  it('L30 fails when passResult counts do not match scorecards', () => {
    const input = goodInput();
    input.main = mainSummary({
      finalAnalysis: {
        ...mainSummary().finalAnalysis,
        passResult: {
          allSpecialistsPassed: true,
          managerOverrideBlocked: false,
          passReason: 'all_specialists_passed',
          specialistSeats: 2,
          specialistPasses: 2,
          specialistProposals: 0,
        },
      },
    });
    expect(allPassFor('L30', input)).toBe(false);
  });

  it('L40 fails when a2 pages are not 3 or a2 is degraded', () => {
    const input = goodInput();
    input.main = mainSummary({
      seatVisibility: [
        visibility({ seat: 'a1', inputChars: 25988, inputTokens: 10322 }),
        visibility({ fullSlateParts: 2 }),
      ],
    });
    expect(allPassFor('L40', input)).toBe(false);

    const degraded = goodInput();
    degraded.main = mainSummary({ degraded: ['a2'] });
    expect(allPassFor('L40', degraded)).toBe(false);
  });

  it('allows partial provider/manager status and extra cited rows when check signals pass', () => {
    const input = goodInput();
    input.single = singleSummary({ status: 'partial', partial: true, degraded: ['manager'] });
    input.main = mainSummary({
      blackboard: {
        ...mainSummary().blackboard,
        citedRows: [
          { row: 'R11', line: 'R11 | Home ML' },
          { row: 'R24', line: 'R24 | Away SPR' },
          { row: 'R10', line: 'R10 | ML OM(-151)' },
        ],
      },
    });
    expect(allPassFor('L42', input)).toBe(true);
    expect(allPassFor('L41', input)).toBe(true);
    expect(allPassFor('L31', input)).toBe(true);
    expect(allPassFor('L30', input)).toBe(true);
    expect(allPassFor('L39c', input)).toBe(true);

    const missingCited = goodInput();
    missingCited.main = mainSummary({
      blackboard: {
        ...mainSummary().blackboard,
        citedRows: [{ row: 'R11', line: 'R11 | Home ML' }],
      },
    });
    expect(allPassFor('L39c', missingCited)).toBe(false);
  });

  it('maps changed paths to quick-mode checks conservatively', () => {
    expect(checksForPaths(['src/swarm/engine/memoryGrounding.ts'])).toEqual(['L31']);
    expect(checksForPaths(['src/swarm/engine/memoryGrounding.ts', 'src/swarm/engine/memoryGrounding.test.ts'])).toEqual(['L31']);
    const paging = checksForPaths(['src/swarm/engine/fullSlatePaging.ts']);
    expect(paging).toEqual(['L41', 'L27d', 'L40b', 'L27c', 'L40', 'L78']);
    expect(checksForPaths(['src/swarm/engine/synthesisPipeline.ts'])).toEqual(['L44']);
    expect(checksForPaths(['src/swarm/parser/managerGuards.ts'])).toEqual(['L44']);
    expect(checksForPaths(['docs/README.md', 'README.md'])).toEqual([]);
    expect(parseCheckIds('l42,L39C,l42')).toEqual(['L42', 'L39c']);
    expect(() => parseCheckIds('L999')).toThrow(/Unknown check/);
  });

  it('L78 passes with live scorecard win probabilities, ensemble rows and verdict ensemble fields', () => {
    expect(allPassFor('L78', goodInput())).toBe(true);
  });

  it('L78 fails when scorecard win probabilities, ensemble rows, seat probabilities or verdict fields are missing', () => {
    const noScorecardProb = goodInput();
    noScorecardProb.main = mainSummary({
      blackboard: {
        ...mainSummary().blackboard,
        scorecards: mainSummary().blackboard.scorecards.map((card) => ({
          ...card,
          winProbabilityCount: 0,
        })),
      },
    });
    expect(allPassFor('L78', noScorecardProb)).toBe(false);

    const noRows = goodInput();
    noRows.main = mainSummary({
      consensus: {
        ...mainSummary().consensus,
        perRowRowCount: 0,
        perRowWithSideCount: 0,
        perRowWithHomeAwayCount: 0,
      },
    });
    expect(allPassFor('L78', noRows)).toBe(false);

    const noSeatProbability = goodInput();
    noSeatProbability.main = mainSummary({
      consensus: { ...mainSummary().consensus, calibratedSeatProbabilityCount: 0 },
    });
    expect(allPassFor('L78', noSeatProbability)).toBe(false);

    const noVerdictEnsemble = goodInput();
    noVerdictEnsemble.main = mainSummary({
      finalAnalysis: {
        ...mainSummary().finalAnalysis,
        verdict: {
          ...mainSummary().finalAnalysis.verdict,
          picks: [{ row: 'R11', eventId: 'nba-1', side: 'home', market: 'ML', line: null }],
        },
      },
    });
    expect(allPassFor('L78', noVerdictEnsemble)).toBe(false);

    const noManagerPrompt = goodInput();
    noManagerPrompt.main = mainSummary({
      consensus: {
        ...mainSummary().consensus,
        managerPromptConsensusHeader: false,
        managerPromptBrierCalibrated: false,
        managerPromptPooledProbabilityLines: 0,
        managerPromptSideLines: 0,
        managerPromptHomeAwayLines: 0,
        managerPromptCredibleBandLines: 0,
      },
    });
    expect(allPassFor('L78', noManagerPrompt)).toBe(false);

    const noSingleManagerPrompt = goodInput();
    noSingleManagerPrompt.single = singleSummary({
      consensus: {
        ...singleSummary().consensus,
        managerPromptPooledProbabilityLines: 0,
      },
    });
    expect(allPassFor('L78', noSingleManagerPrompt)).toBe(false);
  });

  it('L78 quick-mode mapping covers ensemble, scorecard and scorecard manager source paths', () => {
    expect(checksForPaths(['src/swarm/engine/predictionEnsemble.ts'])).toContain('L78');
    expect(checksForPaths(['src/swarm/engine/consensusPipeline.ts'])).toContain('L78');
    expect(checksForPaths(['src/swarm/engine/scorecard.ts'])).toContain('L78');
    expect(checksForPaths(['src/swarm/engine/analystExecution.ts'])).toContain('L78');
    expect(checksForPaths(['src/swarm/engine/scorecardManager.ts'])).toContain('L78');
    expect(checksForPaths(['src/swarm/engine/blackboard.ts'])).toContain('L78');
  });

  it('L76 passes with healthy learning/morning probes', () => {
    expect(allPassFor('L76', goodInput())).toBe(true);
  });

  it('L76 fails on missing probes, broken calibration/diagnostics, or missing morning readiness', () => {
    expect(allPassFor('L76', { main: mainSummary(), single: singleSummary() })).toBe(false);

    const badCalibration = goodInput();
    badCalibration.learningMorning = learningMorningProbe({
      learningCalibration: {
        ...learningMorningProbe().learningCalibration,
        ok: false,
        totalGradedOutcomes: null,
        weightKeys: 0,
        detail: 'missing currentWeights object',
      },
    });
    expect(allPassFor('L76', badCalibration)).toBe(false);

    const badDiagnostics = goodInput();
    badDiagnostics.learningMorning = learningMorningProbe({
      cortexDiagnostics: {
        ...learningMorningProbe().cortexDiagnostics,
        ok: false,
        hasCalibration: false,
        brierTrendCount: null,
        detail: 'missing learningTelemetry brierTrend',
      },
    });
    expect(allPassFor('L76', badDiagnostics)).toBe(false);

    const noMorning = goodInput();
    noMorning.learningMorning = learningMorningProbe({
      morningReadiness: {
        ...learningMorningProbe().morningReadiness,
        ok: false,
        morningCapability: false,
        detail: 'morning=false',
      },
    });
    expect(allPassFor('L76', noMorning)).toBe(false);

    const noEndpoint = goodInput();
    noEndpoint.learningMorning = learningMorningProbe({
      morningReadiness: {
        ...learningMorningProbe().morningReadiness,
        morningEndpointListed: false,
      },
    });
    expect(allPassFor('L76', noEndpoint)).toBe(false);
  });

  it('L76 quick-mode mapping covers learning and morning source paths', () => {
    expect(checksForPaths(['src/swarm/morning/supabase.ts'])).toContain('L76');
    expect(checksForPaths(['src/swarm/feedback/gradedLessonLearning.ts'])).toContain('L76');
    expect(checksForPaths(['src/swarm/feedback.ts'])).toContain('L76');
    expect(checksForPaths(['src/swarm/server/routes/morning.ts'])).toContain('L76');
    expect(checksForPaths(['src/swarm/server/routes/feedback.ts'])).toContain('L76');
    expect(checksForPaths(['src/swarm/engine/memoryGrounding.ts'])).toContain('L31');
    expect(checksForPaths(['src/swarm/morning/supabase.ts'])).not.toContain('L31');
  });
});
