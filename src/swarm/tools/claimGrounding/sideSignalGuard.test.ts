import { describe, expect, it } from 'vitest';
import { auditCriticPremiseContradictions } from './criticPremiseContradictions.ts';
import {
  auditReportSideSignalContradictions,
  filterCriticScorecardBySideSignals,
} from './sideSignalGuard.ts';

const SIGNAL_SLATE = [
  'event_id=nba-hou-mem | sport=basketball_nba | Memphis Grizzlies @ Houston Rockets | options: R130 SPR Memphis Grizzlies +4.5(-105), R127 ML Houston Rockets(-205)',
  '=== GAME DOSSIER: nba-hou-mem ===',
  'Rows: R130 SPR Memphis Grizzlies +4.5(-105) price=fair, R127 ML Houston Rockets(-205) price=fair',
  'Fundamentals: W-L 2-3/5-0 L5 2-3/5-0 Net Margin -6.0/+14.0',
  'Injuries: Summary: Houston Rockets (0 OUT, 0 Q) vs Memphis Grizzlies (5 OUT, 0 Q) | Health Balance: home_advantage',
  'Market: -4.5 (-105) Steam: TOWARD home Houston Rockets (+4.8pp implied) | AGAINST away Memphis Grizzlies | Divergence: multi_book_aligned',
].join('\n');

const NEUTRAL_MARKET_SLATE = SIGNAL_SLATE.replace(
  'Market: -4.5 (-105) Steam: TOWARD home Houston Rockets (+4.8pp implied) | AGAINST away Memphis Grizzlies | Divergence: multi_book_aligned',
  'Market: -4.5 (-105) Steam: neutral (0 pts) | Divergence: single_book',
);

const proposal = (row: string, side: string, reason: string) => ({
  picks: [{ row, eventId: 'nba-hou-mem', side, reason }],
});

describe('same-game side/signal guard', () => {
  it('rejects a pick against the line move and healthier team with no concrete counter-reason', () => {
    const out = auditCriticPremiseContradictions(
      proposal('R130', 'SPR Memphis Grizzlies +4.5(-105)', 'Row-specific exception.'),
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );

    expect(out.pass).toBe(false);
    expect(out.flags).toEqual(expect.arrayContaining(['contra_market_signal', 'contra_injury_signal']));
    expect(out.violations.join(' ')).toContain('contra_market_signal');
    expect(out.violations.join(' ')).toContain('contra_injury_signal');
    expect(out.vetoedLegs?.map(l => l.rowId)).toContain('R130');
  });

  it('rejects a pick against the line move even when the rationale claims value or exception', () => {
    const out = auditCriticPremiseContradictions(
      proposal('R130', 'SPR Memphis Grizzlies +4.5(-105)', 'Good value at +4.5; row-specific exception.'),
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );

    expect(out.pass).toBe(false);
    expect(out.flags).toContain('contra_market_signal');
  });

  it('passes a matching-signal pick (line-move side and healthier team)', () => {
    const out = auditCriticPremiseContradictions(
      proposal('R127', 'ML Houston Rockets(-205)', 'Houston 5-0 L5 with +14.0 net margin; 0 OUT vs Memphis 5 OUT.'),
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );

    expect(out.pass).toBe(true);
    expect(out.flags).not.toContain('contra_market_signal');
    expect(out.flags).not.toContain('contra_injury_signal');
  });

  it('passes a pick against the line/injury report when the rationale states a concrete counter-reason', () => {
    const out = auditCriticPremiseContradictions(
      proposal(
        'R130',
        'SPR Memphis Grizzlies +4.5(-105)',
        'Despite the line moving toward Houston and five players OUT, Memphis is 8-2 L10 with +14.0 net margin and rest edge.',
      ),
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );

    expect(out.pass).toBe(true);
    expect(out.flags).not.toContain('contra_market_signal');
    expect(out.flags).not.toContain('contra_injury_signal');
  });

  it('rejects a pick against the injury report when the market is neutral and no counter-reason is stated', () => {
    const out = auditCriticPremiseContradictions(
      proposal('R130', 'SPR Memphis Grizzlies +4.5(-105)', 'Value on Memphis.'),
      NEUTRAL_MARKET_SLATE,
      NEUTRAL_MARKET_SLATE,
    );

    expect(out.pass).toBe(false);
    expect(out.flags).toContain('contra_injury_signal');
    expect(out.flags).not.toContain('contra_market_signal');
  });

  it('rejects a critic scorecard row that contradicts the critic own reasoning and signal', () => {
    const card = {
      seat: 'critic',
      status: 'ok',
      picks: [{ row: 'R130', note: 'row-specific exception' }],
      key_risk: 'Line moved toward Houston; Memphis missing five players.',
      confidence: 0.58,
      row_risks: [{ row: 'R130', key_risk: 'Line moved toward Houston; Memphis five players OUT; exception.' }],
    };

    const out = filterCriticScorecardBySideSignals(card, SIGNAL_SLATE);

    expect(out.applied).toBe(true);
    expect(out.removedRows).toEqual(['R130']);
    expect(out.scorecard.picks).toEqual([]);
    expect(out.scorecard.status).toBe('no_play');
    expect(out.flags).toEqual(expect.arrayContaining(['contra_market_signal', 'contra_injury_signal']));
  });

  it('keeps a matching-signal critic scorecard row', () => {
    const card = {
      seat: 'critic',
      status: 'ok',
      picks: [{ row: 'R127', note: 'Houston 5-0 L5; line moved toward Houston; 0 OUT vs 5 OUT' }],
      key_risk: 'Houston key matchup; still full board board signal.',
      confidence: 0.61,
      row_risks: [{ row: 'R127', key_risk: 'Houston 5-0 L5, line moved toward Houston, healthier.' }],
    };

    const out = filterCriticScorecardBySideSignals(card, SIGNAL_SLATE);

    expect(out.applied).toBe(false);
    expect(out.scorecard.picks.map(p => p.row)).toEqual(['R127']);
  });

  it('audits final manager picks with the same report-level guard', () => {
    const bad = auditReportSideSignalContradictions(
      { picks: [{ row: 'R130', side: 'SPR Memphis Grizzlies +4.5(-105)', reason: 'Row-specific exception.' }] },
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );
    expect(bad.pass).toBe(false);
    expect(bad.vetoedLegs?.map(l => l.rowId)).toContain('R130');

    const good = auditReportSideSignalContradictions(
      { picks: [{ row: 'R127', side: 'ML Houston Rockets(-205)', reason: 'Houston 5-0 L5, 0 OUT, line moved toward Houston.' }] },
      SIGNAL_SLATE,
      SIGNAL_SLATE,
    );
    expect(good.pass).toBe(true);
  });
});
