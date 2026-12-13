import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./rpcClient.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./rpcClient.ts')>();
  return { ...actual, callSupabaseRpc: vi.fn() };
});

import { callSupabaseRpc } from './rpcClient.ts';
import { getMarketMovementTool } from './marketMovement.ts';

const rpc = vi.mocked(callSupabaseRpc);

const BASE_DATA = {
  game_id: 'nba-401900001',
  market_type: 'all',
  book: 'fanduel',
  sport: 'nba',
  home_team: 'BOS',
  away_team: 'LAL',
  books_tracked: 1,
  divergence: 'Divergence: single_book',
  snapshots_tracked: 2,
  opening: { spread: -7.5, total: 226.5, ml_home: -320, ml_away: 260 },
  latest: { spread: -8.5, total: 227.5, ml_home: -340, ml_away: 275 },
};

const CONSENSUS = {
  books_n: 4,
  med_spread: -8.5,
  med_total: 227.5,
  med_devig_home: 0.7528,
  iqr_prob: 0.0036,
};

describe('get_market_movement snapshot consensus', () => {
  beforeEach(() => {
    rpc.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T06:44:58Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the stored consensus_meta and reports it with a multi-book divergence', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        consensus_meta: CONSENSUS,
        consensus_snapshot_at: '2026-12-13T04:44:58.000Z',
        latest_snapshot_at: '2026-12-13T05:44:58.000Z',
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.consensus_meta).toEqual(CONSENSUS);
    expect(result.consensus_snapshot_at).toBe('2026-12-13T04:44:58.000Z');
    expect(result.consensus_stale).toBe(false);
    expect(result.line_snapshot_at).toBe('2026-12-13T05:44:58.000Z');
    expect(result.line_stale).toBe(false);
    expect(result.summary).toContain('| as of 2026-12-13T05:44:58Z (1h old)');
    expect(result.summary).toContain(
      'Consensus: 4-book sample | med spread -8.5 | med total 227.5 | home devig 75.3% | IQR 0.4pp | as of 2026-12-13T04:44:58Z (2h old)',
    );
    expect(result.summary).not.toContain('STALE');
    expect(result.summary).toContain('Divergence: none');
    expect(result.summary).not.toContain('single_book');
  });

  it('keeps single_book when no stored consensus exists, without a doubled label', async () => {
    rpc.mockResolvedValue({ ok: true, data: { ...BASE_DATA } });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.consensus_meta).toBeNull();
    expect(result.consensus_snapshot_at).toBeNull();
    expect(result.consensus_stale).toBeNull();
    expect(result.line_snapshot_at).toBeNull();
    expect(result.line_stale).toBeNull();
    expect(result.summary).toContain('| Divergence: single_book');
    expect(result.summary).not.toContain('Divergence: Divergence');
    expect(result.summary).not.toContain('Consensus:');
  });

  it('ignores consensus_meta from an older snapshot when the newest row has none', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        line_snapshots: [
          { snapshot_at: '2026-12-01T18:00:00Z', book: 'fanduel', spread: -7.5, consensus_meta: CONSENSUS },
          { snapshot_at: '2026-12-02T18:00:00Z', book: 'fanduel', spread: -8.5 },
        ],
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.consensus_meta).toBeNull();
    expect(result.consensus_snapshot_at).toBeNull();
    expect(result.summary).not.toContain('Consensus:');
    expect(result.summary).toContain('| Divergence: single_book');
  });

  it('reads consensus_meta from a line snapshot row when the RPC has no top-level field', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        line_snapshots: [
          { snapshot_at: '2026-12-02T18:00:00Z', book: 'fanduel', spread: -8.5, consensus_meta: CONSENSUS },
        ],
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.consensus_meta).toEqual(CONSENSUS);
    expect(result.consensus_snapshot_at).toBe('2026-12-02T18:00:00.000Z');
    expect(result.consensus_stale).toBe(true);
    expect(result.summary).toContain('Consensus: 4-book sample');
    expect(result.summary).toContain('as of 2026-12-02T18:00:00Z (10d old) | STALE: older than 6h');
    expect(result.summary).toContain('Divergence: none');
  });

  it('marks a consensus older than 6 hours as stale', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        consensus_meta: CONSENSUS,
        consensus_snapshot_at: '2026-12-12T20:44:58.000Z',
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.consensus_meta).toEqual(CONSENSUS);
    expect(result.consensus_stale).toBe(true);
    expect(result.summary).toContain('Consensus: 4-book sample');
    expect(result.summary).toContain('as of 2026-12-12T20:44:58Z (10h old) | STALE: older than 6h');
    expect(result.summary).toContain('] STALE: consensus older than 6h - do not use for a pick');
  });

  it('marks the main line snapshot as stale', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        latest_snapshot_at: '2026-12-12T20:44:58.000Z',
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.success).toBe(true);
    expect(result.line_snapshot_at).toBe('2026-12-12T20:44:58.000Z');
    expect(result.line_stale).toBe(true);
    expect(result.summary).toContain('| as of 2026-12-12T20:44:58Z (10h old) | STALE: older than 6h');
    expect(result.summary).toContain('] STALE: line older than 6h - do not use for a pick');
  });

  it('keeps a consensus at the 6-hour limit current', async () => {
    rpc.mockResolvedValue({
      ok: true,
      data: {
        ...BASE_DATA,
        consensus_meta: CONSENSUS,
        consensus_snapshot_at: '2026-12-13T00:44:58.000Z',
      },
    });

    const result = await getMarketMovementTool.execute(
      { game_id: 'nba-401900001', market_type: 'all' },
      {},
    );

    expect(result.consensus_stale).toBe(false);
    expect(result.summary).toContain('as of 2026-12-13T00:44:58Z (6h old)');
    expect(result.summary).not.toContain('STALE');
  });
});
