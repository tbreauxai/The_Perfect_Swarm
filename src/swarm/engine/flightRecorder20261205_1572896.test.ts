import { describe, expect, it } from 'vitest';

import { shouldRetryGroundingProseOnAttempt } from '../lifecycle.ts';
import { evaluateQualitativePillars, type UnifiedGameDossierEntry } from './unifiedDossier.ts';
import { auditClaimGrounding } from '../tools/claimGrounding.ts';
import { parseCallerScorecardRuleset } from './callerScorecards.ts';
import { computePillarWeightedConsensus } from './consensusPipeline.ts';

describe('Flight Recorder 2026-12-05 fixes (wf-1796491572896)', () => {
  it('1. Allows Attempt 2 retry on Attempt 1 rewriteable grounding prose errors when allowed proposer rows exist', () => {
    expect(
      shouldRetryGroundingProseOnAttempt({
        attempt: 1,
        maxRetries: 2,
        guardFlags: ['symmetric_injury_misread', 'taxed_late_steam_chase'],
        hasAllowedProposerRows: true,
      })
    ).toBe(true);

    // Attempt 2+ must NOT retry again (fails closed if still failing)
    expect(
      shouldRetryGroundingProseOnAttempt({
        attempt: 2,
        maxRetries: 2,
        guardFlags: ['symmetric_injury_misread'],
        hasAllowedProposerRows: true,
      })
    ).toBe(false);

    // Non-rewriteable flags or no allowed proposer rows must fail closed
    expect(
      shouldRetryGroundingProseOnAttempt({
        attempt: 1,
        maxRetries: 2,
        guardFlags: ['all_taxed_parlay_blocked'],
        hasAllowedProposerRows: true,
      })
    ).toBe(false);
    expect(
      shouldRetryGroundingProseOnAttempt({
        attempt: 1,
        maxRetries: 2,
        guardFlags: ['taxed_late_steam_chase'],
        hasAllowedProposerRows: false,
      })
    ).toBe(false);
  });

  it('2a. evaluateQualitativePillars does not award steam pillar to a price=taxed row after >=1.0 pt move', () => {
    const entry: UnifiedGameDossierEntry = {
      eventId: 'nba-401909453',
      matchup: 'Utah Jazz @ Portland Trail Blazers',
      sport: 'basketball_nba',
      rows: 'R43:Spread Portland Trail Blazers -4.5 [price=taxed] | R46:ML Portland Trail Blazers [price=taxed]',
      modelSignal: 'lean_home',
      fundamentals: 'Home (POR): 15-10 | Net: +4.2 | L5: 4-1 || Away (UTA): 8-17 | Net: -5.1 | L5: 1-4',
      injuries: 'Health Balance: symmetric (0 OUT, 0 Q)',
      market: 'Side Steam: TOWARD home Portland Trail Blazers (-3.5 -> -4.5)',
      hasDirectionalSteam: true,
      outCountDiff: 0,
      netMarginGap: 9.3,
    };

    const ev = evaluateQualitativePillars(entry);
    expect(ev.tags.some((t) => t.startsWith('steam='))).toBe(false);
    expect(ev.tags.includes('model_signal=lean_home')).toBe(true);
    expect(ev.pillarCount).toBe(2);
  });

  it('2b. taxed_late_steam_chase does NOT hard-veto when 2 non-steam pillars exist, but DOES veto without them', () => {
    const slate = [
      'event_id=nba-401909453 | sport=basketball_nba | model_signal=lean_home | Utah Jazz @ Portland Trail Blazers | options: R46 Portland Trail Blazers ML (-180) [price=taxed], R47 Utah Jazz ML (+150)',
    ].join('\n');
    const evidence = [
      'EVENT nba-401909453',
      'Summary: Portland Trail Blazers (0 OUT, 0 Q) vs Utah Jazz (0 OUT, 0 Q) | Health Balance: symmetric',
      'Steam: TOWARD home Portland Trail Blazers (-3.5 -> -4.5)',
    ].join('\n');

    // Has form/rest + aligned model_signal=lean_home (2 non-steam pillars) -> NOT hard-vetoed
    const twoPillarProposal = {
      picks: [
        {
          row: 'R46',
          eventId: 'nba-401909453',
          side: 'Portland Trail Blazers',
          market: 'moneyline',
          reason: 'Backed by strong L5 net margin, rest edge, model signal lean_home, and market steam.',
        },
      ],
    };
    const twoPillarAudit = auditClaimGrounding(twoPillarProposal, evidence, slate);
    expect(twoPillarAudit.flags.includes('taxed_late_steam_chase')).toBe(false);

    // Only steam (no form/rest, no model_signal) -> hard-vetoed
    const crutchProposal = {
      picks: [
        {
          row: 'R46',
          eventId: 'nba-401909453',
          side: 'Portland Trail Blazers',
          market: 'moneyline',
          reason: 'Chasing sharp steam movement toward Portland.',
        },
      ],
    };
    const crutchAudit = auditClaimGrounding(crutchProposal, evidence, slate);
    expect(crutchAudit.flags.includes('taxed_late_steam_chase')).toBe(true);
  });

  it('3. consensusPipeline tags [VERIFIED ANCHOR] - <Team> (66.3%): ... as VERIFIED_ANCHOR', () => {
    const rawData = [
      '=== COMPACT SLATE ===',
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | USC Trojans @ Oregon Ducks | options: R51 USC Trojans ML (+110)',
      'event_id=nba-401909453 | sport=basketball_nba | Utah Jazz @ Portland Trail Blazers | options: R46 Portland Trail Blazers ML (-180)',
      '',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] - USC Trojans (66.3%): 3-pillar alignment',
      '- [VERIFIED ANCHOR] Portland Trail Blazers (65.6%): 3-pillar alignment',
    ].join('\n');

    const ruleset = parseCallerScorecardRuleset({ rawText: rawData });
    expect(ruleset.hasScorecards).toBe(true);
    expect(ruleset.confluenceEntries.length).toBe(2);
    expect(ruleset.confluenceEntries[0]?.selection).toBe('USC Trojans');
    expect(ruleset.confluenceEntries[1]?.selection).toBe('Portland Trail Blazers');

    const candidates = computePillarWeightedConsensus({
      analysts: [
        { role: 'Quant Analyst (a1)', provider: 'gemini' } as any,
        { role: 'Market Analyst (a2)', provider: 'mistral' } as any,
      ],
      allAnalystReports: [
        [{ picks: [{ row: 'R51', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' }, { row: 'R46', eventId: 'nba-401909453', side: 'Portland Trail Blazers', market: 'moneyline' }] }],
        [{ picks: [{ row: 'R51', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline' }, { row: 'R46', eventId: 'nba-401909453', side: 'Portland Trail Blazers', market: 'moneyline' }] }],
      ],
      slateText: rawData,
      callerRuleset: ruleset,
    });

    const usc = candidates.find((c) => c.rowId === 'R51');
    const por = candidates.find((c) => c.rowId === 'R46');
    expect(usc?.callerTag).toBe('VERIFIED_ANCHOR');
    expect(por?.callerTag).toBe('VERIFIED_ANCHOR');
  });
});
