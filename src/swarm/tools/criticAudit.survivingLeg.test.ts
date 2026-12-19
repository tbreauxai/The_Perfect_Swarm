import { describe, it, expect } from 'vitest';
import { enforceCriticIntegrityOnFinalAnalysis, reconcileFinalVerdictAndPicks } from './criticAudit.ts';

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
  it('fails closed to NO PLAY when the veto names only rows outside the proposal', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [
        { rowId: 'R2', teamAliases: [], reason: 'extreme juice' },
        { rowId: 'R3', teamAliases: [], reason: 'extreme juice' }
      ],
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
    expect(out.pass).toBe(true);
    expect(out.status).toBe('no_play');
  });

  it('fails closed to NO PLAY when one proposed leg is vetoed and the other was never explicitly approved', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoedLegs: [{ rowId: 'R20', teamAliases: [], reason: 'injury risk' }],
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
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

  it('fails closed to NO PLAY when the critic veto cites no leg', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['No specific legs proposed to audit.'],
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
  });

  it('fails closed to NO PLAY when the pass claims a blanket veto that cites no leg', () => {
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

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
  });

  it('does not restore a survivor dropped by a later coverage filter without an explicit row exception', () => {
    const report = { ...passReport(), downgradedToSingle: true, picks: [] as any[] };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
  });

  it('restores a survivor when the critic explicitly approved that row', () => {
    const report = { ...passReport(), downgradedToSingle: true, picks: [] as any[] };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      approvedRowIds: ['R20'],
      proposedPicks: proposals
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R20');
    expect(out.wageringPass).toBe(false);
    expect(out.criticApproved).toBe(true);
    expect(String(out.summary)).toContain('explicitly approved');
  });

  it('fails closed to NO PLAY for a blanket critic scorecard with status no_play and picks []', () => {
    const report = {
      ...passReport(),
      criticApproved: true,
      wageringPass: false,
      pass: false,
      scorecards: [
        {
          seat: 'Risk Critic',
          status: 'no_play',
          picks: [],
          verdict: 'veto',
          criticApproved: false,
          wageringPass: true
        }
      ]
    };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      criticBlanketVeto: true,
      vetoTexts: ['Risk Critic issued a blanket NO PLAY veto with no approved picks.'],
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
    expect(out.pass).toBe(true);
    expect(out.status).toBe('no_play');
  });

  it('fails closed to NO PLAY for a picks [] scorecard without an explicit veto flag', () => {
    const report = {
      ...passReport(),
      criticApproved: true,
      wageringPass: false,
      pass: false,
      picks: [{ row: 'R20' }, { row: 'R10' }],
      scorecards: [
        {
          seat: 'Risk Critic',
          status: 'ok',
          picks: [],
          criticApproved: false,
          wageringPass: true
        }
      ]
    };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      proposedPicks: proposals
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
    expect(out.status).toBe('no_play');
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

  it('fails closed when the veto text names one team but never explicitly approves the other', () => {
    const out: any = reconcileFinalVerdictAndPicks(passReport(), {
      criticPass1Approved: false,
      criticVerdictApproved: false,
      vetoTexts: ['Tennessee -138 lacks form edge.'],
      proposedPicks: proposals,
      rowMap
    });

    expect(out.picks).toEqual([]);
    expect(out.wageringPass).toBe(true);
    expect(out.criticApproved).toBe(false);
  });

  it('drops a cited vetoed leg from a compiled ticket and recomputes stale leg labels', () => {
    const report = {
      ...passReport(),
      ui_title: '3-Leg Parlay',
      summary: '3-leg parlay: R20, R10, R12.',
      analysis: '3-leg parlay: R20, R10, R12.',
      picks: [{ row: 'R20' }, { row: 'R10' }, { row: 'R12' }],
      pass: false,
      wageringPass: false,
      criticApproved: true,
      components: [
        { type: 'MetricCard', props: { title: 'Parlay Legs', value: '3' } },
        { type: 'DataTable', props: { title: 'Selected Wagers', rows: [{ row: 'R20' }, { row: 'R10' }, { row: 'R12' }] } }
      ],
      scorecards: [{ seat: 'Risk Critic', verdict: 'approve', criticApproved: true, wageringPass: false }]
    };
    const out: any = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      hadDeterministicVetoes: true,
      vetoedLegs: [
        { rowId: 'R20', teamAliases: [], reason: 'injury risk' },
        { rowId: 'R12', teamAliases: [], reason: 'bad price' }
      ],
      proposedPicks: [...proposals, { row: 'R12', side: 'ML Duke Blue Devils(-200)', edge: '+2.0%' }],
      rowMap
    });

    expect(out.picks).toHaveLength(1);
    expect(out.picks[0].row).toBe('R10');
    expect(out.wageringPass).toBe(false);
    expect(out.ui_title).toBe('Single Wager');
    expect(String(out.summary)).not.toMatch(/3[- ]leg/i);
    const metric = out.components.find((c: any) => c.type === 'MetricCard');
    expect(String(metric.props.value)).toBe('1');
    const table = out.components.find((c: any) => c.type === 'DataTable' && /Selected Wagers/.test(String(c.props?.title || '')));
    if (table) {
      expect(table.props.rows).toHaveLength(1);
      expect(table.props.rows[0].row).toBe('R10');
    }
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

describe('L61 critic scorecard pick allowlist', () => {
  const scorecard = (pickRows: string[]) => ({
    seat: 'critic',
    status: 'ok',
    picks: pickRows.map((row) => ({ row, note: 'clean' })),
    edge: 1.5,
    key_risk: 'late injury report',
    confidence: 0.6,
    row_risks: pickRows.map((row) => ({ row, key_risk: 'late injury report' }))
  });

  const approvedReport = (pickRows: string[]) => ({
    ui_title: '2-Leg Parlay',
    summary: 'Legs R11 + R24.',
    analysis: 'Legs R11 + R24.',
    picks: pickRows.map((row) => ({ row })),
    wageringPass: false,
    pass: false,
    criticApproved: true,
    scorecards: [{ seat: 'Risk Critic', verdict: 'approve', criticApproved: true, wageringPass: false }]
  });

  it('removes manager picks outside the critic scorecard picks (critic R11, manager R11+R24)', () => {
    const out: any = reconcileFinalVerdictAndPicks(approvedReport(['R11', 'R24']), {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      criticScorecard: scorecard(['R11']),
      proposedPicks: [{ row: 'R11' }, { row: 'R24' }]
    });

    expect(out.picks.map((p: any) => p.row)).toEqual(['R11']);
    expect(out.criticApproved).toBe(true);
    expect(out.wageringPass).toBe(false);
    expect(out.pass).toBe(false);
    expect(out.ui_title).toBe('Single Wager');
  });

  it('keeps both manager picks when the critic picked R11 and R24', () => {
    const out: any = reconcileFinalVerdictAndPicks(approvedReport(['R11', 'R24']), {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      criticScorecard: scorecard(['R11', 'R24']),
      proposedPicks: [{ row: 'R11' }, { row: 'R24' }]
    });

    expect(out.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(out.criticApproved).toBe(true);
    expect(out.wageringPass).toBe(false);
  });

  it('fails closed NO PLAY when every manager pick is outside the critic picks and no approved proposal exists', () => {
    const out: any = reconcileFinalVerdictAndPicks(approvedReport(['R24']), {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      criticScorecard: scorecard(['R11'])
    });

    expect(out.picks).toEqual([]);
    expect(out.criticApproved).toBe(false);
    expect(out.wageringPass).toBe(true);
    expect(out.pass).toBe(true);
    expect(out.status).toBe('no_play');
  });

  it('recovers a critic-approved proposed leg instead of keeping a manager pick outside the allowlist', () => {
    const out: any = reconcileFinalVerdictAndPicks(approvedReport(['R24']), {
      criticPass1Approved: true,
      criticVerdictApproved: true,
      criticScorecard: scorecard(['R11']),
      proposedPicks: [{ row: 'R11' }, { row: 'R24' }]
    });

    expect(out.picks.map((p: any) => p.row)).toEqual(['R11']);
    expect(out.criticApproved).toBe(true);
    expect(out.wageringPass).toBe(false);
  });

  it('trims picks outside approvedRowIds in the final critic integrity guard and fails closed if none remain', () => {
    const keptReport: any = approvedReport(['R11', 'R24']);
    enforceCriticIntegrityOnFinalAnalysis(keptReport, { approvedRowIds: ['R11'] });
    expect(keptReport.picks.map((p: any) => p.row)).toEqual(['R11']);
    expect(keptReport.criticApproved).toBe(true);
    expect(keptReport.wageringPass).toBe(false);

    const emptyReport: any = approvedReport(['R24']);
    enforceCriticIntegrityOnFinalAnalysis(emptyReport, { approvedRowIds: ['R11'] });
    expect(emptyReport.picks).toEqual([]);
    expect(emptyReport.criticApproved).toBe(false);
    expect(emptyReport.wageringPass).toBe(true);
    expect(emptyReport.pass).toBe(true);
    expect(emptyReport.status).toBe('no_play');
  });
});
