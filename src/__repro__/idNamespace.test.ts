import { describe, it, expect } from 'vitest';
import { SCORECARD_ROW_ID, ScorecardRowIdSchema } from '../swarm/types.ts';
import { parseGameHeaders } from '../swarm/context/gameHeaders.ts';
import { resolveSelectedGameIds } from '../swarm/context/selectedGames.ts';
import { extractRowOptions } from '../swarm/tools/marketRowBinding.ts';

describe('S0a: ID namespace invariant — board row IDs are R{n} only', () => {
  it('SCORECARD_ROW_ID and ScorecardRowIdSchema accept only R{n} and reject non-R{n} IDs', () => {
    expect(SCORECARD_ROW_ID.test('R12')).toBe(true);
    expect(SCORECARD_ROW_ID.test('R1')).toBe(true);
    expect(SCORECARD_ROW_ID.test('R0')).toBe(true);

    for (const bad of ['r12', 'G1', 'C1', 'ROW1', 'R12a', '12', '']) {
      expect(SCORECARD_ROW_ID.test(bad)).toBe(false);
      expect(ScorecardRowIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('parseGameHeaders only emits R{n} option IDs and ignores non-R{n} tokens', () => {
    const board = [
      'event_id=nba-401909400 | sport=basketball_nba | Boston Celtics @ New York Knicks | options: R11 Boston Celtics -4.5 (-110), G99 Bogus +4.5 (-110), R12 New York Knicks +4.5 (-110)'
    ].join('\n');

    const headers = parseGameHeaders(board);
    expect(headers).toHaveLength(1);
    const ids = headers[0]?.options.map(o => o.id) ?? [];
    expect(ids).toEqual(['R11', 'R12']);
    for (const id of ids) {
      expect(SCORECARD_ROW_ID.test(id)).toBe(true);
    }
  });

  it('extractRowOptions keys map strictly by R{n} and never indexes non-R{n} IDs', () => {
    const board = [
      'event_id=nhl-401909500 | sport=icehockey_nhl | Toronto Maple Leafs @ Montreal Canadiens | options: R21 Toronto Maple Leafs ML (-150), R22 Montreal Canadiens ML (+130)',
      'G5 | nhl-401909500 | h2h | Montreal Canadiens | +130',
      'R23 | nhl-401909500 | totals | Over 6.5 | -105'
    ].join('\n');

    const headers = parseGameHeaders(board);
    const rowMap = extractRowOptions([board], headers);
    const keys = Array.from(rowMap.keys());
    expect(keys).toEqual(expect.arrayContaining(['R21', 'R22', 'R23']));
    expect(rowMap.has('G5')).toBe(false);
    for (const k of keys) {
      expect(SCORECARD_ROW_ID.test(k)).toBe(true);
    }
  });

  it('resolveSelectedGameIds resolves game via R{n} row ID and ignores non-R{n} row tokens', () => {
    const slate = [
      'event_id=nba-401909400 | sport=basketball_nba | Boston Celtics @ New York Knicks | options: R11 Boston Celtics -4.5 (-110), R12 New York Knicks +4.5 (-110)',
      'event_id=nhl-401909500 | sport=icehockey_nhl | Toronto Maple Leafs @ Montreal Canadiens | options: R21 Toronto Maple Leafs ML (-150), R22 Montreal Canadiens ML (+130)'
    ].join('\n');

    const headers = parseGameHeaders(slate);
    const selectedByRn = resolveSelectedGameIds({ picks: [{ row: 'R21' }] }, headers);
    expect(selectedByRn).toEqual(['nhl-401909500']);

    const selectedByNonRn = resolveSelectedGameIds({ picks: [{ row: 'G21' }] }, headers);
    expect(selectedByNonRn).toEqual([]);
  });
});
