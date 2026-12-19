import { afterEach, describe, expect, it, vi } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';
import {
  SINGLE_SEAT_BACKUP_MODEL,
  SINGLE_SEAT_ROLE,
  buildSingleSeatPrompt,
  executeSingleSeatReasoning,
  resolveSingleSeatAgent,
  type SingleSeatPromptResult
} from './singleSeat.ts';
import {
  applySingleSeatGuards,
  parseSingleSeatTeamRecordFacts,
  rewriteUnsupportedRecordSplits
} from './singleSeatGuards.ts';

const NMEX_BOARD = [
  '=== COMPACT SLATE ===',
  'event_id=mens-college-basketball-401929626 | sport=basketball_ncaab | New Mexico Lobos @ UC Irvine Anteaters | commence=2026-12-19T03:00:00+00:00 | rows=R199:ML New Mexico Lobos(-176),R200:ML UC Irvine Anteaters(+146),R201:SPR New Mexico Lobos -4.5(-102),R202:SPR UC Irvine Anteaters +4.5(-120),R203:TOT O 150.5(-110),R204:TOT U 150.5(-110)'
].join('\n');

const NMEX_FUND =
  'Home (UC_IRVINE_ANTEATERS): W-L 7-3 | PF/PA 80.2 / 68.3 | Net Margin 11.9 | Season 7-3 (6-2 Home, Diff +11.9) | L5: 4-1 WWWWL | Away (NEW_MEXICO_LOBOS): W-L 8-2 | PF/PA 86.6 / 74.9 | Net Margin 11.7 | Season 8-2 (0-2 Away, Diff +11.7) | L5: 5-0 WWWWW';

const NMEX_ENTRY: UnifiedGameDossierEntry = {
  eventId: 'mens-college-basketball-401929626',
  matchup: 'New Mexico Lobos @ UC Irvine Anteaters',
  sport: 'basketball_ncaab',
  rows: 'R199:ML New Mexico Lobos(-176) | R201:SPR New Mexico Lobos -4.5(-102)',
  fundamentals: NMEX_FUND,
  injuries:
    'Summary: UC Irvine Anteaters (0 OUT, 0 Q) vs New Mexico Lobos (0 OUT, 0 Q) | Health Balance: symmetric [unweighted_fallback]',
  market: 'Open: home UC Irvine Anteaters +4.5 / away New Mexico Lobos -4.5 (-120) -> Current: home UC Irvine Anteaters +4.5 / away New Mexico Lobos -4.5 (-102) | Steam: neutral (0 pts)',
  hasDirectionalSteam: false,
  outCountDiff: 0,
  netMarginGap: 0.2
};

function nMexEvidence(): { built: SingleSeatPromptResult; headers: ReturnType<typeof parseGameHeaders>; entries: UnifiedGameDossierEntry[] } {
  const headers = parseGameHeaders(NMEX_BOARD);
  const entries = [NMEX_ENTRY];
  const built = buildSingleSeatPrompt({
    task: 'Analyze this board and pick the strongest sides.',
    headers,
    entries
  });
  return { built, headers, entries };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('single-seat deterministic guards', () => {
  it('includes the new injury, missing-data and deterministic-guard rules in the prompt', () => {
    const { built } = nMexEvidence();
    expect(built.systemInstruction).toContain('uncertain_questionable');
    expect(built.systemInstruction).toContain('Confirmed OUTs are already priced into the line');
    expect(built.systemInstruction).toContain('health-impact edge');
    expect(built.systemInstruction).toContain('0-0 record or N/A stats');
    expect(built.systemInstruction).toContain('MISSING-DATA PASS GATE');
    expect(built.systemInstruction).toContain('DETERMINISTIC GUARDS');
  });

  it('parses overall and venue splits for the New Mexico / UC Irvine dossier', () => {
    const facts = parseSingleSeatTeamRecordFacts(NMEX_FUND, {
      eventId: 'mens-college-basketball-401929626',
      homeName: 'UC Irvine Anteaters',
      awayName: 'New Mexico Lobos'
    });
    const home = facts.find((f) => f.side === 'home');
    const away = facts.find((f) => f.side === 'away');
    expect(home).toMatchObject({ team: 'UC Irvine Anteaters', overall: '7-3', homeSplit: '6-2' });
    expect(away).toMatchObject({ team: 'New Mexico Lobos', overall: '8-2', awaySplit: '0-2' });
  });

  it('rewrites the New Mexico UC Irvine split swap and "8-2 away" to dossier facts', () => {
    const facts = parseSingleSeatTeamRecordFacts(NMEX_FUND, {
      homeName: 'UC Irvine Anteaters',
      awayName: 'New Mexico Lobos'
    });
    const wrong =
      'New Mexico is 8-2 overall and 5-0 in its last five, while UC Irvine is 7-3, 4-1 in its last five, and 0-2 away.';
    const result = rewriteUnsupportedRecordSplits(wrong, facts);
    expect(result.rewrites.length).toBeGreaterThan(0);
    expect(result.text).toContain('6-2 home');
    expect(result.text).not.toContain('0-2 away');

    const wrongAway = 'New Mexico is 8-2 away this season.';
    const result2 = rewriteUnsupportedRecordSplits(wrongAway, facts);
    expect(result2.text).toContain('overall 8-2, 0-2 away');

    const correct =
      'New Mexico is 8-2 overall and 0-2 away; UC Irvine is 7-3 overall and 6-2 home.';
    const result3 = rewriteUnsupportedRecordSplits(correct, facts);
    expect(result3.text).toBe(correct);
    expect(result3.rewrites).toEqual([]);
  });

  it('gates a pick when one side has 0-0 / N/A stats', () => {
    const board = [
      'event_id=college-football-401874295 | sport=americanfootball_ncaaf | Indiana Hoosiers @ BYU Cougars | commence=2026-12-18T23:00:00+00:00 | rows=R1:ML Indiana Hoosiers(-118),R2:ML BYU Cougars(-102)'
    ].join('\n');
    const headers = parseGameHeaders(board);
    const entries: UnifiedGameDossierEntry[] = [
      {
        eventId: 'college-football-401874295',
        matchup: 'Indiana Hoosiers @ BYU Cougars',
        sport: 'americanfootball_ncaaf',
        rows: 'R1:ML Indiana Hoosiers(-118) | R2:ML BYU Cougars(-102)',
        fundamentals:
          'Home (BYU_COUGARS): W-L 0-0 | PF/PA N/A / N/A | Net Margin N/A | Recent | Away (INDIANA_HOOSIERS): W-L 8-2 | PF/PA 27.7 / 15 | Net Margin 12.7 | Season 10-2 (3-1 Away, Diff +18.2) | L5: 4-1 WLWWW',
        injuries: 'Summary: BYU Cougars (0 OUT, 0 Q) vs Indiana Hoosiers (0 OUT, 0 Q) | Health Balance: symmetric',
        market: 'Open: home BYU Cougars +1.5 -> Current: home BYU Cougars +1.5 | Steam: neutral (0 pts)',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: 0
      }
    ];
    const analysis = {
      summary: 'Indiana is the pick.',
      analysis: 'Indiana has better form.',
      picks: [
        {
          row: 'R1',
          eventId: 'college-football-401874295',
          side: 'Indiana Hoosiers ML',
          pick: 'Indiana Hoosiers ML (-118)',
          market: 'moneyline',
          reason: 'Indiana is 8-2 overall with +12.7 net margin.',
          reasons: ['Indiana 8-2 overall']
        }
      ]
    };
    const { analysis: out, report } = applySingleSeatGuards({
      analysis,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(report.missingDataGate.applied).toBe(true);
    expect(report.missingDataGate.gatedEventIds).toContain('college-football-401874295');
    expect(report.missingDataGate.droppedRows).toEqual(['R1']);
    expect(out.picks).toEqual([]);
  });

  it('rejects the Cleveland-style uncertain_questionable health edge pick', () => {
    const board = [
      'event_id=nba-401910138 | sport=basketball_nba | Cleveland Cavaliers @ Detroit Pistons | commence=2026-12-19T00:00:00+00:00 | rows=R103:ML Cleveland Cavaliers(-108),R102:ML Detroit Pistons(-108),R101:SPR Cleveland Cavaliers +1.5(-104),R100:SPR Detroit Pistons -1.5(-110)',
      '=== GAME DOSSIER: nba-401910138 ===',
      'Rows: R103 ML Cleveland Cavaliers(-108), R102 ML Detroit Pistons(-108)',
      'Fundamentals: Home team (DET) overall W-L 6-4 | Season 14-9 (Home split 6-5, Diff +4.2) | L5: 3-2 | Away team (CLE) overall W-L 2-8 | Season 11-16 (Away split 4-8, Diff -3) | L5: 1-4',
      'Injuries: Summary: Detroit Pistons (4 OUT [impact 6.5: Cade Cunningham, Javonte Green, Paul Reed + 1 depth], 1 Q) vs Cleveland Cavaliers (1 OUT [impact 0.5: 1 depth], 0 Q) | Health Balance: uncertain_questionable (Detroit Pistons: Tier-1 Q Isaiah Joe)',
      'Market: Open: home Detroit Pistons -1.5 -> Current: home Detroit Pistons -1.5 | Steam: neutral (0 pts)'
    ].join('\n');
    const headers = parseGameHeaders(board);
    const entries: UnifiedGameDossierEntry[] = [
      {
        eventId: 'nba-401910138',
        matchup: 'Cleveland Cavaliers @ Detroit Pistons',
        sport: 'basketball_nba',
        rows: 'R103:ML Cleveland Cavaliers(-108) | R102:ML Detroit Pistons(-108)',
        fundamentals:
          'Home (DET): W-L 6-4 | Net Margin 4.5 | Season 14-9 (6-5 Home, Diff +4.2) | L5: 3-2 | Away (CLE): W-L 2-8 | Net Margin -11 | Season 11-16 (4-8 Away, Diff -3) | L5: 1-4',
        injuries:
          'Summary: Detroit Pistons (4 OUT, 1 Q) vs Cleveland Cavaliers (1 OUT, 0 Q) | Health Balance: uncertain_questionable (Detroit Pistons: Tier-1 Q Isaiah Joe)',
        market: 'Open: home Detroit Pistons -1.5 -> Current: home Detroit Pistons -1.5 | Steam: neutral (0 pts)',
        hasDirectionalSteam: false,
        outCountDiff: 0,
        netMarginGap: -2
      }
    ];
    const analysis = {
      summary: 'Cleveland has a major health edge.',
      analysis: 'Cleveland has a major health edge because Detroit has four OUT players.',
      picks: [
        {
          row: 'R103',
          eventId: 'nba-401910138',
          side: 'Cleveland Cavaliers ML',
          pick: 'Cleveland Cavaliers ML (-108)',
          market: 'moneyline',
          reason:
            'Cleveland has a major health edge with Detroit missing four OUT players including Cade Cunningham and Isaiah Joe questionable.',
          reasons: ['Cleveland 1 OUT vs Detroit 4 OUT']
        }
      ]
    };
    const { analysis: out, report } = applySingleSeatGuards({
      analysis,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(out.picks).toEqual([]);
    expect(
      report.injuryGuard.applied ||
        report.pricedInOutGuard.applied ||
        report.droppedPicks.some((d) => d.flags.includes('uncertain_questionable_health_edge'))
    ).toBe(true);
    expect(report.droppedPicks.map((d) => d.row)).toContain('R103');
    expect(out.summary).toContain('No pick after deterministic guards');
    expect(out.summary).not.toContain('Cleveland has a major health edge');
    expect(
      report.injuryGuard.flags.includes('symmetric_injury_misread') ||
        report.pricedInOutGuard.findings.some((f) => f.flags.includes('uncertain_questionable_health_edge'))
    ).toBe(true);
  });

  it('rejects a health-edge claim based only on confirmed OUTs (priced in)', () => {
    const board = [
      'event_id=nba-hou-mem | sport=basketball_nba | Memphis Grizzlies @ Houston Rockets | commence=2026-12-19T00:00:00+00:00 | rows=R1:ML Houston Rockets(-205),R2:ML Memphis Grizzlies(+172),R3:SPR Houston Rockets -4.5(-105),R4:SPR Memphis Grizzlies +4.5(-105)',
      '=== GAME DOSSIER: nba-hou-mem ===',
      'Rows: R1 ML Houston Rockets(-205), R2 ML Memphis Grizzlies(+172)',
      'Fundamentals: Home team (HOU) overall W-L 8-2 | Season 19-5 (Home split 13-1, Diff +9) | Away team (MEM) overall W-L 6-4 | Season 19-9 (Away split 13-3, Diff +7.2)',
      'Injuries: Summary: Houston Rockets (0 OUT, 0 Q) vs Memphis Grizzlies (5 OUT, 0 Q) | Health Balance: home_advantage (Houston Rockets, +3.5 impact edge)',
      'Market: Open: home Houston Rockets -4.5 -> Current: home Houston Rockets -4.5 | Steam: neutral (0 pts)'
    ].join('\n');
    const headers = parseGameHeaders(board);
    const entries: UnifiedGameDossierEntry[] = [
      {
        eventId: 'nba-hou-mem',
        matchup: 'Memphis Grizzlies @ Houston Rockets',
        sport: 'basketball_nba',
        rows: 'R1:ML Houston Rockets(-205) | R3:SPR Houston Rockets -4.5(-105)',
        fundamentals:
          'Home (HOU): W-L 8-2 | Season 19-5 (13-1 Home, Diff +9) | Away (MEM): W-L 6-4 | Season 19-9 (13-3 Away, Diff +7.2)',
        injuries:
          'Summary: Houston Rockets (0 OUT, 0 Q) vs Memphis Grizzlies (5 OUT, 0 Q) | Health Balance: home_advantage',
        market: 'Open: home Houston Rockets -4.5 -> Current: home Houston Rockets -4.5 | Steam: neutral (0 pts)',
        hasDirectionalSteam: false,
        outCountDiff: 5,
        netMarginGap: 4.8
      }
    ];
    const baseAnalysis = {
      summary: 'Houston is the stronger side.',
      analysis: 'Houston has better form; Memphis has five confirmed OUT players priced into the line.',
      picks: [
        {
          row: 'R1',
          eventId: 'nba-hou-mem',
          side: 'Houston Rockets ML',
          pick: 'Houston Rockets ML (-205)',
          market: 'moneyline',
          reason: 'Houston is 8-2 overall with +4.8 net margin while Memphis has five confirmed OUT players priced into the line.',
          reasons: ['Houston 8-2 overall']
        }
      ]
    };
    const baseline = applySingleSeatGuards({
      analysis: baseAnalysis,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(baseline.analysis.picks).toHaveLength(1);
    expect(baseline.report.pricedInOutGuard.applied).toBe(false);
    const freshClaim = {
      ...baseAnalysis,
      picks: [
        {
          ...baseAnalysis.picks[0],
          reason: 'Houston has a major health-impact edge with five Memphis players OUT.',
          reasons: ['Houston 0 OUT vs Memphis 5 OUT']
        }
      ]
    };
    const fresh = applySingleSeatGuards({
      analysis: freshClaim,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(fresh.report.pricedInOutGuard.applied).toBe(true);
    expect(fresh.report.pricedInOutGuard.findings.some((f) => f.flags.includes('priced_in_out_edge'))).toBe(true);
    expect(fresh.analysis.picks).toEqual([]);

    const injuryImpactClaim = {
      ...baseAnalysis,
      picks: [
        {
          ...baseAnalysis.picks[0],
          reason:
            'Houston (8-2, 9.9 net margin, 5-0 L5) is stronger than Memphis, and Houston holds a -4.5 injury impact edge (0 OUT vs Memphis 5 OUT).',
          reasons: [
            'Houston overall 8-2 vs Memphis 6-4',
            'Health balance home_advantage Houston +3.5 impact edge'
          ]
        }
      ]
    };
    const injuryImpact = applySingleSeatGuards({
      analysis: injuryImpactClaim,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(injuryImpact.report.pricedInOutGuard.applied).toBe(true);
    expect(injuryImpact.report.pricedInOutGuard.findings.some((f) => f.flags.includes('priced_in_out_edge'))).toBe(true);
    expect(injuryImpact.analysis.picks).toEqual([]);

    const zeroOutsClaim = {
      ...baseAnalysis,
      picks: [
        {
          ...baseAnalysis.picks[0],
          reason:
            'Houston holds a -4.5 health impact edge with zero outs versus Memphis five outs and two questionable.',
          reasons: ['Health Balance home_advantage Houston +3.5 impact edge; Houston 0 OUT vs Memphis 5 OUT']
        }
      ]
    };
    const zeroOuts = applySingleSeatGuards({
      analysis: zeroOutsClaim,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(zeroOuts.report.pricedInOutGuard.applied).toBe(true);
    expect(zeroOuts.analysis.picks).toEqual([]);

    const balanceClauseClaim = {
      ...baseAnalysis,
      picks: [
        {
          ...baseAnalysis.picks[0],
          reason:
            'Houston is 8-2 overall with +9.9 net margin, while Memphis is 6-4 overall and has five OUTs versus zero Rockets OUTs.',
          reasons: [
            'Health Balance home_advantage Houston Rockets +3.5 impact edge (MEM 5 OUT impact 3.5 vs HOU 0 OUT impact 0.0)'
          ]
        }
      ]
    };
    const balanceClause = applySingleSeatGuards({
      analysis: balanceClauseClaim,
      headers,
      entries,
      data: board,
      evidenceText: board
    });
    expect(balanceClause.report.pricedInOutGuard.applied).toBe(true);
    expect(balanceClause.analysis.picks).toEqual([]);
  });

  it('wires the PR #385 side-signal guard into the single-seat guard pipeline', () => {
    const board = [
      'event_id=nba-hou-mem | sport=basketball_nba | Memphis Grizzlies @ Houston Rockets | commence=2026-12-19T00:00:00+00:00 | rows=R1:ML Houston Rockets(-205),R2:ML Memphis Grizzlies(+172)',
      '=== GAME DOSSIER: nba-hou-mem ===',
      'Rows: R1 ML Houston Rockets(-205), R2 ML Memphis Grizzlies(+172)',
      'Injuries: Summary: Houston Rockets (0 OUT, 0 Q) vs Memphis Grizzlies (5 OUT, 2 Q) | Health Balance: uncertain_questionable (Memphis Grizzlies: Tier-1 Q Ja Morant)',
      'Market: Steam: Side TOWARD away Memphis Grizzlies ML (-164 -> +172, +5.3pp implied)'
    ].join('\n');
    const headers = parseGameHeaders(board);
    const analysis = {
      summary: 'Houston is the strongest side.',
      analysis: 'Houston has better form.',
      picks: [
        {
          row: 'R1',
          eventId: 'nba-hou-mem',
          side: 'Houston Rockets ML',
          pick: 'Houston Rockets ML (-205)',
          market: 'moneyline',
          reason: 'Houston is 8-2 overall with +9.9 net margin.',
          reasons: ['Houston 8-2 overall']
        }
      ]
    };
    const { analysis: out, report } = applySingleSeatGuards({
      analysis,
      headers,
      entries: [],
      data: board,
      evidenceText: board
    });
    expect(out.picks).toEqual([]);
    expect(report.sideSignalGuard.applied).toBe(true);
    expect(report.sideSignalGuard.flags).toContain('contra_market_signal');
    expect(report.sideSignalGuard.droppedRows).toContain('R1');
  });

  it('rewrites an R199-style summary ML/spread mismatch and drops ML-vs-spread pick contradictions', () => {
    const { built, headers, entries } = nMexEvidence();
    const basePick = {
      row: 'R199',
      eventId: 'mens-college-basketball-401929626',
      side: 'New Mexico Lobos ML',
      pick: 'New Mexico Lobos ML (-176)',
      market: 'moneyline',
      reason: 'New Mexico is 8-2 overall, 0-2 away, while UC Irvine is 7-3 overall, 6-2 home.',
      reasons: ['New Mexico 8-2 overall', 'UC Irvine 6-2 home']
    };
    const summaryCase = applySingleSeatGuards({
      analysis: {
        summary: 'Top play: New Mexico Lobos -4.5 over UC Irvine; strong 5-0 L5 form.',
        analysis: 'New Mexico Lobos -4.5 is the play.',
        picks: [basePick]
      },
      headers,
      entries,
      data: NMEX_BOARD,
      evidenceText: built.evidenceText
    });
    expect(summaryCase.analysis.picks).toHaveLength(1);
    expect(summaryCase.report.consistencyVerifier.summaryRewritten).toBe(true);
    expect(summaryCase.analysis.summary).toContain('New Mexico Lobos ML (-176)');
    expect(summaryCase.analysis.summary).not.toContain('New Mexico Lobos -4.5');

    const mlSpread = applySingleSeatGuards({
      analysis: {
        summary: 'New Mexico wins.',
        analysis: 'New Mexico wins.',
        picks: [
          {
            ...basePick,
            pick: 'New Mexico Lobos -4.5 (-102)',
            market: 'moneyline'
          }
        ]
      },
      headers,
      entries,
      data: NMEX_BOARD,
      evidenceText: built.evidenceText
    });
    expect(mlSpread.analysis.picks).toEqual([]);
    expect(mlSpread.report.consistencyVerifier.droppedRows).toContain('R199');
    expect(mlSpread.report.consistencyVerifier.contradictions.some((c) => c.flags.includes('ml_spread_contradiction'))).toBe(true);

    const healthSummary = applySingleSeatGuards({
      analysis: {
        summary: 'Houston holds a +3.5 health impact edge and is the strongest side.',
        analysis: 'Houston has better form.',
        picks: [
          {
            row: 'R199',
            eventId: 'mens-college-basketball-401929626',
            side: 'New Mexico Lobos ML',
            pick: 'New Mexico Lobos ML (-176)',
            market: 'moneyline',
            reason: 'New Mexico is 8-2 overall, 0-2 away, while UC Irvine is 7-3 overall, 6-2 home.',
            reasons: ['New Mexico 8-2 overall']
          }
        ]
      },
      headers,
      entries,
      data: NMEX_BOARD,
      evidenceText: built.evidenceText
    });
    expect(healthSummary.report.consistencyVerifier.applied).toBe(false);
    expect(healthSummary.analysis.summary).toContain('+3.5 health impact edge');

    const correct = applySingleSeatGuards({
      analysis: {
        summary: 'Top play: New Mexico Lobos ML (-176).',
        analysis: 'New Mexico has the edge.',
        picks: [basePick]
      },
      headers,
      entries,
      data: NMEX_BOARD,
      evidenceText: built.evidenceText
    });
    expect(correct.analysis.picks).toHaveLength(1);
    expect(correct.report.consistencyVerifier.applied).toBe(false);
  });

  it('runs the guards after the single-seat model pass and records the guard report', async () => {
    const headers = parseGameHeaders(NMEX_BOARD);
    const entries = [NMEX_ENTRY];
    const boardText = NMEX_BOARD;
    vi.spyOn(ProviderRegistry, 'get').mockReturnValue({
      providerName: 'nvidia',
      call: vi.fn(async () =>
        JSON.stringify({
          ui_title: 'Single-Seat Shadow Pick',
          summary: 'Top play: New Mexico Lobos -4.5.',
          analysis: 'New Mexico is 8-2 overall, 0-2 away, while UC Irvine is 7-3 overall, 6-2 home.',
          picks: [
            {
              row: 'R199',
              eventId: 'mens-college-basketball-401929626',
              side: 'New Mexico Lobos ML',
              pick: 'New Mexico Lobos ML (-176)',
              market: 'moneyline',
              confidence: 0.61,
              reason: 'New Mexico is 8-2 overall, 0-2 away, while UC Irvine has been strong at 0-2 away.',
              reasons: ['New Mexico 8-2 overall', 'UC Irvine 0-2 away'],
              reasonSource: 'Fundamentals|Injuries|R199'
            }
          ],
          wageringPass: false,
          pass: false,
          criticApproved: true,
          status: 'ok'
        })
      )
    } as any);

    const resolved = resolveSingleSeatAgent({ nvidiaApiKey: 'test-nvidia-key' });
    const context = new SwarmContext();
    const result = await executeSingleSeatReasoning({
      agent: resolved.agent,
      task: 'Analyze this board.',
      data: boardText,
      headers,
      entries,
      context,
      bypassCache: true
    });
    expect(result.finalAnalysis.singleSeat.guards).toBeDefined();
    expect(result.finalAnalysis.singleSeat.guards.picksAfterGuards).toBe(1);
    expect(result.finalAnalysis.picks[0].reason).toContain('6-2 home');
    expect(result.finalAnalysis.picks[0].reason).not.toContain('UC Irvine has been strong at 0-2 away');
    expect(result.finalAnalysis.summary).toContain('New Mexico Lobos ML (-176)');
    expect(result.finalAnalysis.summary).not.toContain('New Mexico Lobos -4.5');
    expect(
      context.events.some(
        (e) => e.agentRole === SINGLE_SEAT_ROLE && e.action === 'Single-Seat Fact Guard'
      )
    ).toBe(true);
  });
});

describe('record fact guard team attribution', () => {
  it('binds leading city claim to a three-word team name and only rewrites the wrong split', () => {
    const facts = parseSingleSeatTeamRecordFacts(
      'Home (CHARLOTTE_HORNETS): W-L 1-9 | PF/PA 105.0 / 110.0 | Net Margin -4.1 | Season 1-9 (4-7 Home, Diff -4.1) | L5: 2-3 | Away (PORTLAND_TRAIL_BLAZERS): W-L 5-5 | PF/PA 115.0 / 112.0 | Net Margin -1.7 | Season 5-5 (9-5 Away, Diff -1.7) | L5: 1-4',
      {
        eventId: 'nba-401910145',
        homeName: 'Charlotte Hornets',
        awayName: 'Portland Trail Blazers'
      }
    );
    const input =
      'Portland is 5-5 overall and 9-5 away with a -1.7 net margin, while Charlotte is 1-9 at home with a -4.1 net margin.';
    const result = rewriteUnsupportedRecordSplits(input, facts);
    expect(result.text).toContain('Portland is 5-5 overall and 9-5 away');
    expect(result.text).not.toContain('Portland is 1-9');
    expect(result.text).toContain('Charlotte is 4-7 home');
    expect(result.rewrites).toHaveLength(1);
    expect(result.rewrites[0]).toMatchObject({
      team: 'Charlotte Hornets',
      claimed: '1-9',
      after: '4-7 home'
    });
  });
});
