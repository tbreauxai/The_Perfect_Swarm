import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { executeSwarmWorkflow } from '../swarm/engine/index.ts';
import { SimulatedAdapter } from '../swarm/providers/simulated.ts';
import { ToolRegistry } from '../swarm/tools/registry.ts';
import { isSlimSwarmRequest, slimIdsStubData } from '../swarm/server/slimPayload.ts';
import { redactSecretValues } from '../swarm/server/liveModels.ts';

interface GoldenFixture {
  workflowId: string;
  slimRequest: {
    payload: 'slim-v1';
    task: string;
    date: string;
    sport: string;
    eventIds: string[];
  };
  slate: string;
  toolSnippets: Record<string, { market: string; injury: string }>;
  cannedResponses: {
    a1: Record<string, any>;
    a2: Record<string, any>;
    critic: Record<string, any>;
    manager: Record<string, any>;
  };
  expected: {
    picksCount: number;
    rows: string[];
    criticApproved: boolean;
    verified: boolean;
    attempts: number;
  };
}

export async function runGoldenReplay(fixturePath: string) {
  const raw = fs.readFileSync(fixturePath, 'utf8');
  const fixture = JSON.parse(raw) as GoldenFixture;
  expect(isSlimSwarmRequest(fixture.slimRequest)).toBe(true);

  const stubHeader = slimIdsStubData(fixture.slimRequest);
  const fullBoard = `${stubHeader}\n\n${fixture.slate}`;

  const registry = new ToolRegistry([
    {
      name: 'get_market_movement',
      description: 'Canned market movement',
      parameters: { game_id: { type: 'string', description: 'Game ID' } },
      execute: async (args: any) => {
        const gid = String(args?.game_id || '').trim();
        const snip = fixture.toolSnippets[gid];
        return { success: true, summary: snip?.market || '', game_id: gid };
      }
    },
    {
      name: 'get_injury_and_roster_delta',
      description: 'Canned injury delta',
      parameters: { game_id: { type: 'string', description: 'Game ID' } },
      execute: async (args: any) => {
        const gid = String(args?.game_id || '').trim();
        const snip = fixture.toolSnippets[gid];
        return { success: true, summary: snip?.injury || '', game_id: gid };
      }
    }
  ]);

  let llmCalls = 0;
  let managerCalls = 0;
  const criticPrompts: string[] = [];

  const simSpy = vi.spyOn(SimulatedAdapter.prototype, 'call').mockImplementation(async (options) => {
    llmCalls++;
    const role = String(options.role || '').toLowerCase();
    const id = String(options.agentId || '').toLowerCase();
    const prompt = String(options.prompt || '');
    const sys = String(options.systemInstruction || '').toLowerCase();

    if (id === 'a1' || role.includes('quant')) {
      return JSON.stringify(fixture.cannedResponses.a1);
    }
    if (id === 'a2' || role.includes('market')) {
      return JSON.stringify(fixture.cannedResponses.a2);
    }
    if (id === 'critic' || role.includes('critic') || role.includes('risk') || sys.includes('verification critic')) {
      criticPrompts.push(prompt);
      return JSON.stringify(fixture.cannedResponses.critic);
    }
    managerCalls++;
    return JSON.stringify(fixture.cannedResponses.manager);
  });

  try {
    const result = await executeSwarmWorkflow({
      task: fixture.slimRequest.task,
      data: fullBoard,
      originApp: 'duelodds',
      eventIds: fixture.slimRequest.eventIds,
      enableDeepAnalysis: true,
      forceFullSwarm: true,
      bypassCache: true,
      disableMemoryRetrieval: true,
      tools: registry,
      settings: {
        agents: [
          { id: 'a1', role: 'Quant Proposer', provider: 'simulated', apiKey: 'sim-key', modelName: 'sim-a1' },
          { id: 'a2', role: 'Market Proposer', provider: 'simulated', apiKey: 'sim-key', modelName: 'sim-a2' },
          { id: 'critic', role: 'Risk Critic', provider: 'simulated', apiKey: 'sim-key', modelName: 'sim-critic' },
          { id: 'manager', role: 'Manager Node', provider: 'simulated', apiKey: 'sim-key', modelName: 'sim-manager' }
        ]
      } as any
    });

    // Scrub output to verify zero leaked secret tokens
    const scrubbed = redactSecretValues(JSON.stringify(result.finalAnalysis), process.env as Record<string, any>);
    expect(scrubbed).not.toMatch(/AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z]{20,}|sk-or-v1-[0-9A-Za-z]{20,}/);

    return { fixture, result, llmCalls, managerCalls, criticPrompts };
  } finally {
    simSpy.mockRestore();
  }
}

describe('S0b: Golden-run replay harness with stubbed SimulatedAdapter', () => {
  it('replays wf-golden-parlay-001 through executeSwarmWorkflow and asserts picks, critic scope, and attempt count', async () => {
    const fixturePath = path.resolve(
      process.cwd(),
      'src/__repro__/golden/wf-golden-parlay-001/fixture.json'
    );
    const { fixture, result, criticPrompts } = await runGoldenReplay(fixturePath);

    expect(result.finalAnalysis.verified).toBe(fixture.expected.verified);
    expect(result.finalAnalysis.criticApproved).toBe(fixture.expected.criticApproved);
    expect(result.finalAnalysis.picks).toHaveLength(fixture.expected.picksCount);
    expect(result.finalAnalysis.picks.map((p: any) => p.row)).toEqual(fixture.expected.rows);
    expect(result.finalAnalysis.verification?.attempts).toBe(fixture.expected.attempts);
    expect(result.finalAnalysis.verdict_v1).toBeUndefined();
    expect(criticPrompts.length).toBeGreaterThanOrEqual(1);
    for (const evId of fixture.slimRequest.eventIds) {
      expect(criticPrompts.some(p => p.includes(evId))).toBe(true);
    }
  });

  it('attaches verdict_v1 on wf-golden-parlay-001 when SWARM_VERDICT_V1=1', async () => {
    const prev = process.env.SWARM_VERDICT_V1;
    process.env.SWARM_VERDICT_V1 = '1';
    try {
      const fixturePath = path.resolve(
        process.cwd(),
        'src/__repro__/golden/wf-golden-parlay-001/fixture.json'
      );
      const { fixture, result } = await runGoldenReplay(fixturePath);
      const verdict = result.finalAnalysis.verdict_v1;
      expect(verdict.picks).toHaveLength(result.finalAnalysis.picks.length);
      for (let i = 0; i < result.finalAnalysis.picks.length; i++) {
        const p = result.finalAnalysis.picks[i];
        const vp = verdict.picks[i];
        expect(vp).toMatchObject({
          row: p.row ?? null,
          eventId: p.eventId ?? p.event_id ?? null,
          side: p.side ?? null,
          market: p.market ?? null,
          line: p.line ?? p.spread ?? p.total ?? null
        });
        expect(vp.ensembleProb).toBeGreaterThan(0);
        expect(vp.ensembleProb).toBeLessThan(1);
        expect(vp.ci95[0]).toBeLessThan(vp.ci95[1]);
        expect(vp.seatVotes.length).toBeGreaterThan(0);
        expect(vp.proposingSeats.length).toBeGreaterThan(0);
      }
      expect({
        vetoedLegs: verdict.vetoedLegs,
        criticApproved: verdict.criticApproved,
        wageringPass: verdict.wageringPass,
        contractVersion: verdict.contractVersion
      }).toEqual({
        vetoedLegs: [],
        criticApproved: fixture.expected.criticApproved,
        wageringPass: false,
        contractVersion: 1
      });
    } finally {
      if (prev === undefined) delete process.env.SWARM_VERDICT_V1;
      else process.env.SWARM_VERDICT_V1 = prev;
    }
  });
});
