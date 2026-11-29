import { afterEach, describe, expect, it, vi } from 'vitest';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { SwarmContext } from '../context.ts';

describe('S3: SWARM_REJECT_HEALTH_ONLY_RETRY', () => {
  const prevFlag = process.env.SWARM_REJECT_HEALTH_ONLY_RETRY;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_REJECT_HEALTH_ONLY_RETRY;
    } else {
      process.env.SWARM_REJECT_HEALTH_ONLY_RETRY = prevFlag;
    }
  });

  const runRetryScenario = async () => {
    const slate = 'event_id=nba-1 | sport=basketball_nba | Team A @ Team B | options: R1 away Team A -3.5 (-110), R2 home Team B +3.5 (-110)';
    const evidence = [
      'EVENT nba-1',
      '[MARKET MOVEMENT: nba-1 | spread] Current: away Team A -3.5 / home Team B +3.5 | model_signal=none | Steam: neutral (0 pts)'
    ].join('\n');

    let attempt = 0;
    const proposer: any = {
      role: 'Manager Node',
      modelName: 'sim-m',
      provider: 'simulated',
      run: vi.fn(async () => {
        attempt++;
        if (attempt === 1) {
          return JSON.stringify({
            summary: 'Team A +3.5.',
            picks: [{ row: 'R1', event_id: 'nba-1', side: 'Team A +3.5', reason: 'Team A +3.5.', reasonSource: 'R1' }]
          });
        }
        // Retry only cites health claims
        return JSON.stringify({
          summary: 'Team A -3.5.',
          picks: [{ row: 'R1', event_id: 'nba-1', side: 'Team A -3.5', reason: 'Team A has a clean health advantage with fewer injuries.', reasonSource: 'R1' }]
        });
      })
    };
    const critic: any = {
      role: 'Risk Critic',
      modelName: 'sim-c',
      provider: 'simulated',
      run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
    };

    return new AnalysisLifecycle(proposer, critic, 2).executeAndVerify(
      { fullBoard: slate, toolResults: evidence },
      new SwarmContext(),
      'Evaluate NBA slate',
      'Audit NBA slate'
    );
  };

  it('rejects a health-only verification retry when SWARM_REJECT_HEALTH_ONLY_RETRY=1', async () => {
    process.env.SWARM_REJECT_HEALTH_ONLY_RETRY = '1';
    const res = await runRetryScenario();
    expect(res.attempts).toBe(2);
    expect(res.success).toBe(false);
    expect(res.criticFeedback).toMatch(/health-only claims/i);
  });

  it('accepts the retry when SWARM_REJECT_HEALTH_ONLY_RETRY is off', async () => {
    delete process.env.SWARM_REJECT_HEALTH_ONLY_RETRY;
    const res = await runRetryScenario();
    expect(res.attempts).toBe(2);
    expect(res.success).toBe(true);
  });
});
