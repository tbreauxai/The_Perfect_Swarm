import { describe, expect, it } from 'vitest';
import { pickMatchesVetoedTarget as fromClaimGrounding, type VetoedLegTarget } from './claimGrounding.ts';
import { pickMatchesVetoedTarget as fromVerificationPipeline } from '../engine/verificationPipeline.ts';
import type { RowOptionEntry } from './marketRowBinding.ts';

const target = (overrides: Partial<VetoedLegTarget> = {}): VetoedLegTarget => ({
  teamAliases: [],
  reason: 'vetoed for test',
  ...overrides
});

const matchers = [
  ['claimGrounding', fromClaimGrounding],
  ['verificationPipeline', fromVerificationPipeline]
] as const;

function expectBoth(
  pk: any,
  vetoTarget: VetoedLegTarget,
  expected: boolean,
  rowMap?: Map<string, RowOptionEntry>
): void {
  for (const [name, matcher] of matchers) {
    expect(matcher(pk, vetoTarget, rowMap), name).toBe(expected);
  }
}

describe('pickMatchesVetoedTarget consolidation (L28)', () => {
  it('uses one shared matcher for the pipeline and claim-grounding import paths', () => {
    expect(fromVerificationPipeline).toBe(fromClaimGrounding);
  });

  it('rejects a rowId conflict instead of falling back to a matching team alias', () => {
    expectBoth(
      { row: 'R2', event_id: 'evt-1', side: 'Los Angeles Lakers ML' },
      target({ rowId: 'R1', eventId: 'evt-1', teamAliases: ['lakers'] }),
      false
    );
  });

  it('rejects an eventId conflict for both event_id and eventId pick fields', () => {
    expectBoth(
      { row: 'R1', event_id: 'evt-2', side: 'Los Angeles Lakers ML' },
      target({ eventId: 'evt-1', teamAliases: ['lakers'] }),
      false
    );
    expectBoth(
      { row: 'R1', eventId: 'evt-2', side: 'Los Angeles Lakers ML' },
      target({ eventId: 'evt-1', teamAliases: ['lakers'] }),
      false
    );
  });

  it('does not match an event-only target with no rowId or team aliases', () => {
    expectBoth(
      { event_id: 'evt-1', side: 'Los Angeles Lakers ML' },
      target({ eventId: 'evt-1' }),
      false
    );
  });

  it('normalizes target rowId case and whitespace', () => {
    expectBoth(
      { row: 'r1', side: 'Lakers ML' },
      target({ rowId: ' r1 ' }),
      true
    );
  });

  it('reads row IDs from row, Row, rowId, id, ID, and embedded row text', () => {
    for (const pk of [
      { row: 'R1' },
      { Row: 'R1' },
      { rowId: 'R1' },
      { id: 'R1' },
      { ID: 'R1' },
      { row: 'R1 -3.5' }
    ]) {
      expectBoth(pk, target({ rowId: 'R1' }), true);
    }
  });

  it('finds a target rowId in any side field', () => {
    expectBoth({ side: 'Lakers ML', pick: 'R1' }, target({ rowId: 'R1' }), true);
    expectBoth({ side: 'Lakers ML', Pick: 'R1' }, target({ rowId: 'R1' }), true);
  });

  it('matches short team aliases case-insensitively across the pick text', () => {
    expectBoth({ side: 'tcu ML' }, target({ teamAliases: ['tcu'] }), true);
  });

  it('resolves canonical team aliases from the pick label', () => {
    expectBoth({ side: 'LAL' }, target({ teamAliases: ['los angeles lakers'] }), true);
    expectBoth({ side: 'Los Angeles Lakers ML' }, target({ teamAliases: ['lal'] }), true);
  });

  it('uses optional rowMap text and eventId for row-only picks', () => {
    const rowMap: Map<string, RowOptionEntry> = new Map([
      ['R1', { rowId: 'R1', eventId: 'evt-1', text: 'Los Angeles Lakers ML' }]
    ]);
    expectBoth({ row: 'R1' }, target({ teamAliases: ['lakers'] }), true, rowMap);
    expectBoth({ row: 'R1' }, target({ eventId: 'evt-1', teamAliases: ['lakers'] }), true, rowMap);
    expectBoth({ row: 'R1' }, target({ eventId: 'evt-2', teamAliases: ['lakers'] }), false, rowMap);
  });

  it('matches string picks and rejects empty or non-object picks', () => {
    expectBoth('R1 Los Angeles Lakers ML', target({ rowId: 'R1' }), true);
    expectBoth('Lakers ML', target({ teamAliases: ['lakers'] }), true);
    expectBoth(null, target({ teamAliases: ['lakers'] }), false);
  });
});
