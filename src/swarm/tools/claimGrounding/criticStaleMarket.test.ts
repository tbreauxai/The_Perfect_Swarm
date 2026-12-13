import { describe, expect, it } from 'vitest';

import {
  auditCriticPremiseContradictions,
  collectStaleMarketEventIds,
  parseStaleMarketEventIds,
} from './criticPremiseContradictions.ts';

const STALE_EVIDENCE =
  'MKT: [MARKET MOVEMENT: evt-1 | all] STALE: line older than 6h - do not use for a pick | ' +
  'Open: home BOS -7.5 -> Current: home BOS -8.5';
const FRESH_EVIDENCE =
  'MKT: [MARKET MOVEMENT: evt-1 | all] Open: home BOS -7.5 -> Current: home BOS -8.5';

const proposalFor = (eventId: string) => ({
  picks: [{ eventId, team: 'BOS', reason: 'Model edge on BOS.' }],
});

describe('stale market snapshot gate', () => {
  it('reads the stale event id from the market header', () => {
    expect([...parseStaleMarketEventIds(STALE_EVIDENCE)]).toEqual(['evt-1']);
    expect(parseStaleMarketEventIds(FRESH_EVIDENCE).size).toBe(0);
  });

  it('vetoes a pick priced off a stale snapshot', () => {
    const result = auditCriticPremiseContradictions(proposalFor('evt-1'), STALE_EVIDENCE);

    expect(result.pass).toBe(false);
    expect(result.flags).toContain('stale_market_snapshot');
    expect(result.violations.join(' ')).toContain('stale_market_snapshot');
    expect(result.vetoedLegs?.length).toBe(1);
  });

  it('passes the same pick on a fresh snapshot', () => {
    const result = auditCriticPremiseContradictions(proposalFor('evt-1'), FRESH_EVIDENCE);

    expect(result.pass).toBe(true);
    expect(result.flags).not.toContain('stale_market_snapshot');
  });

  it('leaves a pick on another event alone', () => {
    const result = auditCriticPremiseContradictions(proposalFor('evt-2'), STALE_EVIDENCE);

    expect(result.pass).toBe(true);
  });

  it('reads the stale flag from tool records', () => {
    const records = [
      { tool: 'get_market_movement', eventId: 'evt-1', line_stale: true, consensus_stale: false },
      { tool: 'get_market_movement', eventId: 'evt-2', line_stale: false, consensus_stale: false },
      { tool: 'get_matchup_fundamentals', eventId: 'evt-3' },
    ];

    expect([...collectStaleMarketEventIds(records)]).toEqual(['evt-1']);
  });

  it('vetoes from structured ids even when the evidence text has no marker', () => {
    const result = auditCriticPremiseContradictions(proposalFor('evt-1'), FRESH_EVIDENCE, '', {
      staleMarketEventIds: ['evt-1'],
    });

    expect(result.pass).toBe(false);
    expect(result.flags).toContain('stale_market_snapshot');
  });
});
