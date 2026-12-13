import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../duelodds/rpcClient.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../duelodds/rpcClient.ts')>();
  return { ...actual, callSupabaseRpc: vi.fn() };
});

import { callSupabaseRpc } from '../duelodds/rpcClient.ts';
import { getMarketMovementTool } from '../duelodds/marketMovement.ts';

import { auditClaimGrounding } from './claimGroundingAudit.ts';
import {
  auditCriticPremiseContradictions,
  collectStaleMarketEventIds,
  parseStaleMarketEventIds,
} from './criticPremiseContradictions.ts';

const rpc = vi.mocked(callSupabaseRpc);

afterEach(() => {
  vi.useRealTimers();
  rpc.mockReset();
});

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

  it('vetoes a pick through a real tool record marked line_stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T06:44:58Z'));
    rpc.mockResolvedValue({
      ok: true,
      data: {
        game_id: 'evt-1',
        market_type: 'all',
        book: 'fanduel',
        sport: 'nba',
        home_team: 'BOS',
        away_team: 'LAL',
        books_tracked: 1,
        snapshots_tracked: 2,
        opening: { spread: -7.5, total: 226.5 },
        latest: { spread: -8.5, total: 227.5 },
        latest_snapshot_at: '2026-12-12T20:44:58.000Z',
      },
    });

    const toolResult = await getMarketMovementTool.execute(
      { game_id: 'evt-1', market_type: 'all' },
      {},
    );
    vi.useRealTimers();

    expect(toolResult.line_stale).toBe(true);

    // Same record shape seatToolLoop writes for a market tool result.
    const marketToolRecord = {
      tool: 'get_market_movement',
      eventId: 'evt-1',
      summary: String(toolResult.summary),
      line_stale: toolResult.line_stale,
      consensus_stale: toolResult.consensus_stale,
    };
    // Drop every text marker so only the structured flags can trigger the veto.
    const evidenceWithoutMarker = String(toolResult.summary)
      .replace(/^\[MARKET MOVEMENT:[^\n]*$/m, '')
      .replace(/ \| STALE: older than 6h/g, '');
    expect(evidenceWithoutMarker).not.toContain('STALE');

    const audit = auditClaimGrounding(
      proposalFor('evt-1'),
      evidenceWithoutMarker,
      '',
      { marketToolRecords: [marketToolRecord] },
    );

    expect(audit.pass).toBe(false);
    expect(audit.flags).toContain('stale_market_snapshot');
  });
});
