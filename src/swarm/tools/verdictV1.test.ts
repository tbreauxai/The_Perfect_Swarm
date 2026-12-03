import { describe, it, expect, afterEach, vi } from 'vitest';
import { reconcileFinalVerdictAndPicks } from './criticAudit.ts';
import { CONTRACT_VERSION } from '../contract/wireContract.ts';
import { serializeSwarmResult } from '../server/routes/helpers.ts';

describe('W1-SW-VERDICT: SWARM_VERDICT_V1 contract envelope', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('when SWARM_VERDICT_V1 is unset, verdict_v1 and X-Swarm-Contract are absent', () => {
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R1', eventId: 'nba-1', side: 'Home -3.5', market: 'spread', line: -3.5 }],
        criticApproved: true,
        wageringPass: false
      },
      { criticPass1Approved: true }
    );
    expect(out.verdict_v1).toBeUndefined();

    const shimCtx = {
      env: {},
      newResponse: (body: string, status: number, headers: Record<string, string>) =>
        new Response(body, { status, headers }),
      json: (o: unknown) => Response.json(o)
    };
    const res = serializeSwarmResult(shimCtx, { workflowId: 'wf-off', finalAnalysis: out });
    expect(res.headers.get('X-Swarm-Contract')).toBeNull();
  });

  it.each(['shadow', '1'])('when SWARM_VERDICT_V1=%s, attaches verdict_v1 and emits X-Swarm-Contract', (flagVal) => {
    vi.stubEnv('SWARM_VERDICT_V1', flagVal);

    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R2', event_id: 'nhl-2', side: 'Away ML', market: 'ml', line: null }],
        criticApproved: true,
        wageringPass: false
      },
      {
        criticPass1Approved: true,
        vetoedLegs: [{ rowId: 'R3', eventId: 'nba-3', teamAliases: [], reason: 'neutral_steam_misread' }]
      }
    );

    expect(out.verdict_v1).toEqual({
      picks: [{ row: 'R2', eventId: 'nhl-2', side: 'Away ML', market: 'ml', line: null }],
      vetoedLegs: [{ row: 'R3', eventId: 'nba-3', reason: 'neutral_steam_misread' }],
      criticApproved: true,
      wageringPass: false,
      contractVersion: CONTRACT_VERSION
    });

    const shimCtx = {
      env: {},
      newResponse: (body: string, status: number, headers: Record<string, string>) =>
        new Response(body, { status, headers }),
      json: (o: unknown) => Response.json(o)
    };
    const res = serializeSwarmResult(shimCtx, { workflowId: 'wf-on', finalAnalysis: out });
    expect(res.headers.get('X-Swarm-Contract')).toBe(String(CONTRACT_VERSION));
  });

  it('hydrates generic side:"moneyline" and null metadata on verdict_v1.picks[] from bound R# row', () => {
    vi.stubEnv('SWARM_VERDICT_V1', '1');
    const slate = 'event_id=nhl-401892843 | sport=nhl | Florida @ Tampa Bay | commence=2026-12-03T19:00:00Z | options: R71 Florida Panthers ML (-120), R72 Tampa Bay Lightning ML (+100)';
    const out: Record<string, any> = reconcileFinalVerdictAndPicks(
      {
        picks: [{ row: 'R71', side: 'moneyline' }],
        criticApproved: true,
        wageringPass: false
      },
      {
        criticPass1Approved: true,
        slateText: slate
      }
    );

    expect(out.verdict_v1.picks).toEqual([
      {
        row: 'R71',
        eventId: 'nhl-401892843',
        side: 'Florida Panthers',
        market: 'ml',
        line: null
      }
    ]);
    expect(out.verdict_v1.contractVersion).toBe(CONTRACT_VERSION);
  });
});
