import { describe, expect, it } from 'vitest';
import { auditClaimGrounding } from './claimGrounding.ts';
import { auditInjuryAttribution } from './injuryAttribution.ts';

describe('claimGrounding compound multi-leg sentence scoping (wf-1796156389729)', () => {
  const SLATE = [
    'event_id=nhl-401892834 | sport=icehockey_nhl | Boston Bruins @ Washington Capitals | commence=2026-12-01T00:00:00Z | rows=R79:ML Washington Capitals ML(-375) price=fair,R81:ML Boston Bruins ML(+295) price=fair',
    'event_id=nhl-401892832 | sport=icehockey_nhl | Columbus Blue Jackets @ New Jersey Devils | commence=2026-12-01T00:30:00Z | rows=R80:ML New Jersey Devils ML(-175) price=fair,R82:ML Columbus Blue Jackets ML(+150) price=fair',
    'event_id=nhl-401892839 | sport=icehockey_nhl | Vegas Golden Knights @ Chicago Blackhawks | commence=2026-12-01T01:30:00Z | rows=R85:ML Vegas Golden Knights ML(-165) price=fair,R86:ML Chicago Blackhawks ML(+140) price=fair'
  ].join('\n');

  const EVIDENCE = [
    'EVENT nhl-401892834',
    '[MATCHUP FUNDAMENTALS: nhl-401892834] Home Washington Capitals: 3.7 GF/G, 2.5 GA/G | Away Boston Bruins: 2.6 GF/G, 3.2 GA/G',
    '[INJURY & ROSTER DELTA: nhl-401892834] Summary: Bruins 1 OUT / 0 Q vs Capitals 0 OUT / 0 Q | Health Balance: home_advantage',
    '[MARKET MOVEMENT: nhl-401892834 | all]',
    'Open: ml_home Washington Capitals -320 / ml_away Boston Bruins +260 -> Current: ml_home Washington Capitals -375 / ml_away Boston Bruins +295',
    'Steam: TOWARD home Washington Capitals ML (-320 -> -375, +2.8pp implied) | AGAINST away Boston Bruins ML (+260 -> +295) | Divergence: single_book',
    'EVENT nhl-401892832',
    '[MATCHUP FUNDAMENTALS: nhl-401892832] Home New Jersey Devils: 3.5 GF/G, 2.4 GA/G | Away Columbus Blue Jackets: 2.8 GF/G, 3.4 GA/G',
    '[INJURY & ROSTER DELTA: nhl-401892832] Summary: Blue Jackets 3 OUT / 0 Q vs Devils 0 OUT / 0 Q | Health Balance: home_advantage',
    '[MARKET MOVEMENT: nhl-401892832 | all]',
    'Open: ml_home New Jersey Devils -175 / ml_away Columbus Blue Jackets +150 -> Current: ml_home New Jersey Devils -175 / ml_away Columbus Blue Jackets +150 | Delta: 0',
    'Steam: neutral (0 pts) | Divergence: single_book',
    'EVENT nhl-401892839',
    '[MATCHUP FUNDAMENTALS: nhl-401892839] Away Vegas Golden Knights: 3.4 GF/G, 2.6 GA/G | Home Chicago Blackhawks: 2.3 GF/G, 3.3 GA/G',
    '[INJURY & ROSTER DELTA: nhl-401892839] Summary: Blackhawks 2 OUT / 0 Q vs Golden Knights 0 OUT / 0 Q | Health Balance: away_advantage',
    '[MARKET MOVEMENT: nhl-401892839 | all]',
    'Open: ml_home Chicago Blackhawks +140 / ml_away Vegas Golden Knights -165 -> Current: ml_home Chicago Blackhawks +140 / ml_away Vegas Golden Knights -165 | Delta: 0',
    'Steam: neutral (0 pts) | Divergence: single_book'
  ].join('\n');

  it('does not cross-contaminate Washington steam onto NJD (R80) or VGK (R85) in a compound 3-leg sentence', () => {
    const proposal = {
      analysis:
        'The best 3-leg parlay combines three grounded legs across distinct games: Washington Capitals ML (R79) for strong home form and favorable steam toward Washington, New Jersey Devils ML (R80) for dominant home form and asymmetric health advantage, and Vegas Golden Knights ML (R85) for strong away form and health advantage.',
      picks: [
        {
          row: 'R79',
          event_id: 'nhl-401892834',
          side: 'Washington Capitals ML',
          reason: 'Capitals hold a strong home form edge backed by favorable steam toward Washington.',
          reasons: ['Strong home form (3.7 GF/G vs 2.5 GA/G)', 'Favorable steam toward Washington (-320 -> -375)']
        },
        {
          row: 'R80',
          event_id: 'nhl-401892832',
          side: 'New Jersey Devils ML',
          reason: 'Devils hold dominant home form and asymmetric health advantage (Blue Jackets 3 OUT vs 0 OUT).',
          reasons: ['Dominant home form (3.5 GF/G)', 'Asymmetric health advantage (3 OUT vs 0 OUT)']
        },
        {
          row: 'R85',
          event_id: 'nhl-401892839',
          side: 'Vegas Golden Knights ML',
          reason: 'Golden Knights hold strong away form and health advantage (Blackhawks 2 OUT vs 0 OUT).',
          reasons: ['Strong away form (3.4 GF/G)', 'Health advantage (2 OUT vs 0 OUT)']
        }
      ]
    };

    const audit = auditClaimGrounding(proposal, EVIDENCE, SLATE);
    expect(audit.pass).toBe(true);
    expect(audit.flags).not.toContain('neutral_steam_misread');
    expect(audit.vetoedLegs ?? []).toEqual([]);
  });

  it('still flags neutral_steam_misread when NJD own clause or reasons[] claims favorable steam on Steam: neutral (0 pts)', () => {
    const analysisClauseBad = auditClaimGrounding(
      {
        analysis:
          'Washington Capitals ML (R79) for strong home form and favorable steam toward Washington, New Jersey Devils ML (R80) for favorable steam toward Devils, and Vegas Golden Knights ML (R85) for strong away form.',
        picks: [
          {
            row: 'R79',
            event_id: 'nhl-401892834',
            side: 'Washington Capitals ML',
            reason: 'Strong home form and favorable steam toward Washington.'
          },
          {
            row: 'R80',
            event_id: 'nhl-401892832',
            side: 'New Jersey Devils ML',
            reason: 'Dominant home form and asymmetric health advantage.'
          },
          {
            row: 'R85',
            event_id: 'nhl-401892839',
            side: 'Vegas Golden Knights ML',
            reason: 'Strong away form and health advantage.'
          }
        ]
      },
      EVIDENCE,
      SLATE
    );
    expect(analysisClauseBad.pass).toBe(false);
    expect(analysisClauseBad.flags).toContain('neutral_steam_misread');
    expect((analysisClauseBad.vetoedLegs || []).map(v => v.rowId)).toEqual(['R80']);

    const reasonsBad = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R80',
            event_id: 'nhl-401892832',
            side: 'New Jersey Devils ML',
            reason: 'Dominant home form.',
            reasons: ['Favorable steam toward Devils']
          }
        ]
      },
      EVIDENCE,
      SLATE
    );
    expect(reasonsBad.pass).toBe(false);
    expect(reasonsBad.flags).toContain('neutral_steam_misread');
    expect((reasonsBad.vetoedLegs || []).map(v => v.rowId)).toEqual(['R80']);
  });

  it('still flags symmetric_injury_misread on a blanket-all-legs claim when one leg has Health Balance: symmetric', () => {
    const symmetricEvidence = EVIDENCE.replace(
      'Summary: Blackhawks 2 OUT / 0 Q vs Golden Knights 0 OUT / 0 Q | Health Balance: away_advantage',
      'Summary: Blackhawks 1 OUT / 0 Q vs Golden Knights 1 OUT / 0 Q | Health Balance: symmetric'
    );

    const blanketAudit = auditClaimGrounding(
      {
        analysis: 'Each leg satisfies form and asymmetric roster health.',
        picks: [
          {
            row: 'R80',
            event_id: 'nhl-401892832',
            side: 'New Jersey Devils ML',
            reason: 'Dominant home form and asymmetric health advantage.'
          },
          {
            row: 'R85',
            event_id: 'nhl-401892839',
            side: 'Vegas Golden Knights ML',
            reason: 'Strong away form (3.4 GF/G vs Blackhawks 3.3 GA/G).'
          }
        ]
      },
      symmetricEvidence,
      SLATE
    );
    expect(blanketAudit.pass).toBe(false);
    expect(blanketAudit.flags).toContain('symmetric_injury_misread');
    expect((blanketAudit.vetoedLegs || []).map(v => v.rowId)).toContain('R85');
  });

  it('does not false-veto parenthetical semicolon injury comparisons or curatedDossier L5 records (wf-1796428048669)', () => {
    const slate =
      'event_id=nhl-401892857 | sport=icehockey_nhl | Buffalo Sabres @ Vancouver Canucks | commence=2026-12-05T02:00:00Z | rows=R13:ML Buffalo Sabres(-194) price=taxed,R14:SPR Buffalo Sabres -1.5(+124) price=taxed';
    const injuryEvidence = [
      'EVENT nhl-401892857',
      '[INJURY & ROSTER DELTA: nhl-401892857]',
      'Summary: Vancouver Canucks (7 OUT [impact 13.0: Filip Chytil, Thatcher Demko, Zeev Buium, Elias Pettersson + 2 depth], 1 Q) vs Buffalo Sabres (3 OUT [impact 4.0: Noah Ostlund + 2 depth], 0 Q) | Health Balance: away_advantage (Buffalo Sabres, +9.0 impact edge)',
      '- Buffalo Sabres: Noah Ostlund: OUT; Matt Grzelcyk: OUT; Tyson Kozak: OUT',
      '- Vancouver Canucks: Filip Chytil: OUT; Thatcher Demko: OUT; Zeev Buium: OUT; Elias Pettersson: OUT; Guillaume Brisebois: OUT'
    ].join('\n');
    const fundSummary = [
      '[MATCHUP FUNDAMENTALS: nhl-401892857 (season)]',
      'Home (VAN): W-L 3-7 | PF/PA 2.5 / 4.1 | Net Margin -1.6 | Season 7-27 (2-11 Home, Diff -1.6) | L5: 1-4 LLLLW',
      'Away (BUF): W-L 4-6 | PF/PA 3.4 / 2.8 | Net Margin 0.6 | Season 15-18 (10-10 Away, Diff -0.2) | L5: 3-2 WLLWW',
      'Rest: Home 4d vs Away 1d',
      'Goalies: Home goalie_unconfirmed vs Away goalie_unconfirmed'
    ].join('\n');

    const proposal = {
      analysis:
        "Buffalo (PF/PA 3.4/2.8, +0.6 net margin; L5 3-2) holds a clear form and asymmetric roster health edge over Vancouver (PF/PA 2.5/4.1, -1.6 net margin; 2-11 Home; 7 OUT including Demko and Pettersson for 13.0 impact vs Buffalo's 3 OUT for 4.0 impact).",
      picks: [
        {
          row: 'R13',
          event_id: 'nhl-401892857',
          side: 'Buffalo Sabres',
          reason: 'Buffalo (L5 3-2) holds form and asymmetric health edge over Vancouver (Demko OUT).'
        }
      ]
    };

    const injAudit = auditInjuryAttribution(proposal, injuryEvidence, slate);
    expect(injAudit.pass).toBe(true);
    expect(injAudit.violations).toEqual([]);

    const groundingAudit = auditClaimGrounding(
      proposal,
      injuryEvidence,
      slate,
      {
        curatedDossier: {
          sections: [
            { tool: 'get_matchup_fundamentals', event_id: 'nhl-401892857', summary: fundSummary },
            { tool: 'get_injury_and_roster_delta', event_id: 'nhl-401892857', summary: injuryEvidence }
          ]
        }
      }
    );
    expect(groundingAudit.pass).toBe(true);
    expect(groundingAudit.violations).toEqual([]);
  });
});
