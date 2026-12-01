import { describe, expect, it } from 'vitest';
import { auditClaimGrounding } from '../swarm/tools/claimGrounding.ts';

describe('wf-1796150318790: neutral_steam_misread across reason, reasons[], and analysis', () => {
  const SLATE = [
    'event_id=basketball_nba-401810101 | sport=basketball_nba | Cleveland Cavaliers @ Boston Celtics | commence=2026-12-01T00:00:00Z | rows=R78:ML Cleveland Cavaliers ML(+120) price=value,R79:ML Boston Celtics ML(-140) price=fair',
    'event_id=icehockey_nhl-401892901 | sport=icehockey_nhl | Vegas Golden Knights @ San Jose Sharks | commence=2026-12-01T03:00:00Z | rows=R77:ML Vegas Golden Knights ML(-150) price=fair,R80:ML San Jose Sharks ML(+130) price=fair',
    'event_id=basketball_nba-401810202 | sport=basketball_nba | Houston Rockets @ Utah Jazz | commence=2026-12-01T02:00:00Z | rows=R53:SPR Houston Rockets -6.5(-110) price=fair,R54:SPR Utah Jazz +6.5(-110) price=fair'
  ].join('\n');

  const EVIDENCE = [
    'EVENT basketball_nba-401810101',
    '[MATCHUP FUNDAMENTALS: basketball_nba-401810101] Away Cleveland Cavaliers: 116.2 PF/G, 108.4 PA/G | Home Boston Celtics: 114.0 PF/G, 110.1 PA/G',
    '[MARKET MOVEMENT: basketball_nba-401810101 | all]',
    'Open: ml_home Boston Celtics -140 / ml_away Cleveland Cavaliers +120 -> Current: ml_home Boston Celtics -140 / ml_away Cleveland Cavaliers +120 | Delta: 0',
    'Steam: neutral (0 pts) | Divergence: single_book',
    'EVENT icehockey_nhl-401892901',
    '[MATCHUP FUNDAMENTALS: icehockey_nhl-401892901] Away Vegas Golden Knights: 3.4 GF/G, 2.5 GA/G | Home San Jose Sharks: 2.4 GF/G, 3.3 GA/G',
    '[MARKET MOVEMENT: icehockey_nhl-401892901 | all]',
    'Open: ml_home San Jose Sharks +130 / ml_away Vegas Golden Knights -150 -> Current: ml_home San Jose Sharks +130 / ml_away Vegas Golden Knights -150 | Delta: 0',
    'Steam: neutral (0 pts) | Divergence: single_book',
    'EVENT basketball_nba-401810202',
    '[MATCHUP FUNDAMENTALS: basketball_nba-401810202] Away Houston Rockets: 115.0 PF/G, 106.5 PA/G | Home Utah Jazz: 108.0 PF/G, 116.5 PA/G',
    '[MARKET MOVEMENT: basketball_nba-401810202 | all]',
    'Open: home Utah Jazz +6.5 / away Houston Rockets -6.5 -> Current: home Utah Jazz +6.5 / away Houston Rockets -6.5 | Delta: 0',
    'Steam: neutral (0 pts) | Divergence: single_book'
  ].join('\n');

  it('flags all three legs (R78, R77, R53) when reasons claim steam toward each leg against Steam: neutral (0 pts)', () => {
    const proposal = {
      picks: [
        {
          row: 'R78',
          event_id: 'basketball_nba-401810101',
          side: 'Cleveland Cavaliers ML',
          reason: 'Cavaliers hold a 7.8 net PF/PA edge.',
          reasons: ['favorable steam toward Cavaliers ML']
        },
        {
          row: 'R77',
          event_id: 'icehockey_nhl-401892901',
          side: 'Vegas Golden Knights ML',
          reason: 'Vegas holds a clear GF/GA edge.',
          reasons: ['favorable steam toward Vegas ML']
        },
        {
          row: 'R53',
          event_id: 'basketball_nba-401810202',
          side: 'Houston Rockets -6.5',
          reason: 'Rockets dominate on both ends.',
          reasons: ['steam toward Rockets covering -6.5']
        }
      ]
    };

    const audit = auditClaimGrounding(proposal, EVIDENCE, SLATE);
    expect(audit.pass).toBe(false);
    expect(audit.flags).toContain('neutral_steam_misread');
    const flaggedRows = (audit.vetoedLegs || []).map(v => v.rowId).sort();
    expect(flaggedRows).toEqual(['R53', 'R77', 'R78']);
  });

  it('catches phrasing variants (steam toward, favorable steam, steam supports, steam indicates) in reason, reasons[], and analysis', () => {
    const reasonVariant = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R78',
            event_id: 'basketball_nba-401810101',
            side: 'Cleveland Cavaliers ML',
            reason: 'Steam supports Cavaliers ML here.'
          }
        ]
      },
      EVIDENCE,
      SLATE
    );
    expect(reasonVariant.pass).toBe(false);
    expect(reasonVariant.flags).toContain('neutral_steam_misread');

    const reasonsArrayVariant = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R53',
            event_id: 'basketball_nba-401810202',
            side: 'Houston Rockets -6.5',
            reason: 'Strong scoring margin.',
            reasons: ['Steam indicates sharp action on Houston Rockets.']
          }
        ]
      },
      EVIDENCE,
      SLATE
    );
    expect(reasonsArrayVariant.pass).toBe(false);
    expect(reasonsArrayVariant.flags).toContain('neutral_steam_misread');

    const analysisVariant = auditClaimGrounding(
      {
        analysis: 'R77 Vegas Golden Knights ML has favorable steam backing the road favorite.',
        picks: [
          {
            row: 'R77',
            event_id: 'icehockey_nhl-401892901',
            side: 'Vegas Golden Knights ML',
            reason: 'Vegas holds a 3.4 GF/G vs 3.3 GA/G edge.'
          }
        ]
      },
      EVIDENCE,
      SLATE
    );
    expect(analysisVariant.pass).toBe(false);
    expect(analysisVariant.flags).toContain('neutral_steam_misread');
    expect((analysisVariant.vetoedLegs || []).map(v => v.rowId)).toContain('R77');
  });

  it('passes cleanly when legs acknowledge neutral steam or no steam', () => {
    const cleanProposal = {
      analysis: 'R78 Cavaliers ML, R77 Vegas ML, and R53 Rockets -6.5 all have neutral steam and no steam edge is claimed.',
      picks: [
        {
          row: 'R78',
          event_id: 'basketball_nba-401810101',
          side: 'Cleveland Cavaliers ML',
          reason: 'Cavaliers hold a 7.8 net PF/PA edge with neutral steam.',
          reasons: ['No steam movement (Steam: neutral (0 pts)).']
        },
        {
          row: 'R77',
          event_id: 'icehockey_nhl-401892901',
          side: 'Vegas Golden Knights ML',
          reason: 'Vegas holds a clear GF/GA edge; no steam.',
          reasons: ['Neutral steam on the moneyline.']
        },
        {
          row: 'R53',
          event_id: 'basketball_nba-401810202',
          side: 'Houston Rockets -6.5',
          reason: 'Rockets dominate on both ends.',
          reasons: ['Steam is neutral (0 pts).']
        }
      ]
    };

    const audit = auditClaimGrounding(cleanProposal, EVIDENCE, SLATE);
    expect(audit.pass).toBe(true);
    expect(audit.flags).not.toContain('neutral_steam_misread');
  });
});
