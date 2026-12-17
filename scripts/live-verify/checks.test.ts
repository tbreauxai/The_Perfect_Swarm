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

function baseSignals(overrides: Partial<LiveRunSignals> = {}): LiveRunSignals {
  return {
    actions: {},
    criticCompactions: [{ systemSwapped: true, fits: true, provider: 'groq' }],
    criticFailoverSuccessCount: 0,
    criticProviderFailoverSuccessCount: 0,
    criticReuseCount: 0,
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
      picks: [
        { row: 'R3', side: 'home', market: 'ML', eventId: 'nba-1' },
        { row: 'R7', side: 'away', market: 'SPR', eventId: 'nba-2' },
      ],
      wageringPass: false,
      criticApproved: true,
      verdict: null,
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
        { row: 'R3', line: 'R3 | Home ML' },
        { row: 'R7', line: 'R7 | Away SPR' },
      ],
      scorecards: [
        { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R3'], parlayRows: ['R3'] },
        { seat: 'a2', role: 'Market Proposer', status: 'ok', unstructured: false, picks: ['R7'], parlayRows: ['R7'] },
      ],
      critic: {
        present: true,
        status: 'ok',
        picks: ['R3', 'R7'],
        rowRisksPresent: true,
        rowRisks: [
          { row: 'R3', key_risk: 'late injury' },
          { row: 'R7', key_risk: 'line movement' },
        ],
      },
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
      seatTimings: [{ seat: 'a2', role: 'Market Proposer', provider: 'groq', model: 'm', durationMs: 20000, inputTokens: 1051, status: 'complete' }],
      failovers: [],
    },
    seatModels: {},
    modelSubstitutions: [],
    seatVisibility: [
      visibility({
        seat: 'a2',
        role: 'Market Proposer',
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        inputChars: 2963,
        inputTokens: 1051,
        rIdCount: 7,
        slateChars: 232,
        dossierChars: 1601,
        dossierSectionsIncluded: 1,
        dossierFullSectionsIncluded: 1,
        dossierTruncated: false,
        fullSlateParts: null,
        fullSlateGames: null,
        coveredEventCount: 1,
        gapEventCount: 0,
      }),
    ],
    finalAnalysis: {
      uiTitle: 'Parlay',
      picks: [{ row: 'R1', side: 'home', market: 'ML', eventId: 'nba-1' }],
      wageringPass: false,
      criticApproved: true,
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
        { seat: 'a1', role: 'Quant Proposer', status: 'ok', unstructured: false, picks: ['R1'], parlayRows: ['R1'] },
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
    signals: baseSignals({ priorSlateRowLines: 1, lessonsBlocks: [{ chars: 40, rowIds: [], priorSlateRows: 1, text: 'prior-slate row lesson' }] }),
    ...overrides,
  };
}

function goodInput(): CheckInput {
  return { main: mainSummary(), single: singleSummary() };
}

function allPassFor(id: CheckId, input: CheckInput): boolean {
  return evaluateCheck(getCheck(id), input).status === 'PASS';
}

describe('live-verify check specs', () => {
  it('passes all 9 checks on a consistent good summary set', () => {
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

  it('L41 fails when single a2 dossier numbers drift', () => {
    const input = goodInput();
    input.single = singleSummary({
      seatVisibility: [visibility({
        seat: 'a2',
        inputChars: 2963,
        inputTokens: 1051,
        rIdCount: 7,
        slateChars: 232,
        dossierChars: 1602,
        dossierSectionsIncluded: 1,
        dossierFullSectionsIncluded: 1,
        dossierTruncated: false,
        fullSlateParts: null,
        fullSlateGames: null,
        coveredEventCount: 1,
        gapEventCount: 0,
      })],
    });
    const result = evaluateCheck(getCheck('L41'), input);
    expect(result.status).toBe('FAIL');
    expect(result.assertions.some((item) => item.name.includes('dossierChars'))).toBe(true);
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

  it('L31 fails when a lesson block contains an R# id', () => {
    const input = goodInput();
    input.main = mainSummary({
      signals: baseSignals({
        lessonsBlocks: [{ chars: 40, rowIds: ['R53'], priorSlateRows: 0, text: 'R53 lesson' }],
      }),
    });
    expect(allPassFor('L31', input)).toBe(false);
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
          { row: 'R3', line: 'R3 | Home ML' },
          { row: 'R7', line: 'R7 | Away SPR' },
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
        citedRows: [{ row: 'R3', line: 'R3 | Home ML' }],
      },
    });
    expect(allPassFor('L39c', missingCited)).toBe(false);
  });

  it('maps changed paths to quick-mode checks conservatively', () => {
    expect(checksForPaths(['src/swarm/engine/memoryGrounding.ts'])).toEqual(['L31']);
    expect(checksForPaths(['src/swarm/engine/memoryGrounding.ts', 'src/swarm/engine/memoryGrounding.test.ts'])).toEqual(['L31']);
    const paging = checksForPaths(['src/swarm/engine/fullSlatePaging.ts']);
    expect(paging).toEqual(['L41', 'L27d', 'L40b', 'L27c', 'L40']);
    expect(checksForPaths(['docs/README.md', 'README.md'])).toEqual([]);
    expect(parseCheckIds('l42,L39C,l42')).toEqual(['L42', 'L39c']);
    expect(() => parseCheckIds('L999')).toThrow(/Unknown check/);
  });
});
