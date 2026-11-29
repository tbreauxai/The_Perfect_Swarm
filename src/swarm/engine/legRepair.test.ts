import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { planDeterministicLegRepair, readLegRepairMode } from './legRepair.ts';
import { runGoldenReplay } from '../../__repro__/goldenReplay.test.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { SwarmContext } from '../context.ts';
import { vi } from 'vitest';

describe('S4a: Deterministic leg repair (SWARM_LEG_REPAIR_DET)', () => {
  const prevFlag = process.env.SWARM_LEG_REPAIR_DET;

  afterEach(() => {
    if (prevFlag === undefined) {
      delete process.env.SWARM_LEG_REPAIR_DET;
    } else {
      process.env.SWARM_LEG_REPAIR_DET = prevFlag;
    }
  });

  it('readLegRepairMode defaults to off and accepts 1 and shadow', () => {
    delete process.env.SWARM_LEG_REPAIR_DET;
    expect(readLegRepairMode()).toBe('off');
    expect(readLegRepairMode({ SWARM_LEG_REPAIR_DET: '1' })).toBe('apply');
    expect(readLegRepairMode({ SWARM_LEG_REPAIR_DET: 'shadow' })).toBe('shadow');
    expect(readLegRepairMode({ SWARM_LEG_REPAIR_DET: 'swap' })).toBe('off');
  });

  it('drops failing leg when clean parlay legs remain (3 -> 2)', () => {
    const picks = [
      { row: 'R1', event_id: 'e1', side: 'Team A -3.5' },
      { row: 'R3', event_id: 'e2', side: 'Team B ML' },
      { row: 'R5', event_id: 'e3', side: 'Team C +4.5' }
    ];
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets: [{ rowId: 'R3', eventId: 'e2', teamAliases: ['team b'], reason: 'vetoed' }]
    });
    expect(plan.outcome).toBe('drop_to_parlay');
    expect(plan.survivingPicks.map(p => p.row)).toEqual(['R1', 'R5']);
    expect(plan.isParlay).toBe(true);
    expect(plan.downgradedToSingle).toBe(false);
  });

  it('downgrades 2-leg parlay with 1 failing leg to single (never 1-leg parlay)', () => {
    const picks = [
      { row: 'R1', event_id: 'e1', side: 'Team A -3.5' },
      { row: 'R3', event_id: 'e2', side: 'Team B ML' }
    ];
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets: [{ rowId: 'R3', eventId: 'e2', teamAliases: ['team b'], reason: 'vetoed' }]
    });
    expect(plan.outcome).toBe('downgrade_single');
    expect(plan.survivingPicks.map(p => p.row)).toEqual(['R1']);
    expect(plan.isParlay).toBe(false);
    expect(plan.downgradedToSingle).toBe(true);
  });

  it('returns all_failed when all legs fail', () => {
    const picks = [{ row: 'R1', event_id: 'e1', side: 'Team A -3.5' }];
    const plan = planDeterministicLegRepair({
      picks,
      rejectedTargets: [{ rowId: 'R1', eventId: 'e1', teamAliases: ['team a'], reason: 'vetoed' }]
    });
    expect(plan.outcome).toBe('all_failed');
    expect(plan.survivingPicks).toEqual([]);
  });

  it('shadow mode runs old LLM retry while flag=1 finishes in 1 attempt with 0 extra LLM calls', async () => {
    const slate = [
      'event_id=nba-1 | sport=basketball_nba | Team A @ Team B | options: R1 away Team A -3.5 (-110), R2 home Team B +3.5 (-110)',
      'event_id=nhl-2 | sport=icehockey_nhl | Team C @ Team D | options: R3 away Team C ML (-115), R4 home Team D ML (-105)'
    ].join('\n');
    const evidence = [
      'EVENT nba-1',
      '[MARKET MOVEMENT: nba-1 | spread] Current: away Team A -3.5 / home Team B +3.5 | Steam: TOWARD away Team A (-2.5 -> -3.5, +1.0 pts)',
      'EVENT nhl-2',
      '[MARKET MOVEMENT: nhl-2 | ml] Current: away Team C -115 / home Team D -105 | model_signal=none | Steam: neutral (0 pts)'
    ].join('\n');

    const makeActors = () => {
      const proposer: any = {
        role: 'Manager Node',
        modelName: 'sim-m',
        provider: 'simulated',
        run: vi.fn(async () =>
          JSON.stringify({
            summary: 'Team A -3.5 has steam.',
            picks: [
              { row: 'R1', event_id: 'nba-1', side: 'Team A -3.5', reason: 'Team A -3.5 backed by +1.0 pt steam.', reasonSource: 'market_movement' },
              { row: 'R3', event_id: 'nhl-2', side: 'Team C ML', reason: 'Backed by model_signal.', reasonSource: 'R3' }
            ]
          })
        )
      };
      const critic: any = {
        role: 'Risk Critic',
        modelName: 'sim-c',
        provider: 'simulated',
        run: vi.fn(async () => JSON.stringify({ pass: true, feedback: 'ok' }))
      };
      return { proposer, critic };
    };

    // shadow: runs LLM retry (2 attempts)
    process.env.SWARM_LEG_REPAIR_DET = 'shadow';
    const shadowActors = makeActors();
    const shadowRes = await new AnalysisLifecycle(shadowActors.proposer, shadowActors.critic, 2).executeAndVerify(
      { fullBoard: slate, toolResults: evidence },
      new SwarmContext(),
      'Compile 2-leg parlay',
      'Audit'
    );
    expect(shadowRes.attempts).toBe(2);
    expect(shadowActors.proposer.run).toHaveBeenCalledTimes(2);

    // apply (flag=1): drops R3, downgrades to single R1 in 1 attempt with 0 extra LLM calls
    process.env.SWARM_LEG_REPAIR_DET = '1';
    const applyActors = makeActors();
    const applyRes = await new AnalysisLifecycle(applyActors.proposer, applyActors.critic, 2).executeAndVerify(
      { fullBoard: slate, toolResults: evidence },
      new SwarmContext(),
      'Compile 2-leg parlay',
      'Audit'
    );
    expect(applyRes.attempts).toBe(1);
    expect(applyActors.proposer.run).toHaveBeenCalledTimes(1);
    expect(applyRes.success).toBe(true);
    expect(applyRes.finalProposal.picks.map((p: any) => p.row)).toEqual(['R1']);
    expect(applyRes.finalProposal.isParlay).toBe(false);
    expect(applyRes.finalProposal.downgradedToSingle).toBe(true);
  });

  it('S0b golden remains green with SWARM_LEG_REPAIR_DET off', async () => {
    delete process.env.SWARM_LEG_REPAIR_DET;
    const fixturePath = path.resolve(process.cwd(), 'src/__repro__/golden/wf-golden-parlay-001/fixture.json');
    const { result } = await runGoldenReplay(fixturePath);
    expect(result.finalAnalysis.verified).toBe(true);
    expect(result.finalAnalysis.picks).toHaveLength(2);
  });
});
