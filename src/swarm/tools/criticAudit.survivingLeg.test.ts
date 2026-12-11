import { describe, it, expect } from 'vitest';
import { reconcileFinalVerdictAndPicks } from './criticAudit.ts';

function passReport() {
  return {
    ui_title: 'Pass',
    summary: 'Bottom-line call: pass.',
    analysis: 'Bottom-line call: pass.',
    picks: [] as any[],
    wageringPass: true,
    pass: true,
    criticApproved: false,
    status: 'no_play',
    scorecards: [
      {
        seat: 'Risk Critic',
        verdict: 'veto',
        criticApproved: false,
        wageringPass: true,
        notes: 'Rejected extreme juice legs (R2, R3) and thin edges.'
      }
    ]
  };
}

const proposals = [
  { row: 'R20', side: 'San Antonio Spurs ML', edge: '+3.2%', eventId: 'evt-sas' },
  { row: 'R10', side: 'Tennessee Volunteers ML', edge: '+1.0%', eventId: 'evt-tenn' }
];

const rowMap = new Map<string, any>([
  ['R20', { rowId: 'R20', text: 'ML San Antonio Spurs(-126)', sport: 'basketball_nba', away: 'San Antonio Spurs', home: 'Boston Celtics' }],
  ['R10', { rowId: 'R10', text: 'ML Tennessee Volunteers(-138)', sport: 'basketball_ncaab', away: 'Tennessee Volunteers', home: 'Purdue Boilermakers' }]
]);

describe('reconcileFinalVerdictAndPicks - proposals survive foreign vetoes', () => {
  it('keeps the best proposed leg when the veto names only rows outside the proposal', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [
        { rowId: 'R2', teamAliases: [], reason: 'extreme juice' },
        { rowId: 'R3', teamAliases: [], reason: 'extreme juice' }
      ],
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
    expect(out.wageringPass).toBe(false);
    expect(out.criticApproved).toBe(true);
    expect(out.pass).toBe(false);
    expect(out.status).toBeUndefined();
    expect(out.downgradedToSingle).toBe(true);
    expect(String(out.summary)).toContain('kept');
  });

  it('keeps the surviving proposed leg when one proposed leg is vetoed', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [{ rowId: 'R20', teamAliases: [], reason: 'injury risk' }],
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R10');
    expect(out.wageringPass).toBe(false);
  });

  it('passes when every proposed leg is vetoed', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [
        { rowId: 'R20', teamAliases: [], reason: 'injury risk' },
        { rowId: 'R10', teamAliases: [], reason: 'thin edge' }
      ],
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
  });

  it('keeps the best proposed leg when the critic veto cites no leg', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['No specific legs proposed to audit.'],
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
    expect(out.wageringPass).toBe(false);
  });

  it('keeps a proposed leg when the pass claims a veto that cites no leg', () => {
    const report = {
      ...passReport(),
      summary: 'Bottom-line call: pass. The Risk Critic vetoed all proposed selections.',
      analysis: 'Bottom-line call: pass. The Risk Critic vetoed all proposed selections.'
    };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
    expect(out.wageringPass).toBe(false);
  });

  it('restores a survivor dropped by a later coverage filter', () => {
    const report = { ...passReport(), downgradedToSingle: true, picks: [] as any[] };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
    expect(out.wageringPass).toBe(false);
  });

  it('passes when the veto text names every proposed team', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Tennessee -138 lacks form edge; San Antonio -126 lacks health advantage.'],
      proposedPicks: proposals,
      rowMap
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
  });

  it('keeps the other leg when the veto text names one proposed team', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Tennessee -138 lacks form edge.'],
      proposedPicks: proposals,
      rowMap
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
  });

  it('drops a cited vetoed leg from a compiled ticket and keeps the other', () => {
    const report = {
      ...passReport(),
      picks: [{ row: 'R20' }, { row: 'R10' }],
      pass: false,
      wageringPass: false,
      criticApproved: true
    };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      hadDeterministicVetoes: true,
      vetoedLegs: [{ rowId: 'R20', teamAliases: [], reason: 'injury risk' }],
      proposedPicks: proposals,
      rowMap
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R10');
    expect(out.wageringPass).toBe(false);
  });

  it('does not restore a leg when the critic audit failed', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      criticAuditFailed: true,
      vetoTexts: ['No specific legs proposed to audit.'],
      proposedPicks: proposals,
      rowMap
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
  });

  it('keeps a manager pass that cites no veto', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
  });

  it('keeps the old pass behavior when no proposals are supplied', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [{ rowId: 'R2', teamAliases: [], reason: 'extreme juice' }]
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
  });
});
