import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { extractCompactCallerScorecards } from './analystExecution.ts';
import { auditClaimGrounding } from '../tools/claimGrounding.ts';
import { hydratePickFromBoundRow, type RowOptionEntry } from '../tools/marketRowBinding.ts';
import { syncCompilerProseWithFinalPicks } from '../tools/compilerProseSync.ts';

describe('Flight Recorder 2026-12-05 fixes (wf-1796481901892)', () => {
  it('1. Extracts all 3 scorecard blocks with PRE-SWARM prioritized ahead of EMPIRICAL and LEDGER even with no blank line', () => {
    const payloadData = [
      '=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===',
      '[COLD SPOT] NHL 0d B2B home favorites (2-9 L11)',
      '[PARLAY COLD SPOT] 3-leg cross-sport road dogs (1-7 L8)',
      '=== EMPIRICAL ARCHETYPE SCORECARD ===',
      '[PROVEN >=75% ARCHETYPE] Home NHL favorite with +5 rest edge',
      '[QUARANTINED <55% ARCHETYPE - BLOCKED] Road B2B NHL underdog',
      '=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===',
      '[VERIFIED ANCHOR] nhl-401892861 R8:ML Nashville Predators (-125)',
      '[BLOCKED TRAP - DO NOT BET] nhl-401892866 Carolina Hurricanes (Tier-1 Q Ehlers)',
    ].join('\n');

    const full = extractCompactCallerScorecards(payloadData);
    const preIdx = full.indexOf('=== PRE-SWARM CONFLUENCE & TRAP SCORECARD ===');
    const empIdx = full.indexOf('=== EMPIRICAL ARCHETYPE SCORECARD ===');
    const ledIdx = full.indexOf('=== LEDGER LOSS GUARDRAILS & COLD SPOTS ===');
    assert.ok(preIdx >= 0 && empIdx > preIdx && ledIdx > empIdx, 'Expected PRE-SWARM -> EMPIRICAL -> LEDGER priority order');
    assert.match(full, /\[VERIFIED ANCHOR\]/);
    assert.match(full, /\[BLOCKED TRAP - DO NOT BET\]/);

    // Under tight cap, PRE-SWARM [VERIFIED ANCHOR] and [BLOCKED TRAP] are preserved ahead of LEDGER
    const tight = extractCompactCallerScorecards(payloadData, 260);
    assert.match(tight, /\[VERIFIED ANCHOR\]/);
    assert.match(tight, /\[BLOCKED TRAP - DO NOT BET\]/);
    assert.ok(tight.length <= 260);
  });

  it('2. Does NOT flag symmetric_injury_misread on a 2-pillar pick backed by form + aligned model_signal=lean_home', () => {
    const slate = [
      'event_id=nhl-401892861 | sport=nhl | model_signal=lean_home | Calgary Flames @ Nashville Predators | options: R8 Nashville Predators ML (-125), R9 Calgary Flames ML (+105)',
    ].join('\n');
    const evidence = [
      'EVENT nhl-401892861',
      'Summary: Nashville Predators (1 OUT, 0 Q) vs Calgary Flames (1 OUT, 0 Q) | Health Balance: symmetric',
      'Steam: neutral (0 pts)',
    ].join('\n');

    const proposal = {
      picks: [
        {
          row: 'R8',
          eventId: 'nhl-401892861',
          side: 'Nashville Predators',
          market: 'moneyline',
          reason: 'Backed by two pillars: strong L5 net margin/rest edge and aligned model signal.',
        },
      ],
    };

    const audit = auditClaimGrounding(proposal, evidence, slate);
    assert.ok(!audit.flags.includes('symmetric_injury_misread'), `Unexpected symmetric_injury_misread: ${JSON.stringify(audit.violations)}`);
  });

  it('3. Flags "healthy roster" / "roster health" when Health Balance is uncertain_questionable', () => {
    const slate = [
      'event_id=nhl-401892866 | sport=nhl | model_signal=lean_home | Buffalo Sabres @ Carolina Hurricanes | options: R79 Carolina Hurricanes ML (-155), R80 Buffalo Sabres ML (+130)',
    ].join('\n');
    const evidence = [
      'EVENT nhl-401892866',
      'Summary: Carolina Hurricanes (0 OUT, 2 Q) vs Buffalo Sabres (1 OUT, 0 Q) | Health Balance: uncertain_questionable (Carolina Hurricanes: Tier-1 Q Nikolaj Ehlers)',
      'Steam: neutral (0 pts)',
    ].join('\n');

    const proposal = {
      picks: [
        {
          row: 'R79',
          eventId: 'nhl-401892866',
          side: 'Carolina Hurricanes',
          market: 'moneyline',
          reason: 'Dominant defensive fundamentals and a healthy roster with roster health support.',
        },
      ],
    };

    const audit = auditClaimGrounding(proposal, evidence, slate);
    assert.ok(audit.flags.includes('symmetric_injury_misread'), `Expected symmetric_injury_misread, got flags=${JSON.stringify(audit.flags)}`);
  });

  it('4. Strips leading ML prefix from pick.side and formats Single-leg play spacing cleanly without double period', () => {
    const rowMap = new Map<string, RowOptionEntry>([
      ['R79', { rowId: 'R79', eventId: 'nhl-401892866', text: 'Carolina Hurricanes ML (-155)' }],
    ]);

    const pk: any = { row: 'R79', side: 'ML Carolina Hurricanes', reason: 'Strong home defense.' };
    const hyd = hydratePickFromBoundRow(pk, rowMap);
    assert.equal(hyd.hydrated, true);
    assert.equal(pk.side, 'Carolina Hurricanes');

    const report = {
      picks: [{ row: 'R79', eventId: 'nhl-401892866', side: 'ML Carolina Hurricanes', reason: 'Strong home defense.' }],
      summary: '2-leg parlay: Ottawa Senators (R12) + ML Carolina Hurricanes (R79).',
      analysis: '2-leg parlay featuring [R12] Ottawa Senators — edge; [R79] ML Carolina Hurricanes — Strong home defense..',
    };

    const synced = syncCompilerProseWithFinalPicks(report, {
      rowMap,
      vetoedLegs: [{ rowId: 'R12', eventId: 'nhl-401892800', teamLabel: 'Ottawa Senators', teamAliases: ['Ottawa', 'Senators'], reason: 'vetoed' }],
    });
    assert.equal(synced.report.summary, 'Single-leg play: Carolina Hurricanes (R79).');
    assert.doesNotMatch(synced.report.analysis, /\.\.$/);
    assert.doesNotMatch(synced.report.summary, /play:\S/);
  });

  it('5. (wf-1796490399296) Scopes model_signal_misread to pick-local clauses in multi-leg analysis', () => {
    const slate = [
      'event_id=mens-college-basketball-401921880 | sport=basketball_ncaab | model_signal=lean_away | USC Trojans @ Oregon Ducks | options: R53 USC Trojans ML (+110), R54 Oregon Ducks ML (-130)',
      'event_id=nba-401909453 | sport=basketball_nba | model_signal=lean_home | Utah Jazz @ Portland Trail Blazers | options: R45 Portland Trail Blazers -4.5 (-110), R46 Utah Jazz +4.5 (-110)',
    ].join('\n');
    const evidence = [
      'EVENT mens-college-basketball-401921880\nSteam: neutral (0 pts)',
      'EVENT nba-401909453\nSteam: neutral (0 pts)',
    ].join('\n');

    // Should NOT flag R53 when lean_home is in the Portland clause
    const cleanProposal = {
      analysis: 'USC ML (R53) is priced fair and Portland -4.5 (R45) aligns with a lean_home model signal.',
      picks: [
        { row: 'R53', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline', reason: 'Priced fair on road dog.' },
        { row: 'R45', eventId: 'nba-401909453', side: 'Portland Trail Blazers', market: 'spread', line: -4.5, reason: 'Aligns with lean_home model signal.' },
      ],
    };
    const cleanAudit = auditClaimGrounding(cleanProposal, evidence, slate);
    assert.ok(!cleanAudit.flags.includes('model_signal_misread'), `Unexpected model_signal_misread: ${JSON.stringify(cleanAudit.violations)}`);

    // Should STILL flag R53 if R53's own reason claims lean_home
    const badProposal = {
      picks: [
        { row: 'R53', eventId: 'mens-college-basketball-401921880', side: 'USC Trojans', market: 'moneyline', reason: 'Backed by lean_home model signal.' },
      ],
    };
    const badAudit = auditClaimGrounding(badProposal, evidence, slate);
    assert.ok(badAudit.flags.includes('model_signal_misread'), `Expected model_signal_misread on R53, got ${JSON.stringify(badAudit.flags)}`);
  });
});
