import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  clearRunDebugRecords,
  getRunDebugRecord,
  getRunDebugRingIds,
  recordRunDebugDrop,
  recordRunDebugEdit,
  recordRunDebugFailover,
  recordRunDebugSeat,
  recordRunDebugOwner,
  recordRunDebugManifest,
  recordRunDebugLearning,
  recordRunDebugOutcome,
  recordRunDebugRunToolResults,
  recordRunDebugToolResults,
  RUN_DEBUG_SCHEMA_VERSION
} from './runDebugRecord.ts';
import { createSwarmServer } from '../server/app.ts';

describe('runDebugRecord (S11)', () => {
  const origFlag = process.env.SWARM_RUN_DEBUG;
  const origTokens = process.env.SWARM_APP_TOKENS;

  beforeEach(() => {
    clearRunDebugRecords();
    delete process.env.SWARM_RUN_DEBUG;
    delete process.env.SWARM_APP_TOKENS;
  });

  afterEach(() => {
    clearRunDebugRecords();
    if (origFlag === undefined) delete process.env.SWARM_RUN_DEBUG;
    else process.env.SWARM_RUN_DEBUG = origFlag;
    if (origTokens === undefined) delete process.env.SWARM_APP_TOKENS;
    else process.env.SWARM_APP_TOKENS = origTokens;
  });

  it('records nothing when SWARM_RUN_DEBUG is off', () => {
    recordRunDebugSeat('wf-off', 'manager', { promptChars: 100, limitChars: 5600, provider: 'groq' });
    recordRunDebugDrop('wf-off', 'manager', 'Cluster Digests');
    recordRunDebugEdit('wf-off', 'manager', { check: 'test', reason: 'trimmed' });
    recordRunDebugOutcome('wf-off', { finalOutcome: 'critic_unavailable', verdictBuiltWithoutCritic: true });
    expect(getRunDebugRecord('wf-off')).toBeUndefined();
    expect(getRunDebugRingIds()).toHaveLength(0);
  });

  it('records the seed manifest and structured tool results, trimmed and deduped (v2)', () => {
    process.env.SWARM_RUN_DEBUG = '1';
    const manifest = {
      manifest_version: 'v2-seed',
      candidate_id: 'c1',
      game_id: 'g1',
      sport: 'americanfootball_nfl',
      market_type: 'moneyline',
      pricing: { selection: 'Buffalo Bills', book_odds: 106, fair_prob: 0.5 },
      flags: { is_dome: false, hours_to_kickoff: 4, has_active_injury_tags: false },
      available_tools: ['get_market_movement']
    } as any;

    recordRunDebugManifest('wf-v2', manifest);
    recordRunDebugRunToolResults('wf-v2', [
      { tool: 'get_market_movement', success: true, summary: 'm'.repeat(700) },
      { tool: 'get_market_movement', success: false, summary: 'second copy is dropped' }
    ]);
    recordRunDebugToolResults('wf-v2', 'manager', [
      { tool: 'get_injury_and_roster_delta', success: false, summary: 'TOOL_TIMEOUT' }
    ]);
    recordRunDebugToolResults('wf-v2', 'manager', [
      { tool: 'get_market_movement', success: true, summary: 'opened -3, now -3.5' }
    ]);
    recordRunDebugLearning('wf-v2', {
      lessonsSeen: 2,
      proposalsMade: 2,
      lessonsProcessed: 1,
      lessonsFailed: 1,
      proposalCount: 9,
      latestProposal: { cacheL1MaxEntries: 321 }
    });

    const rec = getRunDebugRecord('wf-v2');
    expect(rec?.schemaVersion).toBe(RUN_DEBUG_SCHEMA_VERSION);
    expect(rec?.learning).toEqual({
      lessonsSeen: 2,
      proposalsMade: 2,
      lessonsProcessed: 1,
      lessonsFailed: 1,
      proposalCount: 9,
      latestProposal: { cacheL1MaxEntries: 321 }
    });
    expect(RUN_DEBUG_SCHEMA_VERSION).toBe(2);
    expect(rec?.manifest).toEqual(manifest);
    expect(rec?.toolResults).toEqual([
      { tool: 'get_market_movement', success: true, summary: 'm'.repeat(600) }
    ]);
    expect(rec?.seats.manager?.toolResults).toEqual([
      { tool: 'get_injury_and_roster_delta', success: false, summary: 'TOOL_TIMEOUT' },
      { tool: 'get_market_movement', success: true, summary: 'opened -3, now -3.5' }
    ]);
  });

  it('records final outcome, critic outage state and reasons without leaking secrets', () => {
    process.env.SWARM_RUN_DEBUG = '1';
    recordRunDebugOutcome('wf-outcome', {
      finalOutcome: 'critic_unavailable',
      criticStatus: 'unavailable',
      criticUnavailable: true,
      verdictBuiltWithoutCritic: true,
      repaired: true,
      repairCause: 'critic_unavailable',
      reasons: [
        'groq/openai/gpt-oss-20b: daily_cap_reached apiKey=sk-secret1234567890abcdef',
        'openrouter/nvidia/nemotron-3.5-lightning:free: timeout'
      ]
    });
    const rec = getRunDebugRecord('wf-outcome');
    expect(rec?.finalOutcome).toBe('critic_unavailable');
    expect(rec?.criticStatus).toBe('unavailable');
    expect(rec?.criticUnavailable).toBe(true);
    expect(rec?.verdictBuiltWithoutCritic).toBe(true);
    expect(rec?.repaired).toBe(true);
    expect(rec?.repairCause).toBe('critic_unavailable');
    expect(rec?.reasons?.[0]).toContain('daily_cap_reached');
    expect(rec?.reasons?.[1]).toContain('openrouter');
    expect(JSON.stringify(rec)).not.toContain('sk-secret1234567890abcdef');
  });

  it('records seat chars/limit, dropped blocks, edits, failover, scrubs keys, and evicts 1st on 11th run', async () => {
    process.env.SWARM_RUN_DEBUG = '1';

    recordRunDebugSeat('wf-1', 'manager', {
      role: 'Manager Node',
      provider: 'groq',
      promptChars: 4200,
      limitChars: 5600,
      toolResultsSent: 'MKT: spread=-1.5 apiKey=sk-secret1234567890abcdef'
    });
    recordRunDebugDrop('wf-1', 'manager', 'Historical Baselines');
    recordRunDebugEdit('wf-1', 'manager', {
      check: 'sanitizeDivergentSeatAgreement',
      before: '3/3 seats agree with gsk_secretkeyvalue12345',
      after: 'Consensus divergent',
      reason: 'Stripped divergent claim'
    });
    recordRunDebugFailover('wf-1', 'manager', 'gemini', 24000);

    const rec = getRunDebugRecord('wf-1');
    expect(rec).toBeDefined();
    expect(rec?.seats.manager?.promptChars).toBe(4200);
    expect(rec?.seats.manager?.limitChars).toBe(5600);
    expect(rec?.seats.manager?.postFailoverProvider).toBe('gemini');
    expect(rec?.seats.manager?.postFailoverLimitChars).toBe(24000);
    expect(rec?.seats.manager?.droppedBlocks).toContain('Historical Baselines');
    expect(rec?.seats.manager?.edits).toHaveLength(1);

    const serialized = JSON.stringify(rec);
    expect(serialized).not.toContain('sk-secret1234567890abcdef');
    expect(serialized).not.toContain('gsk_secretkeyvalue12345');

    // Ring buffer of 10: 11th run evicts wf-1
    for (let i = 2; i <= 11; i++) {
      recordRunDebugSeat(`wf-${i}`, 'critic', { promptChars: 1000 + i, limitChars: 5600, provider: 'groq' });
    }
    // P0-D: a trace without an owner is admin-only, so give the served run its owner.
    recordRunDebugOwner('wf-11', 'duelodds');
    expect(getRunDebugRingIds()).toHaveLength(10);
    expect(getRunDebugRecord('wf-1')).toBeUndefined();
    expect(getRunDebugRecord('wf-11')).toBeDefined();

    // Route GET /api/debug/runs/:workflowId behind appAuth
    process.env.SWARM_APP_TOKENS = JSON.stringify({ duelodds: 'test-token-123' });
    const app = createSwarmServer();
    const unauth = await app.request('/api/debug/runs/wf-11');
    expect(unauth.status).toBe(401);

    const res = await app.request('/api/debug/runs/wf-11', {
      headers: { Authorization: 'Bearer test-token-123' }
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.workflowId).toBe('wf-11');

    const missing = await app.request('/api/debug/runs/wf-1', {
      headers: { Authorization: 'Bearer test-token-123' }
    });
    expect(missing.status).toBe(404);
  });
});
