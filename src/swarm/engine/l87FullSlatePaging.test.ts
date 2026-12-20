import { describe, expect, it } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import { seatBudget } from '../context/promptBudget.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import {
  FULL_SLATE_PAGE_MAX_CALLS,
  planFullSlatePages
} from './fullSlatePaging.ts';
import {
  formatUnifiedPerGameDossier,
  type UnifiedGameDossierEntry,
  type UnifiedSlateDossier
} from './unifiedDossier.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';

function buildLargeSlateFixture(gameCount: number) {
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
    for (let k = 0; k < 6; k++) {
      const rowId = `R${nextRow++}`;
      allRowIds.push(rowId);
      const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT';
      const line = k === 0 ? '-3.5 (-110)' : k === 1 ? '+3.5 (-110)' : k === 2 ? '(-165)' : k === 3 ? '(+140)' : k === 4 ? 'O 221.5 (-110)' : 'U 221.5 (-110)';
      opts.push(`${rowId} ${market} ${side} ${line}`);
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    headers.push(
      `event_id=${eventId} | sport=basketball_nba | Away Team ${i} @ Home Team ${i} | commence=2026-12-16T02:${String(i % 60).padStart(2, '0')}:00Z | options: ${opts.join(', ')}`
    );
    const aligned = i >= 10;
    entries.push({
      eventId,
      matchup: `Away Team ${i} @ Home Team ${i}`,
      sport: 'basketball_nba',
      rows: dossierRows.join(' | '),
      fundamentals: `Home (H${i}): W-L ${aligned ? '8-2' : '5-5'} | PF/PA 118.0 / 109.0 | Net Margin ${aligned ? '9.2' : '0.4'} | L5: ${aligned ? '4-1 WWWLW' : '3-2 WLWLW'} | Away (A${i}): W-L ${aligned ? '2-8' : '5-5'} | PF/PA 109.0 / 118.0 | Net Margin -${aligned ? '9.2' : '0.4'} | L5: 1-4 LLLWL`,
      injuries: aligned
        ? `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (3 OUT, 0 Q) | Health Balance: home_advantage (Home ${i}) | Away key OUTs: G1, F1`
        : `Summary: Home ${i} (1 OUT, 0 Q) vs Away ${i} (1 OUT, 0 Q) | Health Balance: symmetric`,
      market: aligned
        ? `Spread: Open -3.5 -> Latest -5.5 (-110/-110) | Steam: TOWARD Home ${i} | Books: 3 | Divergence: multi_book_aligned`
        : `Spread: Open -1.5 -> Latest -1.5 (-110/-110) | Steam: NEUTRAL | Books: 1 | Divergence: single_book`,
      hasDirectionalSteam: aligned,
      outCountDiff: aligned ? 3 : 0,
      netMarginGap: aligned ? 18.4 : 0.8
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

function planFixture(fixture: ReturnType<typeof buildLargeSlateFixture>) {
  const maxPromptChars = seatBudget('groq').maxPromptChars;
  const systemInstruction = 'Analyze the full slate. Keep every row and cite R# ids. '.repeat(2);
  const headers = parseGameHeaders(fixture.board);
  return {
    headers,
    maxPromptChars,
    systemInstruction,
    plan: planFullSlatePages({
      headers,
      entries: fixture.dossier.entries,
      systemInstruction,
      maxPromptChars,
      dossierCharReserve: 42,
      toolSchemaChars: 2,
      headerOptionsLimit: 0,
      maxPages: FULL_SLATE_PAGE_MAX_CALLS,
      composePrompt: (page) =>
        `Full Slate Part ${page.index + 1}/${page.total}\n\nGame Slate:\n${page.headersText}\n\nUnified Matchup Dossier:\n${page.dossierText}`
    })
  };
}

async function runGroqAnalyst(fixture: ReturnType<typeof buildLargeSlateFixture>) {
  const calls: Array<{ system: string; prompt: string; config: any }> = [];
  const visibility: any[] = [];
  let systemInstruction = '';
  const analyst = {
    id: 'a2',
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
    }
  };
  const executeAnalyst = createAnalystExecutor({
    task: "Analyze today's full slate and build the best parlay",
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
  return { calls, result, visibility };
}

describe('L87 full-slate paging beyond 28 games', () => {
  it('uses a 10-page maximum derived from MAX_SLATE_EVENTS (64 / 7 games per page)', () => {
    expect(MAX_SLATE_EVENTS).toBe(64);
    expect(FULL_SLATE_PAGE_MAX_CALLS).toBe(10);
  });

  it('37-event slate (222 rows) plans and reaches analyst calls covering all 37 games', async () => {
    const fixture = buildLargeSlateFixture(37);
    const { plan, headers, maxPromptChars, systemInstruction } = planFixture(fixture);

    expect(headers).toHaveLength(37);
    expect(fixture.rows).toHaveLength(222);
    expect(plan).not.toBeNull();
    expect(plan!.pages).toHaveLength(6);
    expect(plan!.pages.map(page => page.eventIds.length)).toEqual([7, 7, 7, 7, 7, 2]);
    expect(plan!.pages.flatMap(page => page.eventIds)).toEqual(fixture.events);
    for (const page of plan!.pages) {
      expect(page.dossierTruncated).toBe(false);
      expect(page.dossierSectionsIncluded).toBe(page.eventIds.length);
      expect(systemInstruction.length + 2 + page.prompt.length).toBeLessThanOrEqual(maxPromptChars);
      expect(page.prompt).toContain(`Full Slate Part ${page.index + 1}/${page.total}`);
    }
    expect(plan!.coveredEventIds).toEqual(fixture.events);
    expect(plan!.gapEventIds).toEqual([]);

    const { calls, result, visibility } = await runGroqAnalyst(fixture);
    const maxChars = seatBudget('groq').maxPromptChars;
    expect(calls).toHaveLength(6);
    expect(calls.map(call => (call.prompt.match(/event_id=/g) || []).length)).toEqual([7, 7, 7, 7, 7, 2]);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(maxChars);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).not.toContain('=== REMAINING SLATE (COMPACT SUMMARIES) ===');
    }
    for (const eventId of fixture.events) {
      const matching = calls.filter(call => call.prompt.includes(`event_id=${eventId}`));
      expect(matching).toHaveLength(1);
      expect(matching[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    const promptRowIds = new Set(
      calls.flatMap(call => Array.from(call.prompt.matchAll(/\bR\d+\b/g)).map(match => match[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId)).toBe(true);
    }
    expect(result.coveredEventIds).toHaveLength(37);
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(visibility).toHaveLength(1);
    expect(visibility[0].fullSlateParts).toBe(6);
    expect(visibility[0].fullSlateGames).toBe(37);
    expect(visibility[0].dossierSectionsIncluded).toBe(37);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(222);
  }, 15000);

  it('64-event slate (384 rows) plans and reaches analyst calls covering all 64 games', async () => {
    const fixture = buildLargeSlateFixture(64);
    const { plan, headers, maxPromptChars, systemInstruction } = planFixture(fixture);

    expect(headers).toHaveLength(64);
    expect(fixture.rows).toHaveLength(384);
    expect(plan).not.toBeNull();
    expect(plan!.pages).toHaveLength(10);
    expect(plan!.pages.map(page => page.eventIds.length)).toEqual([7, 7, 7, 7, 7, 7, 7, 7, 7, 1]);
    expect(plan!.pages.flatMap(page => page.eventIds)).toEqual(fixture.events);
    for (const page of plan!.pages) {
      expect(page.dossierTruncated).toBe(false);
      expect(page.dossierSectionsIncluded).toBe(page.eventIds.length);
      expect(systemInstruction.length + 2 + page.prompt.length).toBeLessThanOrEqual(maxPromptChars);
      expect(page.prompt).toContain(`Full Slate Part ${page.index + 1}/${page.total}`);
    }
    expect(plan!.coveredEventIds).toEqual(fixture.events);
    expect(plan!.gapEventIds).toEqual([]);

    const { calls, result, visibility } = await runGroqAnalyst(fixture);
    const maxChars = seatBudget('groq').maxPromptChars;
    expect(calls).toHaveLength(10);
    expect(calls.map(call => (call.prompt.match(/event_id=/g) || []).length)).toEqual([7, 7, 7, 7, 7, 7, 7, 7, 7, 1]);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(maxChars);
      expect(call.prompt).toContain('Full Slate Part ');
    }
    for (const eventId of fixture.events) {
      const matching = calls.filter(call => call.prompt.includes(`event_id=${eventId}`));
      expect(matching).toHaveLength(1);
      expect(matching[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    expect(result.coveredEventIds).toHaveLength(64);
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(visibility).toHaveLength(1);
    expect(visibility[0].fullSlateParts).toBe(10);
    expect(visibility[0].fullSlateGames).toBe(64);
    expect(visibility[0].dossierSectionsIncluded).toBe(64);
    expect(visibility[0].dossierTruncated).toBe(false);
    expect(visibility[0].rIdCount).toBe(384);
  }, 15000);

  it('still refuses truncated fallback when a single game cannot fit the per-call budget', () => {
    const fixture = buildLargeSlateFixture(3);
    const fullDossier = formatUnifiedPerGameDossier(fixture.dossier.entries, 100000).text;
    expect(fullDossier.length).toBeGreaterThan(60);
    const headers = parseGameHeaders(fixture.board);
    const plan = planFullSlatePages({
      headers,
      entries: fixture.dossier.entries,
      systemInstruction: 'x',
      maxPromptChars: 120,
      headerOptionsLimit: 0,
      maxPages: FULL_SLATE_PAGE_MAX_CALLS,
      composePrompt: (page) =>
        `Full Slate Part ${page.index + 1}/${page.total}\n${page.headersText}\n${page.dossierText}`
    });
    expect(plan).toBeNull();
  });
});
