import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProviderRegistry } from '../../src/swarm/providers/registry.ts';
import { globalProviderLimiter } from '../../src/swarm/providers/limiter.ts';
import {
  globalTokenBudgetManager,
  globalSpecialistProfiler,
  globalNodeCapacityManager,
} from '../../src/swarm/loadBalancer.ts';
import { getSeatFitBounds, seatContentFits } from '../../src/swarm/promptFitPolicy.ts';
import { parseGameHeaders } from '../../src/swarm/context/gameHeaders.ts';
import { adaptShadowSnapshot } from './adapter.ts';
import { buildProposerSeatPrompt } from './prompts.ts';
import { fitProposerSeatContent } from './seatContent.ts';
import { runShadowSwarm } from './run.ts';

const A1_CARD = {
  seat: 'a1',
  picks: [{ row: 'R1', note: 'home form edge' }],
  parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
  edge: 2.4,
  key_risk: 'late line move',
  confidence: 0.61,
  status: 'ok',
};
const A2_CARD = {
  seat: 'a2',
  picks: [{ row: 'R4', note: 'market steam edge' }],
  parlay: { rows: ['R1', 'R4'], targetFit: 'in' },
  edge: 1.7,
  key_risk: 'weather risk',
  confidence: 0.56,
  status: 'ok',
};
const CRITIC_CARD = {
  seat: 'critic',
  verdicts: [
    { row: 'R1', verdict: 'approve', note: 'clean leg; injury risk' },
    { row: 'R4', verdict: 'approve', note: 'line value; weather risk' },
  ],
};
const MANAGER_CARD = {
  ui_title: 'Shadow card',
  summary: 'R1 is the cleanest leg.',
  picks: [{ row: 'R1' }],
  wageringPass: false,
  criticApproved: true,
  scorecards: [],
  components: [],
};

function buildFourGameData(padPerGame: number, lastExtra: number): string {
  const headers: string[] = [];
  const intel: string[] = [];
  const injuries: string[] = [];
  const dossiers: string[] = [];
  let nextRow = 1;
  for (let i = 0; i < 4; i++) {
    const eventId = `nba-${40190000 + i}`;
    const sport = 'basketball_nba';
    const opts: string[] = [];
    const rows: string[] = [];
    for (let k = 0; k < 6; k++) {
      const rowId = `R${nextRow++}`;
      opts.push(
        `${rowId} ${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ${k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : 'U 221.5 (-110)'}`,
      );
      rows.push(
        `${rowId}:${k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT'} Team ${i} ${k === 0 ? '-3.5' : k === 1 ? '+3.5' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5' : 'U 221.5'}`,
      );
    }
    const pad = ` roster form detail`.repeat(Math.ceil(padPerGame / 19)).slice(0, padPerGame)
      + (i === 3 ? 'y'.repeat(lastExtra) : '');
    headers.push(
      `event_id=${eventId} | sport=${sport} | Away Team ${i} @ Home Team ${i} | commence=2026-12-19T19:${String(i).padStart(2, '0')}:00.000Z | options: ${opts.join(', ')}`,
    );
    intel.push(
      `Matchup: Away Team ${i} @ Home Team ${i} [${sport}, ${eventId}, 2026-12-19T19:00:00.000Z]\n` +
      `Home (Home Team ${i}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin +9.2 | L5: 4-1\n` +
      `Away (Away Team ${i}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4\n` +
      `H2H (2): 2025-01-08 HOME 75-68 AWAY | 2024-02-03 AWAY 70-66 HOME\n` +
      `Venue: Arena ${i}\nWeather: indoor venue (weather not applicable)`,
    );
    injuries.push(
      `[${eventId}] Away Team ${i} @ Home Team ${i}: Home: J. Smith (questionable, ankle) | Away: M. Jones (out, knee) | Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage`,
    );
    dossiers.push(
      `=== GAME DOSSIER: ${eventId} ===\n` +
      `Rows: ${rows.join(' | ')}\nNeutral site: false\nSite type: home\nVenue: Arena ${i}\n` +
      `Fundamentals: Home (Home Team ${i}): W-L 8-2 | PF/PA 118.0/109.0 | Net Margin 9.2 | L5: 4-1 | Away (Away Team ${i}): W-L 2-8 | PF/PA 109.0/118.0 | Net Margin -9.2 | L5: 1-4 | H2H: unavailable | Form notes:${pad}\n` +
      `Injuries: Summary: Home (0 OUT, 1 Q) vs Away (1 OUT, 0 Q) | Health Balance: home_advantage\n` +
      `Market: ML Home Team ${i}(-165) / Away Team ${i}(+140) | SPR Home Team ${i} -3.5(-110) / Away Team ${i} +3.5(-110) | TOT O 221.5(-110) / U 221.5(-110) | Line history: 1 snapshot, no movement data | Steam: neutral (0 pts) | Divergence: none | as of 2026-12-19T17:00:00.000Z\n` +
      `Weather: indoor venue (weather not applicable)\nGaps:`,
    );
  }
  return [
    '=== COMPACT SLATE ===', ...headers, '',
    '=== MATCHUP & ENVIRONMENTAL INTEL ===', intel.join('\n\n'), '',
    '=== CRITICAL INJURIES & SCRATCHES ===', injuries.join('\n'), '',
    ...dossiers,
  ].join('\n');
}

function makeRequest(padPerGame: number, lastExtra: number, agents?: any[]): Record<string, any> {
  return {
    task: `Analyze today's full 4-game slate and build the best parlay using only the slate rows.`,
    eventIds: [],
    data: buildFourGameData(padPerGame, lastExtra),
    scorecardMode: true,
    settings: {
      ...(agents ? { agents } : {}),
      disableFallback: false,
    },
  };
}

const SIGNALS = [
  { id: 'a1', role: 'Quant Proposer', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
  { id: 'a2', role: 'Market Proposer', provider: 'groq', model: 'openai/gpt-oss-120b' },
  { id: 'critic', role: 'Risk Critic', provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
  { id: 'manager', role: 'GodView Compiler', provider: 'gemini', model: 'gemini-3.5-flash-lite' },
];

beforeEach(() => {
  vi.stubEnv('GEMINI_API_KEY', 'test-gemini');
  vi.stubEnv('GROQ_API_KEY', 'test-groq');
  vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-v1-test-openrouter');
  vi.stubEnv('MISTRAL_API_KEY', '');
  vi.stubEnv('NVIDIA_API_KEY', '');
  vi.stubEnv('COHERE_API_KEY', '');
  vi.stubEnv('CLOUDFLARE_API_TOKEN', '');
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', '');
  globalProviderLimiter.reset();
  globalTokenBudgetManager.reset();
  globalSpecialistProfiler.reset();
  globalNodeCapacityManager.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  globalProviderLimiter.reset();
  globalTokenBudgetManager.reset();
});

describe('page size follows the primary profile, not a smaller fallback', () => {
  it('keeps a 29,202-char 4-game board on the large primary with a Groq fallback in the chain', () => {
    // Base 4-game raw prompt is 14,269 chars; pad adds " | Form notes:" (14) + pad per game.
    const snapshot = adaptShadowSnapshot(makeRequest(3719, 1, SIGNALS));
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role);
    expect(raw.systemInstruction.length + raw.prompt.length).toBe(29202);
    expect(parseGameHeaders(snapshot.data, undefined)).toHaveLength(4);

    const providers = [
      { provider: 'gemini', model: 'gemini-3.5-flash-lite' },
      { provider: 'openrouter', model: 'nvidia/nemotron-3.5-lightning:free' },
      { provider: 'groq', model: 'openai/gpt-oss-120b' },
    ];
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      providers,
      raw,
    });
    expect(fit.fits).toBe(true);
    const primary = getSeatFitBounds('gemini', 'gemini-3.5-flash-lite', 'analyst');
    expect(fit.bounds.maxPromptChars).toBe(primary.maxPromptChars);
    for (const page of fit.pages) {
      expect(seatContentFits(page.systemInstruction, page.prompt, primary)).toBe(true);
      expect(page.systemInstruction.length + page.prompt.length).toBeLessThanOrEqual(primary.maxPromptChars);
      expect(page.systemInstruction.length + page.prompt.length).toBeGreaterThan(8000);
    }
    const joined = fit.pages.map((page) => page.prompt).join('\n');
    for (const header of parseGameHeaders(snapshot.data, undefined)) {
      expect(joined.split(`event_id=${header.eventId}`).length - 1).toBe(1);
    }
    for (let row = 1; row <= 24; row += 1) {
      expect(joined).toMatch(new RegExp(`\\bR${row}\\b`));
    }
  });

  it('does not lock all_providers_exhausted with an unfit over-cap page on a 4-game board', async () => {
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const agents = SIGNALS.map((agent) => agent.id === 'a2'
      ? { ...agent, provider: 'gemini', model: 'gemini-3.5-flash-lite', fallbackProviders: [{ provider: 'groq', model: 'openai/gpt-oss-120b' }] }
      : agent);
    const calls: Array<{ provider: string; role: string; chars: number }> = [];
    ProviderRegistry.register({
      providerName: 'gemini',
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({ provider: 'gemini', role, chars: String(options.systemInstruction || '').length + String(options.prompt || '').length });
        if (/quant/i.test(role)) return JSON.stringify(A1_CARD);
        if (/market/i.test(role)) {
          throw Object.assign(new Error('Service Unavailable'), { status: 503 });
        }
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'groq',
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({ provider: 'groq', role, chars: String(options.systemInstruction || '').length + String(options.prompt || '').length });
        if (/market/i.test(role)) return JSON.stringify(A2_CARD);
        if (/critic|risk/i.test(role)) return JSON.stringify(CRITIC_CARD);
        return JSON.stringify(MANAGER_CARD);
      },
    } as any);
    ProviderRegistry.register({
      providerName: 'openrouter',
      async call(options: any) {
        const role = String(options.role || '');
        calls.push({ provider: 'openrouter', role, chars: String(options.systemInstruction || '').length + String(options.prompt || '').length });
        if (/critic|risk/i.test(role)) return JSON.stringify(CRITIC_CARD);
        return JSON.stringify(A2_CARD);
      },
    } as any);

    const snapshot = adaptShadowSnapshot(makeRequest(3719, 1, agents));
    const report = await runShadowSwarm(snapshot, {
      timeoutMs: 15000,
      runId: 'page-size-chain-unfit-overcap',
      now: new Date('2026-12-19T17:00:00.000Z'),
      slateDate: '2026-12-19',
    });
    const a2 = report.seats.find((seat) => seat.seat === 'a2')!;
    expect(a2.status).toBe('ok');
    expect(a2.provider).toBe('groq');
    expect(a2.errorCode).toBeUndefined();
    expect(a2.providerFailures?.some((failure) => failure.kind === 'unfit')).toBeFalsy();
    expect(report.errors.some((entry) => /all_providers_exhausted|provider_unfit/i.test(entry.message))).toBe(false);
    const groqMarketCalls = calls.filter((call) => call.provider === 'groq' && /market/i.test(call.role));
    expect(groqMarketCalls.length).toBeGreaterThan(0);
    expect(groqMarketCalls.every((call) => call.chars <= 8000)).toBe(true);
  });

  it('trims only the lessons section on a huge lesson block and keeps all games and rows', async () => {
    vi.spyOn(globalProviderLimiter, 'budgetWaitMs').mockReturnValue(0);
    vi.spyOn(globalProviderLimiter, 'exceedsTokenBudgetCapacity').mockReturnValue(false);
    const hugeBlock = `Jarvis Shadow Lessons (huge test)\nRules:\n- [RULE-HUGE] ${'x'.repeat(12000)}`;
    const snapshot = adaptShadowSnapshot(makeRequest(3719, 1, SIGNALS));
    const role = 'Market Proposer';
    const raw = buildProposerSeatPrompt(snapshot, 'a2', role, undefined, hugeBlock);
    const fit = fitProposerSeatContent({
      snapshot,
      seat: 'a2',
      role,
      lessonsBlock: hugeBlock,
      provider: 'groq',
      model: 'openai/gpt-120b',
      raw,
    });
    expect(fit.fits).toBe(true);
    expect(fit.fit.droppedBlocks).toContain('lessons');
    const joined = fit.pages.map((page) => page.prompt).join('\n');
    expect(joined).not.toContain('RULE-HUGE');
    for (const header of parseGameHeaders(snapshot.data, undefined)) {
      expect(joined.split(`event_id=${header.eventId}`).length - 1).toBe(1);
    }
    for (let row = 1; row <= 24; row += 1) {
      expect(joined).toMatch(new RegExp(`\\bR${row}\\b`));
    }
  });
});
