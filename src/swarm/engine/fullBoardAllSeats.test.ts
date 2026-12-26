import { describe, expect, it, vi } from 'vitest';
import { SwarmContext } from '../context.ts';
import { ToolRegistry } from '../tools/index.ts';
import { parseGameHeaders } from '../context/gameHeaders.ts';
import { seatBudget } from '../promptFitPolicy.ts';
import { TokenEstimator } from '../compression/tokenEstimator.ts';
import { createAnalystExecutor } from './analystExecution.ts';
import {
  FULL_SLATE_PAGE_MAX_CALLS,
  countDistinctRowIds,
  planFullSlatePages
} from '../promptFitPolicy.ts';
import {
  formatFullBoardCompactText,
  planFullBoardPages,
  resolveCriticBoardLimits,
  resolveManagerBoardLimits,
  resolveManagerTargetBoardLimits,
  buildManagerSystemForTarget,
  composePagedManagerBoardPrompt
} from '../promptFitPolicy.ts';
import {
  dispatchManagerPagesByProvider,
  MANAGER_PAGE_DEADLINE_RESERVE_MS,
  MANAGER_PAGE_MAX_DEADLINE_MS
} from './managerPageDispatch.ts';
import { PROVIDER_CALL_DEADLINES } from './seatToolLoop.ts';
import { COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION, MANAGER_SYSTEM_INSTRUCTION } from './constants.ts';
import { globalProviderLimiter } from '../providers/limiter.ts';
import type {
  UnifiedGameDossierEntry,
  UnifiedSlateDossier
} from './unifiedDossier.ts';
import {
  runScorecardCritic,
  SCORECARD_CRITIC_SYSTEM_INSTRUCTION
} from './scorecardCritic.ts';
import { executeScorecardSynthesis } from './scorecardManager.ts';
import {
  compileSynthesisPrompt,
  executeManagerSynthesis
} from './synthesisPipeline.ts';
import { runDeepAnalysisVerification } from './verificationPipeline.ts';
import { AnalysisLifecycle } from '../lifecycle.ts';
import { MAX_SLATE_EVENTS } from '../contract/wireContract.ts';

const GROQ_ANALYST_CAP = seatBudget('groq').maxPromptChars;

function buildFullBoardFixture(gameCount: number) {
  let nextRow = 1;
  const headers: string[] = [];
  const entries: UnifiedGameDossierEntry[] = [];
  const events: string[] = [];
  const rows: string[] = [];
  const rowsByEvent: string[][] = [];
  for (let i = 0; i < gameCount; i++) {
    const eventId = `nba-${40190000 + i}`;
    events.push(eventId);
    const opts: string[] = [];
    const dossierRows: string[] = [];
    const gameRows: string[] = [];
    for (let k = 0; k < 6; k++) {
      const rowId = `R${nextRow++}`;
      rows.push(rowId);
      gameRows.push(rowId);
      const side = k % 2 === 0 ? `Home Team ${i}` : `Away Team ${i}`;
      const market = k < 2 ? 'SPR' : k < 4 ? 'ML' : 'TOT';
      const line = k === 0
        ? '-3.5 (-110)'
        : k === 1
          ? '+3.5 (-110)'
          : k === 2
            ? '(-165)'
            : k === 3
              ? '(+140)'
              : k === 4
                ? 'O 221.5 (-110)'
                : 'U 221.5 (-110)';
      opts.push(`${rowId} ${market} ${side} ${line}`);
      // Header options carry prices; dossier rows intentionally omit them so rowsWithBoardPrices
      // proves that every page restores all prices and lines from the full board.
      dossierRows.push(`${rowId}:${market} ${side} ${line.replace(/\s*\([+-]?\d+\)\s*/g, ' ').trim()}`);
    }
    rowsByEvent.push(gameRows);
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
        ? `Summary: Home ${i} (0 OUT, 0 Q) vs Away ${i} (3 OUT, 0 Q) | Health Balance: home_advantage (Home ${i}) | Away key OUTs: G${i}, F${i}`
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
    active_event_ids: events,
    sections: events.map(eventId => ({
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
    coveredEventIds: events,
    tokenEstimate: 0,
    totalDurationMs: 0
  };
  return { board, dossier, events, entries, rows, rowsByEvent };
}

type Fixture = ReturnType<typeof buildFullBoardFixture>;
type PromptCall = { system: string; prompt: string };

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function assertBoardFieldsInPrompt(prompt: string, fixture: Fixture, eventIndex: number) {
  const eventId = fixture.events[eventIndex]!;
  const aligned = eventIndex >= 10;
  expect(prompt).toContain(`event_id=${eventId}`);
  expect(prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
  expect(prompt).toContain(`Away Team ${eventIndex} @ Home Team ${eventIndex}`);
  // Fundamentals / form (tight per-game dossier preserves records, L5 form, and net margin)
  expect(prompt).toContain('Fundamentals:');
  expect(prompt).toContain(`W-L ${aligned ? '8-2/2-8' : '5-5/5-5'}`);
  expect(prompt).toContain(`L5 ${aligned ? '4-1/1-4' : '3-2/1-4'}`);
  expect(prompt).toContain(`Net Margin ${aligned ? '9.2/-9.2' : '0.4/-0.4'}`);
  // Injuries (health balance tag plus compact OUT/Q summary)
  expect(prompt).toContain('Injuries:');
  expect(prompt).toContain(`Health Balance: ${aligned ? 'home_advantage' : 'symmetric'}`);
  expect(prompt).toContain('Summary:');
  if (aligned) expect(prompt).toContain('0O0Q vs 3O0Q');
  else expect(prompt).toContain('1O0Q vs 1O0Q');
  // Market movement: opening -> latest line with prices, steam, and divergence
  expect(prompt).toContain('Market:');
  if (aligned) {
    expect(prompt).toContain('-3.5');
    expect(prompt).toContain('-5.5');
    expect(prompt).toContain(`Steam: TOWARD Home ${eventIndex}`);
    expect(prompt).toContain('Divergence: multi_book_aligned');
  } else {
    expect(prompt).toContain('-1.5');
    expect(prompt).toContain('Steam: NEUTRAL');
    expect(prompt).toContain('Divergence: single_book');
  }
  // Every row id plus its board price and line.
  for (const rowId of fixture.rowsByEvent[eventIndex]!) {
    expect(prompt).toContain(rowId);
  }
  expect(prompt).toContain('-3.5 (-110)');
  expect(prompt).toContain('(-165)');
  expect(prompt).toContain('U 221.5 (-110)');
}

function assertFullBoardAcrossCalls(
  label: string,
  calls: PromptCall[],
  fixture: Fixture,
  limits: { maxPromptChars: number; maxInputTokens?: number }
) {
  expect(calls.length).toBeGreaterThanOrEqual(1);
  for (const call of calls) {
    expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(limits.maxPromptChars);
    if (limits.maxInputTokens !== undefined) {
      expect(
        TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)
      ).toBeLessThanOrEqual(limits.maxInputTokens);
    }
  }
  const allText = calls.map(c => c.prompt).join('\n');
  for (let i = 0; i < fixture.events.length; i++) {
    const eventId = fixture.events[i]!;
    const callsWithHeader = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
    expect(callsWithHeader.length, `${label}: ${eventId} header parts`).toBe(1);
    const callsWithDossier = calls.filter(c => c.prompt.includes(`=== GAME DOSSIER: ${eventId} ===`));
    expect(callsWithDossier.length, `${label}: ${eventId} dossier parts`).toBe(1);
    expect(callsWithHeader[0]).toBe(callsWithDossier[0]);
    assertBoardFieldsInPrompt(callsWithHeader[0]!.prompt, fixture, i);
  }
  for (const rowId of fixture.rows) {
    expect(countOccurrences(allText, rowId), `${label}: ${rowId}`).toBeGreaterThanOrEqual(1);
  }
}

function mockAgent(
  id: string,
  role: string,
  provider: string,
  makeResponse: (prompt: string) => string,
  calls: PromptCall[]
) {
  let system = '';
  return {
    id,
    role,
    provider,
    modelName: 'mock-model',
    setSystemInstruction(value: string) {
      system = value;
    },
    getSystemInstruction() {
      return system;
    },
    async run(prompt: string) {
      calls.push({ system, prompt });
      return makeResponse(prompt);
    }
  } as any;
}

function planFixture(fixture: Fixture) {
  const headers = parseGameHeaders(fixture.board);
  const systemInstruction = 'Analyze the full slate. Keep every row and cite R# ids. '.repeat(2);
  const maxPromptChars = GROQ_ANALYST_CAP;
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
      composePrompt: page =>
        `Full Slate Part ${page.index + 1}/${page.total}\n\nGame Slate:\n${page.headersText}\n\nUnified Matchup Dossier:\n${page.dossierText}`
    })
  };
}

describe('Full board context reaches every slate-reasoning seat', () => {
  it('planner pages a 37-game / 222-row board and a 64-game / 384-row board with no drop or repeat', () => {
    for (const count of [37, 64]) {
      const fixture = buildFullBoardFixture(count);
      const { plan, headers } = planFixture(fixture);
      expect(headers).toHaveLength(count);
      expect(fixture.rows).toHaveLength(count * 6);
      expect(plan).not.toBeNull();
      expect(plan!.pages).toHaveLength(Math.ceil(count / 7));
      expect(plan!.pages.length).toBeLessThanOrEqual(FULL_SLATE_PAGE_MAX_CALLS);
      expect(plan!.pages.flatMap(page => page.eventIds)).toEqual(fixture.events);
      expect(new Set(plan!.pages.flatMap(page => page.eventIds)).size).toBe(count);
      for (const page of plan!.pages) {
        expect(page.eventIds.length).toBeLessThanOrEqual(7);
        expect(page.dossierTruncated).toBe(false);
        expect(page.dossierSectionsIncluded).toBe(page.eventIds.length);
        expect(page.prompt.length).toBeLessThanOrEqual(GROQ_ANALYST_CAP);
      }
      expect(plan!.coveredEventIds).toEqual(fixture.events);
      expect(plan!.gapEventIds).toEqual([]);
      for (let i = 0; i < count; i++) {
        const eventId = fixture.events[i]!;
        const page = plan!.pages.find(p => p.eventIds.includes(eventId))!;
        expect(page.prompt).toContain(eventId);
        expect(page.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
        expect(page.prompt).toContain('Fundamentals:');
        expect(page.prompt).toContain('Injuries:');
        expect(page.prompt).toContain('Market:');
        expect(page.prompt).toContain('(-110)');
      }
      const rowCounts = new Map<string, number>();
      for (const page of plan!.pages) {
        for (const m of page.prompt.matchAll(/\bR\d+\b/g)) {
          rowCounts.set(m[0], (rowCounts.get(m[0]) || 0) + 1);
        }
      }
      for (const rowId of fixture.rows) {
        expect(rowCounts.get(rowId)).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('a1 Quant Proposer (classic) and a2 Market Proposer (scorecard) receive every game and field within the Groq cap', async () => {
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);

    const a1Calls: PromptCall[] = [];
    const a1 = mockAgent('a1', 'Quant Proposer', 'groq', () =>
      JSON.stringify({
        summary: 'Quant full-board review',
        analysis: 'Reviewed every game on this full-board part.',
        picks: [],
        coveredEventIds: [],
        components: [{ id: '1', type: 'InsightList', props: { insights: ['Full board reviewed'] } }]
      }), a1Calls);
    const executeClassic = createAnalystExecutor({
      task: "Analyze today's full slate",
      chunks: [fixture.board],
      profile: {},
      historicalContext: '',
      targetAppId: 'test-app',
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: false,
      unifiedDossier: fixture.dossier,
      eventIds: fixture.events,
      settings: { appId: 'test-app' } as any
    });
    const a1Result: any = await executeClassic(a1, fixture.board, 0);
    assertFullBoardAcrossCalls('a1 Quant Proposer', a1Calls, fixture, { maxPromptChars: GROQ_ANALYST_CAP });
    expect(a1Result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(a1Result.coveredEventIds).toHaveLength(37);

    const a2Calls: PromptCall[] = [];
    const a2 = mockAgent('a2', 'Market Proposer', 'groq', (prompt) => {
      const row = prompt.match(/\bR\d+\b/)?.[0] || 'R1';
      return JSON.stringify({
        seat: 'a2',
        picks: [{ row, note: 'full board part reviewed' }],
        parlay: { rows: [row], targetFit: 'near' },
        edge: 1.2,
        key_risk: 'line movement risk',
        confidence: 0.58,
        status: 'ok',
        coveredEventIds: []
      });
    }, a2Calls);
    const executeScorecard = createAnalystExecutor({
      task: "Analyze today's full slate",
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
      settings: { appId: 'test-app' } as any
    });
    const a2Result: any = await executeScorecard(a2, fixture.board, 0);
    assertFullBoardAcrossCalls('a2 Market Proposer', a2Calls, fixture, { maxPromptChars: GROQ_ANALYST_CAP });
    expect(a2Result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(a2Result.coveredEventIds).toHaveLength(37);
    expect(headers).toHaveLength(37);
  }, 20000);

  it('a2 Market Proposer pages a 64-game board on Groq when historical lessons exceed the page budget', async () => {
    const fixture = buildFullBoardFixture(64);
    const calls: PromptCall[] = [];
    const historicalContext =
      'Retrieved 8 relevant historical baselines from memory:\n' +
      '[Baseline]: Deterministic verification passed with lesson text. '.repeat(90);
    const a2 = mockAgent('a2', 'Market Proposer', 'groq', (prompt) => {
      const row = prompt.match(/\bR\d+\b/)?.[0] || 'R1';
      return JSON.stringify({
        seat: 'a2',
        picks: [{ row, note: 'full board part reviewed' }],
        parlay: { rows: [row], targetFit: 'near' },
        edge: 1.2,
        key_risk: 'line movement risk',
        confidence: 0.58,
        status: 'ok',
        coveredEventIds: []
      });
    }, calls);
    const executeScorecard = createAnalystExecutor({
      task: "Analyze today's full slate and build the best 2-leg parlay using only the slate rows.",
      chunks: [fixture.board],
      profile: {},
      historicalContext,
      targetAppId: 'test-app',
      context: new SwarmContext(),
      toolRegistry: new ToolRegistry([]),
      analystClusterMap: new Map(),
      bypassCache: true,
      scorecardMode: true,
      unifiedDossier: fixture.dossier,
      eventIds: fixture.events,
      settings: { appId: 'test-app' } as any
    });
    const result: any = await executeScorecard(a2, fixture.board, 0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.length).toBeLessThanOrEqual(FULL_SLATE_PAGE_MAX_CALLS);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(GROQ_ANALYST_CAP);
      expect(call.prompt).toContain('Full Slate Part ');
      expect(call.prompt).toContain('Retrieved 8 relevant historical baselines');
    }
    for (const eventId of fixture.events) {
      const promptsWithGame = calls.filter(c => c.prompt.includes(`event_id=${eventId}`));
      expect(promptsWithGame, `${eventId} parts`).toHaveLength(1);
      expect(promptsWithGame[0]!.prompt).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    const promptRowIds = new Set(
      calls.flatMap(c => Array.from(c.prompt.matchAll(/\bR\d+\b/g)).map(m => m[0]))
    );
    for (const rowId of fixture.rows) {
      expect(promptRowIds.has(rowId), `${rowId} reached a2`).toBe(true);
    }
    expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
    expect(result.coveredEventIds).toHaveLength(64);
  }, 20000);

  it('early Risk Critic (classic and scorecard) receives the full board while tool pulls stay empty/scoped', async () => {
    const fixture = buildFullBoardFixture(37);
    const proposedPicks = [
      { row: 'R1', event_id: fixture.events[0], side: 'Home Team 0 -3.5' },
      { row: 'R8', event_id: fixture.events[1], side: 'Away Team 1 +3.5' }
    ];
    for (const scorecardMode of [false, true]) {
      const calls: PromptCall[] = [];
      const critic = mockAgent(
        'critic',
        'Risk Critic',
        'groq',
        () => scorecardMode
          ? JSON.stringify({
              seat: 'critic',
              picks: [],
              edge: 0,
              key_risk: 'no fatal risk found on the full board',
              confidence: 0.5,
              status: 'ok',
              row_risks: []
            })
          : JSON.stringify({
              criticApproved: true,
              wageringPass: false,
              pass: true,
              verdict: 'Verified proposed legs against the full board.',
              flags: []
            }),
        calls
      );
      const executeAnalyst = createAnalystExecutor({
        task: 'Audit proposed legs against the full board',
        chunks: [fixture.board],
        profile: {},
        historicalContext: '',
        targetAppId: 'test-app',
        context: new SwarmContext(),
        toolRegistry: new ToolRegistry([]),
        analystClusterMap: new Map(),
        bypassCache: true,
        scorecardMode,
        unifiedDossier: fixture.dossier,
        eventIds: fixture.events,
        settings: { appId: 'test-app' } as any
      });
      await executeAnalyst(critic, fixture.board, 0, {
        proposedPicks,
        targetGameIds: [fixture.events[0]!, fixture.events[1]!],
        summaryText: '- [Quant] Proposed 2 leg(s): Home Team 0 -3.5 | Away Team 1 +3.5'
      });
      const limits = resolveCriticBoardLimits(critic);
      assertFullBoardAcrossCalls(
        `early Risk Critic (${scorecardMode ? 'scorecard' : 'classic'})`,
        calls,
        fixture,
        { maxPromptChars: limits.maxPromptChars, ...(limits.maxInputTokens !== undefined ? { maxInputTokens: limits.maxInputTokens } : {}) }
      );
    }
  }, 20000);

  it('Scorecard Critic receives every game and field across paged prompts', async () => {
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const calls: PromptCall[] = [];
    const critic = mockAgent(
      'critic',
      'Scorecard Critic',
      'groq',
      () => JSON.stringify({
        seat: 'critic',
        picks: [],
        edge: 0,
        key_risk: 'no fatal risk on this part',
        confidence: 0.55,
        status: 'ok',
        row_risks: []
      }),
      calls
    );
    const blackboard: any = {
      brief: 'Audit the full board and proposed picks',
      scorecards: [
        {
          seat: 'a1',
          role: 'Quant Proposer',
          picks: [{ row: 'R1', note: 'Home Team 0 -3.5 edge' }],
          parlay: { rows: ['R1'], targetFit: 'near' },
          edge: 1.1,
          key_risk: 'line movement',
          confidence: 0.6,
          status: 'ok',
          coveredEventIds: fixture.events
        }
      ],
      degraded: [],
      citedRows: [{ row: 'R1', line: 'Home Team 0 -3.5 (-110)' }],
      unknownRows: [],
      board: formatFullBoardCompactText(headers, fixture.entries),
      boardHeaders: headers,
      boardEntries: fixture.entries,
      coveredEventIds: fixture.events
    };
    const entry = await runScorecardCritic({
      critic,
      blackboard,
      context: new SwarmContext(),
      bypassCache: true
    });
    expect(entry).toBeDefined();
    expect(entry && !entry.unstructured).toBe(true);
    const limits = resolveCriticBoardLimits(critic);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(limits.maxPromptChars);
      expect(call.prompt).toContain("LEG L1 | Row R1");
      expect(call.prompt).toContain("Home Team 0");
      expect(call.prompt).not.toContain(`event_id=${fixture.events[1]}`);
    }
    expect(calls.some(c => c.prompt.includes("Audit the analysts' picks against these rows"))).toBe(true);
  });

  it('Scorecard Manager receives every game and field across paged prompts within manager limits', async () => {
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const calls: PromptCall[] = [];
    const manager = mockAgent(
      'manager',
      'Manager Node',
      'groq',
      () => JSON.stringify({ summary: 'Synthesized the full board.', picks: [], components: [] }),
      calls
    );
    const analysts = [
      mockAgent('a1', 'Quant Proposer', 'groq', () => '{}', []),
      mockAgent('a2', 'Market Proposer', 'groq', () => '{}', [])
    ];
    const blackboard: any = {
      brief: 'Compile the best card from the full slate',
      scorecards: [
        {
          seat: 'a1',
          role: 'Quant Proposer',
          picks: [{ row: 'R1', note: 'Home Team 0 -3.5 edge' }],
          edge: 1.1,
          key_risk: 'line movement',
          confidence: 0.6,
          status: 'ok',
          coveredEventIds: fixture.events
        }
      ],
      degraded: [],
      citedRows: [{ row: 'R1', line: 'Home Team 0 -3.5 (-110)' }],
      unknownRows: [],
      board: formatFullBoardCompactText(headers, fixture.entries),
      boardHeaders: headers,
      boardEntries: fixture.entries,
      coveredEventIds: fixture.events
    };
    const result = await executeScorecardSynthesis({
      blackboard,
      managerAgent: manager,
      analysts,
      dedicatedCriticAgent: null,
      runCritic: false,
      context: new SwarmContext(),
      bypassCache: true
    });
    expect(result).toBeDefined();
    const limits = resolveManagerBoardLimits(manager);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    for (const call of calls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(limits.maxPromptChars);
      expect(call.prompt).toContain(`event_id=${fixture.events[0]}`);
      expect(call.prompt).not.toContain(`event_id=${fixture.events[1]}`);
      assertBoardFieldsInPrompt(call.prompt, fixture, 0);
    }
  });

  it('normal Manager Node compile and execute cover the full board across pages at Groq limits', async () => {
    const fixture = buildFullBoardFixture(37);
    const compileCalls: PromptCall[] = [];
    const manager = mockAgent(
      'manager',
      'Manager Node',
      'groq',
      () => JSON.stringify({ summary: 'Full board manager page reviewed.', picks: [], components: [] }),
      compileCalls
    );
    const executeCalls: PromptCall[] = [];
    const executeManager = mockAgent(
      'manager-exec',
      'Manager Node',
      'groq',
      () => JSON.stringify({ summary: 'Full board manager page reviewed.', picks: [], components: [] }),
      executeCalls
    );
    const analysts = [
      mockAgent('a1', 'Quant Proposer', 'groq', () => '{}', []),
      mockAgent('a2', 'Market Proposer', 'groq', () => '{}', [])
    ];
    const compiled = compileSynthesisPrompt({
      task: "Analyze today's full slate",
      rawInput: fixture.board,
      analysts,
      managerAgent: manager,
      allAnalystReports: [
        [{ summary: 'Quant full board reviewed', insights: ['Reviewed all 37 games'], coveredEventIds: fixture.events, picks: [] }],
        [{ summary: 'Market full board reviewed', insights: ['Reviewed all rows'], coveredEventIds: fixture.events, picks: [] }]
      ],
      clusterDigests: {},
      historicalContext: '',
      context: new SwarmContext(),
      unifiedDossier: fixture.dossier,
      params: {
        task: "Analyze today's full slate",
        isBettingRun: true,
        originApp: 'duelodds',
        eventIds: fixture.events,
        unifiedDossier: fixture.dossier
      } as any,
      bypassCache: true
    });
    const compileSystem = manager.getSystemInstruction();
    const compiledPages = (compiled.fullBoardPromptPages && compiled.fullBoardPromptPages.length > 1
      ? compiled.fullBoardPromptPages
      : [compiled.effectiveDynamicPrompt]).map(prompt => ({ system: compileSystem, prompt }));
    expect(compiledPages.length).toBeGreaterThanOrEqual(2);
    const managerLimits = resolveManagerBoardLimits(manager);
    assertFullBoardAcrossCalls('normal Manager compile', compiledPages, fixture, {
      maxPromptChars: managerLimits.maxPromptChars,
      ...(managerLimits.maxInputTokens !== undefined ? { maxInputTokens: managerLimits.maxInputTokens } : {})
    });

    await executeManagerSynthesis(
      executeManager,
      compiled.effectiveDynamicPrompt,
      new SwarmContext(),
      undefined,
      true,
      undefined,
      fixture.events,
      {
        promptPages: compiled.fullBoardPromptPages,
        rawBoard: fixture.board
      }
    );
    expect(executeCalls.length).toBeGreaterThanOrEqual(2);
    assertFullBoardAcrossCalls('normal Manager execute', executeCalls, fixture, {
      maxPromptChars: managerLimits.maxPromptChars,
      ...(managerLimits.maxInputTokens !== undefined ? { maxInputTokens: managerLimits.maxInputTokens } : {})
    });
  });

  it('verification pipeline and lifecycle manager pass receive the full board and its pages', async () => {
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const fullBoardCompact = formatFullBoardCompactText(headers, fixture.entries);
    const manager = mockAgent('manager', 'Manager Node', 'groq', () => '{}', []);
    const critic = mockAgent('critic', 'Verification Critic', 'groq', () => '{}', []);
    const analysts = [
      mockAgent('a1', 'Quant Proposer', 'groq', () => '{}', []),
      mockAgent('a2', 'Market Proposer', 'groq', () => '{}', [])
    ];

    const plannerCalls: PromptCall[] = [];
    const pageManager = mockAgent(
      'manager-pages',
      'Manager Node',
      'groq',
      () => JSON.stringify({ summary: 'Page reviewed.', picks: [], components: [] }),
      plannerCalls
    );
    const compiled = compileSynthesisPrompt({
      task: "Analyze today's full slate",
      rawInput: fixture.board,
      analysts,
      managerAgent: pageManager,
      allAnalystReports: [
        [{ summary: 'Quant reviewed the full board', insights: ['37 games'], coveredEventIds: fixture.events, picks: [] }],
        [{ summary: 'Market reviewed the full board', insights: ['222 rows'], coveredEventIds: fixture.events, picks: [] }]
      ],
      clusterDigests: {},
      historicalContext: '',
      context: new SwarmContext(),
      unifiedDossier: fixture.dossier,
      params: {
        task: "Analyze today's full slate",
        isBettingRun: true,
        originApp: 'duelodds',
        eventIds: fixture.events,
        unifiedDossier: fixture.dossier
      } as any,
      bypassCache: true
    });
    expect(compiled.fullBoardPromptPages?.length).toBeGreaterThanOrEqual(2);

    let capturedRawData: any = null;
    const lifecycleSpy = vi
      .spyOn(AnalysisLifecycle.prototype, 'executeAndVerify')
      .mockImplementation(async function (this: AnalysisLifecycle, rawData: any) {
        capturedRawData = rawData;
        return {
          success: true,
          attempts: 1,
          computedRating: 0.98,
          finalProposal: {
            summary: 'Verified the full board; no playable edge.',
            picks: [],
            wageringPass: true,
            criticApproved: true,
            components: []
          },
          verifiedToolEvidence: '',
          verifiedToolTrace: [],
          accumulatedVetoes: [],
          vetoedLegs: [],
          vetoedClaims: []
        } as any;
      });
    try {
      const verification = await runDeepAnalysisVerification({
        task: "Analyze today's full slate",
        rawInput: fixture.board,
        effectiveDynamicPrompt: compiled.effectiveDynamicPrompt,
        effectiveCompiledReports: 'Quant and Market reviewed the full board.',
        effectiveHistoricalContext: '',
        managerAgent: manager,
        analysts,
        dedicatedCriticAgent: critic,
        context: new SwarmContext(),
        unifiedDossier: fixture.dossier,
        fullBoardPromptPages: compiled.fullBoardPromptPages,
        coveredEventIds: fixture.events,
        specialistPicks: []
      } as any);
      expect(verification.finalAnalysis).toBeDefined();
    } finally {
      lifecycleSpy.mockRestore();
    }
    expect(capturedRawData).toBeTruthy();
    expect(capturedRawData.fullBoard).toContain(fixture.events[0]);
    expect(capturedRawData.fullBoard).toContain(fixture.events[36]);
    expect(capturedRawData.fullBoard).toContain('=== GAME DOSSIER: nba-40190036 ===');
    expect(capturedRawData.fullBoard).toContain('Net Margin');
    expect(capturedRawData.fullBoard).toContain('Health Balance:');
    expect(capturedRawData.fullBoard).toContain('Steam: TOWARD Home 36');
    expect(capturedRawData.fullBoard).toContain('U 221.5 (-110)');
    expect(capturedRawData.rawBoard).toBe(capturedRawData.fullBoard);
    expect(capturedRawData.dataSample).toBe(capturedRawData.fullBoard);
    expect(capturedRawData.allHeaders).toHaveLength(37);
    expect(capturedRawData.fullBoardPages).toEqual(compiled.fullBoardPromptPages);
    const verificationPages = (capturedRawData.fullBoardPages as string[]).map(prompt => ({ system: '', prompt }));
    assertFullBoardAcrossCalls('verification pages', verificationPages, fixture, {
      maxPromptChars: GROQ_ANALYST_CAP
    });

    // Direct lifecycle manager pass: every full-board page is sent and merged.
    const lifecycleCalls: PromptCall[] = [];
    const proposer = mockAgent(
      'manager',
      'Manager Node',
      'groq',
      () => JSON.stringify({
        summary: 'Reviewed the full board; no playable edge.',
        picks: [],
        wageringPass: true,
        criticApproved: true,
        components: []
      }),
      lifecycleCalls
    );
    const lifecycleCritic = mockAgent('critic', 'Verification Critic', 'groq', () => '{}', []);
    const lifecycle = new AnalysisLifecycle(proposer, lifecycleCritic, 1);
    const lifecycleCtx = new SwarmContext();
    const lifecycleResult = await lifecycle.executeAndVerify(
      {
        task: "Analyze today's full slate",
        dataSample: fullBoardCompact,
        rawBoard: fullBoardCompact,
        fullBoard: fullBoardCompact,
        allHeaders: headers,
        analystReports: 'Quant and Market reviewed the full board.',
        fullBoardPages: compiled.fullBoardPromptPages
      } as any,
      lifecycleCtx,
      compiled.effectiveDynamicPrompt,
      'Verify whether this analysis faithfully represents the full board.'
    );
    expect(lifecycleResult.success).toBe(true);
    expect(lifecycleCalls.length).toBeGreaterThanOrEqual(2);
    assertFullBoardAcrossCalls('lifecycle manager pages', lifecycleCalls, fixture, {
      maxPromptChars: GROQ_ANALYST_CAP
    });
  });

  it('keeps the small 2-game / 12-row last page under the Groq fallback cap with shared framing', () => {
    const fixture = buildFullBoardFixture(37);
    const calls: PromptCall[] = [];
    const manager = mockAgent(
      'manager',
      'Manager Node',
      'groq',
      () => JSON.stringify({ summary: 'ok', picks: [], components: [] }),
      calls
    );
    const analysts = [
      mockAgent('a1', 'Quant Proposer', 'groq', () => '{}', []),
      mockAgent('a2', 'Market Proposer', 'groq', () => '{}', [])
    ];
    const compiled = compileSynthesisPrompt({
      task: "Analyze today's full slate",
      rawInput: fixture.board,
      analysts,
      managerAgent: manager,
      allAnalystReports: [
        [{ summary: 'Quant full board reviewed', insights: ['37 games'], coveredEventIds: fixture.events, picks: [] }],
        [{ summary: 'Market full board reviewed', insights: ['222 rows'], coveredEventIds: fixture.events, picks: [] }]
      ],
      clusterDigests: {},
      historicalContext: '',
      context: new SwarmContext(),
      unifiedDossier: fixture.dossier,
      params: {
        task: "Analyze today's full slate",
        isBettingRun: true,
        originApp: 'duelodds',
        eventIds: fixture.events,
        unifiedDossier: fixture.dossier
      } as any,
      bypassCache: true
    });
    const specs = compiled.fullBoardPageSpecs || [];
    const pages = compiled.fullBoardPromptPages || [];
    expect(specs.length).toBeGreaterThanOrEqual(2);
    const lastSpec = specs[specs.length - 1]!;
    const lastPrompt = pages[pages.length - 1]!;
    const system = manager.getSystemInstruction();
    expect(lastSpec.eventIds).toHaveLength(2);
    expect(countDistinctRowIds(lastSpec.headersText + '\n' + lastSpec.dossierText)).toBe(12);
    const groqManagerLimits = resolveManagerTargetBoardLimits('groq', 'openai/gpt-oss-120b');
    expect(lastPrompt.length).toBeLessThanOrEqual(groqManagerLimits.maxPromptChars);
    expect(system.length + lastPrompt.length).toBeLessThanOrEqual(groqManagerLimits.maxPromptChars);
    expect(TokenEstimator.estimatePayloadTokens(`${system}\n${lastPrompt}`)).toBeLessThanOrEqual(groqManagerLimits.maxInputTokens!);
  });

  it('uses the compact paged manager system when the full system leaves too little board room on Gemini', () => {
    const baseSystem = MANAGER_SYSTEM_INSTRUCTION;
    const sharedFrame = `Analyst Reports:\n${'event_id=abc|sport|Team A @ Team B|2026-12-19T00:00:00Z R1 ML Team A(+114) R2 ML Team B(-137) Market: -2.5 / +2.5 (-106)->-2.5 / +2.5 (-110)\n'.repeat(70)}`;
    const full = `${baseSystem}\n\n${sharedFrame}`;
    const limit = resolveManagerBoardLimits({ provider: 'gemini', modelName: 'gemini-3.5-flash-lite' });
    expect(limit.maxInputTokens).toBe(8000);
    const fullTokens = TokenEstimator.estimatePayloadTokens(full);
    expect(fullTokens).toBeLessThanOrEqual(limit.maxInputTokens!);
    expect(limit.maxInputTokens! - fullTokens).toBeLessThan(2000);
    const built = buildManagerSystemForTarget(
      { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' },
      sharedFrame,
      baseSystem
    );
    expect(built).not.toBeNull();
    expect(built!.system.startsWith(COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION)).toBe(true);
    expect(built!.system).toContain(sharedFrame);
    const boardRoom = limit.maxInputTokens! - TokenEstimator.estimatePayloadTokens(built!.system);
    expect(boardRoom).toBeGreaterThan(limit.maxInputTokens! - fullTokens);
    expect(boardRoom).toBeGreaterThanOrEqual(2000);
  });

  it('re-chunks a manager page for the same provider after prompt_exceeds_provider_limit', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const pageEventIds = fixture.events.slice(30, 37);
    const sharedFrame = 'Shared fixed manager framing for paged full-board synthesis. '.repeat(90);
    const recorded: Array<{ provider: string; prompt: string; system: string }> = [];
    const manager: any = {
      id: 'manager',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      _system: 'Manager system instruction.',
      setSystemInstruction(value: string) { this._system = value; },
      getSystemInstruction() { return this._system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return [{ provider: 'mistral', modelName: 'mistral-small-latest', apiKey: 'k-mistral' }]; }
    };
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context: new SwarmContext(),
      runConfig: {},
      sharedFrame,
      baseSystemInstruction: 'Manager system instruction.',
      pages: [{ index: 0, total: 1, eventIds: pageEventIds, headersText: '', dossierText: '' }],
      allHeaders: headers,
      allEntries: fixture.entries,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (agent: any, prompt: string, _context: any, cfg: any) => {
        const provider = String(cfg?.forceTarget?.provider || '');
        recorded.push({ provider, prompt, system: agent.getSystemInstruction() });
        const priorGeminiCalls = recorded.filter(call => call.provider === 'gemini').length;
        if (provider === 'gemini' && priorGeminiCalls === 1) {
          throw new Error('prompt_exceeds_provider_limit: page too large for gemini');
        }
        return JSON.stringify({ summary: 'chunk ok', picks: [], components: [] });
      },
      label: 'test-rechunk'
    });
    const geminiCalls = recorded.filter(call => call.provider === 'gemini');
    const mistralCalls = recorded.filter(call => call.provider === 'mistral');
    expect(geminiCalls.length).toBeGreaterThanOrEqual(2);
    expect(mistralCalls).toHaveLength(0);
    expect(result.pagesCompleted).toBe(1);
    expect(result.responses).toHaveLength(geminiCalls.length - 1);
    const allChunkText = geminiCalls.slice(1).map(call => call.prompt).join('\n');
    for (const eventId of pageEventIds) {
      expect(allChunkText.split(`event_id=${eventId}`).length - 1).toBe(1);
    }
    for (const call of geminiCalls) {
      expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(8000);
    }
  });

  it('fails one manager page on provider 1 and completes it on provider 2', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const pageEventIds = fixture.events.slice(0, 2);
    const recorded: Array<{ provider: string; prompt: string }> = [];
    const manager: any = {
      id: 'manager',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      _system: 'Manager system instruction.',
      setSystemInstruction(value: string) { this._system = value; },
      getSystemInstruction() { return this._system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'k-nvidia' }]; }
    };
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context: new SwarmContext(),
      runConfig: {},
      sharedFrame: 'Shared fixed manager frame.',
      baseSystemInstruction: 'Manager system instruction.',
      pages: [{ index: 0, total: 1, eventIds: pageEventIds, headersText: '', dossierText: '' }],
      allHeaders: headers,
      allEntries: fixture.entries,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (_agent: any, prompt: string, _context: any, cfg: any) => {
        const provider = String(cfg?.forceTarget?.provider || '');
        recorded.push({ provider, prompt });
        if (provider === 'gemini') {
          throw new Error('Gemini API Error (503): high demand');
        }
        return JSON.stringify({ summary: 'provider 2 ok', picks: [], components: [] });
      },
      label: 'test-provider-failover'
    });
    expect(recorded.map(call => call.provider)).toEqual(['gemini', 'nvidia']);
    expect(recorded[1]!.prompt).toContain(`event_id=${pageEventIds[0]}`);
    expect(recorded[1]!.prompt).toContain(`event_id=${pageEventIds[1]}`);
    expect(result.pagesCompleted).toBe(1);
    expect(result.responses).toHaveLength(1);
    expect(result.providersUsed).toEqual(['nvidia']);
  });

  it('fails over and parks a manager provider after two page failures', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const pageEventIds = fixture.events.slice(0, 3);
    const recorded: string[] = [];
    const context = new SwarmContext();
    const manager: any = {
      id: 'manager-budget',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      _system: 'Manager system instruction.',
      setSystemInstruction(value: string) { this._system = value; },
      getSystemInstruction() { return this._system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'k-nvidia' }]; }
    };
    const pages = pageEventIds.map((eventId, index) => ({
      index,
      total: pageEventIds.length,
      eventIds: [eventId],
      headersText: '',
      dossierText: ''
    }));
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context,
      runConfig: {},
      sharedFrame: 'Shared fixed manager frame.',
      baseSystemInstruction: 'Manager system instruction.',
      pages,
      allHeaders: headers,
      allEntries: fixture.entries,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (_agent: any, _prompt: string, _context: any, cfg: any) => {
        const provider = String(cfg?.forceTarget?.provider || '');
        recorded.push(provider);
        if (provider === 'gemini') {
          throw new Error('Gemini API Error (503): high demand');
        }
        return JSON.stringify({ summary: 'provider 2 ok', picks: [], components: [] });
      },
      label: 'test-manager-failure-budget'
    });
    expect(recorded).toEqual(['gemini', 'nvidia', 'gemini', 'nvidia', 'nvidia']);
    expect(result.pagesCompleted).toBe(3);
    expect(result.providersUsed).toEqual(['nvidia']);
    const failovers = context.events.filter(e =>
      e.action === 'Manager Page Provider Failover' &&
      (e as any).output?.provider === 'gemini'
    );
    expect(failovers).toHaveLength(2);
    expect(failovers.map(e => (e as any).output?.sharedProviderFailures)).toEqual([1, 2]);
    expect(failovers.map(e => (e as any).output?.sharedRetryBudget)).toEqual([
      '1/2 for gemini',
      '2/2 for gemini'
    ]);
  });

  it('keeps manager pages near the board-derived count on a 37-game board with the compact system selected', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const boardPageCount = Math.ceil(37 / 7);
    const sharedFrame = `Analyst Reports:\n${'event_id=abc|sport|Team A @ Team B|2026-12-19T00:00:00Z R1 ML Team A(+114) R2 ML Team B(-137) Market: -2.5 / +2.5 (-106)->-2.5 / +2.5 (-110)\n'.repeat(60)}`;
    const target = { provider: 'gemini', modelName: 'gemini-3.5-flash-lite' };
    const built = buildManagerSystemForTarget(target, sharedFrame, MANAGER_SYSTEM_INSTRUCTION);
    expect(built).not.toBeNull();
    expect(built!.system.startsWith(COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION)).toBe(true);
    expect(built!.system).toContain(sharedFrame);
    const limits = resolveManagerBoardLimits(target);
    const planned = planFullBoardPages({
      headers,
      entries: fixture.entries,
      systemInstruction: built!.system,
      maxPromptChars: limits.maxPromptChars,
      ...(limits.maxInputTokens !== undefined ? { maxInputTokens: limits.maxInputTokens } : {}),
      maxPages: MAX_SLATE_EVENTS,
      maxGamesPerPage: 7,
      headerOptionsLimit: 0,
      toolSchemaChars: 2,
      dossierCharReserve: 96,
      composePrompt: composePagedManagerBoardPrompt
    });
    expect(planned).not.toBeNull();
    const plannedPages = planned!.plan.pages;
    expect(plannedPages.length).toBeGreaterThanOrEqual(boardPageCount - 1);
    expect(plannedPages.length).toBeLessThanOrEqual(boardPageCount + 1);
    for (const page of plannedPages) {
      expect(page.eventIds.length).toBeGreaterThanOrEqual(2);
      expect(page.eventIds.length).toBeLessThanOrEqual(7);
      expect(page.prompt).toContain('Full Slate Part');
    }

    const executeCalls: PromptCall[] = [];
    const manager: any = {
      id: 'manager-compact',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      _system: '',
      setSystemInstruction(value: string) { this._system = value; },
      getSystemInstruction() { return this._system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return []; }
    };
    const pageSpecs = plannedPages.map(page => ({
      index: page.index,
      total: page.total,
      eventIds: page.eventIds,
      headersText: page.headersText,
      dossierText: page.dossierText
    }));
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context: new SwarmContext(),
      runConfig: {},
      sharedFrame,
      baseSystemInstruction: MANAGER_SYSTEM_INSTRUCTION,
      pages: pageSpecs,
      allHeaders: headers,
      allEntries: fixture.entries,
      composePrompt: composePagedManagerBoardPrompt,
      runCall: async (agent: any, prompt: string) => {
        executeCalls.push({ system: agent.getSystemInstruction(), prompt });
        return JSON.stringify({ summary: 'Compact paged manager review.', picks: [], components: [] });
      },
      label: 'test-compact-page-count'
    });
    expect(result.pagesCompleted).toBe(plannedPages.length);
    expect(executeCalls.length).toBe(plannedPages.length);
    expect(executeCalls.length).toBeLessThanOrEqual(boardPageCount + 1);
    expect(executeCalls.length).toBeLessThan(37);
    for (const call of executeCalls) {
      expect(call.system.startsWith(COMPACT_PAGED_MANAGER_SYSTEM_INSTRUCTION)).toBe(true);
      expect(call.system).toContain(sharedFrame);
      const pageGames = (call.prompt.match(/event_id=/g) || []).length;
      expect(pageGames).toBeGreaterThanOrEqual(2);
      expect(pageGames).toBeLessThanOrEqual(7);
    }
    assertFullBoardAcrossCalls('compact manager execute', executeCalls, fixture, {
      maxPromptChars: limits.maxPromptChars,
      ...(limits.maxInputTokens !== undefined ? { maxInputTokens: limits.maxInputTokens } : {})
    });
  });

  it('scorecard a1 page timeout fails over to provider 2, retries the same page, and keeps the full board', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const geminiCalls: PromptCall[] = [];
    const nvidiaCalls: PromptCall[] = [];
    let system = '';
    const a1: any = {
      id: 'a1',
      role: 'Quant Proposer',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      setSystemInstruction(value: string) { system = value; },
      getSystemInstruction() { return system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return [{ provider: 'nvidia', modelName: 'nvidia/nemotron-3.5-lightning-30b-a3b', apiKey: 'k-nvidia' }]; },
      async run(prompt: string, _ctx: any, cfg: any) {
        const targetProvider = String(cfg?.forceTarget?.provider || 'gemini');
        if (targetProvider === 'gemini') {
          geminiCalls.push({ system, prompt });
          return await new Promise(() => {});
        }
        nvidiaCalls.push({ system, prompt });
        const row = prompt.match(/\bR\d+\b/)?.[0] || 'R1';
        return JSON.stringify({
          seat: 'a1',
          picks: [{ row, note: 'page reviewed after failover' }],
          parlay: { rows: [row], targetFit: 'near' },
          edge: 1.1,
          key_risk: 'line movement risk',
          confidence: 0.58,
          status: 'ok',
          coveredEventIds: []
        });
      }
    };
    const context = new SwarmContext();
    const executeScorecard = createAnalystExecutor({
      task: "Analyze today's full slate",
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
      settings: { appId: 'test-app' } as any
    });
    const originalGeminiDeadline = PROVIDER_CALL_DEADLINES.gemini ?? 20000;
    PROVIDER_CALL_DEADLINES.gemini = 200;
    try {
      const result: any = await executeScorecard(a1, fixture.board, 0);
      // Cut 3 shared seat failure budget: two generic page failures park Gemini for seat a1.
      expect(geminiCalls.length).toBeGreaterThanOrEqual(2);
      expect(nvidiaCalls.length).toBeGreaterThanOrEqual(geminiCalls.length);
      expect(nvidiaCalls.length).toBeLessThan(fixture.events.length);
      expect(nvidiaCalls.every(call => (call.prompt.match(/event_id=/g) || []).length >= 2)).toBe(true);
      assertFullBoardAcrossCalls('a1 scorecard failover', nvidiaCalls, fixture, {
        maxPromptChars: seatBudget('gemini').maxPromptChars
      });
      expect(result.coveredEventIds).toEqual(expect.arrayContaining(fixture.events));
      expect(result.coveredEventIds).toHaveLength(37);
      const failovers = context.events.filter(e => e.action === 'Scorecard Seat Provider Failover');
      expect(failovers.length).toBe(geminiCalls.length);
      expect(failovers.every(e => (e as any).output?.fromProvider === 'gemini' && (e as any).output?.toProvider === 'nvidia' && (e as any).output?.retriedSamePage === true)).toBe(true);
    } finally {
      PROVIDER_CALL_DEADLINES.gemini = originalGeminiDeadline;
    }
  }, 30000);

  it('caps one manager page deadline and reserves deadline for the remaining pages', async () => {
    globalProviderLimiter.reset();
    const fixture = buildFullBoardFixture(37);
    const headers = parseGameHeaders(fixture.board);
    const context = new SwarmContext();
    const manager: any = {
      id: 'manager-deadline',
      role: 'Manager Node',
      provider: 'gemini',
      modelName: 'gemini-3.5-flash-lite',
      _system: 'Manager system instruction.',
      setSystemInstruction(value: string) { this._system = value; },
      getSystemInstruction() { return this._system; },
      getPrimaryCredential() { return { provider: 'gemini', modelName: 'gemini-3.5-flash-lite', apiKey: 'k-gemini' }; },
      getFallbacks() { return []; }
    };
    const calls: Array<{ page: number; totalTimeoutMs: number }> = [];
    const pages = fixture.events.slice(0, 4).map((eventId, index) => ({
      index,
      total: 4,
      eventIds: [eventId],
      headersText: '',
      dossierText: ''
    }));
    const result = await dispatchManagerPagesByProvider({
      managerAgent: manager,
      context,
      runConfig: {},
      sharedFrame: 'Shared fixed manager frame.',
      baseSystemInstruction: 'Manager system instruction.',
      pages,
      allHeaders: headers,
      allEntries: fixture.entries,
      composePrompt: composePagedManagerBoardPrompt,
      totalTimeBudgetMs: 100_000,
      runCall: async (_agent: any, _prompt: string, _context: any, _cfg: any, options: any) => {
        calls.push({ page: calls.length + 1, totalTimeoutMs: Number(options?.totalTimeoutMs) });
        return JSON.stringify({ summary: 'page ok', picks: [], components: [] });
      },
      label: 'test-page-deadline'
    });
    expect(result.pagesCompleted).toBe(4);
    expect(calls).toHaveLength(4);
    expect(calls[0]!.totalTimeoutMs).toBeLessThanOrEqual(100_000 - 3 * MANAGER_PAGE_DEADLINE_RESERVE_MS);
    for (const call of calls) {
      expect(call.totalTimeoutMs).toBeGreaterThan(0);
      expect(call.totalTimeoutMs).toBeLessThanOrEqual(MANAGER_PAGE_MAX_DEADLINE_MS);
    }
    const guardEvents = context.events.filter(e => e.action === 'Manager Page Deadline Guard');
    expect(guardEvents).toHaveLength(4);
    expect((guardEvents[0] as any).output.reservedForRemainingPagesMs).toBe(3 * MANAGER_PAGE_DEADLINE_RESERVE_MS);
    expect((guardEvents[3] as any).output.reservedForRemainingPagesMs).toBe(0);
    for (const event of guardEvents) {
      expect((event as any).output.remainingDeadlineMs).toBeGreaterThan(0);
      expect((event as any).output.pageBudgetMs).toBeGreaterThan(0);
      expect((event as any).output.pageBudgetMs).toBeLessThanOrEqual(MANAGER_PAGE_MAX_DEADLINE_MS);
    }
  });

  it('plans and executes a multi-page full-board manager prompt for a heavy frame on NVIDIA instead of refusing', async () => {
    const fixture = buildFullBoardFixture(37);
    const manager = mockAgent(
      'manager-heavy',
      'Manager Node',
      'nvidia',
      () => JSON.stringify({ ui_title: 'Heavy full board', summary: 'Page reviewed.', picks: [], wageringPass: true, winProbability: null, components: [] }),
      []
    );
    const analysts = [
      mockAgent('a1', 'Quant Proposer', 'groq', () => '{}', []),
      mockAgent('a2', 'Market Proposer', 'groq', () => '{}', [])
    ];
    const heavyCritic = `CRITIC_FULL_CONTEXT_MARKER ${'critic evidence line with detailed risk finding. '.repeat(700)}`;
    const heavyReport = `ANALYST_FULL_CONTEXT_MARKER ${'analyst report detail covering every part of the board. '.repeat(80)}`;
    const compiled = compileSynthesisPrompt({
      task: "Analyze today's full slate",
      rawInput: fixture.board,
      analysts,
      managerAgent: manager,
      allAnalystReports: [
        [{ summary: heavyReport, insights: ['Reviewed all 37 games'], coveredEventIds: fixture.events, picks: [] }],
        [{ summary: heavyReport, insights: ['Reviewed all rows'], coveredEventIds: fixture.events, picks: [] }]
      ],
      clusterDigests: {},
      historicalContext: '',
      context: new SwarmContext(),
      unifiedDossier: fixture.dossier,
      params: {
        task: "Analyze today's full slate",
        isBettingRun: true,
        originApp: 'duelodds',
        eventIds: fixture.events,
        unifiedDossier: fixture.dossier,
        criticResult: heavyCritic
      } as any,
      bypassCache: true
    });
    const pages = compiled.fullBoardPromptPages || [];
    const specs = compiled.fullBoardPageSpecs || [];
    expect(pages.length).toBeGreaterThan(1);
    expect(specs).toHaveLength(pages.length);
    const limits = resolveManagerBoardLimits(manager);
    const compileSystem = manager.getSystemInstruction();
    for (const page of pages) {
      expect(compileSystem.length + page.length).toBeLessThanOrEqual(limits.maxPromptChars);
      expect(TokenEstimator.estimatePayloadTokens(`${compileSystem}\n${page}`)).toBeLessThanOrEqual(limits.maxInputTokens!);
    }
    const allPageText = pages.join('\n');
    const allFrameText = specs.map(spec => spec.frameText || '').join('');
    expect(allFrameText).toContain('CRITIC_FULL_CONTEXT_MARKER');
    expect(allFrameText).toContain('ANALYST_FULL_CONTEXT_MARKER');
    for (const eventId of fixture.events) {
      expect(allPageText.split(`event_id=${eventId}`).length - 1).toBe(1);
      expect(allPageText).toContain(`=== GAME DOSSIER: ${eventId} ===`);
    }
    for (const rowId of fixture.rows) {
      expect(countOccurrences(allPageText, rowId)).toBeGreaterThanOrEqual(1);
    }

    const execCalls: PromptCall[] = [];
    const execManager = mockAgent(
      'manager-heavy-exec',
      'Manager Node',
      'nvidia',
      () => JSON.stringify({ ui_title: 'Heavy full board', summary: 'Page reviewed.', picks: [], wageringPass: true, winProbability: null, components: [] }),
      execCalls
    );
    await executeManagerSynthesis(
      execManager,
      compiled.effectiveDynamicPrompt,
      new SwarmContext(),
      undefined,
      true,
      undefined,
      fixture.events,
      {
        promptPages: compiled.fullBoardPromptPages,
        sharedFrame: compiled.fullBoardSharedFrame,
        pageSpecs: compiled.fullBoardPageSpecs,
        pageHeaders: parseGameHeaders(fixture.board),
        pageEntries: fixture.entries,
        composePagePrompt: composePagedManagerBoardPrompt,
        rawBoard: fixture.board
      }
    );
    expect(execCalls.length).toBeGreaterThan(1);
    const execText = execCalls.map(call => call.prompt).join('\n');
    for (const call of execCalls) {
      expect(call.system.length + call.prompt.length + 2).toBeLessThanOrEqual(limits.maxPromptChars);
      expect(TokenEstimator.estimatePayloadTokens(`${call.system}\n${call.prompt}`)).toBeLessThanOrEqual(limits.maxInputTokens!);
    }
    for (const eventId of fixture.events) {
      expect(execText.split(`event_id=${eventId}`).length - 1).toBe(1);
    }
    expect(execText).toContain('CRITIC_FULL_CONTEXT_MARKER');
    expect(execText).toContain('ANALYST_FULL_CONTEXT_MARKER');
  });
});
