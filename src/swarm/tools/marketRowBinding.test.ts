import { describe, it, expect } from 'vitest';
import {
  hydratePickFromBoundRow,
  hydratePicksFromBoundRows,
  checkRowSideBinding,
  type HydratePickFromBoundRowResult,
  type RowOptionEntry,
  extractRowOptions
} from './marketRowBinding.ts';
import { parseGameHeaders, type GameHeader } from '../context/gameHeaders.ts';

function buildRowMap(slateText: string): Map<string, RowOptionEntry> {
  const headers = parseGameHeaders(slateText);
  return extractRowOptions([slateText], headers);
}

describe('checkRowSideBinding - team record text is not a spread line', () => {
  const mlRow: RowOptionEntry = {
    rowId: 'R10',
    text: 'ML Tennessee Volunteers(-138)',
    sport: 'basketball_ncaab',
    away: 'Tennessee Volunteers',
    home: 'Purdue Boilermakers',
  };

  it('accepts a moneyline row cited with record/margin prose (live wf-1797018337928)', () => {
    const res = checkRowSideBinding(
      'R10',
      'TENN 8-2 (+11.1 margin) vs PUR 1-4 L5, fair -138 ML',
      mlRow,
    );
    expect(res.valid).toBe(true);
  });

  it('accepts record prose and a truncated margin note on an ML row', () => {
    const sasRow: RowOptionEntry = {
      rowId: 'R20',
      text: 'ML San Antonio Spurs(-126)',
      sport: 'basketball_nba',
      away: 'San Antonio Spurs',
      home: 'Boston Celtics',
    };
    expect(checkRowSideBinding('R20', 'SAS 8-2 (+9.9 margin) vs BOS 5-5, fair -126 ML', sasRow).valid).toBe(true);
    expect(checkRowSideBinding('R20', 'SAS 8-2 (+9', sasRow).valid).toBe(true);
  });

  it('accepts a shorter team label that resolves to the same team name', () => {
    const res = checkRowSideBinding(
      'R11',
      'Tennessee St ML -650 strong favorite',
      {
        rowId: 'R11',
        text: 'ML Tennessee St Tigers(-650)',
        sport: 'basketball_ncaab',
        away: 'Western Illinois Leathernecks',
        home: 'Tennessee St Tigers'
      }
    );
    expect(res.valid).toBe(true);
  });

  it('still rejects a real spread pick on a moneyline row', () => {
    const res = checkRowSideBinding('R10', 'Tennessee Volunteers +11.5', mlRow);
    expect(res.valid).toBe(false);
  });
});

describe('hydratePickFromBoundRow', () => {
  const slate = `event_id=nhl-401892843 | sport=nhl | Anaheim @ Colorado | commence=2026-10-10T19:00:00Z | options: R48 Colorado Avalanche -1.5 (-110), R49 Anaheim Ducks +1.5 (+105), R50 Over 6.5 (-110), R51 Under 6.5 (-110), R52 Colorado Avalanche ML (-166), R53 Anaheim Ducks ML (+140)`;

  it('hydrates spread pick: side, eventId, market, line from row', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R48' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(res.changes).toContain('eventId');
    expect(res.changes).toContain('market');
    expect(res.changes).toContain('side');
    expect(res.changes).toContain('line');
    expect(pk.eventId).toBe('nhl-401892843');
    expect(pk.market).toBe('spread');
    expect(pk.side).toBe('Colorado Avalanche');
    expect(pk.line).toBe(-1.5);
  });

  it('hydrates moneyline pick: side, eventId, market from row (no line)', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R52' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(res.changes).toContain('eventId');
    expect(res.changes).toContain('market');
    expect(res.changes).toContain('side');
    expect(res.changes).not.toContain('line');
    expect(pk.eventId).toBe('nhl-401892843');
    expect(pk.market).toBe('moneyline');
    expect(pk.side).toBe('Colorado Avalanche');
    expect(pk.line).toBeUndefined();
  });

  it('hydrates total pick: side=over/under, eventId, market, line from row', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R50' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(pk.eventId).toBe('nhl-401892843');
    expect(pk.market).toBe('total');
    expect(pk.side).toBe('over');
    expect(pk.line).toBe(6.5);
  });

  it('does not overwrite existing fields when row provides values', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R48', eventId: 'existing-event', market: 'spread', side: 'Existing Team', line: 99 };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(false);
    expect(res.changes).toEqual([]);
    expect(pk.eventId).toBe('existing-event');
    expect(pk.market).toBe('spread');
    expect(pk.side).toBe('Existing Team');
    expect(pk.line).toBe(99);
  });

  it('returns not hydrated when no row cited', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { side: 'Some team' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(false);
    expect(res.reason).toBe('no R# row cited on pick');
  });

  it('returns not hydrated when row not in map', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R999' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(false);
    expect(res.reason).toBe('row R999 not found in rowMap');
  });

  it('returns not hydrated when pick is not an object', () => {
    const rowMap = buildRowMap(slate);
    const res = hydratePickFromBoundRow(null as any, rowMap);
    expect(res.hydrated).toBe(false);
    expect(res.reason).toBe('pick is not a non-array object');
  });

  it('extracts rowId from pk.id field', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { id: 'R49' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(pk.eventId).toBe('nhl-401892843');
    expect(pk.market).toBe('spread');
    expect(pk.side).toBe('Anaheim Ducks');
    expect(pk.line).toBe(1.5);
  });

  it('extracts rowId from R# token in side text', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { side: 'Colorado Avalanche -1.5 (R48)' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(pk.eventId).toBe('nhl-401892843');
    expect(pk.market).toBe('spread');
    expect(pk.side).toBe('Colorado Avalanche');
    expect(pk.line).toBe(-1.5);
  });

  it('hydrates under total pick', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R51' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(pk.market).toBe('total');
    expect(pk.side).toBe('under');
    expect(pk.line).toBe(6.5);
  });

  it('hydrates away team moneyline pick', () => {
    const rowMap = buildRowMap(slate);
    const pk: any = { row: 'R53' };
    const res = hydratePickFromBoundRow(pk, rowMap);
    expect(res.hydrated).toBe(true);
    expect(pk.market).toBe('moneyline');
    expect(pk.side).toBe('Anaheim Ducks');
    expect(pk.line).toBeUndefined();
  });

  it('strips leading ML/SPR/TOT prefixes from bound board rows and normalizes market tokens (wf-1796336636891)', () => {
    const prefixedSlate = [
      'event_id=nhl-401892854 | sport=icehockey_nhl | Los Angeles Kings @ Minnesota Wild | commence=2026-12-03T01:00:00Z | rows=R78:ML Los Angeles Kings(+120),R79:TOT Over 5.5(-110)',
      'event_id=nba-401909350 | sport=basketball_nba | Chicago Bulls @ Miami Heat | commence=2026-12-03T01:30:00Z | rows=R58:SPR Chicago Bulls +3.5(-108)'
    ].join('\n');
    const rowMap = buildRowMap(prefixedSlate);

    const mlPick: any = { row: 'R78', side: 'ML' };
    const mlRes = hydratePickFromBoundRow(mlPick, rowMap);
    expect(mlRes.hydrated).toBe(true);
    expect(mlPick.eventId).toBe('nhl-401892854');
    expect(mlPick.side).toBe('Los Angeles Kings');
    expect(mlPick.market).toBe('moneyline');
    expect(mlPick.line).toBeUndefined();

    const sprPick: any = { row: 'R58', market: 'spr' };
    const sprRes = hydratePickFromBoundRow(sprPick, rowMap);
    expect(sprRes.hydrated).toBe(true);
    expect(sprPick.side).toBe('Chicago Bulls');
    expect(sprPick.market).toBe('spread');
    expect(sprPick.line).toBe(3.5);

    const totPick: any = { row: 'R79', market: 'tot' };
    const totRes = hydratePickFromBoundRow(totPick, rowMap);
    expect(totRes.hydrated).toBe(true);
    expect(totPick.side).toBe('over');
    expect(totPick.market).toBe('total');
    expect(totPick.line).toBe(5.5);

    const h2hPick: any = { row: 'R78', market: 'h2h' };
    const h2hRes = hydratePickFromBoundRow(h2hPick, rowMap);
    expect(h2hRes.hydrated).toBe(true);
    expect(h2hPick.market).toBe('moneyline');
  });
});

describe('hydratePicksFromBoundRows', () => {
  const slate = `event_id=nba-401909320 | sport=nba | Lakers @ Warriors | commence=2026-10-10T20:00:00Z | options: R10 Lakers -3.5 (-110), R11 Warriors +3.5 (-110), R12 Over 220.5 (-110), R13 Under 220.5 (-110)`;

  it('batch hydrates multiple picks and returns count', () => {
    const rowMap = buildRowMap(slate);
    const picks: any[] = [
      { row: 'R10' },
      { row: 'R12' },
      { row: 'R999' } // not in map
    ];
    const res = hydratePicksFromBoundRows(picks, rowMap);
    expect(res.hydratedCount).toBe(2);
    expect(res.results.length).toBe(3);
    expect(res.results[0]?.hydrated).toBe(true);
    expect(res.results[1]?.hydrated).toBe(true);
    expect(res.results[2]?.hydrated).toBe(false);
    expect(picks[0].eventId).toBe('nba-401909320');
    expect(picks[0].market).toBe('spread');
    expect(picks[0].side).toBe('Lakers');
    expect(picks[0].line).toBe(-3.5);
    expect(picks[1].market).toBe('total');
    expect(picks[1].side).toBe('over');
    expect(picks[1].line).toBe(220.5);
  });

  it('returns empty for non-array picks', () => {
    const rowMap = buildRowMap(slate);
    const res = hydratePicksFromBoundRows(null as any, rowMap);
    expect(res.hydratedCount).toBe(0);
    expect(res.results).toEqual([]);
  });
});
