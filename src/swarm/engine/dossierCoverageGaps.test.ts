import { describe, expect, it, vi } from 'vitest';
import { SwarmContext } from '../context.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import { seatBudget } from '../promptFitPolicy.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { GameQueryCache } from '../cache/gameQueryCache.ts';
import { PROVIDER_LIMITS } from '../providers/limiter.ts';
import { ToolRegistry } from '../tools/index.ts';
import type { SwarmTool } from '../tools/types.ts';
import { getMatchupFundamentalsTool } from '../tools/duelodds/matchupFundamentals.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import { runSeatWithTools } from './seatToolLoop.ts';
import {
  fetchTwoHopSlateDossier,
  formatUnifiedPerGameDossier,
  summarizeDossierCoverage,
  toSerializableCuratedDossier,
  type UnifiedGameDossierEntry,
  type UnifiedSlateDossier
} from './unifiedDossier.ts';

const SPORTS = [
  ...Array.from({ length: 8 }, () => 'basketball_nba'),
  ...Array.from({ length: 8 }, () => 'college_basketball'),
  ...Array.from({ length: 2 }, () => 'americanfootball_nfl'),
  ...Array.from({ length: 2 }, () => 'icehockey_nhl')
];

function eventIdFor(i: number): string {
  const suffix = String(40190000 + i);
  if (i < 8) return `nba-${suffix}`;
  if (i < 16) return `college-basketball-${suffix}`;
  if (i < 18) return `nfl-${suffix}`;
  return `nhl-${suffix}`;
}

type CoverageKind = 'backed' | 'gap-both' | 'gap-market';

function coverageKindFor(i: number): CoverageKind {
  if (i < 7) return 'backed';
  if (i < 19) return 'gap-both';
  return 'gap-market';
}

// Live-pass shape (wf-1797464476414): 20 games / 131 rows, 7 backed,
// 12 with empty fundamentals + market, and 1 with only market empty.
function buildMixedSlateFixture() {
  let nextRow = 1;
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const allEventIds: string[] = [];
  const allRowIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const eventId = eventIdFor(i);
    const kind = coverageKindFor(i);
    allEventIds.push(eventId);
    const optionCount = i < 11 ? 7 : 6;
    const opts: string[] = [];
    const dossierRows: string[] = [];
    for (let k = 0; k < optionCount; k++) {
      const rowId = `R${nextRow++}`;
      allRowIds.push(rowId);
      const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : k < 6 ? 'TOT' : 'ALT';
      const line = k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : k === 5 ? 'U 221.5 (-110)' : '+145 (-110)';
      opts.push(`${rowId} ${side} ${line}`);
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    headers.push(`event_id=${eventId} | sport=${SPORTS[i]} | Away Team ${i} @ Home Team ${i} | commence=2026-12-16T02:${String(i).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`);
    const fundamentals = kind === 'gap-both'
      ? 'Unavailable'
      : `Home (H${i}): W-L 5-5 | PF/PA ${i < 16 ? '78.4 / 69.1' : '118.0 / 109.0'} | Net Margin 0.4 | L5: 3-2 WLWLW | Away (A${i}): W-L 5-5 | PF/PA 68.2 / 74.3 | Net Margin -0.4 | L5: 1-4 LLLWL`;
    const market = kind === 'backed'
      ? `Spread: Open -1.5 -> Latest -1.5 (-110/-110) | Steam: NEUTRAL | Books: 1 | Divergence: single_book`
      : 'Unavailable';
    const dataGaps = kind === 'gap-both'
      ? ['fundamentals', 'market'] as const
      : kind === 'gap-market'
        ? ['market'] as const
        : [];
    entries.push({
      eventId,
      matchup: `Away Team ${i} @ Home Team ${i}`,
      sport: SPORTS[i]!,
      rows: dossierRows.join(' | '),
      fundamentals,
      injuries: `Summary: Home ${i} (1 OUT, 0 Q) vs Away ${i} (1 OUT, 0 Q) | Health Balance: symmetric`,
      market,
      dataGaps: [...dataGaps],
      hasDirectionalSteam: false,
      outCountDiff: 0,
      netMarginGap: kind === 'gap-both' ? 0 : 0.8
    });
  }
  const board = headers.join('\n');
  const backedIds = allEventIds.slice(0, 7);
  const gapIds = allEventIds.slice(7);
  const fundamentalsGapIds = allEventIds.slice(7, 19);
  const marketGapIds = allEventIds.slice(7);
  // Deliberately stale top-level coverage (the live bug) to prove consumers derive coverage from entries.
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
  return { board, dossier, entries, events: allEventIds, rows: allRowIds, backedIds, gapIds, fundamentalsGapIds, marketGapIds };
}

function buildMixedToolRegistry(events: string[]): ToolRegistry {
  const indexByEvent = new Map(events.map((id, i) => [id, i]));
  const tool = (name: string, execute: SwarmTool['execute']): SwarmTool => ({
    name,
    description: name,
    parameters: {
      game_id: { type: 'string', description: 'Event ID', required: true }
    },
    execute
  });
  return new ToolRegistry([
    tool('get_matchup_fundamentals', async ({ game_id }: any) => {
      const i = indexByEvent.get(String(game_id));
      if (i === undefined || (i >= 7 && i < 19)) {
        return {
          success: true,
          summary: `[MATCHUP FUNDAMENTALS: ${game_id} (2026)]\nno canonical game for ${game_id}`
        };
      }
      return {
        success: true,
        summary: `[MATCHUP FUNDAMENTALS: ${game_id} (2026)]\nHome (H${i}): W-L 5-5 | PF/PA 78.4 / 69.1 | Net Margin 0.4 | L5: 3-2 WLWLW | Away (A${i}): W-L 5-5 | PF/PA 68.2 / 74.3 | Net Margin -0.4 | L5: 1-4 LLLWL`
      };
    }),
    tool('get_market_movement', async ({ game_id }: any) => {
      const i = indexByEvent.get(String(game_id));
      if (i === undefined || i >= 7) {
        return {
          success: true,
          summary: `[MARKET MOVEMENT: ${game_id} | all] no FanDuel snapshots tracked (0 snapshots).`
        };
      }
      return {
        success: true,
        summary: `[MARKET MOVEMENT: ${game_id} | all]\nSpread: Open -1.5 -> Latest -1.5 (-110/-110)\nSteam: NEUTRAL | Books: 1 | Divergence: single_book\nTotal: 221.5`
      };
    }),
    tool('get_injury_and_roster_delta', async ({ game_id }: any) => ({
      success: true,
      summary: `[INJURY & ROSTER DELTA: ${game_id}]\nSummary: Home (1 OUT, 0 Q) vs Away (1 OUT, 0 Q) | Health Balance: symmetric`
    }))
  ]);
}

function dossierBlock(prompt: string, eventId: string): string {
  const start = prompt.indexOf(`=== GAME DOSSIER: ${eventId}`);
  if (start === -1) return '';
  const next = prompt.indexOf('\n\n=== GAME DOSSIER: ', start);
  return next === -1 ? prompt.slice(start) : prompt.slice(start, next);
}

describe('L28 dossier-backed coverage accounting and gap surfacing', () => {
  it('counts only games with real fundamentals and market data, keeps all games/rows, and reports empty pillars as gaps', async () => {
    const fixture = buildMixedSlateFixture();
    const dossier = await fetchTwoHopSlateDossier(
      parseGameHeaders(fixture.board),
      buildMixedToolRegistry(fixture.events),
      new GameQueryCache()
    );

    expect(dossier.entries).toHaveLength(20);
    expect(dossier.entries.map(e => e.eventId)).toEqual(fixture.events);
    expect(dossier.entries.every(e => Boolean(e.rows && e.rows.includes('R')))).toBe(true);

    expect(new Set(dossier.coveredEventIds)).toEqual(new Set(fixture.backedIds));
    expect(dossier.coveredEventIds).toHaveLength(7);
    expect(new Set(dossier.gapEventIds || [])).toEqual(new Set(fixture.gapIds));
    expect(dossier.gapEventIds).toHaveLength(13);
    expect(new Set(dossier.fundamentalsGapEventIds || [])).toEqual(new Set(fixture.fundamentalsGapIds));
    expect(dossier.fundamentalsGapEventIds).toHaveLength(12);
    expect(new Set(dossier.marketGapEventIds || [])).toEqual(new Set(fixture.marketGapIds));
    expect(dossier.marketGapEventIds).toHaveLength(13);
    expect(dossier.dataGaps).toHaveLength(13);
    expect(dossier.dataGaps?.find(g => g.eventId === fixture.events[7])?.gaps).toEqual(['fundamentals', 'market']);
    expect(dossier.dataGaps?.find(g => g.eventId === fixture.events[19])?.gaps).toEqual(['market']);

    const backedEntry = dossier.entries[0]!;
    const bothGapEntry = dossier.entries[7]!;
    const marketGapEntry = dossier.entries[19]!;
    expect(backedEntry.fundamentals).not.toBe('Unavailable');
    expect(backedEntry.market).not.toBe('Unavailable');
    expect(backedEntry.dataGaps).toEqual([]);
    expect(bothGapEntry.fundamentals).toBe('Unavailable');
    expect(bothGapEntry.market).toBe('Unavailable');
    expect(bothGapEntry.injuries).not.toBe('Unavailable');
    expect(bothGapEntry.dataGaps).toEqual(['fundamentals', 'market']);
    expect(marketGapEntry.fundamentals).not.toBe('Unavailable');
    expect(marketGapEntry.market).toBe('Unavailable');
    expect(marketGapEntry.dataGaps).toEqual(['market']);

    // Empty/failed tool calls stay auditable in the trace, but never enter successful evidence.
    expect(dossier.tool_call_trace.some(t => t.eventId === fixture.events[7] && t.tool === 'get_matchup_fundamentals' && t.status === 'empty')).toBe(true);
    expect(dossier.tool_call_trace.some(t => t.eventId === fixture.events[7] && t.tool === 'get_market_movement' && t.status === 'empty')).toBe(true);
    expect(dossier.toolEvidenceItems.some(e => /no canonical game|no FanDuel snapshots/i.test(e.summary))).toBe(false);
    expect(dossier.toolEvidenceItems.some(e => e.eventId === fixture.events[7] && (e.tool === 'get_matchup_fundamentals' || e.tool === 'get_market_movement'))).toBe(false);

    // Dossier text keeps every game and marks gaps explicitly.
    const formatted = formatUnifiedPerGameDossier(dossier.entries, undefined, { preserveOrder: true });
    expect(formatted.sectionsIncluded).toBe(20);
    expect(formatted.text).toContain(`=== GAME DOSSIER: ${fixture.events[0]}`);
    expect(formatted.text).toContain(`=== GAME DOSSIER: ${fixture.events[7]}`);
    expect(formatted.text).toContain(`=== GAME DOSSIER: ${fixture.events[19]}`);
    expect(dossierBlock(formatted.text, fixture.events[0]!)).not.toContain('Gaps:');
    expect(dossierBlock(formatted.text, fixture.events[7]!)).toContain('Gaps: fundamentals, market');
    expect(dossierBlock(formatted.text, fixture.events[19]!)).toContain('Gaps: market');

    // Serializable curated dossier carries the derived coverage and gaps.
    const serializable = toSerializableCuratedDossier(dossier);
    expect(serializable.coveredEventIds).toHaveLength(7);
    expect(serializable.gapEventIds).toHaveLength(13);
    expect(serializable.fundamentalsGapEventIds).toHaveLength(12);
    expect(serializable.marketGapEventIds).toHaveLength(13);
    expect(serializable.dataGaps).toHaveLength(13);

    // Pure helper is consistent with the dossier fields.
    expect(summarizeDossierCoverage(fixture.entries).coveredEventIds).toEqual(fixture.backedIds);
  });

  it('splits a 20-game Groq slate without losing games or rows, marks gaps in prompts, and reports backed coverage only', async () => {
    const fixture = buildMixedSlateFixture();
    const calls: Array<{ system: string; prompt: string; config: any }> = [];
    let systemInstruction = '';
    const analyst = {
      id: 'market',
      role: 'Market Proposer',
      provider: 'groq',
      modelName: 'openai/gpt-oss-120b',
      setSystemInstruction(value: string) {
        systemInstruction = value;
      },
      getSystemInstruction() {
        return systemInstruction;
      },
      async run(prompt: string, _context: unknown, config: any) {
        calls.push({ system: systemInstruction, prompt, config });
        const eventMatches = fixture.events.filter(id => prompt.includes(`event_id=${id}`));
        const rowMatch = prompt.match(/\bR\d+\b/);
        return JSON.stringify({
          seat: 'market',
          picks: [{ row: rowMatch?.[0] || 'R1', note: `part with ${eventMatches.length} games` }],
          parlay: { rows: [rowMatch?.[0] || 'R1'], targetFit: 'near' },
          edge: 2.5,
          key_risk: `Risk for ${eventMatches[0] || 'slate'}`,
          confidence: 0.62,
          status: 'ok'
        });
      }
    };

    const context = new SwarmContext();
    const visibility: any[] = [];
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate and build the best parlay',
      chunks: [fixture.board],
      profile: {},
      historicalContext: '',
      targetAppId: 'test-app',
      context,
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixture.dossier,
      eventIds: fixture.events,
      settings: { appId: 'test-app' } as any,
      onSeatVisibility: (entry) => visibility.push(entry)
    });

    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    const budgetChars = seatBudget('groq').maxPromptChars;
    const groqTpm = (PROVIDER_LIMITS.groq?.tokensPerMinute ?? 7000);
    const totalInputTokens = calls.reduce(
      (sum, call) => sum + TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`),
      0
    );
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.length).toBeLessThanOrEqual(4);
    expect(totalInputTokens).toBeLessThanOrEqual(groqTpm - 400);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(budgetChars);
      expect(call.prompt).toContain('Game Slate:');
      expect(call.prompt).toContain('Unified Matchup Dossier');
    }

    // Every game appears once, with its own full dossier block (including gap line) and all 131 rows visible.
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame.length).toBe(1);
      const prompt = promptsWithGame[0]!.prompt;
      expect(prompt).toContain(`=== GAME DOSSIER: ${eventId}`);
    }
    const promptFor = (eventId: string) => calls.find(c => c.prompt.includes(`event_id=${eventId}`))!.prompt;
    expect(dossierBlock(promptFor(fixture.events[0]!), fixture.events[0]!)).not.toContain('Gaps:');
    expect(dossierBlock(promptFor(fixture.events[7]!), fixture.events[7]!)).toContain('Gaps: fundamentals, market');
    expect(dossierBlock(promptFor(fixture.events[19]!), fixture.events[19]!)).toContain('Gaps: market');
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }

    expect(new Set(result.coveredEventIds)).toEqual(new Set(fixture.backedIds));
    expect(result.coveredEventIds).toHaveLength(7);
    expect(new Set(result.gapEventIds)).toEqual(new Set(fixture.gapIds));
    expect(result.gapEventIds).toHaveLength(13);
    expect(new Set(result.fundamentalsGapEventIds)).toEqual(new Set(fixture.fundamentalsGapIds));
    expect(result.fundamentalsGapEventIds).toHaveLength(12);
    expect(new Set(result.marketGapEventIds)).toEqual(new Set(fixture.marketGapIds));
    expect(result.marketGapEventIds).toHaveLength(13);
    expect(result.dataGaps).toHaveLength(13);
    expect(result.dataGaps.find((g: any) => g.eventId === fixture.events[7])?.gaps).toEqual(['fundamentals', 'market']);
    expect(result.dataGaps.find((g: any) => g.eventId === fixture.events[19])?.gaps).toEqual(['market']);
    expect(result.scorecard).toBeTruthy();
    expect(result.scorecard.picks.length).toBe(calls.length);

    expect(visibility.length).toBe(1);
    expect(visibility[0].coveredEventIds).toHaveLength(7);
    expect(new Set(visibility[0].gapEventIds)).toEqual(new Set(fixture.gapIds));
    expect(visibility[0].fundamentalsGapEventIds).toHaveLength(12);
    expect(visibility[0].marketGapEventIds).toHaveLength(13);
    expect(visibility[0].dataGaps).toHaveLength(13);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].dossierSectionsIncluded).toBe(20);
    expect(visibility[0].rIdCount).toBe(131);
    expect(visibility[0].fullSlateParts).toBe(calls.length);
    expect(visibility[0].fullSlateGames).toBe(20);
  });

  it('keeps one call for a huge provider while still counting only backed games and surfacing gaps', async () => {
    const fixture = buildMixedSlateFixture();
    const calls: string[] = [];
    let systemInstruction = '';
    const analyst = {
      id: 'market',
      role: 'Market Proposer',
      provider: 'nvidia',
      modelName: 'test-model',
      setSystemInstruction(value: string) {
        systemInstruction = value;
      },
      getSystemInstruction() {
        return systemInstruction;
      },
      async run(prompt: string, _context: unknown) {
        calls.push(prompt);
        return JSON.stringify({
          seat: 'market',
          picks: [{ row: 'R1', note: 'single call' }],
          edge: 1.5,
          key_risk: 'test',
          confidence: 0.55,
          status: 'ok'
        });
      }
    };
    const visibility: any[] = [];
    const executeAnalyst = createAnalystExecutor({
      task: 'Analyze today\'s full 20-game slate',
      chunks: [fixture.board],
      profile: {},
      historicalContext: '',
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
    const result: any = await executeAnalyst(analyst as any, fixture.board, 0);

    expect(calls.length).toBe(1);
    for (const eventId of fixture.events) {
      expect(calls[0]).toContain(`event_id=${eventId}`);
    }
    expect(calls[0]).toContain('Gaps: fundamentals, market');
    expect(calls[0]).toContain('Gaps: market');
    expect(new Set(result.coveredEventIds)).toEqual(new Set(fixture.backedIds));
    expect(result.coveredEventIds).toHaveLength(7);
    expect(result.gapEventIds).toHaveLength(13);
    expect(visibility[0].coveredEventIds).toHaveLength(7);
    expect(visibility[0].gapEventIds).toHaveLength(13);
  });

  it('does not count a seat tool-loop game as covered when its only tool result is an empty summary', async () => {
    const registry = new ToolRegistry([
      {
        name: 'get_market_movement',
        description: 'mkt',
        parameters: { game_id: { type: 'string', description: 'id', required: true } },
        execute: vi.fn(async ({ game_id }: any) => (
          game_id === 'nfl-123'
            ? { success: true, summary: '[MARKET MOVEMENT: nfl-123 | all] no FanDuel snapshots tracked (0 snapshots).' }
            : {
                success: true,
                summary: `[MARKET MOVEMENT: ${game_id} | all]\nOpen: -3.5 | Current: -4.5\nSteam: neutral | Divergence: none\nML: -180 / +155 (${game_id})\nTotal: 221.5`
              }
        ))
      }
    ]);
    const mockAgent: any = {
      provider: 'groq',
      role: 'Market Proposer',
      run: vi.fn(async () => JSON.stringify({
        seat: 'market',
        picks: [{ row: 'R1', note: 'one backed game' }],
        edge: 1.5,
        key_risk: 'test',
        confidence: 0.55,
        status: 'ok'
      }))
    };

    const res = await runSeatWithTools({
      agent: mockAgent,
      seat: 'a2',
      prompt: 'Check market movement for nfl-123 and nfl-456',
      gameIds: ['nfl-123', 'nfl-456'],
      registry
    });

    expect(res.coveredEventIds).toContain('nfl-456');
    expect(res.coveredEventIds).not.toContain('nfl-123');
  });
});

describe('Hop-1 RPC statement-timeout gap reason', () => {
  it('retries 57014 once, then marks fundamentals unavailable with the reason in the dossier section', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchFn = vi.fn(async (url: string) => {
      if (String(url).includes('get_matchup_fundamentals_v1')) {
        return new Response(
          JSON.stringify({ code: '57014', message: 'canceling statement due to statement timeout' }),
          { status: 500 }
        );
      }
      return new Response('{}', { status: 200 });
    });
    const tool = (name: string, execute: SwarmTool['execute']): SwarmTool => ({
      name,
      description: name,
      parameters: { game_id: { type: 'string', description: 'Event ID', required: true } },
      execute
    });
    const registry = new ToolRegistry([
      getMatchupFundamentalsTool,
      tool('get_injury_and_roster_delta', async () => ({
        success: true,
        summary: '[INJURY & ROSTER DELTA: nfl-401873078]\nSummary: Home (2 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: home_worse'
      })),
      tool('get_market_movement', async () => ({
        success: true,
        summary: '[MARKET MOVEMENT: nfl-401873078 | all]\nSpread: Open -3.0 -> Latest -3.5\nSteam: NEUTRAL | Divergence: single_book'
      }))
    ]);
    const headers = [
      { eventId: 'nfl-401873078', sport: 'americanfootball_nfl', away: 'Away Team', home: 'Home Team', options: [] }
    ] as any;

    const dossier = await fetchTwoHopSlateDossier(
      headers,
      registry,
      new GameQueryCache(),
      undefined,
      {
        env: { SUPABASE_URL: 'https://mock.supabase.co', SUPABASE_ANON_KEY: 'mock-anon-key' },
        fetchFn: fetchFn as any
      }
    );

    expect(fetchFn).toHaveBeenCalledTimes(2);
    const entry = dossier.entries[0]!;
    expect(entry.fundamentals).toBe('Unavailable');
    expect(entry.fundamentalsUnavailableReason).toContain('57014');
    expect(entry.fundamentalsUnavailableReason).toContain('statement timeout');
    expect(entry.dataGaps).toContain('fundamentals');
    // Fail soft: injuries and market data that did arrive stay on the same game.
    expect(entry.injuries).toContain('OUT');
    expect(entry.market).toContain('Spread:');
    expect(entry.dataGaps).not.toContain('market');

    const formatted = formatUnifiedPerGameDossier(dossier.entries, undefined, { preserveOrder: true });
    expect(formatted.text).toContain('Fundamentals: Unavailable');
    expect(formatted.text).toMatch(/Gaps: fundamentals; fundamentals unavailable: .*57014/);

    const rpcLines = log.mock.calls.flat().map(String).filter((line) => line.includes('[RPC]'));
    expect(rpcLines).toHaveLength(2);
    expect(rpcLines[0]).toContain('attempt=1');
    expect(rpcLines[1]).toContain('attempt=2');

    const warnings = warn.mock.calls.flat().map(String).filter((line) => line.includes('[RPC] fail-soft'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fn=get_matchup_fundamentals_v1');
    expect(warnings[0]).toContain('game_id=nfl-401873078');
    expect(warnings[0]).toMatch(/elapsedMs=\d+/);
    expect(warnings[0]).toContain('reason=');
    log.mockRestore();
    warn.mockRestore();
  });
});

describe('L71 two-hop dossier retries failed tool calls', () => {
  it('does not cache a failed tool call and recovers on the next dossier fetch', async () => {
    let fundamentalsCalls = 0;
    let marketCalls = 0;
    const tool = (name: string, execute: SwarmTool['execute']): SwarmTool => ({
      name,
      description: name,
      parameters: { game_id: { type: 'string', description: 'Event ID', required: true } },
      execute
    });
    const registry = new ToolRegistry([
      tool('get_matchup_fundamentals', async () => {
        fundamentalsCalls++;
        return {
          success: true,
          summary: '[MATCHUP FUNDAMENTALS: nfl-401873078]\nHome (HOM): W-L 5-2 | Net Margin +4.0 | Away (AWY): W-L 3-4 | Net Margin -1.0'
        };
      }),
      tool('get_injury_and_roster_delta', async () => ({
        success: true,
        summary: '[INJURY & ROSTER DELTA: nfl-401873078]\nSummary: Home (0 OUT, 0 Q) vs Away (0 OUT, 0 Q) | Health Balance: symmetric'
      })),
      tool('get_market_movement', async () => {
        marketCalls++;
        if (marketCalls === 1) {
          return {
            success: false,
            error: 'transient_market_error',
            summary: 'Error fetching market movement: temporary outage'
          };
        }
        return {
          success: true,
          summary: '[MARKET MOVEMENT: nfl-401873078 | all]\nSpread: Open -3.0 -> Latest -3.5\nSteam: TOWARD home | Divergence: none'
        };
      })
    ]);
    const headers = [
      { eventId: 'nfl-401873078', sport: 'americanfootball_nfl', away: 'Away Team', home: 'Home Team', options: [] }
    ] as any;
    const marketParams = { game_id: 'nfl-401873078', market_type: 'all' };
    const cache = new GameQueryCache();

    const first = await fetchTwoHopSlateDossier(headers, registry, cache);
    expect(first.tool_call_trace.find(t => t.tool === 'get_market_movement')?.status).toBe('error');
    expect(first.entries[0]?.market).toBe('Unavailable');
    expect(cache.has('nfl-401873078', 'get_market_movement', marketParams)).toBe(false);

    const second = await fetchTwoHopSlateDossier(headers, registry, cache);
    const marketTrace = second.tool_call_trace.find(t => t.tool === 'get_market_movement');
    expect(marketTrace?.status).toBe('data');
    expect(marketTrace?.cached).toBe(false);
    expect(second.entries[0]?.market).toContain('Spread: Open -3.0 -> Latest -3.5');
    expect(marketCalls).toBe(2);
    expect(fundamentalsCalls).toBe(1);
    expect(cache.has('nfl-401873078', 'get_market_movement', marketParams)).toBe(true);

    const third = await fetchTwoHopSlateDossier(headers, registry, cache);
    expect(third.tool_call_trace.find(t => t.tool === 'get_market_movement')?.cached).toBe(true);
    expect(marketCalls).toBe(2);
  });
});
