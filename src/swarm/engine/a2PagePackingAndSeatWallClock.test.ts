import { describe, it, expect, vi, afterEach } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { seatBudget } from '../promptFitPolicy.ts';
import { LimiterSkipError } from '../providers/limiter.ts';
import { getSeatTargetParkReason } from '../seatChainPolicy.ts';
import { createAnalystExecutor, SEAT_WALL_CLOCK_BUDGET_MS } from './analystExecution.ts';
import { MARKET_NVIDIA_SEAT_DEADLINE_MS, QUANT_NVIDIA_SEAT_DEADLINE_MS } from '../providers/profiles/registry.ts';
import type { UnifiedGameDossierEntry, UnifiedSlateDossier } from './unifiedDossier.ts';

function buildRichFourGameFixture(gameCount: number) {
  let nextRow = 1;
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const allEventIds: string[] = [];
  const allRowIds: string[] = [];
  for (let i = 0; i < gameCount; i++) {
    const eventId = `nba-${40190000 + i}`;
    allEventIds.push(eventId);
    const opts: string[] = [];
    const dossierRows: string[] = [];
    for (let k = 0; k < 16; k++) {
      const rowId = `R${nextRow++}`;
      allRowIds.push(rowId);
      const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : k < 6 ? 'TOT' : k < 8 ? 'TEAMTOT' : k < 10 ? '1H' : k < 12 ? '2H' : k < 14 ? 'Q1' : 'Q2';
      const line = k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : k === 5 ? 'U 221.5 (-110)' : k === 6 ? 'O 112.5 (-110)' : k === 7 ? 'U 112.5 (-110)' : k === 8 ? 'O 110.5 (-110)' : k === 9 ? 'U 110.5 (-110)' : k === 10 ? 'O 111.5 (-110)' : k === 11 ? 'U 111.5 (-110)' : k === 12 ? 'O 56.5 (-110)' : k === 13 ? 'U 56.5 (-110)' : k === 14 ? 'O 55.5 (-110)' : 'U 55.5 (-110)';
      opts.push(`${rowId} ${market} ${side} ${line}`);
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    headers.push(`event_id=${eventId} | sport=basketball_nba | Away Team ${i} @ Home Team ${i} | commence=2026-12-16T02:${String(i % 60).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`);
    entries.push({
      eventId,
      matchup: `Away Team ${i} @ Home Team ${i}`,
      sport: 'basketball_nba',
      rows: dossierRows.join(' | '),
      fundamentals: `Home (H${i}): W-L 8-2 | PF/PA 118.0 / 109.0 | Net Margin 9.2 | L5: 4-1 WWWLW | Home splits: 6-1 home, 5-3 vs conference | Away (A${i}): W-L 2-8 | PF/PA 109.0 / 118.0 | Net Margin -9.2 | L5: 1-4 LLLWL | Away splits: 1-6 road, 2-5 vs conference | Pace 99.4 | Rest: home 2 days, away 1 day | Home vs top-10 defense: 112.0 PPG | Away vs top-10 defense: 103.4 PPG | Bench net rating: home +4.1, away -6.2 | Clutch net rating: home +11.0, away -4.8 | Turnover differential: home +2.1, away -1.7`,
      injuries: `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (3 OUT, 0 Q) | Health Balance: home_advantage (Home ${i}) | Away key OUTs: G1, F1 | Home projected starters confirmed | Away replacement rotation thinner | Injury report checked 2026-12-16 | Home G2 probable, F2 available | Away G2 questionable, C1 available off bench | Minutes impact: away starters +4.2 each`,
      market: `Spread: Open -3.5 -> Latest -5.5 (-110/-110) | Steam: TOWARD Home ${i} | Books: 3 | Divergence: multi_book_aligned | Total: Open 224.5 -> Latest 221.5 | Public tickets: 62% home | Sharp money: home spread | Moneyline: open -155 -> latest -190 | Team total: home open 112.5 -> latest 114.5 | Reverse line movement: none | Market consensus: home -5.5 across three books`,
      hasDirectionalSteam: true,
      outCountDiff: 3,
      netMarginGap: 18.4
    });
  }
  const board = headers.join('\n');
  const dossier: UnifiedSlateDossier = {
    mode: 'two-hop-slate',
    active_event_ids: allEventIds,
    sections: allEventIds.map(eventId => ({
      tool: 'get_matchup_fundamentals',
      event_id: eventId,
      status: 'ok',
      summary: 'ok',
      tokenCost: 1
    })),
    tool_call_trace: [],
    entries,
    toolEvidenceItems: [],
    marketToolRecords: [],
    rawToolCallTrace: [],
    coveredEventIds: allEventIds,
    tokenEstimate: 0,
    totalDurationMs: 0
  };
  return { board, dossier, events: allEventIds, rows: allRowIds };
}

function makeAnalyst(
  fixture: ReturnType<typeof buildRichFourGameFixture>,
  run: (prompt: string, config: any) => Promise<string>,
  options: { fallbacks?: Array<{ provider: string; modelName: string }> } = {}
) {
  let systemInstruction = '';
  return {
    id: 'a2',
    role: 'Market Proposer',
    provider: 'groq',
    modelName: 'openai/gpt-oss-120b',
    getFallbacks() { return options.fallbacks || []; },
    setSystemInstruction(value: string) { systemInstruction = value; },
    getSystemInstruction() { return systemInstruction; },
    async run(prompt: string, _context: unknown, config: any) {
      return run(prompt, config || {});
    }
  };
}

function makeAnalystExecutor(
  fixture: ReturnType<typeof buildRichFourGameFixture>,
  extras: { context?: SwarmContext; seatWallClockBudgetMs?: number; historicalContext?: string } = {}
) {
  const context = extras.context || new SwarmContext();
  const executeAnalyst = createAnalystExecutor({
    task: "Analyze today's full slate and build the best parlay",
    chunks: [fixture.board],
    profile: {},
    historicalContext: extras.historicalContext ?? '',
    targetAppId: 'test-app',
    context,
    toolRegistry: new ToolRegistry([]),
    analystClusterMap: new Map(),
    bypassCache: true,
    scorecardMode: true,
    unifiedDossier: fixture.dossier,
    eventIds: fixture.events,
    settings: { appId: 'test-app' } as any,
    ...(extras.seatWallClockBudgetMs !== undefined ? { seatWallClockBudgetMs: extras.seatWallClockBudgetMs } : {})
  });
  return { executeAnalyst, context };
}

const jsonReply = (fixture: ReturnType<typeof buildRichFourGameFixture>, prompt: string) => {
  const eventMatches = fixture.events.filter(id => prompt.includes(`event_id=${id}`));
  const rowMatch = prompt.match(/\bR\d+\b/)?.[0] || 'R1';
  return JSON.stringify({
    seat: 'a2',
    picks: [{ row: rowMatch, note: `part with ${eventMatches.length} games` }],
    parlay: { rows: [rowMatch], targetFit: 'near' },
    edge: 2.5,
    key_risk: `Risk for ${eventMatches[0] || 'slate'}`,
    confidence: 0.62,
    status: 'ok'
  });
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a2 page packing and seat wall clock', () => {
  it('packs a 4-game board with a normal-size dossier into 1 or 2 full pages, not 4 pages of 1', async () => {
    const fixture = buildRichFourGameFixture(4);
    const lessons = Array.from({ length: 10 }, (_, i) => `[Baseline ${i + 1}]: Keep the moved side only when health and form confirm it.`).join('\n');
    const calls: Array<{ system: string; prompt: string }> = [];
    const visibility: any[] = [];
    const executeWithVisibility = createAnalystExecutor({
      task: "Analyze today's full slate and build the best parlay",
      chunks: [fixture.board],
      profile: {},
      historicalContext: lessons,
      targetAppId: 'test-app',
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixture.dossier,
      eventIds: fixture.events,
      settings: { appId: 'test-app' } as any,
      onSeatVisibility: (entry) => visibility.push(entry)
    });
    const analyst = makeAnalyst(fixture, async (prompt) => {
      calls.push({ system: analyst.getSystemInstruction(), prompt });
      return jsonReply(fixture, prompt);
    });
    const result: any = await executeWithVisibility(analyst as any, fixture.board, 0);

    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(2);
    const gamesPerPage = calls.map(call => fixture.events.filter(id => call.prompt.includes(`event_id=${id}`)).length);
    expect(gamesPerPage.reduce((sum, count) => sum + count, 0)).toBe(4);
    expect(gamesPerPage.every(count => count > 0)).toBe(true);
    for (const eventId of fixture.events) {
      const matching = calls.filter(call => call.prompt.includes(`event_id=${eventId}`));
      expect(matching).toHaveLength(1);
      expect(matching[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    const promptRowIds = new Set(calls.flatMap(call => Array.from(call.prompt.matchAll(/\bR\d+\b/g)).map(match => match[0])));
    for (const rowId of fixture.rows) expect(promptRowIds.has(rowId)).toBe(true);
    const maxChars = seatBudget('groq').maxPromptChars;
    for (const call of calls) expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(maxChars);
    expect(visibility[0].fullSlateParts).toBeGreaterThanOrEqual(1);
    expect(visibility[0].fullSlateParts).toBeLessThanOrEqual(2);
    expect(visibility[0].fullSlateGames).toBe(4);
    expect(visibility[0].dossierSectionsIncluded).toBe(4);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(fixture.rows.length);
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
  });

  it.each([
    ['call_timeout', () => new Error('call_timeout')],
    ['slot_wait_timeout', () => new LimiterSkipError('groq', 'openai/gpt-oss-120b', 'slot_wait_timeout')]
  ])('parks a provider after two %s failures and skips it on later pages', async (_label, makeError) => {
    const fixture = buildRichFourGameFixture(9);
    const context = new SwarmContext();
    const providerCalls: string[] = [];
    const { executeAnalyst } = makeAnalystExecutor(fixture, { context });
    const analyst = makeAnalyst(
      fixture,
      async (prompt, config) => {
        const provider = String(config?.forceTarget?.provider || analyst.provider).toLowerCase();
        providerCalls.push(provider);
        if (provider === 'groq') throw makeError();
        return jsonReply(fixture, prompt);
      },
      { fallbacks: [{ provider: 'gemini', modelName: 'gemini-3.5-flash-lite' }] }
    );
    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    expect(result).not.toBeNull();
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(providerCalls.filter(provider => provider === 'groq')).toHaveLength(2);
    expect(providerCalls.filter(provider => provider === 'gemini').length).toBeGreaterThanOrEqual(3);
    expect(getSeatTargetParkReason(context, 'a2', 'groq', 'openai/gpt-oss-120b')).toBe('seat_failure_budget');
  }, 15000);

  it('matches the NVIDIA per-seat deadline and leaves >230s after a 138,712ms first page', async () => {
    expect(SEAT_WALL_CLOCK_BUDGET_MS).toBe(380_000);
    expect(SEAT_WALL_CLOCK_BUDGET_MS).toBe(QUANT_NVIDIA_SEAT_DEADLINE_MS);
    expect(SEAT_WALL_CLOCK_BUDGET_MS).toBe(MARKET_NVIDIA_SEAT_DEADLINE_MS);

    const fixture = buildRichFourGameFixture(9);
    const { executeAnalyst } = makeAnalystExecutor(fixture);
    const firstPageMs = 138_712;
    let fakeNow = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    let firstCall = true;
    let remainingOnSecondPageMs: number | undefined;
    const analyst = makeAnalyst(fixture, async (prompt, config) => {
      if (firstCall) {
        firstCall = false;
        fakeNow += firstPageMs;
      } else if (remainingOnSecondPageMs === undefined) {
        remainingOnSecondPageMs = Number(config?.seatWallClockDeadlineAt) - Date.now();
      }
      return jsonReply(fixture, prompt);
    });

    try {
      const result: any = await executeAnalyst(analyst as any, fixture.board, 0);
      expect(result).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }

    expect(remainingOnSecondPageMs).toBeDefined();
    expect(remainingOnSecondPageMs!).toBeGreaterThan(230_000);
    expect(remainingOnSecondPageMs!).toBe(SEAT_WALL_CLOCK_BUDGET_MS - firstPageMs);
  });

  it('stops a seat at its per-seat wall clock budget and reports the reason', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = buildRichFourGameFixture(4);
    const context = new SwarmContext();
    const { executeAnalyst } = makeAnalystExecutor(fixture, { context, seatWallClockBudgetMs: 200 });
    let runCalls = 0;
    const analyst = makeAnalyst(fixture, async (prompt, config) => {
      runCalls += 1;
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 500);
        config?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return jsonReply(fixture, prompt);
    });

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);
    await new Promise(resolve => setTimeout(resolve, 20));

    expect(SEAT_WALL_CLOCK_BUDGET_MS).toBeGreaterThanOrEqual(180_000);
    expect(runCalls).toBeGreaterThanOrEqual(1);
    expect(result).toBeNull();
    const wallEvent = context.events.find((event: any) => event.action === 'Seat Wall Clock Budget Exhausted');
    expect(wallEvent).toBeTruthy();
    if (!wallEvent) throw new Error('missing wall clock event');
    expect(String(wallEvent.error)).toContain('seat_wall_clock_budget_exhausted');
    expect(String(wallEvent.error)).toContain('seat a2');
    expect(wallEvent.output?.seat).toBe('a2');
    expect(String(wallEvent.output?.page)).toMatch(/^1\//);
    const degradedWarnings = warnSpy.mock.calls.filter(call => String(call[0]).includes('[Seat Degraded]'));
    expect(degradedWarnings).toHaveLength(1);
    expect(String(degradedWarnings[0]![0])).toContain('seat=a2');
    expect(String(degradedWarnings[0]![0])).toMatch(/page=1\//);
    expect(String(degradedWarnings[0]![0])).toContain('seat_wall_clock_budget_exhausted');
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('[Analyst Fatal Error]'))).toBe(false);
  }, 15000);

  it('fails over past three provider errors to the next target on the same page', async () => {
    const fixture = buildRichFourGameFixture(4);
    const context = new SwarmContext();
    const providerCalls: string[] = [];
    const { executeAnalyst } = makeAnalystExecutor(fixture, { context });
    const analyst = makeAnalyst(
      fixture,
      async (prompt, config) => {
        const provider = String(config?.forceTarget?.provider || analyst.provider).toLowerCase();
        providerCalls.push(provider);
        if (provider === 'groq') throw Object.assign(new Error('Rate limit reached daily cap'), { status: 429 });
        if (provider === 'nvidia') throw Object.assign(new Error('Bad Gateway'), { status: 502 });
        if (provider === 'openrouter') throw new Error('[TIMEOUT] OpenRouter request timed out after 120000ms (aborted).');
        return jsonReply(fixture, prompt);
      },
      {
        fallbacks: [
          { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
          { provider: 'openrouter', modelName: 'openrouter/free' },
          { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' }
        ]
      }
    );

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    expect(result).not.toBeNull();
    expect(providerCalls.slice(0, 4)).toEqual(['groq', 'nvidia', 'openrouter', 'gemini']);
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(context.events.some((event: any) => event.action === 'Seat Page Attempt Budget Exhausted')).toBe(false);
  }, 15000);

  it('logs handled seat degradation once as a warning with seat, page and reason, never as [Analyst Fatal Error]', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fixture = buildRichFourGameFixture(4);
    const context = new SwarmContext();
    const { executeAnalyst } = makeAnalystExecutor(fixture, { context });
    const analyst = makeAnalyst(
      fixture,
      async () => { throw new Error('call_timeout'); },
      {
        fallbacks: [
          { provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b' },
          { provider: 'openrouter', modelName: 'openrouter/free' }
        ]
      }
    );

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    expect(result).toBeNull();
    const degradedWarnings = warnSpy.mock.calls.filter(call => String(call[0]).includes('[Seat Degraded]'));
    expect(degradedWarnings).toHaveLength(1);
    const warning = String(degradedWarnings[0]![0]);
    expect(warning).toContain('seat=a2');
    expect(warning).toContain('page=1/');
    expect(warning).toContain('seat_page_attempt_budget_exhausted');
    expect(errorSpy.mock.calls.some(call => String(call[0]).includes('[Analyst Fatal Error]'))).toBe(false);
    const degradedEvent = context.events.find((event: any) => event.action === 'Analyst Failed (seat degraded)');
    expect(degradedEvent).toBeTruthy();
    if (!degradedEvent) throw new Error('missing degraded event');
    expect(degradedEvent.output?.seat).toBe('a2');
    expect(String(degradedEvent.output?.reason)).toContain('seat_page_attempt_budget_exhausted');
  }, 15000);
});
