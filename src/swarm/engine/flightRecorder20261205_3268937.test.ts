import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { compileSynthesisPrompt } from './synthesisPipeline.ts';
import { parseCallerScorecardRuleset, enforceCallerScorecardGuardrails } from './callerScorecards.ts';
import { computePillarWeightedConsensus } from './consensusPipeline.ts';
import { findFairOrValueRowsForTaxedRetry } from '../lifecycle.ts';

describe('Flight Recorder 2026-12-05 fixes (wf-1796493268937)', () => {
  it('1. synthesisPipeline preserves enriched ALLOWED_PROPOSER_ROWS, scoped scorecards, and CONSENSUS RANKING under Groq Manager ceiling', () => {
    const rawInput = [
      '=== COMPACT SLATE ===',
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | USC Trojans @ Oregon Ducks | options: R50 USC Trojans ML (-120) [price=fair], R12 USC Trojans -5.5 (-110) [price=taxed]',
      'event_id=nba-401909453 | sport=basketball_nba | Utah Jazz @ Portland Trail Blazers | options: R42 Portland Trail Blazers -4.5 (-110) [price=taxed]',
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] - USC Trojans (66.3%): 3-pillar alignment',
      '[VERIFIED ANCHOR] - Dallas Stars (64.0%): unpicked NHL game',
      '[BLOCKED TRAP - DO NOT BET] nhl-999 Utah Mammoth (B2B trap)',
      '[BLOCKED TRAP - DO NOT BET] ncaab-999 Northern Kentucky (unpicked)',
    ].join('\n');

    const analysts = [
      { id: 'a1', role: 'Quant Proposer', provider: 'gemini' } as any,
      { id: 'a2', role: 'Market Proposer', provider: 'mistral' } as any,
    ];
    const longAnalysis = 'Detailed multi-paragraph seat analysis '.repeat(120);
    const allAnalystReports = [
      [{ summary: longAnalysis, picks: [{ row: 'R50', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' }, { row: 'R42', eventId: 'nba-401909453', side: 'Portland Trail Blazers', market: 'spread', line: -4.5 }] }],
      [{ summary: longAnalysis, picks: [{ row: 'R50', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' }, { row: 'R12', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'spread', line: -5.5 }] }],
    ];

    const ruleset = parseCallerScorecardRuleset({ rawText: rawInput });
    const pillarCandidates = computePillarWeightedConsensus({
      analysts,
      allAnalystReports,
      slateText: rawInput,
      callerRuleset: ruleset,
    });

    let setSys = '';
    const managerAgent = {
      id: 'manager',
      role: 'Manager Node',
      provider: 'groq',
      setSystemInstruction: (s: string) => { setSys = s; },
    } as any;

    const res = compileSynthesisPrompt({
      task: 'Find the best optimal 2-leg parlay.',
      rawInput,
      analysts,
      managerAgent,
      allAnalystReports,
      clusterDigests: {},
      historicalContext: 'Old baseline text '.repeat(80),
      workflowConsensus: {
        consensusScore: 0.85,
        confidenceScore: 0.85,
        agreementLevel: 'strong',
        unanimousFindings: [],
        majorityFindings: [],
        dissentingOpinions: [],
        dissentingWarnings: [],
        seatConflicts: [],
        summaryText: '',
        pillarCandidates,
      } as any,
      context: { id: 'wf-test', addEvent: () => {} } as any,
      params: { originApp: 'duelodds', callerAppId: 'duelodds', isBettingRun: true } as any,
      bypassCache: false,
    });

    // R50 (price=fair | prioritize) must be sorted before taxed rows (R42, R12)
    const promptText = res.effectiveDynamicPrompt;
    const allowedLine = promptText.match(/ALLOWED_PROPOSER_ROWS:[^\n]+/)?.[0] || '';
    assert.match(allowedLine, /ALLOWED_PROPOSER_ROWS:\s*\[R50,\s*R(?:42|12)/);
    assert.match(allowedLine, /R50 \([^)]*price=fair[^)]*VERIFIED_ANCHOR[^)]*prioritize[^)]*\)/);

    // CONSENSUS RANKING block must survive Groq ceiling trimming
    assert.match(promptText, /=== CONSENSUS RANKING ===/);
    assert.match(promptText, /- R50:.*price=fair.*VERIFIED_ANCHOR.*prioritize/);

    // Unpicked games (Dallas Stars, Utah Mammoth, Northern Kentucky) must be scoped out
    assert.match(promptText, /USC Trojans/);
    assert.doesNotMatch(promptText, /Dallas Stars/);
    assert.doesNotMatch(promptText, /Utah Mammoth/);
    assert.doesNotMatch(promptText, /Northern Kentucky/);
    assert.ok(promptText.length <= 7500 || setSys.length > 0);
  });

  it('2. Enforces exact market-type matching on [VERIFIED ANCHOR] in consensusPipeline and callerScorecards', () => {
    const rawText = [
      '=== COMPACT SLATE ===',
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | USC Trojans @ Oregon Ducks | options: R50 USC Trojans ML (-120), R12 USC Trojans -5.5 (-110)',
      'event_id=nhl-401892900 | sport=icehockey_nhl | Columbus Blue Jackets @ Tampa Bay Lightning | options: R30 Columbus Blue Jackets +1.5 (-160), R31 Columbus Blue Jackets ML (+145)',
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] - USC Trojans (66.3%): ML anchor',
      '[VERIFIED ANCHOR] - Columbus Blue Jackets +1.5 (68.0%): puckline anchor',
    ].join('\n');

    const ruleset = parseCallerScorecardRuleset({ rawText });
    const analysts = [{ id: 'a1', role: 'Quant', provider: 'gemini' } as any];
    const allAnalystReports = [[{
      picks: [
        { row: 'R50', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' },
        { row: 'R12', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans -5.5', market: 'spread', line: -5.5 },
        { row: 'R30', eventId: 'nhl-401892900', side: 'Columbus Blue Jackets +1.5', market: 'spread', line: 1.5 },
        { row: 'R31', eventId: 'nhl-401892900', side: 'Columbus Blue Jackets', market: 'moneyline' },
      ],
    }]];

    const candidates = computePillarWeightedConsensus({
      analysts,
      allAnalystReports,
      slateText: rawText,
      callerRuleset: ruleset,
    });

    assert.equal(candidates.find((c) => c.rowId === 'R50')?.callerTag, 'VERIFIED_ANCHOR');
    assert.equal(candidates.find((c) => c.rowId === 'R12')?.callerTag, 'NONE');
    assert.equal(candidates.find((c) => c.rowId === 'R30')?.callerTag, 'VERIFIED_ANCHOR');
    assert.equal(candidates.find((c) => c.rowId === 'R31')?.callerTag, 'NONE');

    // Guardrail audit must also align only R50 and R30 (not R12 or R31)
    const guard = enforceCallerScorecardGuardrails(
      { picks: allAnalystReports[0][0].picks },
      ruleset,
      { slateText: rawText }
    );
    assert.equal(guard.audit.anchorAlignedCount, 2);
  });

  it('3. Triggers Attempt 2 retry when Manager stacks price=taxed legs while a price=fair/value proposer row exists', () => {
    const boardSource = [
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | USC Trojans @ Oregon Ducks | options: R50 USC Trojans ML (-120) [price=fair], R12 USC Trojans -5.5 (-110) [price=taxed]',
      'event_id=nba-401909453 | sport=basketball_nba | Utah Jazz @ Portland Trail Blazers | options: R42 Portland Trail Blazers -4.5 (-110) [price=taxed]',
    ].join('\n');

    const retryRows = findFairOrValueRowsForTaxedRetry({
      attempt: 1,
      maxRetries: 2,
      guardFlags: ['all_taxed_parlay_blocked'],
      unvetoedRows: ['R50', 'R42', 'R12'],
      boardSource,
    });
    assert.equal(retryRows.length, 1);
    assert.equal(retryRows[0].rowId, 'R50');
    assert.equal(retryRows[0].priceTier, 'fair');

    // Attempt 2 must NOT retry again (falls through to single-leg downgrade)
    const attempt2Rows = findFairOrValueRowsForTaxedRetry({
      attempt: 2,
      maxRetries: 2,
      guardFlags: ['all_taxed_parlay_blocked'],
      unvetoedRows: ['R50', 'R42', 'R12'],
      boardSource,
    });
    assert.equal(attempt2Rows.length, 0);
  });
});
