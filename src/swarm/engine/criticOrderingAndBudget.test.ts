import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runClusterPipeline } from './clusterPipeline.ts';
import { executeSwarmWorkflow } from './index.ts';
import { Agent } from '../agent.ts';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../loadBalancer.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import { clearRunDebugRecords } from './runDebugRecord.ts';
import {
  buildCriticPrompt,
  buildManagerPrompt,
  runSeatScopedSynthesis,
  collectProposedLegs,
  buildSeatScopeEventContext,
  SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION,
  SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION,
  type CriticRisksOutput,
  type ProposedLeg,
} from './seatScope.ts';

const HEADER = 'id|event|pick|mkt|line|odds|fairP|modelP|ev';
const makeRows = (count: number) =>
  Array.from({ length: count }, (_, k) => {
    const row = `R${k + 1}`;
    return `${row}|Team${k} @ Team${k + 100} 10-16 19:${String(k % 60).padStart(2, '0')}|Team${k}|ml|-|-110|0.512|0.530|1.${k % 6}`;
  });
const DATA_4 = ['Board legend: id=row id, mkt=market, fairP=no-vig probability', HEADER, ...makeRows(4)].join('\n');
const CLUSTER_BOARD = Array.from({ length: 4 }, (_, k) =>
  `event_id=evt-${k + 1} | sport=basketball_nba | Team${k} @ Team${k + 100} | commence=2026-10-16T19:00:00Z | options: R${k + 1}:ML Team${k} (-110), R${k + 1}:SPR Team${k} -2.5 (-110)`
).join('\n');

const scorecard = (seat: string, row: string) => ({
  seat,
  picks: [{ row, note: `price edge on ${row}`, win_probability: 0.58 }],
  parlay: { rows: [row], targetFit: 'in' },
  edge: 2.1,
  key_risk: 'late line movement',
  confidence: 0.61,
  status: 'ok',
});

const managerConfig = {
  id: 'manager',
  role: 'Manager Node',
  provider: 'ci-budget-manager-mock',
  apiKey: 'k',
  model: 'm',
};
const a1Config = {
  id: 'a1',
  role: 'Quant Proposer',
  provider: 'ci-budget-a1-mock',
  apiKey: 'k',
  model: 'm',
};
const a2Config = {
  id: 'a2',
  role: 'Market Proposer',
  provider: 'ci-budget-a2-mock',
  apiKey: 'k',
  model: 'm',
};
const criticConfig = {
  id: 'critic',
  role: 'Risk Critic',
  provider: 'ci-budget-critic-mock',
  apiKey: 'k',
  model: 'm',
};

function makeAgent(role: string, id: string, provider: string): Agent {
  const agent = new Agent(role, 'mock-model', provider as any, 'mock-key');
  (agent as any).id = id;
  return agent;
}

describe('critic ordering and scoped prompt budget', () => {
  beforeEach(() => {
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();
  });

  it('never issues the risk critic call before both proposer pick lists exist in adaptive scheduling', async () => {
    const order: string[] = [];
    let criticPrompt = '';
    const provider = 'mock-ordering-1';
    ProviderRegistry.register({
      providerName: provider,
      async call(options: any) {
        const role = String(options?.role || '');
        const prompt = String(options?.prompt || '');
        if (/critic/i.test(role)) {
          order.push('critic:start');
          criticPrompt = prompt;
          order.push('critic:end');
          return JSON.stringify({
            pass: true,
            criticApproved: true,
            verdict: 'approved',
            flags: [],
            vetoedLegs: [],
            vetoedClaims: [],
          });
        }
        if (/Quant/i.test(role)) {
          order.push('a1:start');
          await new Promise(r => setTimeout(r, 30));
          order.push('a1:end');
          return JSON.stringify({
            insights: ['a1'],
            anomalies: [],
            summary: 'a1',
            picks: [{ row: 'R1', side: 'Team0 ML', market: 'moneyline', price: '-110' }],
          });
        }
        order.push('a2:start');
        await new Promise(r => setTimeout(r, 10));
        order.push('a2:end');
        return JSON.stringify({
          insights: ['a2'],
          anomalies: [],
          summary: 'a2',
          picks: [{ row: 'R2', side: 'Team1 ML', market: 'moneyline', price: '-110' }],
        });
      },
    } as any);
    const a1 = makeAgent('Quant Proposer', 'a1', provider);
    const a2 = makeAgent('Market Proposer', 'a2', provider);
    const critic = makeAgent('Risk Critic', 'critic', provider);

    const context = new SwarmContext();
    await runClusterPipeline({
      task: 'Review slate',
      analysts: [a1, a2, critic],
      managerAgent: makeAgent('Manager Node', 'manager', provider),
      chunks: [CLUSTER_BOARD],
      profile: { format: 'JSON' },
      rawInput: CLUSTER_BOARD,
      historicalContext: '',
      targetAppId: 'critic-ordering-test',
      context,
      toolRegistry: new ToolRegistry(),
      params: { task: 'Review slate', data: CLUSTER_BOARD, speculativeParallel: false } as any,
      settings: {
        analystStaggerMs: 0,
        schedulingSettings: {
          enabled: true,
          strategy: 'work-stealing',
          maxConcurrency: 4,
          enableRateLimiting: false,
        },
      } as any,
      optimizationEnabled: false,
      coordinationEnabled: false,
      bypassCache: true,
    });

    const criticStart = order.indexOf('critic:start');
    expect(criticStart).toBeGreaterThan(order.indexOf('a1:end'));
    expect(criticStart).toBeGreaterThan(order.indexOf('a2:end'));
    expect(criticPrompt).toContain('R1');
    expect(criticPrompt).toContain('R2');
    expect(order.filter(item => item === 'critic:start')).toHaveLength(1);
    expect(context.events.some((ev: any) => ev.action === 'No Proposed Picks — Critic Skipped')).toBe(false);
  });

  it('tells the critic which games have no picks and which proposer returned nothing', async () => {
    const order: string[] = [];
    let criticPrompt = '';
    const provider = 'mock-ordering-2';
    ProviderRegistry.register({
      providerName: provider,
      async call(options: any) {
        const role = String(options?.role || '');
        const prompt = String(options?.prompt || '');
        if (/critic/i.test(role)) {
          order.push('critic');
          criticPrompt = prompt;
          return JSON.stringify({
            pass: true,
            criticApproved: true,
            verdict: 'approved',
            flags: [],
            vetoedLegs: [],
            vetoedClaims: [],
          });
        }
        if (/Quant/i.test(role)) {
          order.push('a1');
          return JSON.stringify({ insights: ['no edge'], anomalies: [], summary: 'No picks proposed', picks: [] });
        }
        order.push('a2');
        return JSON.stringify({
          insights: ['a2'],
          anomalies: [],
          summary: 'a2',
          picks: [{ row: 'R3', side: 'Team2 ML', market: 'moneyline', price: '-110' }],
        });
      },
    } as any);
    const a1 = makeAgent('Quant Proposer', 'a1', provider);
    const a2 = makeAgent('Market Proposer', 'a2', provider);
    const critic = makeAgent('Risk Critic', 'critic', provider);

    const context = new SwarmContext();
    await runClusterPipeline({
      task: 'Review slate',
      analysts: [a1, a2, critic],
      managerAgent: makeAgent('Manager Node', 'manager', provider),
      chunks: [CLUSTER_BOARD],
      profile: { format: 'JSON' },
      rawInput: CLUSTER_BOARD,
      historicalContext: '',
      targetAppId: 'critic-ordering-test',
      context,
      toolRegistry: new ToolRegistry(),
      params: { task: 'Review slate', data: CLUSTER_BOARD, speculativeParallel: false } as any,
      settings: {
        analystStaggerMs: 0,
        schedulingSettings: {
          enabled: true,
          strategy: 'work-stealing',
          maxConcurrency: 4,
          enableRateLimiting: false,
        },
      } as any,
      optimizationEnabled: false,
      coordinationEnabled: false,
      bypassCache: true,
    });

    expect(order.indexOf('critic')).toBeGreaterThan(order.indexOf('a1'));
    expect(order.indexOf('critic')).toBeGreaterThan(order.indexOf('a2'));
    expect(criticPrompt).toContain('R3');
    expect(criticPrompt).toMatch(/returned 0 picks|No picks proposed/i);
    expect(criticPrompt).toContain('Games with no proposed picks');
  });

  it('does not produce a blanket critic veto for the whole slate when proposers return no picks', async () => {
    vi.stubEnv('SWARM_VERDICT_V1', '0');
    let criticCalls = 0;
    let managerCalls = 0;
    ProviderRegistry.register({
      providerName: 'ci-budget-a1-mock',
      async call() {
        return JSON.stringify({ seat: 'a1', picks: [], parlay: { rows: [], targetFit: 'in' }, edge: 0, key_risk: 'none', confidence: 0.5, status: 'no_play' });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'ci-budget-a2-mock',
      async call() {
        return JSON.stringify({ seat: 'a2', picks: [], parlay: { rows: [], targetFit: 'in' }, edge: 0, key_risk: 'none', confidence: 0.5, status: 'no_play' });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'ci-budget-critic-mock',
      async call() {
        criticCalls += 1;
        return JSON.stringify({ seat: 'critic', picks: [], status: 'no_play', verdict: 'no_play', criticApproved: false, pass: false, key_risk: 'blanket veto' });
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'ci-budget-manager-mock',
      async call() {
        managerCalls += 1;
        return JSON.stringify({ seat: 'manager', picks: [], status: 'no_play', pass: true, wageringPass: true });
      },
    } as any);

    try {
      const result: any = await executeSwarmWorkflow({
        task: 'Build a 2-leg parlay from the board',
        data: DATA_4,
        forceFullSwarm: true,
        bypassCache: true,
        enableDeepAnalysis: true,
        scorecardMode: true,
        afternoonSeatScope: true,
        settings: {
          appId: `critic-no-picks-${Date.now()}-${Math.random()}`,
          agents: [managerConfig, a1Config, a2Config],
          critic: criticConfig,
        },
      } as any);

      expect(criticCalls).toBe(0);
      expect(managerCalls).toBe(0);
      expect(result.finalAnalysis.finalOutcome).not.toBe('critic_veto');
      expect(result.finalAnalysis.criticBlanketVeto).not.toBe(true);
      expect(result.finalAnalysis.reason).toMatch(/no leg was proposed/i);
      expect(result.finalAnalysis.seat_scope_metrics?.skipped).toBe('no_proposed_legs');
      expect((result.finalAnalysis.ui_title || '')).toMatch(/no play/i);
      expect((result.events || []).some((ev: any) => /blanket critic veto/i.test(String(ev.action || '')))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      clearRunDebugRecords();
    }
  });

  it('fits a 19-game board with 7 proposed picks inside the 5,600-char scoped critic budget and keeps every audited row', () => {
    const entries = Array.from({ length: 19 }, (_, k) => {
      const eventId = `evt-${k + 1}`;
      const home = `HomeTeam${k + 1}`;
      const away = `AwayTeam${k + 1}`;
      const row = `R${k + 1}`;
      const market = `[MARKET MOVEMENT: ${eventId} | spread]\nOpen: home ${home} -2.5 (-110) -> Current: home ${home} -3.5 (-110) | Delta: -1\nSteam: TOWARD home ${home} (-2.5 -> -3.5, 1.0 pts) | Divergence: none`;
      return {
        eventId,
        matchup: `${away} @ ${home}`,
        rows: `${row}:SPR ${home} -3.5 (-110)`,
        market,
        fundamentals: `Home ${home}: 8-5 net 3.2 L5 3-2 | Away ${away}: 6-7 net -1.4 L5 2-3`,
        injuries: `Health Balance: home_advantage | OUT count 1 vs 0`,
        weather: 'dome',
      } as any;
    });
    const { gameByRow, dossierByEvent } = buildSeatScopeEventContext(entries);
    const pickedRows = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];
    const scorecards = [
      {
        seat: 'a1',
        role: 'Quant Proposer',
        picks: pickedRows.slice(0, 4).map((row, i) => ({
          row,
          line: `SPR HomeTeam${i + 1} -3.5 (-110)`,
          market: 'spread',
          price: '-110',
          win_probability: 0.59 - i * 0.01,
          reason: `Long analyst reason ${i} ${'context '.repeat(20)}`.slice(0, 420),
        })),
      },
      {
        seat: 'a2',
        role: 'Market Proposer',
        picks: pickedRows.slice(4).map((row, i) => ({
          row,
          line: `SPR HomeTeam${i + 5} -3.5 (-110)`,
          market: 'spread',
          price: '-110',
          win_probability: 0.57 - i * 0.01,
          reason: `Market reason ${i} ${'movement '.repeat(20)}`.slice(0, 420),
        })),
      },
    ];
    const legs = collectProposedLegs({
      scorecards,
      citedRows: [],
      data: '',
      gameByRow,
      dossierByEvent,
    });
    expect(legs).toHaveLength(7);
    expect(legs.every(leg => leg.dossier?.keyNumbers && leg.dossier?.lineMove)).toBe(true);
    expect(legs[0]!.winProbability).toBeCloseTo(0.59, 5);
    expect(legs[0]!.codeEdge).toBeDefined();
    expect(legs[0]!.codeEv).toBeDefined();
    expect(legs[0]!.codeKelly).toBeDefined();

    const longLessons = 'Retrieved 40 relevant historical baselines from memory:\n' +
      Array.from({ length: 40 }, (_, i) => `[Baseline ${i + 1}]: Lesson ${i + 1} ${'detail '.repeat(85)}`).join('\n');
    let coreFit: any;
    let lessonFit: any;
    const prompt = buildCriticPrompt({
      legs,
      round: 1,
      lessons: longLessons,
      maxPromptChars: 5600,
      systemInstructionChars: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length,
      onCoreFit: fit => { coreFit = fit; },
      onLessonFit: fit => { lessonFit = fit; },
    });

    expect(SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length + prompt.length).toBeLessThanOrEqual(5600);
    expect(prompt.length).toBeLessThan(11175);
    for (const leg of legs as ProposedLeg[]) {
      expect(prompt).toContain(`Row ${leg.row}`);
      expect(prompt).toContain(`event_id=${leg.eventId}`);
    }
    expect(prompt).toContain('Win probability:');
    expect(prompt).toContain('Code edge:');
    expect(prompt).toContain('EV:');
    expect(prompt).toContain('Kelly:');
    expect(prompt).toContain('Key numbers:');
    expect(prompt).toContain('Line move:');
    expect(prompt).not.toContain('HomeTeam8 @ AwayTeam8');
    expect(prompt).not.toContain('event_id=evt-8');
    expect(coreFit?.tier).not.toBe('full');
    expect(coreFit?.cappedFields).toContain('keyNumbers');
    expect(lessonFit?.totalLessons).toBe(40);
    expect(lessonFit?.trimmed).toBe(true);
    expect((lessonFit?.keptLessons || 0) + (lessonFit?.droppedLessons || 0)).toBe(40);
    if ((lessonFit?.droppedLessons || 0) > 0) {
      expect(lessonFit?.droppedLessonIds?.length).toBeGreaterThan(0);
    }
  });

  it('fits a 14-leg scoped critic prompt inside the 5,600-char budget instead of throwing', () => {
    const entries = Array.from({ length: 16 }, (_, k) => {
      const eventId = `evt-${k + 1}`;
      const home = `HomeTeam${k + 1}`;
      const away = `AwayTeam${k + 1}`;
      const row = `R${k + 1}`;
      const market = `[MARKET MOVEMENT: ${eventId} | spread]\nOpen: home ${home} -2.5 (-110) -> Current: home ${home} -3.5 (-110) | Delta: -1\nSteam: TOWARD home ${home} (-2.5 -> -3.5, 1.0 pts) | Divergence: none`;
      return {
        eventId,
        matchup: `${away} @ ${home}`,
        rows: `${row}:SPR ${home} -3.5 (-110)`,
        market,
        fundamentals: `Home ${home}: 8-5 net 3.2 L5 3-2 | Away ${away}: 6-7 net -1.4 L5 2-3`,
        injuries: `Health Balance: home_advantage | OUT count 1 vs 0`,
        weather: 'dome',
      } as any;
    });
    const { gameByRow, dossierByEvent } = buildSeatScopeEventContext(entries);
    const pickedRows = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14'];
    const makePicks = (rows: string[], prefix: string) => rows.map((row, i) => ({
      row,
      line: `SPR HomeTeam${i + 1} -3.5 (-110)`,
      market: 'spread',
      price: '-110',
      win_probability: 0.59 - i * 0.01,
      reason: `${prefix} reason ${i} ${'context '.repeat(20)}`.slice(0, 420),
    }));
    const legs = collectProposedLegs({
      scorecards: [
        { seat: 'a1', role: 'Quant Proposer', picks: makePicks(pickedRows.slice(0, 6), 'Long analyst') },
        { seat: 'a2', role: 'Market Proposer', picks: makePicks(pickedRows.slice(6), 'Market') },
      ],
      citedRows: [],
      data: '',
      gameByRow,
      dossierByEvent,
    });
    expect(legs).toHaveLength(14);
    let coreFit: any;
    const prompt = buildCriticPrompt({
      legs,
      round: 1,
      maxPromptChars: 5600,
      systemInstructionChars: SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length,
      onCoreFit: fit => { coreFit = fit; },
    });
    expect(SEAT_SCOPE_CRITIC_SYSTEM_INSTRUCTION.length + prompt.length).toBeLessThanOrEqual(5600);
    for (const leg of legs as ProposedLeg[]) {
      expect(prompt).toContain(`Row ${leg.row}`);
      expect(prompt).toContain(`event_id=${leg.eventId}`);
    }
    expect(coreFit?.tier).toBe('minimal');
    expect(coreFit?.cappedFields).toContain('keyNumbers');
  });

  it('fits a 14-leg scoped manager prompt with critic risks inside the 5,600-char budget', () => {
    const entries = Array.from({ length: 16 }, (_, k) => {
      const eventId = `evt-${k + 1}`;
      const home = `HomeTeam${k + 1}`;
      const away = `AwayTeam${k + 1}`;
      const row = `R${k + 1}`;
      return {
        eventId,
        matchup: `${away} @ ${home}`,
        rows: `${row}:SPR ${home} -3.5 (-110)`,
        market: `[MARKET MOVEMENT: ${eventId} | spread]\nOpen: home ${home} -2.5 (-110) -> Current: home ${home} -3.5 (-110) | Delta: -1\nSteam: TOWARD home ${home} (-2.5 -> -3.5, 1.0 pts) | Divergence: none`,
        fundamentals: `Home ${home}: 8-5 net 3.2 L5 3-2 | Away ${away}: 6-7 net -1.4 L5 2-3`,
        injuries: `Health Balance: home_advantage | OUT count 1 vs 0`,
        weather: 'dome',
      } as any;
    });
    const { gameByRow, dossierByEvent } = buildSeatScopeEventContext(entries);
    const pickedRows = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14'];
    const makePicks = (rows: string[], prefix: string) => rows.map((row, i) => ({
      row,
      line: `SPR HomeTeam${i + 1} -3.5 (-110)`,
      market: 'spread',
      price: '-110',
      win_probability: 0.59 - i * 0.01,
      reason: `${prefix} reason ${i} ${'context '.repeat(20)}`.slice(0, 420),
    }));
    const legs = collectProposedLegs({
      scorecards: [
        { seat: 'a1', role: 'Quant Proposer', picks: makePicks(pickedRows.slice(0, 6), 'Long analyst') },
        { seat: 'a2', role: 'Market Proposer', picks: makePicks(pickedRows.slice(6), 'Market') },
      ],
      citedRows: [],
      data: '',
      gameByRow,
      dossierByEvent,
    });
    const critic: CriticRisksOutput = {
      seat: 'critic',
      legs: (legs as ProposedLeg[]).map(leg => ({
        legId: leg.legId,
        row: leg.row,
        severity: 'high',
        risks: [{ risk: `Spread can move against ${leg.row} late`, severity: 'high', whyLegMayFail: 'Late injury news and line movement can flip the cover.' }],
      })),
    };
    const prompt = buildManagerPrompt({
      legs: legs as ProposedLeg[],
      critic,
      targetLegs: 3,
      constraints: ['Requested parlay scope: 3 legs.', 'Same-game legs not allowed.', 'Parlay allowed.', 'Only use legs from the supplied board rows.'],
      round: 1,
      maxPromptChars: 5600,
      systemInstructionChars: SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length,
    });
    expect(SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length + prompt.length).toBeLessThanOrEqual(5600);
    for (const leg of legs as ProposedLeg[]) {
      expect(prompt).toContain(`Row ${leg.row}`);
      expect(prompt).toContain(`event_id=${leg.eventId}`);
    }
    expect(prompt).toContain('Critic: HIGH risk');
  });

  it('wires the manager prompt budget into seat-scoped synthesis so manager is called with large critic risks', async () => {
    const legs: ProposedLeg[] = Array.from({ length: 14 }, (_, k) => ({
      legId: `L${k + 1}`,
      row: `R${k + 1}`,
      eventId: `evt-${k + 1}`,
      game: `AwayTeam${k + 1} @ HomeTeam${k + 1}`,
      market: 'spread',
      selection: `SPR HomeTeam${k + 1} -3.5 (-110)`,
      price: '-110',
      analystSeat: k < 6 ? 'a1' : 'a2',
      analystRole: k < 6 ? 'Quant Proposer' : 'Market Proposer',
      reason: `Long analyst reason ${k} ${'context '.repeat(25)}`.slice(0, 420),
      dossier: {
        keyNumbers: `Market: open home HomeTeam${k + 1} -2.5 (-110) -> current home HomeTeam${k + 1} -3.5 (-110) (move -1) | Steam: TOWARD home ${'detail '.repeat(10)}`,
        form: `Home HomeTeam${k + 1}: 8-5 net 3.2 L5 3-2 | Away AwayTeam${k + 1}: 6-7 net -1.4 L5 2-3`,
        injuries: 'Health Balance: home_advantage | OUT count 1 vs 0',
        lineMove: 'Steam: TOWARD home -2.5 -> -3.5 | AGAINST away +2.5 -> +3.5',
        dataGaps: 'none reported',
      },
      winProbability: 0.59,
    }));
    const hugeRisk = 'This is a very long critic risk explanation '.repeat(8);
    const criticResponse = JSON.stringify({
      seat: 'critic',
      legs: legs.map(leg => ({
        legId: leg.legId,
        row: leg.row,
        severity: 'high',
        risks: [
          { risk: hugeRisk, severity: 'high', whyLegMayFail: hugeRisk },
          { risk: hugeRisk, severity: 'medium', whyLegMayFail: hugeRisk },
          { risk: hugeRisk, severity: 'low', whyLegMayFail: hugeRisk },
        ],
      })),
    });
    const managerResponse = JSON.stringify({
      seat: 'manager',
      targetLegs: 3,
      decisions: legs.map((leg, i) => i < 3
        ? { legId: leg.legId, row: leg.row, decision: 'accept', reason: 'Best leg.', riskAcceptanceReason: 'Risk is priced in.' }
        : { legId: leg.legId, row: leg.row, decision: 'decline', reason: 'Not needed for scope.' }),
      parlay: { legIds: ['L1', 'L2', 'L3'], reason: 'Best three legs.', riskAcceptanceReason: 'High risk is priced in.' },
      needsSecondRound: false,
      managerBrief: 'Take the best three.',
    });
    let managerCalls = 0;
    let managerPrompt = '';
    const result = await runSeatScopedSynthesis({
      targetLegs: 3,
      constraints: ['Requested parlay scope: 3 legs.', 'Same-game legs not allowed.', 'Parlay allowed.', 'Only use legs from the supplied board rows.'],
      round1Legs: legs,
      criticPromptMaxChars: 5600,
      managerPromptMaxChars: 5600,
      runSeat: async (args) => {
        if (args.seat === 'critic') return criticResponse;
        managerCalls++;
        managerPrompt = args.prompt;
        return managerResponse;
      },
      latestPriceForRow: () => '-110',
    });
    expect(managerCalls).toBe(1);
    expect(SEAT_SCOPE_MANAGER_SYSTEM_INSTRUCTION.length + managerPrompt.length).toBeLessThanOrEqual(5600);
    expect(result.criticRisks?.legs).toHaveLength(14);
    expect(result.finalAnalysis.picks.map((p: any) => p.leg_id)).toEqual(['L1', 'L2', 'L3']);
  });
});
