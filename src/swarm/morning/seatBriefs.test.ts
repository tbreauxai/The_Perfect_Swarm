import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  buildMorningSeatBrief,
  JUDGE_MANAGER_INSTRUCTION,
  JUDGE_MANAGER_INSTRUCTION_V2,
  morningSeatSystemPrompts
} from './judgePrompt.ts';
import {
  MORNING_CRITIC_VERDICT_SYSTEM_INSTRUCTION,
  MORNING_VERIFICATION_CRITIC_SYSTEM_INSTRUCTION
} from '../engine/constants.ts';
import { runMorningSlate, resetMorningSingleFlight } from './index.ts';
import { ProviderRegistry } from '../providers/registry.ts';
import { globalSemanticCache } from '../cache.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager
} from '../loadBalancer.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';

const ALL_KEYS = {
  GEMINI_API_KEY: 'g-key',
  GROQ_API_KEY: 'gsk-key',
  OPENROUTER_API_KEY: 'sk-or-v1-key',
  MISTRAL_API_KEY: 'm-key'
};

const espnEvent = (id: string) => ({
  id,
  date: '2026-10-18T17:00:00Z',
  competitions: [
    {
      competitors: [
        { homeAway: 'home', team: { displayName: 'Kansas City Chiefs' } },
        { homeAway: 'away', team: { displayName: 'Denver Broncos' } }
      ],
      odds: [{ details: 'KC -6.5', spread: -6.5, overUnder: 44.5 }]
    }
  ]
});

function slateFetch(events: any[]): typeof fetch {
  return vi.fn().mockImplementation(async (url: string) => {
    if (String(url).includes('/sports/football/nfl/')) {
      return new Response(JSON.stringify({ events }), { status: 200 });
    }
    return new Response(JSON.stringify({ events: [] }), { status: 200 });
  }) as any;
}

beforeEach(() => {
  resetMorningSingleFlight();
});

afterEach(() => {
  resetMorningSingleFlight();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  globalProviderLimiter.reset();
});

describe('AG3 morning seat role briefs', () => {
  it('builds concrete Quant and Market briefs with different role instructions', () => {
    const quant = buildMorningSeatBrief('Quant Proposer');
    const market = buildMorningSeatBrief('Market Proposer');

    expect(quant).not.toBe(market);
    expect(quant).toContain('ROLE: Quant Proposer (seat a1)');
    expect(quant).toContain('LOOK FOR:');
    expect(quant).toContain('EVIDENCE YOU MUST USE:');
    expect(quant).toContain('DO NOT REPEAT:');
    expect(quant).toContain('OUTPUT MUST CONTAIN:');
    expect(quant).toContain('get_matchup_fundamentals');
    expect(quant).toContain('get_player_prop_splits');
    expect(quant).toContain("Market Proposer's steam");
    expect(quant).not.toContain('get_market_movement');

    expect(market).toContain('ROLE: Market Proposer (seat a2)');
    expect(market).toContain('LOOK FOR:');
    expect(market).toContain('EVIDENCE YOU MUST USE:');
    expect(market).toContain('DO NOT REPEAT:');
    expect(market).toContain('OUTPUT MUST CONTAIN:');
    expect(market).toContain('get_market_movement');
    expect(market).toContain("Quant Proposer's form");
    expect(market).not.toContain('get_matchup_fundamentals');
  });

  it('uses the v2 projection contract and lists factor ids only when factors are on', () => {
    const v2 = buildMorningSeatBrief('Quant Proposer', { v2: true });
    expect(v2).toContain('projMargin');
    expect(v2).toContain('projTotal');
    expect(v2).toContain('No probabilities, fair lines, odds or stakes');
    expect(v2).not.toContain('winProbHome');
    expect(v2).not.toContain(' Optional "factors"');

    const v2Factors = buildMorningSeatBrief('Quant Proposer', { v2: true, factors: true });
    expect(v2Factors).toContain('Optional "factors"');
    expect(v2Factors).toContain('inj_qb_out');
  });

  it('AG4 keeps each rule once and carries no dead parlay or Pillar 3 rules', () => {
    for (const role of ['Quant Proposer', 'Market Proposer'] as const) {
      for (const opts of [{}, { v2: true }, { v2: true, factors: true }]) {
        const brief = buildMorningSeatBrief(role, opts);
        expect(brief.match(/JSON only/g)).toHaveLength(1);
        expect(brief.match(/uncertain_questionable/g)).toHaveLength(1);
        expect(brief.match(/Never flip a team or spread sign/g)).toHaveLength(1);
        expect(brief).not.toMatch(/Pillar 3|parlay|COMPACT SLATE|model_signal|R#\d+/i);
      }
    }
    const quant = buildMorningSeatBrief('Quant Proposer');
    expect(quant.match(/never invent a number, injury, or line/gi)).toHaveLength(1);
    expect(quant.match(/when Health Balance is symmetric/gi)).toHaveLength(1);
    const market = buildMorningSeatBrief('Market Proposer');
    expect(market.match(/never invent a number, injury, or line/gi)).toHaveLength(1);
    expect(market).not.toContain('When Health Balance is symmetric');
  });

  it('AG4 manager prompts have no dead references or duplicate JSON output rules', () => {
    for (const range of [
      'NFL 30-65',
      'NCAAF 30-80',
      'NBA 190-260',
      'NCAAB 110-180',
      'WNBA 130-190',
      'MLB 5-14',
      'NCAA baseball 5-18',
      'NHL 4-8'
    ]) {
      expect(JUDGE_MANAGER_INSTRUCTION).toContain(range);
    }
    expect(JUDGE_MANAGER_INSTRUCTION).not.toContain('sport range in prompt rule 3');
    expect(JUDGE_MANAGER_INSTRUCTION.match(/STRICT JSON ONLY/g)).toHaveLength(1);
    expect(JUDGE_MANAGER_INSTRUCTION.match(/no text outside the JSON/g)).toHaveLength(1);
    expect(JUDGE_MANAGER_INSTRUCTION_V2.match(/No other keys/g)).toHaveLength(1);
    expect(JUDGE_MANAGER_INSTRUCTION_V2).not.toContain('No text outside the JSON');
  });

  it('AG4 morning critic prompts have no dead pick/row rules or stale v1-only fields', () => {
    for (const prompt of [MORNING_CRITIC_VERDICT_SYSTEM_INSTRUCTION, MORNING_VERIFICATION_CRITIC_SYSTEM_INSTRUCTION]) {
      expect(prompt).toContain('uncertain_questionable');
      expect(prompt).not.toMatch(/Pillar 3|parlay|COMPACT SLATE|model_signal|evSource|R#\d+|sportsbook leg/i);
      expect(prompt).not.toMatch(/winProbHome|fairSpread|likelyWinner/);
    }
    expect(MORNING_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('Swarm Risk Critic');
    expect(MORNING_CRITIC_VERDICT_SYSTEM_INSTRUCTION).toContain('Steam: neutral (0 pts)');
  });

  it('maps both ids and roles to the same seat brief and keeps the two roles distinct', () => {
    const prompts = morningSeatSystemPrompts();
    expect(prompts.a1).toBe(prompts['Quant Proposer']);
    expect(prompts.a2).toBe(prompts['Market Proposer']);
    expect(prompts.a1).not.toBe(prompts.a2);
    expect(prompts.a1).toContain('ROLE: Quant Proposer');
    expect(prompts.a2).toContain('ROLE: Market Proposer');
  });

  it('passes distinct role briefs as seat system prompts in the morning workflow request', async () => {
    const executeWorkflowFn = vi.fn(async (_params: any) => ({
      workflowId: 'wf-ag3',
      finalAnalysis: JSON.stringify({
        likelyWinner: 'Kansas City Chiefs',
        winProbHome: 0.6,
        winProbAway: 0.4,
        fairSpread: -6,
        fairTotal: 44,
        totalLean: 'none',
        arguments: []
      })
    }));

    const result = await runMorningSlate({
      dateInput: '2026-10-18',
      env: { GEMINI_API_KEY: 'test-key', GROQ_API_KEY: 'groq-key' },
      fetchFn: slateFetch([espnEvent('g1')]),
      executeWorkflowFn: executeWorkflowFn as any
    });

    expect(result.judged).toBe(1);
    const params = executeWorkflowFn.mock.calls[0]?.[0] as any;
    const prompts = params.settings.systemPrompts;
    expect(prompts.a1).toBe(prompts['Quant Proposer']);
    expect(prompts.a2).toBe(prompts['Market Proposer']);
    expect(prompts.a1).not.toBe(prompts.a2);
    expect(prompts.a1).toContain('ROLE: Quant Proposer');
    expect(prompts.a2).toContain('ROLE: Market Proposer');
    expect(prompts.manager).toBe(params.settings.managerInstruction);
  });

  it('delivers different role instructions to the Quant and Market seats', async () => {
    const seatCalls: Array<{ provider: string; system: string; prompt: string }> = [];

    for (const k of [
      'GEMINI_API_KEY',
      'GROQ_API_KEY',
      'OPENROUTER_API_KEY',
      'MISTRAL_API_KEY',
      'CLOUDFLARE_API_TOKEN',
      'CLOUDFLARE_ACCOUNT_ID',
      'NVIDIA_API_KEY'
    ]) {
      vi.stubEnv(k, '');
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        throw new Error(`unexpected network call in test: ${url}`);
      })
    );

    ProviderRegistry.list();
    for (const providerName of ['gemini', 'groq', 'openrouter', 'mistral']) {
      ProviderRegistry.register({
        providerName,
        async call(o: any) {
          const sys = String(o.systemInstruction || '');
          seatCalls.push({
            provider: providerName,
            system: sys,
            prompt: String(o.prompt || '')
          });
          if (sys.includes('ROLE: Quant Proposer') || sys.includes('ROLE: Market Proposer')) {
            return JSON.stringify({
              side: 'home',
              winProbHome: 0.6,
              fairSpread: -6,
              fairTotal: 44,
              totalLean: 'none',
              summary: 'Lean home.',
              insights: ['Rested home side.'],
              anomalies: []
            });
          }
          if (sys.includes('Morning Swarm Judge')) {
            return JSON.stringify({
              likelyWinner: 'Kansas City Chiefs',
              winProbHome: 0.66,
              winProbAway: 0.34,
              fairSpread: -6,
              fairTotal: 44,
              totalLean: 'none',
              arguments: [],
              invalidationConditions: []
            });
          }
          return JSON.stringify({
            insights: ['KC rested'],
            anomalies: [],
            summary: 'lean KC'
          });
        }
      } as any);
    }
    globalSemanticCache.clear();
    globalTokenBudgetManager.reset();
    globalSpecialistProfiler.reset();
    globalNodeCapacityManager.reset();
    globalProviderLimiter.reset();

    const result = await runMorningSlate({
      dateInput: '2026-10-18',
      env: { ...ALL_KEYS },
      fetchFn: slateFetch([espnEvent('g1')])
    });

    expect(result.judged).toBe(1);
    const quantCall = seatCalls.find((c) => c.system.includes('ROLE: Quant Proposer'));
    const marketCall = seatCalls.find((c) => c.system.includes('ROLE: Market Proposer'));
    expect(quantCall).toBeDefined();
    expect(marketCall).toBeDefined();
    expect(quantCall!.system).not.toBe(marketCall!.system);
    expect(quantCall!.system).toContain('get_matchup_fundamentals');
    expect(quantCall!.system).toContain('get_player_prop_splits');
    expect(quantCall!.system).not.toContain('get_market_movement');
    expect(marketCall!.system).toContain('get_market_movement');
    expect(marketCall!.system).not.toContain('get_matchup_fundamentals');
    expect(quantCall!.system).not.toContain('SPECIALIST PERSONA');
    expect(marketCall!.system).not.toContain('SPECIALIST PERSONA');

    const criticCall = seatCalls.find((c) => c.system.includes('Swarm Risk Critic'));
    const managerCall = seatCalls.find((c) => c.system.includes('Morning Swarm Judge'));
    expect(criticCall).toBeDefined();
    expect(managerCall).toBeDefined();
    expect(criticCall!.system).toBe(MORNING_CRITIC_VERDICT_SYSTEM_INSTRUCTION);
    expect(criticCall!.system).not.toContain('SPECIALIST PERSONA');
    expect(criticCall!.system).not.toMatch(/Pillar 3|COMPACT SLATE|model_signal|R#\d+/i);
    expect(criticCall!.prompt).toContain('Specialist seat readings to audit:');
    expect(criticCall!.prompt).not.toContain('No picks were proposed');
    expect(criticCall!.prompt).not.toContain('Proposed Picks From Specialist Seats');
    expect(criticCall!.prompt).not.toContain('R#');

    expect(quantCall!.prompt).not.toContain('Role Emphasis');
    expect(marketCall!.prompt).not.toContain('Role Emphasis');
    expect(quantCall!.prompt).not.toContain('Hard distinct-game rule');
    expect(marketCall!.prompt).not.toContain('Hard distinct-game rule');
    expect(quantCall!.system.match(/uncertain_questionable/g)).toHaveLength(1);
    expect(marketCall!.system.match(/uncertain_questionable/g)).toHaveLength(1);

    expect(managerCall!.system).toBe(JUDGE_MANAGER_INSTRUCTION);
    expect(managerCall!.prompt).not.toMatch(/multi-pillar confluence|prefer unconflicted legs|forcing low-conviction picks/i);
    expect(managerCall!.prompt).not.toContain('Only recommend picks from covered games');
  });
});
