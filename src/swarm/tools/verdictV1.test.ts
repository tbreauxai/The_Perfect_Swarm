import { describe, it, expect, afterEach, vi } from 'vitest';
import { enforceCriticIntegrityOnFinalAnalysis, reconcileFinalVerdictAndPicks, recomputeFinalComponentsAndScorecards } from './criticAudit.ts';
import { syncCompilerProseWithFinalPicks } from './compilerProseSync.ts';
import { CONTRACT_VERSION } from '../contract/wireContract.ts';
import { serializeSwarmResult } from '../server/routes/helpers.ts';

describe('W1-SW-VERDICT: SWARM_VERDICT_V1 contract envelope', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('when SWARM_VERDICT_V1 is unset, verdict_v1 and X-Swarm-Contract are absent', () => {
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home -3.5', market: 'spread', line: -3.5 }],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.verdict_v1).toBeUndefined();

    const shimCtx = {
      env: {},
      newResponse: (body: string, status: number, headers: Record<string, string>) =>
        new Response(body, { status, headers }),
      json: (o: unknown) => Response.json(o)
    };
    const res = serializeSwarmResult(shimCtx, { workflowId: 'wf-off', finalAnalysis: out });
    expect(res.headers.get('X-Swarm-Contract')).toBeNull();
  });

  it.each(['shadow', '1'])('when SWARM_VERDICT_V1=%s, attaches verdict_v1 and emits X-Swarm-Contract', (flagVal) => {
    vi.stubEnv('SWARM_VERDICT_V1', flagVal);

    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R2', event_id: 'nhl-2', side: 'Away ML', market: 'ml', line: null }],
        criticApproved: true,
        wageringPass: false
      },
      {
        criticPass1Approved: true,
        vetoedLegs: [{ rowId: 'R3', eventId: 'nba-3', teamAliases: [], reason: 'neutral_steam_misread' }]
      }
    );

    expect(out.verdict_v1).toEqual({
      picks: [{ row: 'R2', eventId: 'nhl-2', side: 'Away ML', market: 'ml', line: null }],
      vetoedLegs: [{ row: 'R3', eventId: 'nba-3', reason: 'neutral_steam_misread' }],
      criticApproved: true,
      wageringPass: false,
      contractVersion: CONTRACT_VERSION
    });

    const shimCtx = {
      env: {},
      newResponse: (body: string, status: number, headers: Record<string, string>) =>
        new Response(body, { status, headers }),
      json: (o: unknown) => Response.json(o)
    };
    const res = serializeSwarmResult(shimCtx, { workflowId: 'wf-on', finalAnalysis: out });
    expect(res.headers.get('X-Swarm-Contract')).toBe(String(CONTRACT_VERSION));
  });

  it('L44: explicit critic approval keeps clean approved legs and drops a foreign side-mismatch veto from verdict_v1', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const picks = [
      { row: 'R11', eventId: 'nba-40191000', side: 'ML CC(+131)', market: 'moneyline', line: null },
      { row: 'R24', eventId: 'nba-40191000', side: 'TR -5.5', market: 'spread', line: -5.5 }
    ];
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks,
        criticApproved: true,
        wageringPass: false,
        pass: false
      },
      {
        criticPass1Approved: true,
        criticVerdictApproved: true,
        hadDeterministicVetoes: true,
        deterministicVetoes: [
          { rowId: 'R65', eventId: 'nba-40191000', teamAliases: [], reason: 'row_side_mismatch: fixture +6.5 vs tool -8.5' }
        ],
        proposedPicks: picks,
        vetoedLegs: [
          {
            rowId: 'R65',
            eventId: 'nba-40191000',
            teamAliases: [],
            reason: 'row_side_mismatch: fixture row R65 +6.5 vs tool spread -8.5'
          }
        ]
      }
    );

    expect(out.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(out.criticApproved).toBe(true);
    expect(out.wageringPass).toBe(false);
    expect(out.verdict_v1.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(out.verdict_v1.criticApproved).toBe(true);
    expect(out.verdict_v1.wageringPass).toBe(false);
    expect(out.verdict_v1.vetoedLegs).toEqual([]);

    const outWithoutProposed: Record<string, any> = reconcileFinalVerdictAndPicks(
      { picks, criticApproved: true, wageringPass: false, pass: false },
      {
        criticPass1Approved: true,
        criticVerdictApproved: true,
        hadDeterministicVetoes: true,
        vetoedLegs: [
          {
            rowId: 'R65',
            eventId: 'nba-40191000',
            teamAliases: [],
            reason: 'row_side_mismatch: fixture row R65 +6.5 vs tool spread -8.5'
          }
        ]
      }
    );
    expect(outWithoutProposed.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(outWithoutProposed.criticApproved).toBe(true);
    expect(outWithoutProposed.verdict_v1.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(outWithoutProposed.verdict_v1.vetoedLegs).toEqual([]);
  });

  it('L56: drops a stale foreign R97 side-mismatch veto from verdict_v1 and keeps real vetoes', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const picks = [
      { row: 'R11', eventId: 'nba-401910121', side: 'ML CLE(+130)', market: 'moneyline', line: null },
      { row: 'R24', eventId: 'nba-401910120', side: 'TOT O 225.5(-110)', market: 'total', line: 225.5 }
    ];
    const staleR97 = {
      rowId: 'R97',
      eventId: 'mens-college-basketball-401922236',
      teamLabel: 'UNC Asheville Bulldogs',
      teamAliases: ['unc asheville bulldogs'],
      reason: 'Veto: Row side mismatch — Row R97 is "SPR UAB +6.5(-110)" (+6.5), does not match picked line (+7).'
    };

    const approvedOut: Record<string, any> = reconcileFinalVerdictAndPicks(
      { picks, criticApproved: true, wageringPass: false, pass: false },
      {
        criticPass1Approved: true,
        criticVerdictApproved: true,
        hadDeterministicVetoes: true,
        deterministicVetoes: [staleR97],
        proposedPicks: picks,
        vetoedLegs: [staleR97]
      }
    );
    expect(approvedOut.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(approvedOut.criticApproved).toBe(true);
    expect(approvedOut.verdict_v1.picks.map((p: any) => p.row)).toEqual(['R11', 'R24']);
    expect(approvedOut.verdict_v1.vetoedLegs).toEqual([]);

    const passOut: Record<string, any> = reconcileFinalVerdictAndPicks(
      { picks: [], criticApproved: false, wageringPass: true, pass: true, status: 'no_play' },
      {
        criticPass1Approved: false,
        criticVerdictApproved: false,
        hadDeterministicVetoes: true,
        proposedPicks: picks,
        vetoedLegs: [staleR97]
      }
    );
    expect(passOut.picks).toEqual([]);
    expect(passOut.wageringPass).toBe(true);
    expect(passOut.verdict_v1.vetoedLegs).toEqual([]);

    const realSideVeto: Record<string, any> = reconcileFinalVerdictAndPicks(
      { picks, criticApproved: true, wageringPass: false, pass: false },
      {
        criticPass1Approved: true,
        criticVerdictApproved: true,
        hadDeterministicVetoes: true,
        proposedPicks: picks,
        vetoedLegs: [{
          rowId: 'R11',
          eventId: 'nba-401910121',
          teamAliases: [],
          reason: 'Veto: Row side mismatch — Row R11 is "ML CLE(+130)", does not match picked side.'
        }]
      }
    );
    expect(realSideVeto.verdict_v1.vetoedLegs.map((v: any) => v.row)).toEqual(['R11']);

    const realOtherVeto: Record<string, any> = reconcileFinalVerdictAndPicks(
      { picks, criticApproved: true, wageringPass: false, pass: false },
      {
        criticPass1Approved: true,
        criticVerdictApproved: true,
        hadDeterministicVetoes: true,
        proposedPicks: picks,
        vetoedLegs: [{
          rowId: 'R97',
          eventId: 'mens-college-basketball-401922236',
          teamAliases: [],
          reason: 'injury_misattribution: wrong team cited'
        }]
      }
    );
    expect(realOtherVeto.verdict_v1.vetoedLegs.map((v: any) => v.row)).toEqual(['R97']);
  });

  it('hydrates generic side:"moneyline" and null metadata on verdict_v1.picks[] from bound R# row', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const slate = 'event_id=nhl-401892843 | sport=nhl | Florida @ Tampa Bay | commence=2026-12-03T19:00:00Z | options: R71 Florida Panthers ML (-120), R72 Tampa Bay Lightning ML (+100)';
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R71', side: 'moneyline' }],
        criticApproved: true,
        wageringPass: false
      },
      {
        criticPass1Approved: true,
        slateText: slate
      }
    );

    expect(out.verdict_v1.picks).toEqual([
      {
        row: 'R71',
        eventId: 'nhl-401892843',
        side: 'Florida Panthers',
        market: 'moneyline',
        line: null
      }
    ]);
    expect(out.verdict_v1.contractVersion).toBe(CONTRACT_VERSION);
  });

  it('hydrates R78:ML Los Angeles Kings(+120) to canonical side/market and renders clean summary prose (wf-1796336636891)', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const slate = 'event_id=nhl-401892854 | sport=icehockey_nhl | Los Angeles Kings @ Minnesota Wild | commence=2026-12-03T01:00:00Z | rows=R78:ML Los Angeles Kings(+120),R79:ML Minnesota Wild(-142)';

    const report: Record<string, any> = {
      picks: [{ row: 'R78', side: 'ML' }],
      summary: 'Minnesota Wild (R79) is the play.',
      analysis: 'Minnesota Wild (R79) has the edge.',
      criticApproved: true,
      wageringPass: false
    };

    const synced = syncCompilerProseWithFinalPicks(report, {
      slateText: slate,
      vetoedLegs: [{ rowId: 'R79', eventId: 'nhl-401892854', teamLabel: 'Minnesota Wild', teamAliases: [], reason: 'vetoed' }]
    });
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(synced.report, {
      criticPass1Approved: true,
      slateText: slate
    });

    expect(out.summary).toBe('Single-leg play: Los Angeles Kings (R78).');
    expect(out.verdict_v1.picks).toEqual([
      {
        row: 'R78',
        eventId: 'nhl-401892854',
        side: 'Los Angeles Kings',
        market: 'moneyline',
        line: null
      }
    ]);
  });

  it('L29: clears stale verdict_v1 picks when the final critic integrity guard fails closed', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home -3.5', market: 'spread', line: -3.5 }],
        criticApproved: true,
        wageringPass: false,
        summary: '2-leg parlay recommended'
      },
      { criticPass1Approved: true }
    );
    expect(out.verdict_v1.picks).toHaveLength(1);

    enforceCriticIntegrityOnFinalAnalysis(out, {
      criticUnavailable: true,
      criticReason: 'Risk Critic failed or is degraded (critic); failing closed with NO PLAY.'
    });

    expect(out.picks).toEqual([]);
    expect(out.criticApproved).toBe(false);
    expect(out.wageringPass).toBe(true);
    expect(out.criticStatus).toBe('unavailable');
    expect(out.verdict_v1.picks).toEqual([]);
    expect(out.verdict_v1.criticApproved).toBe(false);
    expect(out.verdict_v1.wageringPass).toBe(true);
    expect(out.verdict_v1.contractVersion).toBe(CONTRACT_VERSION);
  });

  it('L29: clears stale verdict_v1 picks when a final blanket critic veto fails closed', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R2', eventId: 'nhl-2', side: 'Away ML', market: 'ml', line: null }],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.verdict_v1.picks).toHaveLength(1);

    enforceCriticIntegrityOnFinalAnalysis(out, {
      criticBlanketVeto: true,
      criticReason: 'Risk Critic issued a blanket NO PLAY veto without row-specific exceptions.'
    });

    expect(out.picks).toEqual([]);
    expect(out.criticApproved).toBe(false);
    expect(out.wageringPass).toBe(true);
    expect(out.criticBlanketVeto).toBe(true);
    expect(out.verdict_v1.picks).toEqual([]);
    expect(out.verdict_v1.criticApproved).toBe(false);
    expect(out.verdict_v1.wageringPass).toBe(true);
  });

  it('L29: clears stale verdict_v1 picks on recompute after picks are emptied', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R3', eventId: 'nba-3', side: 'Over 221.5', market: 'total', line: 221.5 }],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.verdict_v1.picks).toHaveLength(1);

    out.picks = [];
    out.criticApproved = false;
    out.wageringPass = true;
    recomputeFinalComponentsAndScorecards(out, { criticUnavailable: true });

    expect(out.verdict_v1.picks).toEqual([]);
    expect(out.verdict_v1.criticApproved).toBe(false);
    expect(out.verdict_v1.wageringPass).toBe(true);
  });

  it('L29: replaces a pre-existing stale verdict_v1 on final fail-closed reconcile', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const stalePick = { row: 'R1', eventId: 'nba-1', side: 'Home -3.5', market: 'spread', line: -3.5 };
    const report: Record<string, any> = {
      picks: [stalePick],
      criticApproved: true,
      wageringPass: false,
      verdict_v1: {
        picks: [stalePick],
        vetoedLegs: [],
        criticApproved: true,
        wageringPass: false,
        contractVersion: CONTRACT_VERSION
      }
    };
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(report, {
      criticPass1Approved: false,
      criticAuditFailed: true,
      vetoedLegs: [{ rowId: 'R1', teamAliases: [], reason: 'critic unavailable' }]
    });

    expect(out.picks).toEqual([]);
    expect(out.verdict_v1.picks).toEqual([]);
    expect(out.verdict_v1.criticApproved).toBe(false);
    expect(out.verdict_v1.wageringPass).toBe(true);
    expect(out.verdict_v1.vetoedLegs).toEqual([
      { row: 'R1', eventId: null, reason: 'critic unavailable' }
    ]);
  });

  it('L29: updates an existing verdict_v1 even when SWARM_VERDICT_V1 is unset', () => {
    const stalePick = { row: 'R4', eventId: 'nba-4', side: 'Home ML', market: 'ml', line: null };
    const out: Record<string, any> = {
      picks: [stalePick],
      criticApproved: true,
      wageringPass: false,
      verdict_v1: {
        picks: [stalePick],
        vetoedLegs: [],
        criticApproved: true,
        wageringPass: false,
        contractVersion: CONTRACT_VERSION
      }
    };
    enforceCriticIntegrityOnFinalAnalysis(out, { criticUnavailable: true });

    expect(out.verdict_v1.picks).toEqual([]);
    expect(out.verdict_v1.criticApproved).toBe(false);
    expect(out.verdict_v1.wageringPass).toBe(true);
  });
});
