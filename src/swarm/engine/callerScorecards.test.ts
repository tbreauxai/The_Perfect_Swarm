import { describe, it, expect, beforeEach } from 'vitest';
import {
  formatCallerScorecardBlock,
  parseCallerScorecardRuleset,
  enforceCallerScorecardGuardrails
} from './callerScorecards.ts';
import { computePillarWeightedConsensus } from './consensusPipeline.ts';
import { analystLedger } from '../feedback/analystLedger.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import type { UnifiedGameDossierEntry } from './unifiedDossier.ts';

const SAMPLE_SLATE = [
  'Game: Boston Celtics (20-5) @ New York Knicks (16-9) | event_id=nba-20261205-bos-nyk',
  'Options: R1 Boston Celtics -3.5 (-110) | R2 New York Knicks +3.5 (-110)',
  'Health Balance: Knicks starting PG OUT; Celtics 0 OUT, 0 Q',
  'Steam: -2.5 -> -3.5 toward Boston Celtics | Price Tier: value',
  '',
  'Game: Los Angeles Lakers (13-11, B2B) @ Denver Nuggets (17-7) | event_id=nba-20261205-lal-den',
  'Options: R3 Denver Nuggets -6.5 (-105) | R4 Los Angeles Lakers +6.5 (-115)',
  'Health Balance: Lakers 2 OUT, 1 Q | Nuggets healthy',
  'Steam: Nuggets -5.5 -> -6.5 (reverse steam against Lakers) | Price Tier: taxed'
].join('\n');

describe('Caller Scorecards & Guardrails Engine', () => {
  it('formats structured CallerScorecardPayload and round-trips through parseCallerScorecardRuleset', () => {
    const compact = formatCallerScorecardBlock({
      version: '1.0',
      confluenceEntries: [
        {
          rowId: 'R1',
          eventId: 'nba-20261205-bos-nyk',
          market: 'SPR',
          selection: 'Boston Celtics -3.5',
          tier: 'VERIFIED_ANCHOR',
          confluenceScore: 0.88,
          clvDelta: 1.5,
          reason: 'rest + fair line'
        },
        {
          rowId: 'R4',
          eventId: 'nba-20261205-lal-den',
          market: 'SPR',
          selection: 'Los Angeles Lakers +6.5',
          tier: 'BLOCKED_TRAP',
          reason: 'reverse steam'
        }
      ],
      archetypeEntries: [
        {
          sport: 'nba',
          marketType: 'moneyline',
          description: 'NBA Road B2B Underdogs',
          winRatePct: 38.5,
          sampleSize: 26,
          status: 'QUARANTINED'
        }
      ],
      coldSpotGuardrails: [
        {
          sport: 'nba',
          rule: 'PARLAY_COLD_SPOT',
          description: '2-leg NBA/cross-sport parlays blocked',
          maxLegs: 1,
          record: '2-10'
        }
      ]
    });

    expect(compact).toContain('=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===');
    expect(compact).toContain('[VERIFIED ANCHOR]');
    expect(compact).toContain('[BLOCKED TRAP - DO NOT BET]');
    expect(compact).toContain('[QUARANTINED <55% ARCHETYPE - BLOCKED]');
    expect(compact).toContain('[PARLAY COLD SPOT]');

    const parsed = parseCallerScorecardRuleset({ rawText: compact });
    expect(parsed.hasScorecards).toBe(true);
    expect(parsed.verifiedAnchorRowIds).toContain('R1');
    expect(parsed.blockedTrapRowIds).toContain('R4');
    expect(parsed.quarantinedArchetypes).toHaveLength(1);
    expect(parsed.parlayColdSpots).toHaveLength(1);
  });

  it('blocks BLOCKED_TRAP picks while leaving opposite-side picks on the same event untouched', () => {
    const ruleset = parseCallerScorecardRuleset({
      payload: {
        confluenceEntries: [
          {
            eventId: 'nba-20261205-lal-den',
            selection: 'Los Angeles Lakers',
            tier: 'BLOCKED_TRAP',
            reason: 'Reverse steam against Lakers'
          }
        ]
      }
    });

    // Opponent side (Nuggets R3) must NOT be blocked
    const safeReport = {
      picks: [{ row: 'R3', eventId: 'nba-20261205-lal-den', side: 'Denver Nuggets -6.5', confidence: 0.72 }],
      pass: false
    };
    const safeRes = enforceCallerScorecardGuardrails(safeReport, ruleset, { slateText: SAMPLE_SLATE });
    expect(safeRes.audit.violations).toHaveLength(0);
    expect(safeRes.report.picks).toHaveLength(1);

    // Trap side (Lakers R4) MUST be deterministically blocked and fail closed
    const trapReport = {
      picks: [{ row: 'R4', eventId: 'nba-20261205-lal-den', side: 'Los Angeles Lakers +6.5', confidence: 0.65 }],
      pass: false
    };
    const trapRes = enforceCallerScorecardGuardrails(trapReport, ruleset, { slateText: SAMPLE_SLATE });
    expect(trapRes.audit.applied).toBe(true);
    expect(trapRes.audit.outcome).toBe('failed_closed_pass');
    expect(trapRes.audit.violations[0]?.code).toBe('CALLER_TRAP_BLOCKED');
    expect(trapRes.report.picks).toHaveLength(0);
    expect(trapRes.report.pass).toBe(true);
  });

  it('blocks QUARANTINED archetypes and downgrades multi-leg parlays under PARLAY_COLD_SPOT to the verified anchor', () => {
    const ruleset = parseCallerScorecardRuleset({
      payload: {
        confluenceEntries: [
          {
            rowId: 'R1',
            eventId: 'nba-20261205-bos-nyk',
            selection: 'Boston Celtics -3.5',
            tier: 'VERIFIED_ANCHOR'
          }
        ],
        coldSpotGuardrails: [
          {
            sport: 'nba',
            rule: 'PARLAY_COLD_SPOT',
            description: 'NBA multi-leg parlays restricted to single anchor leg',
            maxLegs: 1
          }
        ]
      }
    });

    const parlayReport = {
      picks: [
        { row: 'R3', eventId: 'nba-20261205-lal-den', side: 'Denver Nuggets -6.5', confidence: 0.85 },
        { row: 'R1', eventId: 'nba-20261205-bos-nyk', side: 'Boston Celtics -3.5', confidence: 0.75 }
      ],
      pass: false,
      wageringPass: false
    };

    const res = enforceCallerScorecardGuardrails(parlayReport, ruleset, { slateText: SAMPLE_SLATE });
    expect(res.audit.applied).toBe(true);
    expect(res.audit.outcome).toBe('downgraded_to_single');
    expect(res.audit.violations.some((v) => v.code === 'PARLAY_COLD_SPOT_BLOCKED')).toBe(true);
    expect(res.report.picks).toHaveLength(1);
    expect(res.report.picks[0]?.row).toBe('R1');
  });

  it('blocks quarantined B2B underdog picks deterministically', () => {
    const ruleset = parseCallerScorecardRuleset({
      payload: {
        archetypeEntries: [
          {
            sport: 'nba',
            marketType: 'spread',
            description: 'NBA Road B2B Underdogs',
            winRatePct: 36,
            status: 'QUARANTINED'
          }
        ]
      }
    });

    const report = {
      picks: [
        { row: 'R4', eventId: 'nba-20261205-lal-den', side: 'Los Angeles Lakers +6.5 (+210)', confidence: 0.62 }
      ],
      pass: false
    };

    const res = enforceCallerScorecardGuardrails(report, ruleset, { slateText: SAMPLE_SLATE });
    expect(res.audit.applied).toBe(true);
    expect(res.audit.violations[0]?.code).toBe('CALLER_ARCHETYPE_QUARANTINED');
    expect(res.report.picks).toHaveLength(0);
    expect(res.report.pass).toBe(true);
  });
});

describe('Multi-Pillar Evidence Synthesis & Cross-Seat Consensus Weighting', () => {
  beforeEach(() => {
    analystLedger.clear();
  });

  it('prioritizes multi-pillar aligned + verified-anchor picks from high-accuracy seats and blocks trap candidates', () => {
    for (let i = 0; i < 6; i++) {
      analystLedger.recordOutcome('duelodds-test', 'Quant Proposer', 'win');
      analystLedger.recordOutcome('duelodds-test', 'Market Proposer', 'win');
    }

    const headers = parseGameHeaders(SAMPLE_SLATE);
    const ruleset = parseCallerScorecardRuleset({
      payload: {
        confluenceEntries: [
          {
            rowId: 'R1',
            eventId: 'nba-20261205-bos-nyk',
            selection: 'Boston Celtics -3.5',
            tier: 'VERIFIED_ANCHOR'
          },
          {
            rowId: 'R4',
            eventId: 'nba-20261205-lal-den',
            selection: 'Los Angeles Lakers +6.5',
            tier: 'BLOCKED_TRAP'
          }
        ]
      }
    });

    const dossierEntries: UnifiedGameDossierEntry[] = [
      {
        eventId: 'nba-20261205-bos-nyk',
        sport: 'NBA',
        matchup: 'Boston Celtics @ New York Knicks',
        fundamentals: 'Away (BOS): 20-5 | Net Margin: +8.4 | Home (NYK): 16-9 | Net Margin: +3.1',
        injuries: 'Health Balance: away_advantage (Knicks 1 OUT)',
        market: 'Side Steam: TOWARD Boston Celtics (+3.2pp)',
        hasDirectionalSteam: true,
        outCountDiff: 1,
        netMarginGap: 5.3
      },
      {
        eventId: 'nba-20261205-lal-den',
        sport: 'NBA',
        matchup: 'Los Angeles Lakers @ Denver Nuggets',
        fundamentals: 'Away (LAL): 13-11 | Net Margin: -1.2 | Home (DEN): 17-7 | Net Margin: +6.0',
        injuries: 'Health Balance: home_advantage (Lakers 2 OUT)',
        market: 'Side Steam: TOWARD Denver Nuggets (AGAINST away Los Angeles Lakers +3.0pp)',
        hasDirectionalSteam: true,
        outCountDiff: 2,
        netMarginGap: 7.2
      }
    ];

    const analysts = [
      { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'm1' },
      { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'm2' }
    ] as any[];

    const allAnalystReports = [
      [
        {
          picks: [
            { row: 'R1', eventId: 'nba-20261205-bos-nyk', side: 'Boston Celtics -3.5' }
          ]
        }
      ],
      [
        {
          picks: [
            { row: 'R1', eventId: 'nba-20261205-bos-nyk', side: 'Boston Celtics -3.5' },
            { row: 'R4', eventId: 'nba-20261205-lal-den', side: 'Los Angeles Lakers +6.5' }
          ]
        }
      ]
    ];

    const candidates = computePillarWeightedConsensus({
      allAnalystReports,
      analysts,
      headers,
      slateText: SAMPLE_SLATE,
      dossierEntries,
      callerRuleset: ruleset,
      appId: 'duelodds-test'
    });

    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.rowId).toBe('R1');
    expect(candidates[0]?.recommendedAction).toBe('prioritize');
    expect(candidates[0]?.callerTag).toBe('VERIFIED_ANCHOR');
    expect(candidates[0]?.weightedConsensusScore).toBeGreaterThan(0.8);

    const trapCandidate = candidates.find((c) => c.rowId === 'R4')!;
    expect(trapCandidate.callerTag).toBe('BLOCKED_TRAP');
    expect(trapCandidate.recommendedAction).toBe('block');
    expect(trapCandidate.weightedConsensusScore).toBeLessThanOrEqual(0.1);
  });

  it('parses "3+ legs ... Cap general parlays at 2-leg..." as maxLegs=2 and keeps 2-leg doubles intact without setting pass=false when picks survive', () => {
    const rawText = [
      '=== COMPACT SLATE ===',
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | USC Trojans @ Oregon Ducks | options: R36 USC Trojans ML (-120)',
      'event_id=nhl-401892910 | sport=icehockey_nhl | Dallas Stars @ Colorado Avalanche | options: R38 Dallas Stars ML (-130)',
      'event_id=nba-401909453 | sport=basketball_nba | Utah Jazz @ Portland Trail Blazers | options: R42 Portland Trail Blazers -4.5 (-110)',
      '',
      '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===',
      '[PARLAY COLD SPOT] 3+ legs (12W-25L). Cap general parlays at 2-leg high-probability doubles',
    ].join('\n');

    const ruleset = parseCallerScorecardRuleset({ rawText });
    expect(ruleset.coldSpotGuardrails[0]?.maxLegs).toBe(2);

    // 2-leg double (R36 + R38) stays untouched
    const doubleReport: any = {
      criticApproved: true,
      picks: [
        { row: 'R36', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' },
        { row: 'R38', eventId: 'nhl-401892910', side: 'Dallas Stars', market: 'moneyline' },
      ],
    };
    const doubleRes = enforceCallerScorecardGuardrails(doubleReport, ruleset, { slateText: rawText });
    expect(doubleRes.audit.applied).toBe(false);
    expect(doubleRes.report.picks).toHaveLength(2);

    // 3-leg parlay downgrades to 2 legs and keeps pass: true when criticApproved !== false
    const tripleReport: any = {
      criticApproved: true,
      picks: [
        { row: 'R36', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' },
        { row: 'R38', eventId: 'nhl-401892910', side: 'Dallas Stars', market: 'moneyline' },
        { row: 'R42', eventId: 'nba-401909453', side: 'Portland Trail Blazers -4.5', market: 'spread', line: -4.5 },
      ],
    };
    const tripleRes = enforceCallerScorecardGuardrails(tripleReport, ruleset, { slateText: rawText });
    expect(tripleRes.audit.applied).toBe(true);
    expect(tripleRes.report.picks).toHaveLength(2);
    expect(tripleRes.report.wageringPass).toBe(false);
    expect(tripleRes.report.pass).toBe(true);
  });
});
