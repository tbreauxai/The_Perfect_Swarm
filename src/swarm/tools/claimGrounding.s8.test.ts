import { describe, it, expect } from 'vitest';
import { auditClaimGrounding, sanitizeUngroundedClaims } from './claimGrounding.ts';

describe('claimGrounding S8 strips', () => {
  it('strips combined/parlay odds claims and ungrounded offensive/defensive metrics/efficiency/rating', () => {
    const report = {
      summary: 'Magic ML is backed by clean injury news. Combined odds of +595 offer great value. Their defensive efficiency is elite.',
      insights: [
        'Parlay payout of $382 on $55 stake.',
        'Houston offensive rating leads the league.',
        'Magic have clean injury news.'
      ]
    };

    const toolText = 'EVENT nba-1 Orlando Magic @ Boston Celtics\nFUND: Magic won 115-105';
    sanitizeUngroundedClaims(report, toolText, 'event_id=nba-1 | sport=nba | Orlando Magic @ Boston Celtics');

    expect(report.summary).toContain('Magic ML is backed by clean injury news.');
    expect(report.summary).not.toContain('+595');
    expect(report.summary).not.toContain('defensive efficiency');
    expect(report.insights.join(' ')).not.toContain('$382');
    expect(report.insights.join(' ')).not.toContain('offensive rating');
    expect(report.insights.join(' ')).toContain('Magic have clean injury news.');
  });

  it('keeps offensive/defensive metrics when present in tool text', () => {
    const report = {
      summary: 'Boston defensive rating is 108.4 per tool results.'
    };
    const toolText = 'EVENT nba-1 Orlando Magic @ Boston Celtics\nFUND: Boston defensive rating 108.4';
    sanitizeUngroundedClaims(report, toolText, 'event_id=nba-1 | sport=nba | Orlando Magic @ Boston Celtics');
    expect(report.summary).toContain('defensive rating');
  });

  it('catches comparative healthier-than claims in symmetric_injury_misread while ignoring symmetric disclaimers (wf-1796336636891)', () => {
    const slate = 'event_id=nhl-401892854 | sport=icehockey_nhl | Los Angeles Kings @ Minnesota Wild | commence=2026-12-03T01:00:00Z | rows=R78:ML Los Angeles Kings(+120),R79:ML Minnesota Wild(-142)';
    const evidence = [
      'EVENT nhl-401892854',
      '[INJURY & ROSTER DELTA: nhl-401892854] Summary: Kings 2 OUT / 0 Q vs Wild 2 OUT / 0 Q | Health Balance: symmetric',
      '[MARKET MOVEMENT: nhl-401892854 | all]',
      'Steam: neutral (0 pts) | Divergence: single_book'
    ].join('\n');

    const badAudit = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R78',
            event_id: 'nhl-401892854',
            side: 'Los Angeles Kings',
            reason: 'Health balance shows Kings healthier than Wild'
          }
        ]
      },
      evidence,
      slate
    );
    expect(badAudit.pass).toBe(false);
    expect(badAudit.flags).toContain('symmetric_injury_misread');

    const lessInjuredAudit = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R78',
            event_id: 'nhl-401892854',
            side: 'Los Angeles Kings',
            reason: 'Kings are less injured than Wild'
          }
        ]
      },
      evidence,
      slate
    );
    expect(lessInjuredAudit.pass).toBe(false);
    expect(lessInjuredAudit.flags).toContain('symmetric_injury_misread');

    const cleanAudit = auditClaimGrounding(
      {
        picks: [
          {
            row: 'R78',
            event_id: 'nhl-401892854',
            side: 'Los Angeles Kings',
            reason: 'Health balance is roughly symmetric with no advantage claimed'
          }
        ]
      },
      evidence,
      slate
    );
    expect(cleanAudit.flags).not.toContain('symmetric_injury_misread');
  });
});
