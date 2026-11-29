import { describe, expect, it } from 'vitest';
import { auditMarketCoverageAndRowBinding } from '../swarm/tools/marketRowBinding.ts';

describe('wf-1795993677793: CRITIC AUDIT spread mismatch false positives', () => {
  const slate = [
    'event_id=nfl-401910001 | sport=americanfootball_nfl | Cleveland Browns @ Baltimore Ravens | commence=2026-11-29T18:00:00Z | options: R1 away Cleveland Browns -6.5 (-110), R2 home Baltimore Ravens +6.5 (-110)',
    'event_id=nba-401910002 | sport=basketball_nba | Minnesota Timberwolves @ Utah Jazz | commence=2026-11-29T21:00:00Z | options: R25 away Minnesota Timberwolves -8.5 (-110), R26 home Utah Jazz +8.5 (-110)'
  ].join('\n');

  const evidence = [
    'EVENT nfl-401910001',
    '[MARKET MOVEMENT: nfl-401910001 | spread] Current: away Cleveland Browns -6.5 (-110) / home Baltimore Ravens +6.5 (-110) | Steam: TOWARD away Cleveland Browns (-5.5 -> -6.5, +1.0 pts)',
    'EVENT nba-401910002',
    '[MARKET MOVEMENT: nba-401910002 | spread] Current: away Minnesota Timberwolves -8.5 (-110) / home Utah Jazz +8.5 (-110) | Steam: neutral (0 pts)'
  ].join('\n');

  it('1. does NOT false-positive on "+1.0-point spread steam", "+1.0 spread steam", or "+1.0pt spread move" for Cleveland Browns (-6.5)', () => {
    const proposal = {
      summary: 'Cleveland Browns -6.5 (R1) is backed by +1.0-point spread steam, +1.0 spread steam, and +1.0pt spread move.',
      picks: [
        {
          row: 'R1',
          event_id: 'nfl-401910001',
          side: 'Cleveland Browns -6.5',
          market: 'spread',
          reason: 'Cleveland Browns -6.5 carries +1.0 spread steam (-5.5 -> -6.5).',
          reasonSource: 'market_movement'
        }
      ]
    };

    const audit = auditMarketCoverageAndRowBinding(proposal, evidence, slate);
    expect(audit.pass).toBe(true);
    expect(audit.flags).toEqual([]);
  });

  it('2. does NOT bleed "-6.5" across legs onto Minnesota Timberwolves (-8.5) in multi-leg prose', () => {
    const proposal = {
      summary: 'Pair Minnesota Timberwolves -8.5 (R25) and Cleveland Browns -6.5 (R1) for a 2-leg parlay.',
      picks: [
        {
          row: 'R25',
          event_id: 'nba-401910002',
          side: 'Minnesota Timberwolves -8.5',
          market: 'spread',
          reason: 'Minnesota Timberwolves -8.5 (R25) pairs with R1 (-6.5) on the card.',
          reasonSource: 'R25'
        },
        {
          row: 'R1',
          event_id: 'nfl-401910001',
          side: 'Cleveland Browns -6.5',
          market: 'spread',
          reason: 'Cleveland Browns -6.5 (R1) is backed by +1.0pt spread steam.',
          reasonSource: 'R1'
        }
      ]
    };

    const audit = auditMarketCoverageAndRowBinding(proposal, evidence, slate);
    expect(audit.pass).toBe(true);
    expect(audit.flags).toEqual([]);
  });

  it('3. negative test: still vetoes a genuine spread mismatch (Minnesota Timberwolves -6.5 with no other team)', () => {
    const proposal = {
      summary: 'Backing Minnesota Timberwolves -6.5 in Utah.',
      picks: [
        {
          row: 'R25',
          event_id: 'nba-401910002',
          side: 'Minnesota Timberwolves -8.5',
          market: 'spread',
          reason: 'Minnesota Timberwolves -6.5 is undervalued.',
          reasonSource: 'R25'
        }
      ]
    };

    const audit = auditMarketCoverageAndRowBinding(proposal, evidence, slate);
    expect(audit.pass).toBe(false);
    expect(audit.flags).toContain('spread_value_mismatch');
  });
});
