import { describe, it, expect } from 'vitest';
import { buildBlackboard } from './blackboard.ts';
import { collectScorecardProposedPicks } from './scorecardManager.ts';
import { reconcileFinalVerdictAndPicks } from '../tools/criticAudit.ts';
import { parseGameHeaders, filterPicksByCoverage } from '../context/gameHeaders.ts';
import { extractRowOptions } from '../tools/marketRowBinding.ts';

/**
 * The chat sends the compact slate, not an R# table. Board and proposals must still
 * carry eventId so the coverage filter cannot drop a surviving single.
 */
const slate = [
  '=== COMPACT SLATE ===',
  'event_id=evt-sas | San Antonio Spurs @ Boston Celtics | sp +2.5 | ml +108/-126 | tot 213.5 | rows=R20:ML San Antonio Spurs(-126) price=fair,R21:SPR Boston Celtics -2.5(-110) price=fair',
  'event_id=evt-car | Carolina Hurricanes @ New York Islanders | sp -1.5 | ml -410/+310 | tot 5.5 | rows=R26:ML Carolina Hurricanes(-410) price=fair,R27:SPR Carolina Hurricanes -1.5(+120) price=taxed',
].join('\n');

function passReport(overrides: Record<string, any> = {}) {
  return {
    ui_title: 'Pass',
    summary: 'Pass: no qualified wagers.',
    analysis: 'Pass: no qualified wagers.',
    picks: [] as any[],
    wageringPass: true,
    pass: true,
    criticApproved: false,
    status: 'no_play',
    scorecards: [{ seat: 'Risk Critic', verdict: 'veto', criticApproved: false, wageringPass: true }],
    ...overrides,
  };
}

describe('compact slate survivor flow', () => {
  it('builds the board from the compact slate and keeps the single through coverage', () => {
    const bb = buildBlackboard({
      brief: 'Tonight slate',
      data: slate,
      analysts: [{ id: 'a1', role: 'Quant Proposer' } as any],
      allAnalystReports: [[{ scorecard: { seat: 'a1', picks: [], parlay: { rows: ['R20', 'R26'], targetFit: 'in' }, edge: 2.8, status: 'ok' } }]],
      degraded: [],
    });
    expect(bb.board).toContain('event_id=evt-sas');

    const headers = parseGameHeaders(bb.board || '');
    const rowMap = extractRowOptions([bb.board || ''], headers);
    const proposals = collectScorecardProposedPicks(bb.scorecards, rowMap);
    expect(proposals.map((p: any) => p.row)).toEqual(['R20', 'R26']);
    expect(proposals[0].eventId).toBe('evt-sas');

    // No bare survivor: an unvetoed leg is not restored unless the critic explicitly approved it.
    const noExplicitApproval = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Carolina Hurricanes -410 is too juiced.'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(noExplicitApproval.picks).toEqual([]);
    expect(noExplicitApproval.wageringPass).toBe(true);

    const first = reconcileFinalVerdictAndPicks(passReport({ pass: false, wageringPass: false, status: 'ok' }), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      approvedRowIds: ['R20'],
      vetoTexts: ['Carolina Hurricanes -410 is too juiced.'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(first.picks).toHaveLength(1);
    expect(first.picks[0].row).toBe('R20');

    // A stage filters by covered events. R20's event is covered here, so it stays.
    const kept = filterPicksByCoverage(first.picks, ['evt-sas'], headers);
    expect(kept).toHaveLength(1);

    // If the filter still drops it (uncovered event), the final reconcile restores it
    // only when the critic explicitly approved that row.
    first.picks = filterPicksByCoverage(first.picks, ['evt-other'], headers);
    expect(first.picks).toHaveLength(0);
    const final = reconcileFinalVerdictAndPicks(first, {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      approvedRowIds: ['R20'],
      vetoTexts: ['Carolina Hurricanes -410 is too juiced.'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(final.picks).toHaveLength(1);
    expect(final.picks[0].row).toBe('R20');
    expect(final.wageringPass).toBe(false);
  });

  it('fails closed to NO PLAY for a blanket no_play / picks: [] critic veto', () => {
    const bb = buildBlackboard({
      brief: 'Tonight slate',
      data: slate,
      analysts: [{ id: 'a1', role: 'Quant Proposer' } as any],
      allAnalystReports: [[{ scorecard: { seat: 'a1', picks: [], parlay: { rows: ['R20', 'R26'], targetFit: 'in' }, edge: 2.8, status: 'ok' } }]],
      degraded: [],
    });
    const headers = parseGameHeaders(bb.board || '');
    const rowMap = extractRowOptions([bb.board || ''], headers);
    const proposals = collectScorecardProposedPicks(bb.scorecards, rowMap);
    const out = reconcileFinalVerdictAndPicks(
      passReport({ scorecards: [{ seat: 'Risk Critic', status: 'no_play', picks: [], verdict: 'veto', criticApproved: false, wageringPass: true }] }),
      {
        criticPass1Approved: false,
        criticVerdictApproved: false,
        criticBlanketVeto: true,
        vetoTexts: ['Risk Critic issued a blanket NO PLAY veto with no approved picks.'],
        proposedPicks: proposals,
        rowMap,
        headers,
      }
    ) as any;
    expect(out.picks).toEqual([]);
    expect(out.criticApproved).toBe(false);
    expect(out.wageringPass).toBe(true);
    expect(out.status).toBe('no_play');
  });

  it('does not let a Tennessee Volunteers veto remove a Tennessee St leg', () => {
    const board = [
      'event_id=evt-ten | Tennessee Volunteers @ Purdue Boilermakers | rows=R10:ML Tennessee Volunteers(-110) price=fair',
      'event_id=evt-tns | Tennessee St Tigers @ Morehead St Eagles | rows=R15:ML Tennessee St Tigers(-650) price=fair',
    ].join('\n');
    const headers = parseGameHeaders(board);
    const rowMap = extractRowOptions([board], headers);
    const proposals = [
      { row: 'R10', side: 'ML Tennessee Volunteers(-110)', eventId: 'evt-ten' },
      { row: 'R15', side: 'ML Tennessee St Tigers(-650)', eventId: 'evt-tns' },
    ];
    const out = reconcileFinalVerdictAndPicks(passReport({ pass: false, wageringPass: false, status: 'ok' }), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Tennessee Volunteers -110 is too taxed.'],
      approvedRowIds: ['R15'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(out.picks.map((p: any) => p.row)).toEqual(['R15']);
    expect(out.wageringPass).toBe(false);
  });

  it('does not let a Tennessee St veto remove a Tennessee Volunteers leg', () => {
    const board = [
      'event_id=evt-ten | Tennessee Volunteers @ Purdue Boilermakers | rows=R10:ML Tennessee Volunteers(-110) price=fair',
      'event_id=evt-tns | Tennessee St Tigers @ Morehead St Eagles | rows=R15:ML Tennessee St Tigers(-650) price=fair',
    ].join('\n');
    const headers = parseGameHeaders(board);
    const rowMap = extractRowOptions([board], headers);
    const proposals = [
      { row: 'R10', side: 'ML Tennessee Volunteers(-110)', eventId: 'evt-ten' },
      { row: 'R15', side: 'ML Tennessee St Tigers(-650)', eventId: 'evt-tns' },
    ];
    const out = reconcileFinalVerdictAndPicks(passReport({ pass: false, wageringPass: false, status: 'ok' }), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Tennessee St Tigers -650 is too juiced.'],
      approvedRowIds: ['R10'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(out.picks.map((p: any) => p.row)).toEqual(['R10']);
  });

  it('does not let a price-only veto remove a different same-price leg', () => {
    const board = [
      'event_id=evt-nova | Villanova Wildcats @ UConn Huskies | rows=R40:ML Villanova Wildcats(-110) price=fair',
      'event_id=evt-ten | Tennessee Volunteers @ Purdue Boilermakers | rows=R41:ML Tennessee Volunteers(-110) price=fair',
    ].join('\n');
    const headers = parseGameHeaders(board);
    const rowMap = extractRowOptions([board], headers);
    const proposals = [
      { row: 'R40', side: 'ML Villanova Wildcats(-110)', eventId: 'evt-nova' },
      { row: 'R41', side: 'ML Tennessee Volunteers(-110)', eventId: 'evt-ten' },
    ];
    const out = reconcileFinalVerdictAndPicks(passReport({ pass: false, wageringPass: false, status: 'ok' }), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Villanova -110 lacks edge.'],
      approvedRowIds: ['R41'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(out.picks.map((p: any) => p.row)).toEqual(['R41']);
  });

  it('matches a short team veto like Army and keeps the other leg', () => {
    const board = [
      'event_id=evt-army | Army Black Knights @ Navy Midshipmen | rows=R30:ML Army Black Knights(+150) price=taxed',
      'event_id=evt-duke | Duke Blue Devils @ NC State Wolfpack | rows=R31:ML Duke Blue Devils(-200) price=fair',
    ].join('\n');
    const headers = parseGameHeaders(board);
    const rowMap = extractRowOptions([board], headers);
    const proposals = [
      { row: 'R30', side: 'ML Army Black Knights(+150)', eventId: 'evt-army' },
      { row: 'R31', side: 'ML Duke Blue Devils(-200)', eventId: 'evt-duke' },
    ];
    const out = reconcileFinalVerdictAndPicks(passReport({ pass: false, wageringPass: false, status: 'ok' }), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Army has no edge tonight.'],
      approvedRowIds: ['R31'],
      proposedPicks: proposals,
      rowMap,
      headers,
    }) as any;
    expect(out.picks.map((p: any) => p.row)).toEqual(['R31']);
  });
});
