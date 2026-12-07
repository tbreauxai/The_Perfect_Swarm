import { describe, expect, it } from 'vitest';
import { extractRowOptions, hydratePickFromBoundRow } from '../tools/marketRowBinding.ts';
import { parseCallerScorecardRuleset, enforceCallerScorecardGuardrails } from './callerScorecards.ts';
import { syncCompilerProseWithFinalPicks } from '../tools/compilerProseSync.ts';
import { sanitizeCompilerProposalOddsAndSummary } from '../parser.ts';
import { compileSynthesisPrompt } from './synthesisPipeline.ts';
import { computePillarWeightedConsensus } from './consensusPipeline.ts';

describe('Flight Recorder 2026-12-05 fixes (wf-1796509488547)', () => {
  it('1. Canonicalizes ml_home/ml_away to authoritative slate row selection across picks, scorecardAudit, and single-leg prose', () => {
    const slate = [
      '=== COMPACT SLATE ===',
      'event_id=nhl-401892870 | sport=icehockey_nhl | Dallas Stars @ San Jose Sharks | options: R25 ML Dallas Stars(-375) price=fair, R17 SPR Dallas Stars -1.5(-110) price=fair',
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] - Dallas Stars (65.0%): 3-pillar alignment',
    ].join('\n');

    const rowMap = extractRowOptions([slate]);
    const pk: any = { row: 'R25', side: 'ml_home' };
    const hyd = hydratePickFromBoundRow(pk, rowMap);
    expect(hyd.hydrated).toBe(true);
    expect(pk.side).toBe('Dallas Stars');

    const ruleset = parseCallerScorecardRuleset({ rawText: slate });
    const report: any = {
      picks: [{ row: 'R25', eventId: 'nhl-401892870', side: 'ml_home', market: 'moneyline' }],
      summary: 'Single-leg play: ml_home (R25).',
      analysis: 'Single-leg play featuring [R25] ml_home.',
    };
    const guarded = enforceCallerScorecardGuardrails(report, ruleset, { slateText: slate });
    expect(guarded.report.picks[0].side).toBe('Dallas Stars');
    expect(guarded.audit.anchorAlignedCount).toBe(1);

    const synced = syncCompilerProseWithFinalPicks(
      {
        picks: [{ row: 'R25', eventId: 'nhl-401892870', side: 'ml_home', market: 'moneyline' }],
        summary: '',
        analysis: '',
      },
      { slateText: slate, rowMap }
    );
    expect(synced.report.picks[0]?.side).toBe('Dallas Stars');
    expect(synced.report.summary).not.toContain('ml_home');
  });

  it('2. Preserves net-diff/injury prose while stripping inline -205 odds, and emits ALLOWED ROW FACTS in Manager prompt', () => {
    const a1Analysis =
      'Leg 2: Boston Celtics ML (R27, -205, price=fair) in nba-401909452. Boston holds a season net-diff edge (+7.9 vs Detroit +5.0) and a clean asymmetric health advantage (Boston 0 OUT vs Detroit 4 OUT including Cade Cunningham).';
    const sanitized = sanitizeCompilerProposalOddsAndSummary({ analysis: a1Analysis });
    expect(sanitized.analysis).toContain('season net-diff edge (+7.9 vs Detroit +5.0)');
    expect(sanitized.analysis).toContain('Boston 0 OUT vs Detroit 4 OUT including Cade Cunningham');
    expect(sanitized.analysis).not.toContain('-205');

    const rawInput = [
      '=== COMPACT SLATE ===',
      'event_id=nba-401909452 | sport=basketball_nba | model_signal=none | Boston Celtics @ Detroit Pistons | options: R27 ML Boston Celtics(-205) price=fair',
    ].join('\n');

    const analysts = [
      { id: 'a1', role: 'Quant Proposer', provider: 'gemini' } as any,
      { id: 'a2', role: 'Market Proposer', provider: 'mistral' } as any,
    ];
    const allAnalystReports = [
      [{ summary: a1Analysis, picks: [{ row: 'R27', eventId: 'nba-401909452', side: 'Boston Celtics', market: 'moneyline' }] }],
      [{ summary: 'Agree on R27.', picks: [{ row: 'R27', eventId: 'nba-401909452', side: 'Boston Celtics', market: 'moneyline' }] }],
    ];
    const managerAgent = {
      id: 'manager',
      role: 'Manager Node',
      provider: 'groq',
      setSystemInstruction: () => {},
    } as any;

    const compiled = compileSynthesisPrompt({
      task: 'Find best play.',
      rawInput,
      analysts,
      managerAgent,
      allAnalystReports,
      clusterDigests: {},
      historicalContext: '',
      context: { id: 'wf-test', addEvent: () => {} } as any,
      params: {
        originApp: 'duelodds',
        isBettingRun: true,
        unifiedDossier: {
          entries: [
            {
              eventId: 'nba-401909452',
              matchup: 'Boston Celtics @ Detroit Pistons',
              sport: 'basketball_nba',
              modelSignal: 'none',
              injuries: 'Health Balance: away_advantage (Boston Celtics)',
              market: 'Side Steam: neutral (0 pts)',
              hasDirectionalSteam: false,
              outCountDiff: 4,
              netMarginGap: 2.9,
            },
          ],
        },
      } as any,
      bypassCache: true,
    });

    expect(compiled.effectiveDynamicPrompt).toContain('=== ALLOWED ROW FACTS ===');
    expect(compiled.effectiveDynamicPrompt).toContain('nba-401909452: Boston Celtics @ Detroit Pistons (away=Boston Celtics, home=Detroit Pistons)');
    expect(compiled.effectiveDynamicPrompt).toContain('model_signal=none');
    expect(compiled.effectiveDynamicPrompt).toContain('Health Balance: away_advantage (Boston Celtics)');
  });

  it('3. consensusPipeline tags R25 (ML Dallas Stars(-375)) as VERIFIED_ANCHOR when selection omits ML, while R17 (SPR -1.5) stays NONE', () => {
    const rawText = [
      '=== COMPACT SLATE ===',
      'event_id=nhl-401892870 | sport=icehockey_nhl | Dallas Stars @ San Jose Sharks | options: R25 ML Dallas Stars(-375) price=fair, R17 SPR Dallas Stars -1.5(-110) price=fair',
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] Dallas Stars',
    ].join('\n');

    const ruleset = parseCallerScorecardRuleset({ rawText });
    const analysts = [{ id: 'a1', role: 'Quant', provider: 'gemini' } as any];
    const allAnalystReports = [[{
      picks: [
        { row: 'R25', eventId: 'nhl-401892870', side: 'Dallas Stars', market: 'moneyline' },
        { row: 'R17', eventId: 'nhl-401892870', side: 'Dallas Stars -1.5', market: 'spread', line: -1.5 },
      ],
    }]];

    const candidates = computePillarWeightedConsensus({
      analysts,
      allAnalystReports,
      slateText: rawText,
      callerRuleset: ruleset,
    });

    expect(candidates.find((c) => c.rowId === 'R25')?.callerTag).toBe('VERIFIED_ANCHOR');
    expect(candidates.find((c) => c.rowId === 'R17')?.callerTag).toBe('NONE');
  });
});
